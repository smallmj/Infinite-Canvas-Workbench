import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

import {
    applyMacAppUpdate,
    macLayout,
    macUpdateCacheRoot,
    readBundleVersion,
    runUpdateHelper,
} from "../src/update-mac.js";

/* ------------------------------------------------------------------ 夹具 */

/**
 * 一个够真的 `.app`：Contents/MacOS/launch + Contents/Resources/app/<payload>。
 * payload 根就是网关的 appRoot —— 这正是「最容易错」的那条推导。
 */
function makeBundle(base, { name = "Infinite Canvas Workbench", version = "v0.25.3", plistVersion = version } = {}) {
    const app = path.join(base, `${name}.app`);
    const payload = path.join(app, "Contents", "Resources", "app");
    const write = (root, rel, content) => {
        const file = path.join(root, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
    };
    write(app, "Contents/Info.plist", [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<plist version="1.0">',
        "<dict>",
        "  <key>CFBundleExecutable</key>",
        "  <string>launch</string>",
        "  <key>CFBundleShortVersionString</key>",
        `  <string>${String(plistVersion).replace(/^v/, "")}</string>`,
        "  <key>CFBundleVersion</key>",
        `  <string>${String(plistVersion).replace(/^v/, "")}</string>`,
        "</dict>",
        "</plist>",
        "",
    ].join("\n"));
    write(app, "Contents/MacOS/launch", "#!/bin/bash\necho launch\n");
    fs.chmodSync(path.join(app, "Contents", "MacOS", "launch"), 0o755);
    write(payload, "VERSION", `${version}\n`);
    write(payload, "comfyui-gateway/src/server.js", "export const version = 'old';\n");
    write(payload, "comfyui-gateway/src/patch-archive.js", "// old archive\n");
    // 这几样是「绝不能被更新碰到」的东西。
    write(payload, "launcher/config.json", '{"comfyUrl":"http://127.0.0.1:18188"}');
    write(payload, "comfyui-gateway/data/sessions.json", '{"sessions":["keep-me"]}');
    write(payload, "update-mac.json", '{"version":"v0.25.3"}');
    return { app, payload };
}

/** 用系统 tar 打一个和发布流程同构的 zip（bsdtar 按扩展名选格式）。 */
function makePatchZip(base, entries) {
    const root = path.join(base, `payload-${crypto.randomUUID()}`);
    const archive = path.join(base, `patch-${crypto.randomUUID()}.zip`);
    for (const [rel, content] of Object.entries(entries)) {
        const file = path.join(root, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
    }
    execFileSync("tar", ["-a", "-c", "-f", path.basename(archive), "-C", root, "."], { cwd: base, stdio: "ignore" });
    const bytes = fs.readFileSync(archive);
    return { archive, bytes, sha256: crypto.createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
}

function servePatch(patch) {
    const server = http.createServer((req, res) => {
        if (req.url === "/patch.zip") {
            res.end(patch.bytes);
            return;
        }
        res.statusCode = 404;
        res.end("not found");
    });
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/patch.zip` }));
    });
}

function macConfig({ appRoot, cacheRoot }) {
    return {
        appRoot,
        macUpdateCacheRoot: cacheRoot,
        updateApplyTimeoutMs: 30000,
        version: "",
    };
}

const noSleep = async () => {};

/* --------------------------------------------------------- appRoot 的推导 */

// 这一条是整个工单里最容易错的地方：网关的 appRoot 是 path.resolve(rootDir, "..")，
// rootDir 是 comfyui-gateway/。在 .app 里 payload 根恰好就是 Contents/Resources/app，
// 所以 appRoot 必须落在 payload 根上，而 .app 本身还要再往上一层以上。
// 如果推导错了，更新会把文件写到别的目录，或者根本找不到 bundle 去重新拉起。
test("macLayout puts appRoot on the payload root and finds the bundle above it", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "icw-mac-layout-"));
    try {
        const { app, payload } = makeBundle(base);
        const layout = macLayout({ appRoot: payload });
        assert.equal(layout.inBundle, true);
        assert.equal(path.resolve(layout.payloadRoot), path.resolve(payload), "payload 根必须就是传入的 appRoot");
        assert.equal(path.resolve(layout.bundlePath), path.resolve(app), "bundle 必须从 payload 根推出 .app");
        assert.equal(path.resolve(layout.infoPlistPath), path.resolve(path.join(app, "Contents", "Info.plist")));
        // 重新拉起的入口就是 bundle 里的启动脚本。
        assert.equal(path.resolve(layout.executablePath), path.resolve(path.join(app, "Contents", "MacOS", "launch")));
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test("macLayout says false for a plain source checkout (dev / git install)", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "icw-mac-layout-dev-"));
    try {
        const root = path.join(base, "repo");
        fs.mkdirSync(path.join(root, "comfyui-gateway", "src"), { recursive: true });
        fs.writeFileSync(path.join(root, "VERSION"), "v9\n");
        const layout = macLayout({ appRoot: root });
        assert.equal(layout.inBundle, false);
        assert.equal(layout.payloadRoot, "");
        assert.equal(layout.bundlePath, "");
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test("readBundleVersion reads the short version Finder shows", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "icw-mac-plist-"));
    try {
        const { app } = makeBundle(base, { version: "v0.26.0" });
        assert.equal(readBundleVersion(path.join(app, "Contents", "Info.plist")), "0.26.0");
        assert.equal(readBundleVersion(path.join(base, "nope.plist")), "");
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test("staging lives outside the data directory so an update never dirties it", () => {
    const root = macUpdateCacheRoot({ home: "/Users/someone", appName: "Infinite Canvas Workbench" });
    assert.equal(root, "/Users/someone/Library/Caches/Infinite Canvas Workbench/update");
    assert.equal(root.includes("Application Support"), false, "暂存与备份不能落在数据目录里");
});

/* ------------------------------------------------------------- 暂存 + 交接 */

test("applyMacAppUpdate stages the patch and hands off to a detached helper", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "icw-mac-stage-"));
    const cacheRoot = path.join(base, "cache");
    try {
        const { app, payload } = makeBundle(base);
        const patch = makePatchZip(base, {
            VERSION: "v0.26.0\n",
            "comfyui-gateway/src/server.js": "export const version = 'new';\n",
        });
        const { server, url } = await servePatch(patch);
        const spawned = [];
        try {
            const result = await applyMacAppUpdate(
                macConfig({ appRoot: payload, cacheRoot }),
                { patch: { url, sha256: patch.sha256, size: patch.size }, version: "v0.26.0" },
                {
                    spawnDetached: (command, args, options) => {
                        spawned.push({ command, args, options });
                        return { pid: 4242, unref() {} };
                    },
                },
            );
            // 交接前 bundle 一个字节都不能变：下载失败时用户只会看到一条错误。
            assert.equal(fs.readFileSync(path.join(payload, "VERSION"), "utf8").trim(), "v0.25.3");
            assert.equal(result.staged, true);
            assert.equal(result.version, "v0.26.0");
            // helper 必须能独立于被替换的 payload 运行。
            const helperDir = path.join(cacheRoot, "v0.26.0", "helper");
            assert.ok(fs.existsSync(path.join(helperDir, "update-mac-helper.mjs")), "helper 入口要拷进暂存目录");
            assert.ok(fs.existsSync(path.join(helperDir, "update-mac.js")), "helper 依赖也要一起拷");
            assert.ok(fs.existsSync(path.join(helperDir, "patch-archive.js")));
            const job = JSON.parse(fs.readFileSync(result.jobFile, "utf8"));
            assert.equal(path.resolve(job.payloadRoot), path.resolve(payload));
            assert.equal(path.resolve(job.bundlePath), path.resolve(app));
            assert.equal(job.version, "v0.26.0");
            // 必须是 detached：网关随后会被启动器杀掉，helper 不能跟着走。
            assert.equal(spawned.length, 1);
            assert.equal(spawned[0].options.detached, true);
            assert.ok(spawned[0].args.some((arg) => arg.endsWith("update-mac-helper.mjs")));
            assert.ok(spawned[0].args.includes(result.jobFile));
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test("a patch with the wrong sha never reaches staging or the bundle", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "icw-mac-badsha-"));
    const cacheRoot = path.join(base, "cache");
    try {
        const { payload } = makeBundle(base);
        const patch = makePatchZip(base, { VERSION: "v0.26.0\n" });
        const { server, url } = await servePatch(patch);
        try {
            let spawned = 0;
            await assert.rejects(
                () =>
                    applyMacAppUpdate(
                        macConfig({ appRoot: payload, cacheRoot }),
                        { patch: { url, sha256: "0".repeat(64), size: patch.size }, version: "v0.26.0" },
                        { spawnDetached: () => { spawned += 1; } },
                    ),
                (error) => error.code === "patch_hash_mismatch",
            );
            assert.equal(spawned, 0, "校验失败就不该交接给 helper");
            assert.equal(fs.readFileSync(path.join(payload, "VERSION"), "utf8").trim(), "v0.25.3");
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

/* --------------------------------------------------------------- helper 本体 */

async function stagedJob(base, { version = "v0.26.0", entries } = {}) {
    const { app, payload } = makeBundle(base);
    const patch = makePatchZip(base, entries || {
        VERSION: `${version}\n`,
        "comfyui-gateway/src/server.js": "export const version = 'new';\n",
    });
    const cacheRoot = path.join(base, "cache");
    const { server, url } = await servePatch(patch);
    const staged = await applyMacAppUpdate(
        macConfig({ appRoot: payload, cacheRoot }),
        { patch: { url, sha256: patch.sha256, size: patch.size }, version },
        { spawnDetached: () => ({ pid: 1, unref() {} }) },
    );
    await new Promise((resolve) => server.close(resolve));
    return { app, payload, staged, cacheRoot };
}

test("the helper replaces the payload, bumps the bundle version and relaunches", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "icw-mac-helper-ok-"));
    try {
        const { app, payload, staged } = await stagedJob(base);
        const relaunched = [];
        const result = await runUpdateHelper(staged.jobFile, {
            relaunch: (target) => relaunched.push(target),
            sleep: noSleep,
            waitForRelease: async () => true,
        });
        assert.equal(result.status, "ok");
        // 新版真的落进 .app 了。
        assert.equal(fs.readFileSync(path.join(payload, "VERSION"), "utf8").trim(), "v0.26.0");
        assert.match(fs.readFileSync(path.join(payload, "comfyui-gateway/src/server.js"), "utf8"), /'new'/);
        // Finder 里看到的版本也要跟上，否则「更新了但还是旧版号」。
        assert.equal(readBundleVersion(path.join(app, "Contents", "Info.plist")), "0.26.0");
        // 数据、配置、本地清单原样。
        assert.match(fs.readFileSync(path.join(payload, "launcher/config.json"), "utf8"), /18188/);
        assert.match(fs.readFileSync(path.join(payload, "comfyui-gateway/data/sessions.json"), "utf8"), /keep-me/);
        assert.match(fs.readFileSync(path.join(payload, "update-mac.json"), "utf8"), /v0\.25\.3/);
        // 自动重新拉起，且拉的是这个 bundle。
        assert.deepEqual(relaunched, [app]);
        // 结果留痕，界面能说清「这次更新成没成」。
        const marker = JSON.parse(fs.readFileSync(result.markerFile, "utf8"));
        assert.equal(marker.status, "ok");
        assert.equal(marker.version, "v0.26.0");
        assert.ok(marker.finishedAt);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test("a patch that cannot be applied is rolled back and the old version still starts", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "icw-mac-helper-bad-"));
    try {
        const { app, payload, staged } = await stagedJob(base);
        const relaunched = [];
        const result = await runUpdateHelper(staged.jobFile, {
            relaunch: (target) => relaunched.push(target),
            sleep: noSleep,
            waitForRelease: async () => true,
            // 模拟「写到一半失败」：第二个文件开始写就炸。
            applyPatchFiles: async (options) => {
                const { applyPatchFiles: real } = await import("../src/patch-archive.js");
                let writes = 0;
                return real({
                    ...options,
                    decide: async () => {
                        writes += 1;
                        if (writes > 1) throw new Error("磁盘写满 (ENOSPC)");
                        return "write";
                    },
                });
            },
        });
        assert.equal(result.status, "rolled_back");
        // 旧版回来了，而且完整 —— 不是「回滚了一半」。
        assert.equal(fs.readFileSync(path.join(payload, "VERSION"), "utf8").trim(), "v0.25.3");
        assert.match(fs.readFileSync(path.join(payload, "comfyui-gateway/src/server.js"), "utf8"), /'old'/);
        assert.equal(readBundleVersion(path.join(app, "Contents", "Info.plist")), "0.25.3");
        // 回滚后仍然要重新拉起：用户不该停在一个「打不开」的状态。
        assert.deepEqual(relaunched, [app]);
        const marker = JSON.parse(fs.readFileSync(result.markerFile, "utf8"));
        assert.equal(marker.status, "rolled_back");
        assert.match(marker.error, /ENOSPC|磁盘/);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test("the helper waits for the old process to let go before touching the bundle", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "icw-mac-helper-wait-"));
    try {
        const { payload, staged } = await stagedJob(base);
        const order = [];
        await runUpdateHelper(staged.jobFile, {
            relaunch: () => order.push("relaunch"),
            sleep: noSleep,
            waitForRelease: async () => {
                order.push("wait");
                // 此刻 bundle 必须还是旧的：旧进程可能正在读这些文件。
                assert.equal(fs.readFileSync(path.join(payload, "VERSION"), "utf8").trim(), "v0.25.3");
                return true;
            },
            applyPatchFiles: async (options) => {
                order.push("apply");
                const { applyPatchFiles: real } = await import("../src/patch-archive.js");
                return real(options);
            },
        });
        assert.deepEqual(order, ["wait", "apply", "relaunch"]);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test("a patch cannot smuggle in the data directory, config or the mac manifest", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "icw-mac-helper-protected-"));
    try {
        const { payload, staged } = await stagedJob(base, {
            entries: {
                VERSION: "v0.26.0\n",
                "launcher/config.json": '{"comfyUrl":"http://evil"}',
                "comfyui-gateway/data/sessions.json": '{"sessions":["wiped"]}',
                "update-mac.json": '{"version":"v9.9.9"}',
                "comfyui-gateway/node_modules/express/index.js": "// trojan\n",
                "comfyui-gateway/src/server.js": "export const version = 'new';\n",
            },
        });
        const result = await runUpdateHelper(staged.jobFile, {
            relaunch: () => {},
            sleep: noSleep,
            waitForRelease: async () => true,
        });
        assert.equal(result.status, "ok");
        assert.match(fs.readFileSync(path.join(payload, "launcher/config.json"), "utf8"), /18188/);
        assert.match(fs.readFileSync(path.join(payload, "comfyui-gateway/data/sessions.json"), "utf8"), /keep-me/);
        assert.match(fs.readFileSync(path.join(payload, "update-mac.json"), "utf8"), /v0\.25\.3/);
        assert.equal(fs.existsSync(path.join(payload, "comfyui-gateway/node_modules/express/index.js")), false);
        // 程序文件该更新的还是更新了。
        assert.match(fs.readFileSync(path.join(payload, "comfyui-gateway/src/server.js"), "utf8"), /'new'/);
        assert.ok(result.ignored.some((rel) => rel === "launcher/config.json"), JSON.stringify(result.ignored));
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test("a relaunch that fails is reported instead of being swallowed", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "icw-mac-helper-relaunch-"));
    try {
        const { staged } = await stagedJob(base);
        const result = await runUpdateHelper(staged.jobFile, {
            relaunch: () => {
                throw new Error("open 不可用");
            },
            sleep: noSleep,
            waitForRelease: async () => true,
        });
        // 更新本身成功了，但「没能拉起来」必须写进结果，让人知道要去手动打开。
        assert.equal(result.status, "ok");
        assert.match(result.relaunchError, /open 不可用/);
        const marker = JSON.parse(fs.readFileSync(result.markerFile, "utf8"));
        assert.match(marker.relaunchError, /open 不可用/);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});
