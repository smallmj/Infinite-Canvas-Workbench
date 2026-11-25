import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createMockComfyServer } from "../mock/comfyui-mock.mjs";
import { createGatewayApp, stopGateway } from "../src/server.js";

process.env.DISABLE_NODE_BOOTSTRAP = "1";

const root = path.resolve(import.meta.dirname, "..");

async function copyWorkflows(target) {
    await fsp.mkdir(target, { recursive: true });
    for (const file of ["mock-image.json", "mock-image-edit.json", "mock-video.json", "registry.json"]) {
        await fsp.copyFile(path.join(root, "test", "fixtures", file), path.join(target, file));
    }
}

// 假启动器：只回答所有权，并记录有没有被要求「清理重启」。
// 这条测试的核心就是断言后者——adopt 场景下**不许**走启动器的杀进程重启。
function startFakeLauncher({ ownedProcess = false, restartCalls = null } = {}) {
    const server = http.createServer((req, res) => {
        const pathname = new URL(req.url, "http://127.0.0.1").pathname;
        res.setHeader("content-type", "application/json");
        if (pathname === "/comfy-ownership") {
            res.end(JSON.stringify({ ok: true, ownedProcess, pid: ownedProcess ? 4242 : null }));
            return;
        }
        if (pathname === "/restart-comfy") {
            restartCalls?.push("restart-comfy");
            res.end(JSON.stringify({ ok: true, killed: true }));
            return;
        }
        if (pathname === "/health") {
            res.end(JSON.stringify({ ok: true }));
            return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: "not found" }));
    });
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((done) => server.close(done)) });
        });
    });
}

// 一个会拒绝 Manager reboot 的「用户自己的」执行端（模拟安全级别不足）。
function startAdoptComfy({ rebootStatus = 403 } = {}) {
    const calls = [];
    const server = http.createServer((req, res) => {
        const pathname = new URL(req.url, "http://127.0.0.1").pathname;
        calls.push(pathname);
        res.setHeader("content-type", "application/json");
        if (pathname === "/system_stats") {
            res.end(JSON.stringify({ system: { os: "posix", comfyui_version: "0.46.2" }, devices: [] }));
            return;
        }
        if (pathname === "/object_info") {
            res.end(JSON.stringify({}));
            return;
        }
        if (pathname === "/v2/manager/reboot") {
            res.statusCode = rebootStatus;
            res.end(rebootStatus === 200 ? "Restarting..." : "Security level mismatch");
            return;
        }
        if (pathname === "/internal/folder_paths") {
            res.end(JSON.stringify({}));
            return;
        }
        res.end(JSON.stringify({}));
    });
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            resolve({ url: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((done) => server.close(done)) });
        });
    });
}

async function withGateway({ connection = {}, launcher = null, comfyUrl = null }, run) {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "restart-chain-gw-"));
    const workflows = path.join(tempDir, "workflows");
    await copyWorkflows(workflows);
    const mock = comfyUrl ? null : createMockComfyServer({ port: 0, delayMs: 20, quiet: true });
    if (mock) await mock.start();
    const fakeLauncher = launcher === null ? null : await startFakeLauncher(launcher);
    let server;
    try {
        const created = await createGatewayApp({
            comfyUrl: comfyUrl || mock.url,
            comfyDir: tempDir,
            workflowDir: workflows,
            dataDir: path.join(tempDir, "data"),
            outputDir: path.join(tempDir, "data", "outputs"),
            publicBaseUrl: "http://127.0.0.1:18199",
            corsOrigins: ["http://localhost:3000"],
            requestTimeoutMs: 15000,
            videoTimeoutMs: 15000,
            pollIntervalMs: 50,
            scanOnStart: false,
            watchWorkflows: false,
            launcherControlUrl: fakeLauncher?.url || "",
            ...connection,
        });
        server = created.app.listen(0, "127.0.0.1");
        await new Promise((resolve) => server.once("listening", resolve));
        return await run({ ...created, baseUrl: `http://127.0.0.1:${server.address().port}` });
    } finally {
        if (server) await new Promise((resolve) => server.close(resolve));
        await fakeLauncher?.close();
        await mock?.stop();
        await fsp.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
}

async function jsonFetch(url, options) {
    const response = await fetch(url, options);
    const data = await response.json().catch(() => ({}));
    return { response, data };
}

test("adopt mode asks the executor's own manager, never the launcher's kill-and-restart", async () => {
    const restartCalls = [];
    const adopt = await startAdoptComfy({ rebootStatus: 200 });
    try {
        await withGateway(
            {
                comfyUrl: adopt.url,
                launcher: { ownedProcess: false, restartCalls },
                connection: { comfyConnectionMode: "adopt" },
            },
            async ({ baseUrl }) => {
                const { response, data } = await jsonFetch(`${baseUrl}/api/system/restart-comfy`, { method: "POST" });
                assert.equal(response.status, 200, JSON.stringify(data));
                assert.equal(data.action, "manager-reboot");
                assert.ok(adopt.calls.includes("/v2/manager/reboot"), `expected a manager reboot: ${JSON.stringify(adopt.calls)}`);
                // 关键断言：没有走启动器的杀进程路径。
                assert.deepEqual(restartCalls, [], "adopt must not ask the launcher to kill the user's process");
                assert.equal(data.killsUserProcess, false);
            },
        );
    } finally {
        await adopt.close();
    }
});

test("a rejected manager reboot returns a readable hint plus an offer to adopt, with no kill", async () => {
    const restartCalls = [];
    const adopt = await startAdoptComfy({ rebootStatus: 403 });
    try {
        await withGateway(
            {
                comfyUrl: adopt.url,
                launcher: { ownedProcess: false, restartCalls },
                connection: { comfyConnectionMode: "adopt" },
            },
            async ({ baseUrl }) => {
                const { response, data } = await jsonFetch(`${baseUrl}/api/system/restart-comfy`, { method: "POST" });
                // 不接受「静默成功」：这是一次需要用户决定的重启。
                assert.equal(response.status, 202, JSON.stringify(data));
                assert.equal(data.ok, false);
                assert.equal(data.action, "offer-adoption");
                assert.equal(data.offerAdoption, true);
                assert.equal(data.requiresUserAction, true);
                assert.equal(data.killsUserProcess, false);
                assert.match(data.message, /接管|托管/);
                assert.match(String(data.reason), /403/);
                assert.deepEqual(restartCalls, [], "must not fall back to killing the user's process");
            },
        );
    } finally {
        await adopt.close();
    }
});

test("spawn mode still uses the launcher, which owns the process", async () => {
    const restartCalls = [];
    await withGateway(
        { launcher: { ownedProcess: true, restartCalls }, connection: { comfyConnectionMode: "spawn" } },
        async ({ baseUrl }) => {
            const { response, data } = await jsonFetch(`${baseUrl}/api/system/restart-comfy`, { method: "POST" });
            assert.equal(response.status, 200, JSON.stringify(data));
            assert.deepEqual(restartCalls, ["restart-comfy"], "spawn must restart the child it owns");
        },
    );
});

test("remote mode refuses to restart at all", async () => {
    await withGateway({ connection: { comfyConnectionMode: "remote" } }, async ({ baseUrl }) => {
        const { response, data } = await jsonFetch(`${baseUrl}/api/system/restart-comfy`, { method: "POST" });
        assert.equal(response.status, 403, JSON.stringify(data));
        assert.match(JSON.stringify(data), /远端/);
    });
});

test("takeover requires an explicit confirmation before touching the user's process", async () => {
    const restartCalls = [];
    await withGateway({ launcher: { ownedProcess: false, restartCalls }, connection: { comfyConnectionMode: "adopt" } }, async ({ baseUrl }) => {
        // 没有 confirm：直接拒，且不去碰启动器的接管口。
        const { response, data } = await jsonFetch(`${baseUrl}/api/system/takeover-comfy`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({}),
        });
        assert.equal(response.status, 400, JSON.stringify(data));
        assert.match(JSON.stringify(data), /确认/);
    });
});

test("takeover is refused in remote mode like every other control write", async () => {
    await withGateway({ connection: { comfyConnectionMode: "remote" } }, async ({ baseUrl }) => {
        const { response, data } = await jsonFetch(`${baseUrl}/api/system/takeover-comfy`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ confirm: true }),
        });
        assert.ok([403, 409].includes(response.status), JSON.stringify(data));
        assert.match(JSON.stringify(data), /远端/);
    });
});
