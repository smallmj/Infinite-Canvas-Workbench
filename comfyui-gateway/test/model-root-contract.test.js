import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createMockComfyServer } from "../mock/comfyui-mock.mjs";
import { createGatewayApp } from "../src/server.js";

process.env.DISABLE_NODE_BOOTSTRAP = "1";

// #14 的契约 seam：真网关（HTTP）+ 一个会自报 folder paths 的 mock 执行端。
//
// 断言的是用户能看到、也能依赖的那条行为：
//   「清单里写的落点」 == 「这个执行端实际在扫的目录」，
// 并且装完之后该文件真的出现在执行端 loader 列表里（或明确报出不一致，绝不写错地方）。
//
// 修复前这里是坏的：解析按 Desktop 声明指共享库，而执行端只扫安装目录，
// 于是装完谁都不认。所以期望值必须来自**执行端上报的实时目录**，不是复述实现。

const INSTANCE_ID = "inst-contract-1";

function sha256(buffer) {
    return crypto.createHash("sha256").update(buffer).digest("hex");
}

async function makeDesktopFixture(home) {
    const appSupportDir = path.join(home, "Library", "Application Support", "Comfy Desktop");
    const installPath = path.join(home, "ComfyUI-Installs", "ComfyUI");
    const comfyRoot = path.join(installPath, "ComfyUI");
    const sharedModels = path.join(home, "ComfyUI-Shared", "models");
    await fsp.mkdir(path.join(appSupportDir, "instance-model-paths"), { recursive: true });
    for (const dir of ["upscale_models", "vae", "checkpoints"]) {
        await fsp.mkdir(path.join(comfyRoot, "models", dir), { recursive: true });
        await fsp.mkdir(path.join(sharedModels, dir), { recursive: true });
    }
    await fsp.writeFile(path.join(comfyRoot, "main.py"), "# fixture\n", "utf8");
    await fsp.writeFile(
        path.join(appSupportDir, "installations.json"),
        JSON.stringify([{ id: INSTANCE_ID, installPath, status: "installed" }], null, 2),
        "utf8",
    );
    await fsp.writeFile(
        path.join(appSupportDir, "instance-model-paths", `${INSTANCE_ID}.yaml`),
        `comfy.desktop_0:\n  base_path: '${sharedModels}'\n  is_default: true\n  'upscale_models': 'upscale_models/'\n  'checkpoints': 'checkpoints/'\n  'vae': 'vae/'\n`,
        "utf8",
    );
    await fsp.writeFile(
        path.join(appSupportDir, "settings.json"),
        JSON.stringify({ modelsDirs: [sharedModels] }, null, 2),
        "utf8",
    );
    return { appSupportDir, comfyRoot, sharedModels, installPath };
}

async function copyWorkflows(target) {
    await fsp.mkdir(target, { recursive: true });
    for (const file of ["mock-image.json", "mock-image-edit.json", "mock-video.json", "registry.json"]) {
        await fsp.copyFile(path.resolve(import.meta.dirname, "fixtures", file), path.join(target, file));
    }
}

/**
 * 起一套「网关 + mock 执行端 + 权重下载源」。
 *
 * 资源索引用一个临时文件并通过 `resourcesIndexPath` 指过去——那是产品的正规入口
 * （打包后的 .app 会把随包索引搬到别处），不是测试后门。
 */
async function withGateway({ fixture, folderPaths, payload = null, buildResources, run }) {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "root-contract-"));
    const workflows = path.join(tempDir, "workflows");
    await copyWorkflows(workflows);
    const mock = createMockComfyServer({ port: 0, delayMs: 10, quiet: true, folderPaths });
    await mock.start();
    let payloadServer = null;
    let gatewayServer = null;
    try {
        let payloadUrl = "";
        if (payload) {
            payloadServer = http.createServer((_req, res) => {
                res.writeHead(200, { "Content-Length": payload.length });
                res.end(payload);
            });
            await new Promise((resolve) => payloadServer.listen(0, "127.0.0.1", resolve));
            payloadUrl = `http://127.0.0.1:${payloadServer.address().port}/RealESRGAN_x2plus.pth`;
        }
        const resources = buildResources ? buildResources({ payloadUrl }) : [];
        const indexPath = path.join(tempDir, "index.json");
        await fsp.writeFile(indexPath, JSON.stringify({ schema: 1, version: "contract", packs: [], resources }), "utf8");
        const { app, setup } = await createGatewayApp({
            comfyUrl: mock.url,
            workflowDir: workflows,
            dataDir: path.join(tempDir, "data"),
            outputDir: path.join(tempDir, "data", "outputs"),
            publicBaseUrl: "http://127.0.0.1:18199",
            corsOrigins: ["http://localhost:3000"],
            requestTimeoutMs: 15000,
            videoTimeoutMs: 15000,
            pollIntervalMs: 50,
            comfyDir: fixture.comfyRoot,
            // Desktop 配置放在临时目录里：「Desktop 装在非标准位置」的正规入口。
            desktopSupportDir: fixture.appSupportDir,
            resourcesIndexPath: indexPath,
            resourcesIndexUrl: "",
            resourcesIndexUrlBackup: "",
        });
        gatewayServer = app.listen(0, "127.0.0.1");
        await new Promise((resolve) => gatewayServer.once("listening", resolve));
        const baseUrl = `http://127.0.0.1:${gatewayServer.address().port}`;
        await setup.scan();
        return await run({ baseUrl, setup, mock, fixture, payloadUrl });
    } finally {
        if (gatewayServer) await new Promise((resolve) => gatewayServer.close(resolve));
        await mock.stop();
        if (payloadServer) await new Promise((resolve) => payloadServer.close(resolve));
        await fsp.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
}

async function jsonFetch(url, options) {
    const response = await fetch(url, options);
    const data = await response.json().catch(() => ({}));
    return { response, data };
}

async function waitForJob(baseUrl, jobId, timeoutMs = 15000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        const { data } = await jsonFetch(`${baseUrl}/api/resources/jobs/${jobId}`);
        const job = data.job;
        if (job && ["done", "error", "canceled"].includes(job.status)) return job;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("job timeout");
}

test("an executor that contradicts Desktop is reported and never written into", async () => {
    // 这正是 #7 实测的现场：Desktop 声明共享库，执行端只扫安装目录。
    // 修复前网关按声明把落点算到共享库（谁都不认）；修复后必须：
    //   - 该类别不给出落点
    //   - 把「声明」与「实际」两个目录都写进原因
    //   - 安装被拒，两个目录都不出现文件
    const home = await fsp.mkdtemp(path.join(os.tmpdir(), "root-contract-home-"));
    try {
        const fixture = await makeDesktopFixture(home);
        const live = path.join(fixture.comfyRoot, "models", "upscale_models");
        const payload = crypto.randomBytes(2048);
        await withGateway({
            fixture,
            folderPaths: {
                upscale_models: [live],
                vae: [path.join(fixture.comfyRoot, "models", "vae")],
                checkpoints: [path.join(fixture.comfyRoot, "models", "checkpoints")],
            },
            payload,
            buildResources: ({ payloadUrl }) => [
                {
                    id: "esrgan-x2plus",
                    type: "model",
                    label: "RealESRGAN x2plus",
                    target: "upscale_models/RealESRGAN_x2plus.pth",
                    size: payload.length,
                    sha256: sha256(payload),
                    // 源站地址在 fixture 源站里是相对固定路径，交给 helper 拼。
                    sources: [{ url: payloadUrl, label: "fixture" }],
                },
            ],
            async run({ baseUrl, fixture }) {
                const status = await jsonFetch(`${baseUrl}/api/resources/status`);
                assert.equal(status.response.status, 200);
                const plan = status.data.rootPlans?.upscale_models;
                assert.ok(plan, "status must expose the per-category root plan");
                assert.equal(plan.consistent, false, JSON.stringify(plan));
                assert.equal(plan.source, "desktop-mismatch");
                assert.deepEqual(plan.roots, [], "an inconsistent root must not yield an install target");
                assert.ok(plan.reason.includes(path.join(fixture.sharedModels, "upscale_models")), plan.reason);
                assert.ok(plan.reason.includes(live), plan.reason);

                // 安装必须在写入前就拒绝，并把原因原样交给用户。
                const installed = await jsonFetch(`${baseUrl}/api/resources/install`, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ ids: ["esrgan-x2plus"] }),
                });
                assert.equal(installed.response.status, 400, JSON.stringify(installed.data));
                assert.match(installed.data.error.message, /模型根不一致/);
                assert.equal(
                    fs.existsSync(path.join(fixture.sharedModels, "upscale_models", "RealESRGAN_x2plus.pth")),
                    false,
                    "nothing may be written into the declared-but-unscanned tree",
                );
                assert.equal(
                    fs.existsSync(path.join(live, "RealESRGAN_x2plus.pth")),
                    false,
                    "nothing may be written into the live tree either — the request was refused",
                );
            },
        });
    } finally {
        await fsp.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

test("when the executor agrees with Desktop, the install lands in the scanned directory", async () => {
    // spawn 带上该实例原本的 --extra-model-paths-config 之后就是这一形态：
    // 执行端报共享库，解析也指共享库，两者字面相同。
    const home = await fsp.mkdtemp(path.join(os.tmpdir(), "root-contract-home-"));
    try {
        const fixture = await makeDesktopFixture(home);
        const payload = crypto.randomBytes(4096);
        const liveUpscale = path.join(fixture.sharedModels, "upscale_models");
        // 真机形态（实测）：带 --extra-model-paths-config 的实例会把共享库排在前面，
        // 安装目录的 models 仍然在列表里（ComfyUI 是「追加」而不是「替换」）。
        const installUpscale = path.join(fixture.comfyRoot, "models", "upscale_models");
        await withGateway({
            fixture,
            folderPaths: {
                upscale_models: [liveUpscale, installUpscale],
                vae: [path.join(fixture.sharedModels, "vae"), path.join(fixture.comfyRoot, "models", "vae")],
                checkpoints: [path.join(fixture.sharedModels, "checkpoints"), path.join(fixture.comfyRoot, "models", "checkpoints")],
            },
            payload,
            buildResources: ({ payloadUrl }) => [
                {
                    id: "esrgan-x2plus",
                    type: "model",
                    label: "RealESRGAN x2plus",
                    target: "upscale_models/RealESRGAN_x2plus.pth",
                    size: payload.length,
                    sha256: sha256(payload),
                    // 源站地址在 fixture 源站里是相对固定路径，交给 helper 拼。
                    sources: [{ url: payloadUrl, label: "fixture" }],
                },
            ],
            async run({ baseUrl, fixture }) {
                const status = await jsonFetch(`${baseUrl}/api/resources/status`);
                const plan = status.data.rootPlans?.upscale_models;
                assert.equal(plan.consistent, true, JSON.stringify(plan));
                // plan.roots 是「声明里那些、执行端确实在扫的」——落点候选，不是全量扫描表。
                assert.deepEqual(plan.roots, [liveUpscale]);
                // 执行端真正在扫的完整列表（含安装目录 models，ComfyUI 是追加而非替换）。
                assert.deepEqual(status.data.modelRoots.upscale_models, [liveUpscale, installUpscale]);

                const planned = await jsonFetch(`${baseUrl}/api/resources/plan`, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ ids: ["esrgan-x2plus"] }),
                });
                assert.equal(planned.response.status, 200, JSON.stringify(planned.data));
                const entry = planned.data.plan.entries.find((item) => item.id === "esrgan-x2plus");
                assert.ok(entry, JSON.stringify(planned.data.plan));
                const expected = path.join(liveUpscale, "RealESRGAN_x2plus.pth");
                assert.equal(entry.target, expected);

                const installed = await jsonFetch(`${baseUrl}/api/resources/install`, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ ids: ["esrgan-x2plus"] }),
                });
                assert.equal(installed.response.status, 200, JSON.stringify(installed.data));
                const job = await waitForJob(baseUrl, installed.data.job.id);
                assert.equal(job.status, "done", JSON.stringify(job));

                // 真的落在执行端在扫的那个目录里，字节一致，且没有落到安装目录。
                const bytes = await fsp.readFile(expected);
                assert.equal(sha256(bytes), sha256(payload));
                // 只写一份：落到共享库那条，安装目录的 models 里不该多出副本。
                assert.equal(
                    fs.existsSync(path.join(installUpscale, "RealESRGAN_x2plus.pth")),
                    false,
                    "the install must not scatter a second copy into another scanned tree",
                );
            },
        });
    } finally {
        await fsp.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});
