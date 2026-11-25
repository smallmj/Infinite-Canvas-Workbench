import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createResourceManager } from "../src/resources.js";

// 落盘之前先看清单。用户要能看到：下哪些文件、从哪来、多大、落到哪里、有没有 sha。
// 这一步是纯读的——不下载、不写盘、不建目录；否则「先看一眼」本身就有副作用。

async function withManager({ resources, packs = [], allowOverseas = false, comfyDir = null }, run) {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "resource-plan-"));
    try {
        const resourcesDir = path.join(root, "resources");
        await fsp.mkdir(resourcesDir, { recursive: true });
        const comfy = comfyDir || path.join(root, "ComfyUI");
        await fsp.mkdir(path.join(comfy, "models", "upscale_models"), { recursive: true });
        await fsp.writeFile(
            path.join(resourcesDir, "index.json"),
            JSON.stringify({ schema: 1, version: "plan", packs, resources }),
            "utf8",
        );
        const manager = createResourceManager({
            config: {
                rootDir: root,
                dataDir: path.join(root, "data"),
                comfyDir: comfy,
                comfyWorkflowsDir: "",
                resourcesIndexUrl: "",
                resourcesFetchTimeoutMs: 1000,
                resourceConcurrency: 1,
            },
            setup: { loaderOptions: () => ({}), status: () => ({ comfyReachable: true }), scan: async () => ({}) },
            logger: null,
            allowOverseas: () => allowOverseas,
        });
        await manager.init();
        return await run({ manager, comfy, root });
    } finally {
        await fsp.rm(root, { recursive: true, force: true });
    }
}

const MODEL = {
    id: "real-esrgan",
    type: "model",
    label: "RealESRGAN x4",
    target: "upscale_models/RealESRGAN_x4plus.pth",
    size: 67040989,
    sha256: "a".repeat(64),
    sources: [
        { url: "https://www.modelscope.cn/datasets/x/resolve/master/RealESRGAN_x4plus.pth", label: "魔搭镜像" },
        { url: "https://huggingface.co/x/RealESRGAN_x4plus.pth", label: "上游" },
    ],
};

test("plan lists every file with size, target, sha state and sources", async () => {
    await withManager({ resources: [MODEL] }, async ({ manager, comfy }) => {
        const plan = manager.plan({ ids: ["real-esrgan"] });
        assert.equal(plan.entries.length, 1);
        const entry = plan.entries[0];
        assert.equal(entry.target, path.join(comfy, "models", "upscale_models", "RealESRGAN_x4plus.pth"));
        assert.equal(entry.size, 67040989);
        assert.equal(entry.shaVerified, true);
        assert.equal(plan.totalBytes, 67040989);
        assert.equal(plan.totalLabel, "0.06 GB");
        // 国外源不进候选，但清单里也不该出现。
        assert.deepEqual(entry.sources.map((s) => s.label), ["魔搭镜像"]);
        assert.equal(entry.sources[0].host, "www.modelscope.cn");
    });
});

test("plan is read-only: it creates no files and no directories", async () => {
    await withManager({ resources: [MODEL] }, async ({ manager, comfy }) => {
        const before = await fsp.readdir(path.join(comfy, "models", "upscale_models"));
        manager.plan({ ids: ["real-esrgan"] });
        const after = await fsp.readdir(path.join(comfy, "models", "upscale_models"));
        assert.deepEqual(after, before);
    });
});

test("plan includes overseas sources only when the switch is on", async () => {
    await withManager({ resources: [MODEL], allowOverseas: true }, async ({ manager }) => {
        const plan = manager.plan({ ids: ["real-esrgan"] });
        assert.deepEqual(plan.entries[0].sources.map((s) => s.label), ["魔搭镜像", "上游"]);
        assert.equal(plan.allowOverseas, true);
    });
});

test("plan flags a resource that has no usable source instead of failing the whole list", async () => {
    const overseasOnly = {
        id: "overseas-only",
        type: "model",
        label: "Overseas only",
        target: "upscale_models/only.pth",
        size: 1024,
        sources: [{ url: "https://huggingface.co/x/only.pth", label: "上游" }],
    };
    await withManager({ resources: [overseasOnly] }, async ({ manager }) => {
        const plan = manager.plan({ ids: ["overseas-only"] });
        assert.equal(plan.entries.length, 1);
        assert.equal(plan.entries[0].sourceCount, 0);
        assert.match(plan.entries[0].blockedReason, /国外源|下载源/);
    });
});

test("plan separates platform gaps from installable entries", async () => {
    const cuda = {
        id: "cuda-runtime",
        type: "pip",
        label: "CUDA runtime",
        module: "sageattention",
        target: "custom_nodes/.pip",
        wheelMatrix: [{ cuda: "13.0", url: "https://example.test/sage-cp310-win_amd64.whl" }],
    };
    await withManager({ resources: [MODEL, cuda], packs: [{ id: "p", resources: ["real-esrgan", "cuda-runtime"] }] }, async ({ manager }) => {
        const plan = manager.plan({ packs: ["p"] });
        assert.equal(plan.entries.length, 1);
        assert.equal(plan.entries[0].id, "real-esrgan");
        assert.equal(plan.platformGaps.length, 1);
        assert.equal(plan.platformGaps[0].id, "cuda-runtime");
        assert.match(plan.platformGaps[0].reason, /win_amd64|Windows|CUDA/);
        // 缺口不计入要下载的总体积：它根本不会下载。
        assert.equal(plan.totalBytes, 67040989);
    });
});

test("plan reports which model-root rule was hit and where it will write", async () => {
    await withManager({ resources: [MODEL] }, async ({ manager, comfy }) => {
        const plan = manager.plan({ ids: ["real-esrgan"] });
        assert.ok(plan.targets.length > 0);
        assert.ok(plan.targets.every((dir) => typeof dir === "string" && dir.length > 0));
        assert.ok(plan.targets.some((dir) => dir.startsWith(comfy)), JSON.stringify(plan.targets));
        // rootPlan 说明命中了哪条规则（这里没有 Desktop，应是 comfy-models 兜底）。
        assert.ok(plan.rootPlan);
        assert.ok(plan.rootPlan.source);
    });
});

test("plan on an already-installed resource yields an empty list", async () => {
    await withManager({ resources: [MODEL] }, async ({ manager, comfy }) => {
        await fsp.writeFile(
            path.join(comfy, "models", "upscale_models", "RealESRGAN_x4plus.pth"),
            crypto.randomBytes(MODEL.size),
        );
        const plan = manager.plan({ ids: ["real-esrgan"] });
        assert.deepEqual(plan.entries, []);
        assert.equal(plan.totalBytes, 0);
    });
});
