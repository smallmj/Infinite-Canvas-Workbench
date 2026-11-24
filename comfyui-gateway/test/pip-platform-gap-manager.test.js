import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createResourceManager } from "../src/resources.js";

// 平台缺口在资源侧的用法（本工单只做这一层；四态与 variants 归 #5/#6）：
// 只有 CUDA / win_amd64 轮的运行库，在 mac 上不进安装清单，
// 也不参与「缺资源」计数——它是装不上的，计进去只会让用户以为重试有用。

async function withIndex({ resources, packs = [] }, run, { platform = "darwin" } = {}) {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "pip-gap-manager-"));
    try {
        const resourcesDir = path.join(root, "resources");
        await fsp.mkdir(resourcesDir, { recursive: true });
        await fsp.mkdir(path.join(root, "ComfyUI", "models", "vae"), { recursive: true });
        await fsp.writeFile(
            path.join(resourcesDir, "index.json"),
            JSON.stringify({ schema: 1, version: "pip-gap", packs, resources }),
            "utf8",
        );
        const manager = createResourceManager({
            config: {
                rootDir: root,
                dataDir: path.join(root, "data"),
                comfyDir: path.join(root, "ComfyUI"),
                comfyWorkflowsDir: "",
                resourcesIndexUrl: "",
                resourcesFetchTimeoutMs: 1000,
                resourceConcurrency: 1,
            },
            setup: { loaderOptions: () => ({}), status: () => ({ comfyReachable: true }), scan: async () => ({}) },
            logger: null,
            platform: () => platform,
        });
        await manager.init();
        return await run({ manager, root });
    } finally {
        await fsp.rm(root, { recursive: true, force: true });
    }
}

const CUDA_ONLY = {
    id: "cuda_only_runtime",
    type: "pip",
    label: "CUDA-only runtime",
    module: "sageattention",
    target: "custom_nodes/.pip",
    wheelMatrix: [{ python: ">=3.10", cuda: "13.0", url: "https://example.test/sage-cu130-cp310-abi3-win_amd64.whl" }],
};

test("a CUDA-only runtime is reported as a platform gap, not as a missing resource", async () => {
    await withIndex({ resources: [CUDA_ONLY], packs: [{ id: "p", label: "P", resources: ["cuda_only_runtime"] }] }, async ({ manager }) => {
        const status = manager.status();
        const item = status.resources.find((entry) => entry.id === "cuda_only_runtime");
        assert.equal(item.status, "platform-gap");
        assert.equal(item.platformGap.kind, "platform");
        assert.match(item.platformGap.reason, /win_amd64|CUDA/);
        // 缺资源计数不该把它算进去。
        assert.equal(status.summary.missing, 0);
    });
});

test("a CUDA-only runtime never enters the install list", async () => {
    await withIndex({ resources: [CUDA_ONLY], packs: [{ id: "p", label: "P", resources: ["cuda_only_runtime"] }] }, async ({ manager }) => {
        const job = manager.install({ ids: ["cuda_only_runtime"] });
        assert.equal(job.items.length, 0, `platform gaps must not be queued: ${JSON.stringify(job.items)}`);
    });
});

test("a pure-python runtime still installs on mac", async () => {
    const pure = {
        id: "pure_runtime",
        type: "pip",
        label: "Pure runtime",
        module: "definitely_not_installed_module_t07",
        target: "custom_nodes/.pip",
        wheelMatrix: [{ url: "https://example.test/thing-1.0-py3-none-any.whl" }],
    };
    await withIndex({ resources: [pure], packs: [] }, async ({ manager }) => {
        const item = manager.status().resources.find((entry) => entry.id === "pure_runtime");
        // 它仍然算「缺」：只是这台机器上真能装，缺就是缺。
        assert.equal(item.status, "missing");
        assert.equal(item.platformGap, undefined);
    });
});

test("on Windows the same CUDA runtime is still an ordinary missing resource", async () => {
    await withIndex(
        { resources: [CUDA_ONLY], packs: [{ id: "p", label: "P", resources: ["cuda_only_runtime"] }] },
        async ({ manager }) => {
            const item = manager.status().resources.find((entry) => entry.id === "cuda_only_runtime");
            assert.notEqual(item.status, "platform-gap");
            assert.equal(item.status, "missing");
        },
        { platform: "win32" },
    );
});
