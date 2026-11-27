import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { createResourceManager } from "../src/resources.js";

// 工单 #8 第 4 条：装上但无法导入的节点要判平台缺口并回滚。
//
// #7 已经做对了「单项」这一层（item.platformGap + 目录删除），这条补的是
// **任务级汇总**：用户在进度面板上看的是整个任务，如果他只看到「1 项失败」，
// 会去重试一个注定重试不出结果的安装。任务级要能直接说「这台机器跑不了」。

async function waitForJob(manager, id, timeoutMs = 30000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        const job = manager.getJob(id);
        if (job && ["done", "error", "canceled"].includes(job.status)) return job;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("job timeout");
}

function pythonForVerification() {
    for (const candidate of ["/usr/bin/python3", "/opt/homebrew/bin/python3", "python3"]) {
        const probe = spawnSync(candidate, ["-c", "print(1)"], { encoding: "utf8" });
        if (probe.status === 0) return candidate;
    }
    return "";
}

const PYTHON = pythonForVerification();

test("a node that installs but cannot be imported lands in the job-level platform gaps", { skip: !PYTHON }, async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "resource-job-platform-gap-"));
    const comfy = path.join(root, "ComfyUI");
    try {
        await fsp.mkdir(path.join(comfy, "custom_nodes"), { recursive: true });
        await fsp.mkdir(path.join(root, "resources"), { recursive: true });
        // 一个 import 必然失败的节点：它依赖一个本机不可能存在的 C 扩展。
        const bundle = path.join(root, "bundles", "broken-node");
        await fsp.mkdir(bundle, { recursive: true });
        await fsp.writeFile(path.join(bundle, "__init__.py"), "import a_cuda_extension_that_does_not_exist_on_mps\n", "utf8");
        const index = {
            schema: 1,
            version: "job-gap",
            packs: [],
            resources: [
                {
                    id: "broken-node",
                    type: "node",
                    label: "Broken CUDA node",
                    target: "custom_nodes/broken-node",
                    bundleDir: "bundles/broken-node",
                },
            ],
        };
        await fsp.writeFile(path.join(root, "resources", "index.json"), JSON.stringify(index), "utf8");
        const manager = createResourceManager({
            config: {
                rootDir: root,
                dataDir: path.join(root, "data"),
                comfyDir: comfy,
                comfyWorkflowsDir: "",
                resourcesIndexUrl: "",
                resourcesFetchTimeoutMs: 500,
                resourceConcurrency: 1,
            },
            setup: { loaderOptions: () => ({}), status: () => ({ comfyReachable: true }), scan: async () => ({}) },
            logger: null,
            platform: () => "darwin",
            nodePython: () => PYTHON,
        });
        await manager.init();
        const job = manager.install({ ids: ["broken-node"] });
        const finished = await waitForJob(manager, job.id);

        assert.equal(finished.status, "error");
        const item = finished.items[0];
        assert.match(item.error, /加载不了/);
        assert.equal(item.platformGap?.kind, "platform");
        // 回滚：目录不留在 custom_nodes 里。
        assert.equal(await fsp.stat(path.join(comfy, "custom_nodes", "broken-node")).then(() => true).catch(() => false), false);

        // 任务级汇总：界面一眼能看出「不是网络问题，是这台机器跑不了」。
        assert.equal(Array.isArray(finished.platformGaps), true);
        const gap = finished.platformGaps.find((entry) => entry.id === "broken-node");
        assert.ok(gap, `job platformGaps must carry the node: ${JSON.stringify(finished.platformGaps)}`);
        assert.equal(gap.kind, "platform");
        assert.match(gap.reason, /加载不了|import|导入/);
        assert.equal(gap.rolledBack, true);
        // 任务整体文案不能把「跑不了」说成「重试用备用源」——那是把人送去徒劳重试。
        assert.match(finished.message, /平台不可用/);
        assert.doesNotMatch(finished.message, /备用源/);
    } finally {
        await fsp.rm(root, { recursive: true, force: true });
    }
});

test("a plain download failure is not turned into a platform gap", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "resource-job-not-gap-"));
    const comfy = path.join(root, "ComfyUI");
    try {
        await fsp.mkdir(path.join(comfy, "models", "vae"), { recursive: true });
        await fsp.mkdir(path.join(root, "resources"), { recursive: true });
        await fsp.writeFile(
            path.join(root, "resources", "index.json"),
            JSON.stringify({
                schema: 1,
                version: "job-no-gap",
                packs: [],
                resources: [
                    { id: "unreachable", type: "model", label: "Unreachable", target: "vae/x.bin", size: 16, sources: [{ url: "http://127.0.0.1:1/x.bin" }] },
                ],
            }),
            "utf8",
        );
        const manager = createResourceManager({
            config: {
                rootDir: root,
                dataDir: path.join(root, "data"),
                comfyDir: comfy,
                comfyWorkflowsDir: "",
                resourcesIndexUrl: "",
                resourcesFetchTimeoutMs: 500,
                resourceConcurrency: 1,
            },
            setup: { loaderOptions: () => ({}), status: () => ({ comfyReachable: true }), scan: async () => ({}) },
            logger: null,
        });
        await manager.init();
        const job = manager.install({ ids: ["unreachable"] });
        const finished = await waitForJob(manager, job.id);
        assert.equal(finished.status, "error");
        // 网络失败可以重试；判成平台缺口等于劝退。两类必须分开。
        assert.deepEqual(finished.platformGaps, []);
        assert.equal(finished.items[0].platformGap, undefined);
    } finally {
        await fsp.rm(root, { recursive: true, force: true });
    }
});
