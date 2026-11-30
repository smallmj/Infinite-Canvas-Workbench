import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { createMockComfyServer } from "../mock/comfyui-mock.mjs";
import { createGatewayApp } from "../src/server.js";

// 工单 #8 的验收是在 **HTTP 层**做的：界面拿到的就是这里返回的形状。
// 所以一旦 `workflows` / `optionalIds` 只接在 manager 上、没接进路由，
// 界面上「一键装齐」就会变成一个 400，而单元测试全绿也发现不了。

process.env.DISABLE_NODE_BOOTSTRAP = "1";

const root = path.resolve(import.meta.dirname, "..");
let tempDir;
let mock;
let gatewayServer;
let baseUrl;

async function copyWorkflows(target) {
    await fsp.mkdir(target, { recursive: true });
    for (const file of ["mock-image.json", "mock-image-edit.json", "mock-video.json", "registry.json"]) {
        await fsp.copyFile(path.join(root, "test", "fixtures", file), path.join(target, file));
    }
}

async function jsonFetch(url, options) {
    const response = await fetch(url, options);
    const data = await response.json();
    return { response, data };
}

before(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "resource-workflow-http-"));
    const workflows = path.join(tempDir, "workflows");
    await copyWorkflows(workflows);
    const resourcesDir = path.join(tempDir, "resources");
    await fsp.mkdir(resourcesDir, { recursive: true });
    const comfy = path.join(tempDir, "ComfyUI");
    await fsp.mkdir(path.join(comfy, "models", "vae"), { recursive: true });
    await fsp.mkdir(path.join(comfy, "models", "loras"), { recursive: true });
    await fsp.mkdir(path.join(comfy, "models", "diffusion_models"), { recursive: true });
    const index = {
        schema: 1,
        version: "http-workflows",
        resources: [
            { id: "base", type: "model", label: "Base", target: "diffusion_models/base.safetensors", size: 1000, sources: [{ url: "http://127.0.0.1:1/a" }] },
            { id: "vae", type: "model", label: "VAE", target: "vae/vae.safetensors", size: 2000, sources: [{ url: "http://127.0.0.1:1/b" }] },
            { id: "lora-extra", type: "model", label: "Extra", target: "loras/extra.safetensors", size: 4000, sources: [{ url: "http://127.0.0.1:1/c" }] },
        ],
        packs: [
            {
                id: "demo",
                label: "Demo",
                workflows: ["mock-image"],
                resources: ["base", "vae"],
                optionalResources: ["lora-extra"],
                workflowDependencies: { "mock-image": ["base", "vae"] },
            },
        ],
    };
    await fsp.writeFile(path.join(resourcesDir, "index.json"), JSON.stringify(index), "utf8");

    mock = createMockComfyServer({ port: 0, delayMs: 10, quiet: true });
    await mock.start();
    const { app } = await createGatewayApp({
        comfyUrl: mock.url,
        comfyDir: comfy,
        workflowDir: workflows,
        dataDir: path.join(tempDir, "data"),
        outputDir: path.join(tempDir, "data", "outputs"),
        resourcesIndexPath: path.join(resourcesDir, "index.json"),
        resourcesIndexUrl: "",
        resourcesFetchTimeoutMs: 500,
        publicBaseUrl: "http://127.0.0.1:18199",
        corsOrigins: ["http://localhost:3000"],
        requestTimeoutMs: 15000,
        videoTimeoutMs: 15000,
        pollIntervalMs: 50,
    });
    gatewayServer = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => gatewayServer.once("listening", resolve));
    baseUrl = `http://127.0.0.1:${gatewayServer.address().port}`;
});

after(async () => {
    await new Promise((resolve) => gatewayServer?.close(resolve));
    await mock?.stop();
    if (tempDir) await fsp.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("POST /api/resources/plan accepts a workflow id and returns required/optional groups", async () => {
    const { response, data } = await jsonFetch(`${baseUrl}/api/resources/plan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workflows: ["mock-image"] }),
    });
    assert.equal(response.status, 200, JSON.stringify(data));
    assert.equal(data.ok, true);
    const plan = data.plan;
    assert.deepEqual([...plan.requiredIds].sort(), ["base", "vae"]);
    assert.deepEqual(plan.optionalIds, ["lora-extra"]);
    assert.equal(plan.groups.required.length, 2);
    assert.equal(plan.groups.optional.length, 1);
    assert.equal(plan.groups.optional[0].selected, false);
    // 装之前的三个数字也要在这一层可见。
    assert.equal(typeof plan.disk.requiredBytes, "number");
    assert.equal(typeof plan.disk.freeBytes, "number");
    assert.equal(plan.disk.shortfallBytes, 0);
});

test("POST /api/resources/install accepts a workflow id plus chosen optional resources", async () => {
    const { response, data } = await jsonFetch(`${baseUrl}/api/resources/install`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workflows: ["mock-image"], optionalIds: ["lora-extra"] }),
    });
    assert.equal(response.status, 200, JSON.stringify(data));
    assert.equal(data.ok, true);
    // 硬依赖 + 勾选的可选，全都在这一次任务里。
    assert.deepEqual(data.job.items.map((item) => item.id).sort(), ["base", "lora-extra", "vae"]);
    await jsonFetch(`${baseUrl}/api/resources/jobs/${data.job.id}/cancel`, { method: "POST" });
});

test("a workflow that does not exist is a 400 with a readable reason, not a 500", async () => {
    const { response, data } = await jsonFetch(`${baseUrl}/api/resources/plan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workflows: ["no-such-workflow"] }),
    });
    assert.equal(response.status, 400);
    assert.match(data.error.message, /工作流/);
});

test("an empty selection is still rejected", async () => {
    const { response, data } = await jsonFetch(`${baseUrl}/api/resources/plan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
    });
    assert.equal(response.status, 400);
    assert.match(data.error.message, /资源|功能包|工作流/);
});
