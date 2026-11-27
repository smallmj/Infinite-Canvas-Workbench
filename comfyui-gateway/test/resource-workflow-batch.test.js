import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createResourceManager } from "../src/resources.js";

// 工单 #8 第 3、5 条：按**工作流 id** 一键装齐硬依赖，同时能表达「可选」。
//
// 这一层要回答的是界面问的那两个问题：
//   「这个工作流要装哪些东西？」（required，默认全选）
//   「还能顺手装什么？」（optional，默认不选）
// 而不只是「包里的资源列表」——包是安装单位，工作是用户心智。

const GB = 1024 ** 3;

async function withIndex(index, run) {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "resource-workflow-plan-"));
    try {
        const resourcesDir = path.join(root, "resources");
        await fsp.mkdir(resourcesDir, { recursive: true });
        const comfy = path.join(root, "ComfyUI");
        for (const dir of ["diffusion_models", "vae", "loras", "custom_nodes"]) {
            await fsp.mkdir(path.join(comfy, "models", dir), { recursive: true });
        }
        await fsp.mkdir(path.join(comfy, "models"), { recursive: true });
        await fsp.writeFile(path.join(resourcesDir, "index.json"), JSON.stringify({ schema: 1, version: "wf", ...index }), "utf8");
        // 只有本机真放得下的体积，余量预检才不会抢在别的断言之前报错。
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
            freeBytes: () => 500 * GB,
        });
        await manager.init();
        return await run({ manager, comfy });
    } finally {
        await fsp.rm(root, { recursive: true, force: true });
    }
}

// 这份索引里全是小文件：体积断言关心的是「算不算进总数」，
// 而「已安装」的判定会按清单体积核对磁盘，用 GB 级假体积没法在这里落盘。
const RESOURCES = [
    { id: "base", type: "model", label: "Base", target: "diffusion_models/base.safetensors", size: 1000, sources: [{ url: "http://127.0.0.1:1/a" }] },
    { id: "vae", type: "model", label: "VAE", target: "vae/vae.safetensors", size: 2000, sources: [{ url: "http://127.0.0.1:1/b" }] },
    { id: "lora-extra", type: "model", label: "Extra LoRA", target: "loras/extra.safetensors", size: 4000, sources: [{ url: "http://127.0.0.1:1/c" }] },
    { id: "node", type: "node", label: "Node", target: "custom_nodes/some-node", size: 1024, sources: [{ url: "http://127.0.0.1:1/d" }] },
];

const PACKS = [
    {
        id: "t2i",
        label: "T2I",
        workflows: ["image-t2i", "image-t2i-lite"],
        resources: ["base", "vae"],
        optionalResources: ["lora-extra"],
        workflowDependencies: {
            "image-t2i": ["base", "vae", "node"],
            "image-t2i-lite": ["base"],
        },
    },
];

test("a workflow id expands to its hard dependencies, dependencies first", async () => {
    await withIndex({ packs: PACKS, resources: RESOURCES }, async ({ manager }) => {
        const plan = manager.plan({ workflows: ["image-t2i"] });
        // requiredIds 是「这次真的会装」的那一组：硬依赖，默认全选。
        assert.deepEqual([...plan.requiredIds].sort(), ["base", "node", "vae"]);
        // 顺序上依赖在前（bake 要等它的输入装完）。
        const order = plan.groups.required.map((entry) => entry.id);
        assert.equal(order.indexOf("node"), order.length - 1);
        // 可选资源不进 required，但必须能被表达出来（默认不选）。
        assert.deepEqual(plan.optionalIds, ["lora-extra"]);
        const optionalRow = plan.entries.find((entry) => entry.id === "lora-extra");
        assert.equal(optionalRow.group, "optional");
        assert.equal(optionalRow.selected, false);
        // 体积只算会装的，可选的不能虚高「要下多少」。
        assert.equal(plan.totalBytes, 1000 + 2000 + 1024);
    });
});

test("required and optional are returned as two groups the UI can render", async () => {
    await withIndex({ packs: PACKS, resources: RESOURCES }, async ({ manager }) => {
        const plan = manager.plan({ workflows: ["image-t2i"] });
        assert.equal(plan.groups.required.length, 3);
        assert.equal(plan.groups.optional.length, 1);
        const optional = plan.groups.optional[0];
        assert.equal(optional.id, "lora-extra");
        assert.equal(optional.selected, false, "optional resources are unchecked by default");
        for (const entry of plan.groups.required) assert.equal(entry.selected, true, "hard dependencies are checked by default");
        assert.equal(plan.groups.required.find((entry) => entry.id === "base").size, 1000);
    });
});

test("every hard dependency of every workflow in a pack is reachable from the workflow entry point", async () => {
    await withIndex({ packs: PACKS, resources: RESOURCES }, async ({ manager }) => {
        // 用户从资源中心看到的是「工作流」这一行，不是包；两行都得能一键装齐。
        const t2i = manager.plan({ workflows: ["image-t2i"] });
        assert.equal(t2i.requiredIds.includes("node"), true);
        const lite = manager.plan({ workflows: ["image-t2i-lite"] });
        assert.deepEqual(lite.requiredIds, ["base"]);
        // lite 不需要 node，这一点必须如实反映，不能按包一把抓。
        assert.equal(lite.requiredIds.includes("node"), false);
    });
});

test("selecting an optional resource adds it without disturbing the required set", async () => {
    await withIndex({ packs: PACKS, resources: RESOURCES }, async ({ manager }) => {
        const plan = manager.plan({ workflows: ["image-t2i"], optionalIds: ["lora-extra"] });
        assert.deepEqual([...plan.requiredIds].sort(), ["base", "node", "vae"]);
        assert.deepEqual(plan.optionalIds, ["lora-extra"]);
        assert.equal(plan.entries.some((entry) => entry.id === "lora-extra"), true);
        // 勾了以后它进安装清单，体积也算进来：base + vae + node + lora。
        assert.equal(plan.groups.optional.find((entry) => entry.id === "lora-extra")?.selected, true);
        assert.equal(plan.totalBytes, 1000 + 2000 + 1024 + 4000);
    });
});

test("install accepts workflow ids directly, so one click installs the whole hard set", async () => {
    await withIndex({ packs: PACKS, resources: RESOURCES }, async ({ manager }) => {
        const job = manager.install({ workflows: ["image-t2i"] });
        assert.deepEqual(job.items.map((item) => item.id).sort(), ["base", "node", "vae"]);
        // 装不下的源会让任务失败，但**任务本身**必须在开跑前就已经是正确的清单。
        manager.cancelJob(job.id);
    });
});

test("an unknown workflow id fails readably instead of installing the whole pack", async () => {
    await withIndex({ packs: PACKS, resources: RESOURCES }, async ({ manager }) => {
        assert.throws(() => manager.plan({ workflows: ["image-not-there"] }), /工作流|不存在/);
        assert.throws(() => manager.install({ workflows: ["image-not-there"] }), /工作流|不存在/);
    });
});

test("a workflow whose dependencies are already installed plans an empty required set", async () => {
    await withIndex({ packs: PACKS, resources: RESOURCES }, async ({ manager, comfy }) => {
        // 把 base 真的放到位，模拟「已经装过一部分」。
        // 必须是清单声明的那个体积：present 的判定按体积核对磁盘，不是「有文件就算」。
        await fsp.writeFile(path.join(comfy, "models", "diffusion_models", "base.safetensors"), Buffer.alloc(1000));
        const plan = manager.plan({ workflows: ["image-t2i-lite"] });
        assert.deepEqual(plan.requiredIds, []);
        assert.deepEqual(plan.groups.required, []);
        assert.equal(plan.entries.every((entry) => entry.selected === false), true);
        assert.equal(plan.totalBytes, 0);
    });
});

// 平台缺口的工作流不应该给出一个「点了注定失败」的安装入口。
test("a platform-gap dependency is reported separately, never as a required entry", async () => {
    const withGap = [
        ...RESOURCES,
        { id: "cuda-only", type: "pip", label: "CUDA only", module: "sageattention", target: "custom_nodes/.pip", wheelMatrix: [{ cuda: "13.0", url: "https://example.test/x-cp310-win_amd64.whl" }] },
    ];
    const packs = [{ ...PACKS[0], workflowDependencies: { "image-t2i": ["base", "cuda-only"] } }];
    await withIndex({ packs, resources: withGap }, async ({ manager }) => {
        const plan = manager.plan({ workflows: ["image-t2i"] });
        assert.deepEqual(plan.requiredIds, ["base"]);
        assert.equal(plan.platformGaps.some((gap) => gap.id === "cuda-only"), true);
    });
});
