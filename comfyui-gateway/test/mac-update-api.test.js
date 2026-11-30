import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

import { createMockComfyServer } from "../mock/comfyui-mock.mjs";
import { createGatewayApp } from "../src/server.js";

process.env.DISABLE_NODE_BOOTSTRAP = "1";

// 路径一律从本文件推，不从 process.cwd() 推：从 comfyui-gateway/ 跑和从仓库根跑
// 必须得到同一组 fixture 与同一个「源码树」，否则换个人在别的目录跑就红一片。
const root = path.resolve(import.meta.dirname, ".."); // comfyui-gateway/
const repoRoot = path.resolve(root, ".."); // 仓库根 = 网关的 appRoot

// 主 seam：网关的 HTTP 契约。这里断言的是「mac 的 .app 里点更新会发生什么」——
// 不是内部函数怎么调，而是网关对外说了什么、以及 bundle 里最后留下了什么。

/** 一个能当 appRoot 用的 .app payload。 */
function makeBundle(base, { version = "v0.25.3" } = {}) {
    const app = path.join(base, "Infinite Canvas Workbench.app");
    const payload = path.join(app, "Contents", "Resources", "app");
    fs.mkdirSync(path.join(payload, "comfyui-gateway", "src"), { recursive: true });
    fs.mkdirSync(path.join(payload, "launcher"), { recursive: true });
    fs.writeFileSync(path.join(payload, "VERSION"), `${version}\n`);
    fs.writeFileSync(path.join(payload, "comfyui-gateway", "src", "server.js"), "// old\n");
    fs.writeFileSync(path.join(payload, "launcher", "config.json"), '{"keep":true}');
    fs.writeFileSync(path.join(app, "Contents", "Info.plist"), [
        '<plist version="1.0">',
        "<dict>",
        "<key>CFBundleExecutable</key><string>launch</string>",
        `<key>CFBundleShortVersionString</key><string>${version.replace(/^v/, "")}</string>`,
        "</dict>",
        "</plist>",
    ].join("\n"));
    fs.mkdirSync(path.join(app, "Contents", "MacOS"), { recursive: true });
    fs.writeFileSync(path.join(app, "Contents", "MacOS", "launch"), "#!/bin/bash\n");
    return { app, payload };
}

function makePatch(base, entries) {
    const root = path.join(base, `p-${crypto.randomUUID()}`);
    const archive = path.join(base, `p-${crypto.randomUUID()}.zip`);
    for (const [rel, content] of Object.entries(entries)) {
        const file = path.join(root, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
    }
    execFileSync("tar", ["-a", "-c", "-f", path.basename(archive), "-C", root, "."], { cwd: base, stdio: "ignore" });
    const bytes = fs.readFileSync(archive);
    return { bytes, sha256: crypto.createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
}

/** 假启动器：只记下网关要求它做什么（quit-for-update 是唯一该出现的那条）。 */
function fakeLauncher() {
    const calls = [];
    const server = http.createServer((req, res) => {
        const pathname = new URL(req.url, "http://127.0.0.1").pathname;
        res.setHeader("content-type", "application/json");
        calls.push(pathname === "/comfy-ownership" ? "comfy-ownership" : pathname.replace(/^\//, ""));
        res.end(JSON.stringify({ ok: true, ownedProcess: false, pid: null }));
    });
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            resolve({
                calls,
                url: `http://127.0.0.1:${server.address().port}`,
                close: () => new Promise((done) => server.close(done)),
            });
        });
    });
}

function serveFiles(files) {
    const server = http.createServer((req, res) => {
        const body = files[req.url];
        if (!body) {
            res.statusCode = 404;
            res.end("nope");
            return;
        }
        res.end(body);
    });
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }));
    });
}

async function withAppBundle({ version = "v0.25.3", manifestVersion = "v0.26.0", patchSha = "" } = {}, run) {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "icw-mac-api-"));
    const workflows = path.join(tempDir, "workflows");
    await fsp.mkdir(workflows, { recursive: true });
    for (const file of ["mock-image.json", "mock-image-edit.json", "mock-video.json", "registry.json"]) {
        await fsp.copyFile(path.join(root, "test", "fixtures", file), path.join(workflows, file));
    }
    const bundle = makeBundle(tempDir, { version });
    const patch = makePatch(tempDir, { VERSION: `${manifestVersion}\n`, "comfyui-gateway/src/server.js": "// new\n" });
    const manifest = {
        version: manifestVersion,
        notes: "mac 更新",
        patch: { url: "/patch.zip", sha256: patchSha || patch.sha256, size: patch.size },
        dmg: { url: "https://example.test/app.dmg", sha256: "a".repeat(64), size: 123 },
    };
    const files = {
        "/update-mac.json": Buffer.from(JSON.stringify(manifest)),
        "/patch.zip": patch.bytes,
    };
    const mock = createMockComfyServer({ port: 0, delayMs: 10, quiet: true });
    await mock.start();
    const launcher = await fakeLauncher();
    const { server: fileServer, base } = await serveFiles(files);
    let server;
    const spawned = [];
    try {
        const created = await createGatewayApp({
            appRoot: bundle.payload,
            platform: "darwin",
            comfyUrl: mock.url,
            comfyDir: tempDir,
            workflowDir: workflows,
            dataDir: path.join(tempDir, "state", "gateway"),
            outputDir: path.join(tempDir, "state", "gateway", "outputs"),
            publicBaseUrl: "http://127.0.0.1:18199",
            corsOrigins: ["http://localhost:3000"],
            requestTimeoutMs: 15000,
            videoTimeoutMs: 15000,
            pollIntervalMs: 50,
            scanOnStart: false,
            watchWorkflows: false,
            macUpdateCacheRoot: path.join(tempDir, "cache"),
            launcherControlUrl: launcher.url,
            updateManifestUrl: `${base}/update-mac.json`,
            updateApplyTimeoutMs: 20000,
            // 真 helper 会覆盖 payload 并重新拉起；接口用例只验证「有没有交接出去」。
            macUpdateSpawn: (command, args, options) => {
                spawned.push({ command, args, options });
                return { pid: 777, unref() {} };
            },
        });
        server = created.app.listen(0, "127.0.0.1");
        await new Promise((resolve) => server.once("listening", resolve));
        return await run({
            ...created,
            baseUrl: `http://127.0.0.1:${server.address().port}`,
            bundle,
            spawned,
            tempDir,
            manifest,
            launcherCalls: launcher.calls,
        });
    } finally {
        if (server) await new Promise((resolve) => server.close(resolve));
        await new Promise((resolve) => fileServer.close(resolve));
        await launcher.close();
        await mock.stop();
        await fsp.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
}

async function getJson(url, options) {
    const response = await fetch(url, options);
    return { status: response.status, body: await response.json().catch(() => ({})) };
}

test("an .app install checks the mac manifest and reports it can update in place", async () => {
    await withAppBundle({}, async ({ baseUrl, bundle }) => {
        const check = await getJson(`${baseUrl}/api/update/check?fetch=1`);
        assert.equal(check.status, 200);
        assert.equal(check.body.currentVersion, "v0.25.3");
        assert.equal(check.body.latestVersion, "v0.26.0");
        assert.equal(check.body.updateAvailable, true);
        assert.equal(check.body.canApply, true, JSON.stringify(check.body));
        // 界面要能说清「这是原地更新，不用重下整包」。
        assert.equal(check.body.installMode, "app-bundle");
        assert.equal(path.resolve(check.body.manifestPath), path.resolve(path.join(bundle.payload, "update-mac.json")));
    });
});

test("applying an update stages it and asks the launcher to quit, not the patch to self-overwrite", async () => {
    await withAppBundle({}, async ({ baseUrl, bundle, spawned, tempDir }) => {
        const applied = await getJson(`${baseUrl}/api/update/apply`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({}),
        });
        assert.equal(applied.status, 200, JSON.stringify(applied.body));
        assert.equal(applied.body.ok, true);
        assert.equal(applied.body.staged, true);
        assert.equal(applied.body.restartRequired, true);
        assert.equal(applied.body.installMode, "app-bundle");
        // 这个进程还活着时，bundle 一个字节都不能变。
        assert.equal(fs.readFileSync(path.join(bundle.payload, "VERSION"), "utf8").trim(), "v0.25.3");
        assert.match(fs.readFileSync(path.join(bundle.payload, "launcher/config.json"), "utf8"), /keep/);
        // helper 必须是 detached 的。
        assert.equal(spawned.length, 1);
        assert.equal(spawned[0].options.detached, true);
        assert.ok(fs.existsSync(path.join(tempDir, "cache", "v0.26.0", "job.json")));
        // 消息不能提 start-local.bat（那是 Windows 的指引）。
        assert.equal(/start-local\.bat/.test(applied.body.message), false, applied.body.message);
        assert.match(applied.body.message, /重新|自动/);
    });
});

test("a bad sha on the mac manifest is refused with a code the UI can branch on", async () => {
    await withAppBundle({ patchSha: "0".repeat(64) }, async ({ baseUrl, bundle, spawned }) => {
        const applied = await getJson(`${baseUrl}/api/update/apply`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({}),
        });
        // 校验失败是 409 + 一个能分支的错误码，不是 500 也不是「成功」。
        assert.equal(applied.status, 409, JSON.stringify(applied.body));
        assert.equal(applied.body.error?.code, "patch_hash_mismatch", JSON.stringify(applied.body));
        // 没交接给 helper，bundle 也没动 —— 用户还停在旧版。
        assert.equal(spawned.length, 0);
        assert.equal(fs.readFileSync(path.join(bundle.payload, "VERSION"), "utf8").trim(), "v0.25.3");
    });
});

test("a source checkout still uses the Windows manifest and the old apply path", async () => {
    // appRoot 在这里**不能**换成临时目录：这条用例的意图就是「网关跑在源码树里」。
    // 网关对 appRoot 的默认值就是 path.resolve(rootDir, "..")（见 src/config.js），
    // 即 comfyui-gateway/ 的上一级 = 仓库根；`.git` / `VERSION` / `update.json` 都在那儿。
    // 换成 mkdtemp 会造出一个既没有 .git 也没有 update.json 的空树，installType 从 git
    // 掉到 archive，这条用例就不再测它名字里说的那条路径了。所以取模块相对的仓库根。
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "icw-mac-api-dev-"));
    const workflows = path.join(tempDir, "workflows");
    await fsp.mkdir(workflows, { recursive: true });
    for (const file of ["mock-image.json", "mock-image-edit.json", "mock-video.json", "registry.json"]) {
        await fsp.copyFile(path.join(root, "test", "fixtures", file), path.join(workflows, file));
    }
    const mock = createMockComfyServer({ port: 0, delayMs: 10, quiet: true });
    await mock.start();
    let server;
    try {
        const created = await createGatewayApp({
            appRoot: repoRoot,
            platform: "darwin",
            comfyUrl: mock.url,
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
        });
        server = created.app.listen(0, "127.0.0.1");
        await new Promise((resolve) => server.once("listening", resolve));
        const check = await getJson(`http://127.0.0.1:${server.address().port}/api/update/check`);
        assert.equal(check.body.installMode, "source");
        // 断言 installType：源码树是 git 安装，这条用例才真的走在「老 apply 路径」上。
        // （原来用 process.cwd() 时，从 comfyui-gateway/ 跑会落到 archive —— 用例名不副实。）
        assert.equal(check.body.installType, "git");
        // 源码树读 Windows 清单：路径就在仓库根，而不是 .app payload 里的 update-mac.json。
        assert.equal(path.basename(check.body.manifestPath), "update.json");
        assert.equal(path.resolve(check.body.manifestPath), path.resolve(path.join(repoRoot, "update.json")));
    } finally {
        if (server) await new Promise((resolve) => server.close(resolve));
        await mock.stop();
        await fsp.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

// 「更新完自动重新拉起」这件事有两个参与者：helper（已 detached，负责覆盖 + open -a）
// 与启动器（持有网关子进程，必须整个退出，让 .app 里的文件真正松开）。
// 这里测的是网关这一侧：暂存完之后要**请求启动器退出**，而不是自己原地重启网关。
test("the gateway asks the launcher to quit after staging, so the bundle can be replaced", async () => {
    await withAppBundle({}, async ({ baseUrl, launcherCalls }) => {
        const applied = await getJson(`${baseUrl}/api/update/apply`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({}),
        });
        assert.equal(applied.status, 200, JSON.stringify(applied.body));
        // 交给启动器的必须是「整个退出」，不是 restart-gateway（那会留着旧进程继续读包）。
        assert.deepEqual(
            launcherCalls.filter((call) => call !== "comfy-ownership" && call !== "health"),
            ["quit-for-update"],
        );
        assert.equal(applied.body.restarting, false, "不能复用「刷新网关」那条路径");
    });
});
