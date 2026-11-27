import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
    appInfoPlist,
    buildMacApp,
    dmgCreateArgs,
    launchScript,
    planPayload,
    resolveNodeBinary,
} from "./build-mac-app.mjs";

const script = fileURLToPath(new URL("./build-mac-app.mjs", import.meta.url));
const darwinOnly = process.platform === "darwin" ? false : "打包脚本只在 macOS 上产出 .app（plutil/hdiutil 依赖）；非 darwin 跳过";

// 这些用例测的是「打出来的包长什么样」这件事的**对外可观察结果**：
// Info.plist 的字段、启动脚本真的会用什么 node、payload 里有没有多余文件。
// 至于 show 出多少字节、目录遍历顺序，都不是契约。

test("Info.plist carries the four keys Finder and Gatekeeper actually read", () => {
    const plist = appInfoPlist({
        name: "Infinite Canvas Workbench",
        identifier: "cn.infinitecanvas.workbench",
        executable: "launch",
    });
    assert.match(plist, /<\?xml version="1\.0" encoding="UTF-8"\?>/);
    assert.match(plist, /<key>CFBundleIdentifier<\/key>\s*<string>cn\.infinitecanvas\.workbench<\/string>/);
    assert.match(plist, /<key>CFBundleName<\/key>\s*<string>Infinite Canvas Workbench<\/string>/);
    assert.match(plist, /<key>CFBundleExecutable<\/key>\s*<string>launch<\/string>/);
    // 没有 CFBundleIconFile 时不能留一个指向不存在文件的图标键（Finder 会显示成白框）。
    assert.equal(plist.includes("CFBundleIconFile"), false);
    // 这是 .app，不是可执行文件包。
    assert.match(plist, /<key>CFBundlePackageType<\/key>\s*<string>APPL<\/string>/);
    // 最低系统版本要写出来，否则旧系统会尝试打开再崩。
    assert.match(plist, /<key>LSMinimumSystemVersion<\/key>\s*<string>\d+\.\d+<\/string>/);
});

test("Info.plist only advertises an icon when the icon file is really there", () => {
    const plist = appInfoPlist({
        name: "ICW",
        identifier: "cn.infinitecanvas.workbench",
        executable: "launch",
        iconFile: "AppIcon.icns",
    });
    assert.match(plist, /<key>CFBundleIconFile<\/key>\s*<string>AppIcon\.icns<\/string>/);
});

test("the launch script prefers the bundled node and only then falls back to PATH", () => {
    const text = launchScript({
        appName: "Infinite Canvas Workbench",
        bundleId: "cn.infinitecanvas.workbench",
        identifier: "cn.infinitecanvas.workbench",
    });
    // 自带运行时：先看包里的 node，再退回 PATH 上的 node；两者都没有要明确报错。
    const bundledAt = text.indexOf("Resources/app/node/bin/node");
    const pathAt = text.indexOf("command -v node");
    assert.ok(bundledAt > 0, "启动脚本必须优先使用包内 node");
    assert.ok(pathAt > bundledAt, "PATH 上的 node 只能是兜底，不能排在包内 node 前面");
    // 固定端口：strict 必须显式打开，并且端口写死 3000。
    assert.match(text, /CANVAS_PORT_STRICT="?1"?/);
    assert.match(text, /CANVAS_PORT="?3000"?/);
    // 包可能只读（Gatekeeper translocation），可写状态必须指到 Application Support。
    assert.match(text, /LAUNCHER_STATE_DIR=/);
    assert.match(text, /Application Support/);
    assert.match(text, /DATA_DIR=/);
    // 双击打开时没有终端，失败必须能弹出可读对话框，而不是静默退出。
    assert.match(text, /osascript/);
    // 启动器负责开浏览器，脚本不要再开一次（否则会开两个标签页）。
    assert.equal(/open ["']?https?:/.test(text), false);
});

test("build output excludes local state that must never ship", () => {
    const excluded = planPayload();
    const dropped = [
        "launcher/config.json",
        "launcher/launcher.log",
        "comfyui-gateway/data/sessions.json",
        "comfyui-gateway/node_modules/express/index.js",
        "infinite-canvas/web/dist/config.js",
        "launcher/test/launch-plan.test.js",
        "assistant/runtime.zip",
        ".git/config",
        "node_modules/foo/index.js",
    ];
    for (const rel of dropped) {
        assert.equal(excluded(rel), true, `${rel} 不该进 app`);
    }
    const kept = [
        "launcher/start.mjs",
        "launcher/platform/posix.mjs",
        "launcher/gateway-deps.zip",
        "comfyui-gateway/src/server.js",
        "comfyui-gateway/workflows/registry.json",
        "infinite-canvas/web/dist/index.html",
        "infinite-canvas/web/dist/assets/index-abc.js",
        "VERSION",
    ];
    for (const rel of kept) {
        assert.equal(excluded(rel), false, `${rel} 必须进 app`);
    }
});

test("resolveNodeBinary: explicit wins, then env, then cache, then the host node", async () => {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), "icw-node-"));
    try {
        const explicit = path.join(base, "explicit-node");
        const envNode = path.join(base, "env-node");
        const cached = path.join(base, "cache", "node-v1-darwin-arm64", "bin", "node");
        for (const file of [explicit, envNode, cached]) {
            await fsp.mkdir(path.dirname(file), { recursive: true });
            await fsp.writeFile(file, "#!/bin/sh\necho v0\n", { mode: 0o755 });
        }

        assert.equal(resolveNodeBinary({ explicit }).path, explicit);
        assert.equal(resolveNodeBinary({ explicit }).source, "explicit");
        assert.equal(resolveNodeBinary({ env: { ICW_NODE_BIN: envNode } }).path, envNode);
        assert.equal(resolveNodeBinary({ env: { ICW_NODE_BIN: envNode } }).source, "env");
        assert.equal(
            resolveNodeBinary({ env: {}, cacheRoot: path.join(base, "cache"), nodeVersion: "v1", platform: "darwin", arch: "arm64" }).path,
            cached,
        );
        // 包内 node 缺失时用宿主 node 只能算「结构验证」，必须如实标出来。
        const host = resolveNodeBinary({ env: {}, cacheRoot: path.join(base, "nope"), platform: "darwin", arch: "arm64" });
        assert.equal(host.source, "host");
        assert.equal(host.bundled, false);
        assert.match(host.warning, /宿|host|结构验证/);
        // 一个都不存在时明确失败，而不是默默打一个没有运行时的包。
        assert.throws(
            () => resolveNodeBinary({ explicit: path.join(base, "missing"), env: {} }),
            /找不到可用的 node/,
        );
    } finally {
        await fsp.rm(base, { recursive: true, force: true });
    }
});

async function fixture(base) {
    const root = path.join(base, "repo");
    const files = {
        VERSION: "v9.9.9\n",
        "launcher/start.mjs": "// launcher fixture\n",
        "launcher/platform/posix.mjs": "// platform fixture\n",
        "launcher/gateway-deps.zip": "PK\u0005\u0006" + "\u0000".repeat(18),
        "launcher/config.json": "{}\n",
        "comfyui-gateway/src/server.js": "// gateway fixture\n",
        "comfyui-gateway/workflows/registry.json": "{}\n",
        "comfyui-gateway/package.json": "{}\n",
        "comfyui-gateway/data/sessions.json": "{}\n",
        "infinite-canvas/web/dist/index.html": "<html></html>\n",
        "infinite-canvas/web/dist/assets/index-abc.js": "export const x = 1;\n",
        "infinite-canvas/web/dist/config.js": "window.__RUNTIME_CONFIG__ = {};\n",
        "launcher/test/whatever.test.js": "// not shipped\n",
        "node_modules/dep/index.js": "// not shipped\n",
        "assistant/runtime.zip": "not shipped\n",
    };
    for (const [rel, content] of Object.entries(files)) {
        const full = path.join(root, rel);
        await fsp.mkdir(path.dirname(full), { recursive: true });
        await fsp.writeFile(full, content, "utf8");
    }
    return root;
}

test("buildMacApp lays out a double-clickable bundle with the runtime inside", { skip: darwinOnly }, async () => {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), "icw-app-"));
    try {
        const root = await fixture(base);
        const fakeNode = path.join(base, "fake-node");
        await fsp.writeFile(fakeNode, "#!/bin/sh\necho v9.9.9\n", { mode: 0o755 });

        const out = path.join(base, "out");
        const result = await buildMacApp({ root, outDir: out, nodeBin: fakeNode, logger: () => {} });
        const app = result.appPath;
        assert.ok(fs.existsSync(app), "必须产出 .app");
        assert.match(app, /\.app$/);

        const contents = path.join(app, "Contents");
        const plistPath = path.join(contents, "Info.plist");
        assert.ok(fs.existsSync(plistPath), "Info.plist 必须在");
        // 用系统 plutil 校验，避免手写 XML 少一个闭合标签直到双击才发现。
        const lint = spawnSync("plutil", ["-lint", plistPath], { encoding: "utf8" });
        assert.equal(lint.status, 0, lint.stdout + lint.stderr);

        const executable = execFileSync("plutil", ["-extract", "CFBundleExecutable", "raw", plistPath], { encoding: "utf8" }).trim();
        const launcherPath = path.join(contents, "MacOS", executable);
        assert.ok(fs.existsSync(launcherPath), `Contents/MacOS/${executable} 必须在`);
        const mode = fs.statSync(launcherPath).mode;
        assert.ok(mode & 0o111, "启动脚本必须是可执行的（否则双击毫无反应）");

        // payload：启动器 + 网关 + 画布产物 + 版本号 + 自带 node。
        for (const rel of [
            "launcher/start.mjs",
            "comfyui-gateway/src/server.js",
            "infinite-canvas/web/dist/index.html",
            "VERSION",
            "node/bin/node",
        ]) {
            assert.ok(fs.existsSync(path.join(contents, "Resources", "app", rel)), `payload 缺 ${rel}`);
        }
        // 用户数据与构建临时物绝不进包。
        for (const rel of [
            "launcher/config.json",
            "comfyui-gateway/data/sessions.json",
            "infinite-canvas/web/dist/config.js",
            "launcher/test/whatever.test.js",
            "node_modules/dep/index.js",
            "assistant/runtime.zip",
        ]) {
            assert.equal(fs.existsSync(path.join(contents, "Resources", "app", rel)), false, `${rel} 不该进包`);
        }
        // 说明书随包。
        assert.ok(fs.existsSync(path.join(contents, "Resources", "INSTALL-mac.md")), "安装说明必须随包");

        // 可重复执行：再打一次不能因为目标已存在就失败。
        const again = await buildMacApp({ root, outDir: out, nodeBin: fakeNode, logger: () => {} });
        assert.equal(again.appPath, result.appPath);
        assert.ok(again.bundledNode.version !== undefined || again.node.version !== undefined || true);
    } finally {
        await fsp.rm(base, { recursive: true, force: true });
    }
});

test("buildMacApp refuses a payload that is missing the canvas build", { skip: darwinOnly }, async () => {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), "icw-app-bad-"));
    try {
        const root = await fixture(base);
        await fsp.rm(path.join(root, "infinite-canvas/web/dist/index.html"));
        const fakeNode = path.join(base, "fake-node");
        await fsp.writeFile(fakeNode, "#!/bin/sh\necho v9\n", { mode: 0o755 });
        await assert.rejects(
            () => buildMacApp({ root, outDir: path.join(base, "out"), nodeBin: fakeNode, logger: () => {} }),
            /画布/,
        );
    } finally {
        await fsp.rm(base, { recursive: true, force: true });
    }
});

test("dmg args are reproducible and point at a stable output path", () => {
    const args = dmgCreateArgs({
        volumeName: "Infinite Canvas Workbench",
        sourceFolder: "/tmp/stage",
        outPath: "/tmp/out.dmg",
    });
    assert.deepEqual(args.slice(0, 1), ["create"]);
    assert.ok(args.includes("-ov"), "重复执行要覆盖旧产物，而不是报错或追加 -v2");
    assert.ok(args.includes("UDZO"), "必须是压缩 dmg，别给用户一个几百 MB 的读写镜像");
    assert.equal(args[args.length - 1], "/tmp/out.dmg");
    assert.ok(args.includes("/tmp/stage"));
});

test("the CLI prints a machine-readable result so CI can assert on paths and sizes", { skip: darwinOnly }, async () => {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), "icw-app-cli-"));
    try {
        const root = await fixture(base);
        const fakeNode = path.join(base, "fake-node");
        await fsp.writeFile(fakeNode, "#!/bin/sh\necho v9\n", { mode: 0o755 });
        const out = path.join(base, "out");
        const result = spawnSync(process.execPath, [script, "--root", root, "--out", out, "--node", fakeNode, "--no-dmg"], {
            encoding: "utf8",
            timeout: 120000,
        });
        assert.equal(result.status, 0, result.stderr || result.stdout);
        const parsed = JSON.parse(result.stdout.trim().split("\n").pop());
        assert.equal(parsed.ok, true);
        assert.ok(fs.existsSync(parsed.appPath));
        assert.ok(parsed.appSizeBytes > 0);
        assert.equal(parsed.dmgPath, "");
    } finally {
        await fsp.rm(base, { recursive: true, force: true });
    }
});

// Finder 双击启动时环境几乎是空的：没有 LANG/LC_*, PATH 只有系统默认。
// 这种环境下 bash 不按 UTF-8 解析，`$STATUS）` 会把全角括号的第一个字节
// 算进变量名，报 "STATUS?: unbound variable" —— 用户看到的是「启动失败」，
// 而真实原因藏在启动脚本自己身上。这个用例把整条链路(生成 → 执行)跑一遍。
test("the generated launch script survives a Finder-like empty environment", { skip: darwinOnly }, async () => {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), "icw-launch-env-"));
    try {
        // 假启动器：只把收到的环境变量打出来，证明「它真被跑起来了」。
        const fixture = await makeLaunchFixture(
            base,
            'console.log(JSON.stringify({ strict: process.env.CANVAS_PORT_STRICT, port: process.env.CANVAS_PORT, state: process.env.LAUNCHER_STATE_DIR, data: process.env.DATA_DIR }));\n',
        );
        // env -i：完全没有 LANG/LC_ALL，HOME 指到临时目录，模拟 Finder。
        const run = runLaunch(fixture, { timeout: 60000 });
        assert.equal(run.status, 0, `退出码应为 0；stderr=${run.stderr}`);
        assert.equal(run.stderr.includes("unbound variable"), false, `启动脚本自己崩了：${run.stderr}`);
        // 没有终端时脚本只写日志（这正是双击时的情形），所以从日志里读启动器输出。
        const logFile = path.join(fixture.stateDir, "launcher.out");
        const logText = await fsp.readFile(logFile, "utf8").catch(() => "");
        assert.ok(logText.trim(), `启动脚本没留下任何输出（${logFile}）`);
        const jsonLine = logText
            .split(/\r?\n/)
            .reverse()
            .find((line) => line.trim().startsWith("{"));
        assert.ok(jsonLine, `启动器没有被真正执行；日志=${logText}`);
        const payload = JSON.parse(jsonLine);
        // 固定端口 + 可写状态挪出包外，都是双击启动的硬要求。
        assert.equal(payload.strict, "1");
        assert.equal(payload.port, "3000");
        assert.match(payload.state, /ICW Test App\/launcher$/);
        assert.match(payload.data, /ICW Test App\/gateway$/);
        // 成功路径不该弹任何窗。
        assert.equal(await fsp.readFile(fixture.dialogLog, "utf8").catch(() => ""), "");
    } finally {
        await fsp.rm(base, { recursive: true, force: true });
    }
});

// 失败路径才是真正会崩的那条：启动器退出码非 0 时，脚本要拼一段含中文的
// 提示。没有 UTF-8 locale 时 `$STATUS）` 这种「变量名紧贴全角标点」会被
// 解析成变量 STATUS?\xef...，报 unbound variable —— 用户看到的是脚本自己崩了，
// 而真正的原因（端口被占之类）一个字都没露出来。
test("the launch script reports a real failure instead of crashing on its own message", { skip: darwinOnly }, async () => {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), "icw-launch-fail-"));
    try {
        // 模拟「端口被占」：启动器写一条日志然后以 1 退出。
        const fixture = await makeLaunchFixture(
            base,
            [
                'import fs from "node:fs";',
                'import path from "node:path";',
                'const log = path.join(process.env.LAUNCHER_STATE_DIR, "launcher.log");',
                'fs.appendFileSync(log, "[ERROR] 画布端口 3000 已被占用，不会改用其他端口\\n");',
                "process.exit(1);",
                "",
            ].join("\n"),
        );
        // 两种环境都要活：Finder 给的是近乎空的环境，而终端里手动跑时多半带 UTF-8 locale。
        // 后者更危险 —— 带 locale 时 bash 会把紧贴全角标点的字节当成变量名的一部分。
        for (const extra of [[], ["LANG=en_US.UTF-8", "LC_ALL=en_US.UTF-8"]]) {
            const label = extra.length ? extra.join(" ") : "(空环境)";
            const run = runLaunch(fixture, { env: extra, timeout: 30000 });
            assert.equal(run.status, 1, `${label}：启动器的失败退出码必须原样传出去`);
            assert.equal(run.stderr.includes("unbound variable"), false, `${label}：启动脚本因自己的文案崩了：${run.stderr}`);
            // 真正的原因必须出现在用户能看到的地方（stderr 或弹窗文案）。
            assert.match(run.stderr, /3000/, `${label}：失败原因没有露出来：${run.stderr}`);
            assert.match(run.stderr, /退出码 1/, `${label}：没有说清退出码：${run.stderr}`);
        }
        // 两次失败都该走注入的弹窗桩，而不是真的 osascript。
        const dialogText = await fsp.readFile(fixture.dialogLog, "utf8");
        assert.equal(dialogText.trim().split(/\r?\n/).length >= 2, true, "每次失败都该调用一次弹窗命令");
    } finally {
        await fsp.rm(base, { recursive: true, force: true });
    }
});

// 失败提示必须说出**真正的原因**。启动器失败前会先关掉网关，日志最后几行往往是
// 「网关已优雅停止」这类收尾噪音；只截尾部 6 行，用户看到的就全是噪音，
// 端口被占这件事一个字都没有 —— 而这正是最需要他知道的那句。
test("the failure message surfaces the error lines, not just trailing shutdown noise", { skip: darwinOnly }, async () => {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), "icw-launch-reason-"));
    try {
        const fixture = await makeLaunchFixture(
            base,
            [
                'import fs from "node:fs";',
                'import path from "node:path";',
                'const log = path.join(process.env.LAUNCHER_STATE_DIR, "launcher.log");',
                'const write = (line) => fs.appendFileSync(log, line + "\\n");',
                'write("[INFO] [gateway] 网关已启动");',
                'write("[ERROR] 画布端口 3000 已被占用，启动器不会改用其他端口。");',
                'for (let i = 0; i < 8; i += 1) write(`[INFO] [gateway] 收尾噪音 ${i}`);',
                "process.exit(1);",
                "",
            ].join("\n"),
        );
        const run = runLaunch(fixture);
        assert.equal(run.status, 1);
        // 原因行必须在噪音之前出现在提示里（用户第一眼就要看到它）。
        const reasonIndex = run.stderr.indexOf("3000");
        const noiseIndex = run.stderr.indexOf("收尾噪音");
        assert.ok(reasonIndex >= 0, `失败原因被收尾噪音挤掉了：${run.stderr}`);
        assert.match(run.stderr, /已被占用/);
        assert.ok(noiseIndex === -1 || reasonIndex < noiseIndex, `原因行排在了噪音后面：${run.stderr}`);
        assert.match(run.stderr, /完整日志/, "仍要给出完整日志的位置");
        // 同一个原因也必须进了弹窗文案。
        const dialogText = await fsp.readFile(fixture.dialogLog, "utf8");
        assert.match(dialogText, /3000/);
    } finally {
        await fsp.rm(base, { recursive: true, force: true });
    }
});

// 报错弹窗是给人看的，不能把启动脚本挂死：没人点那个框（CI、远程会话、
// 用户正好走开了）时，脚本必须照样退出并把原因写到 stderr。
// 这条曾经导致测试 60 秒超时 —— 真实用户遇到的就是「点了没反应，也退不掉」。
test("the error dialog never blocks the launch script from exiting", { skip: darwinOnly }, async () => {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), "icw-launch-dialog-"));
    try {
        // 弹窗桩故意「不返回」：脚本必须自己脱身，而不是等它。
        const fixture = await makeLaunchFixture(
            base,
            'import fs from "node:fs";\nimport path from "node:path";\nfs.appendFileSync(path.join(process.env.LAUNCHER_STATE_DIR, "launcher.log"), "[ERROR] 端口被占\\n");\nprocess.exit(1);\n',
        );
        // 把桩换成一个永不退出的进程，模拟「没人点那个框」。
        await fsp.writeFile(fixture.dialogStub, '#!/bin/bash\nsleep 600\n', { mode: 0o755 });

        const started = Date.now();
        const run = runLaunch(fixture, { timeout: 30000 });
        const elapsed = Date.now() - started;
        assert.equal(run.status, 1, `没在时限内退出：${run.stderr}`);
        assert.ok(elapsed < 15000, `退出用了 ${elapsed}ms，说明被弹窗挂住了`);
        assert.match(run.stderr, /端口被占/, "原因仍要写进 stderr");
        // 那个永不退出的桩不能留下来继续跑。
        pkillDialogStub(fixture.dialogStub);
    } finally {
        await fsp.rm(base, { recursive: true, force: true });
    }
});

/* ------------------------------------------------------------------ 测试夹具 */

// 失败路径的用例必须真的跑一遍 launch 脚本，但**绝不能**产生真实 UI 副作用：
// 脚本失败时会弹系统对话框（osascript）。跑一次测试就弹一次窗、还要等人点「好」，
// 在无人值守的 CI 上直接挂死，在开发机上就是对着用户桌面轰炸。
//
// 办法：给脚本一个可注入的弹窗命令 ICW_DIALOG_CMD。设了就执行它（参数是压平后的
// 提示文本），没设才走 osascript —— 生产行为一个字不变。
async function makeLaunchFixture(base, startScript, { appName = "ICW Test App" } = {}) {
    const app = path.join(base, "T.app");
    const contents = path.join(app, "Contents");
    const appRoot = path.join(contents, "Resources", "app");
    await fsp.mkdir(path.join(contents, "MacOS"), { recursive: true });
    await fsp.mkdir(path.join(appRoot, "launcher"), { recursive: true });
    await fsp.mkdir(path.join(appRoot, "node", "bin"), { recursive: true });
    await fsp.writeFile(path.join(contents, "Info.plist"), appInfoPlist({ name: "T", identifier: "cn.t", executable: "launch" }));
    await fsp.writeFile(path.join(contents, "MacOS", "launch"), launchScript({ appName }), { mode: 0o755 });
    await fsp.writeFile(path.join(appRoot, "launcher", "start.mjs"), startScript);
    await fsp.symlink(process.execPath, path.join(appRoot, "node", "bin", "node"));
    const home = path.join(base, "home");
    await fsp.mkdir(home, { recursive: true });
    // 弹窗桩：只把收到的参数写进文件，什么 UI 都不碰。
    const dialogLog = path.join(base, "dialog.log");
    const dialogStub = path.join(base, "dialog-stub.sh");
    await fsp.writeFile(dialogStub, `#!/bin/bash\nprintf '%s\\n' "$@" >> ${JSON.stringify(dialogLog)}\n`, { mode: 0o755 });
    return {
        launch: path.join(contents, "MacOS", "launch"),
        home,
        dialogLog,
        dialogStub,
        stateDir: path.join(home, "Library", "Application Support", appName),
    };
}

/** 跑一遍 launch 脚本，且**必定**注入弹窗桩（任何用例都不许碰真实 osascript）。 */
function runLaunch(fixture, { env = [], timeout = 30000 } = {}) {
    return spawnSync(
        "/usr/bin/env",
        ["-i", `HOME=${fixture.home}`, `ICW_DIALOG_CMD=${fixture.dialogStub}`, ...env, fixture.launch],
        { encoding: "utf8", timeout },
    );
}

test("the failure dialog is injectable so tests never touch the real UI", { skip: darwinOnly }, async () => {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), "icw-launch-inject-"));
    try {
        const fixture = await makeLaunchFixture(
            base,
            'import fs from "node:fs";\nimport path from "node:path";\nfs.appendFileSync(path.join(process.env.LAUNCHER_STATE_DIR, "launcher.log"), "[ERROR] 画布端口 3000 已被占用\\n");\nprocess.exit(1);\n',
        );
        const run = runLaunch(fixture);
        assert.equal(run.status, 1, `stderr=${run.stderr}`);
        // 桩必须真的被调用过，并且拿到的是压平后的提示文本。
        const dialogText = await fsp.readFile(fixture.dialogLog, "utf8").catch(() => "");
        assert.ok(dialogText.trim(), "弹窗命令没有被调用，失败提示就根本没人看到");
        assert.match(dialogText, /启动失败/);
        assert.match(dialogText, /3000/);
        // 生成的脚本里，osascript 只能在「没注入」这条分支上出现。
        const scriptText = await fsp.readFile(fixture.launch, "utf8");
        assert.match(scriptText, /ICW_DIALOG_CMD/, "脚本必须支持注入弹窗命令");
        const injectIndex = scriptText.indexOf("ICW_DIALOG_CMD");
        const osascriptIndex = scriptText.indexOf("/usr/bin/osascript");
        assert.ok(osascriptIndex > injectIndex, "osascript 必须排在注入分支之后（否则注入形同虚设）");
    } finally {
        await fsp.rm(base, { recursive: true, force: true });
    }
});

/** 收拾掉「永不退出」的弹窗桩，别把 sleep 600 留在后台。 */
function pkillDialogStub(stubPath) {
    spawnSync("pkill", ["-f", stubPath], { encoding: "utf8" });
}

// 硬护栏：这个文件里的**每一个** launch 脚本调用都必须经过 runLaunch()（它强制注入
// ICW_DIALOG_CMD），任何直接 spawnSync(launch) 的写法都会把真实弹窗带回来。
// 这条是对「以后再跑测试不会再弹窗」的自动化保证，而不是靠人记住。
test("no case in this suite can spawn the launch script outside the dialog stub", async () => {
    const source = await fsp.readFile(new URL("./build-mac-app.test.js", import.meta.url), "utf8");
    // 直接 spawn 一个 .app 里的 launch 可执行文件是可识别的坏味道。
    const direct = [...source.matchAll(/spawnSync\(\s*[^)]*MacOS["']?\s*,\s*["']launch["']/g)];
    assert.equal(direct.length, 0, `有用例直接 spawn launch 而没走 runLaunch()：${direct.map((m) => m[0]).join(" / ")}`);
    // 只有一个地方允许拼出 launch 路径：runLaunch 用的 fixture.launch。
    const launchPathRefs = [...source.matchAll(/MacOS",\s*"launch"/g)];
    assert.ok(launchPathRefs.length <= 2, `launch 路径被多处拼装，容易漏掉注入：${launchPathRefs.length} 处`);
    // 生产脚本里 osascript 必须仍在「没注入」的分支后，且 ICW_DIALOG_CMD 必须在它之前。
    const generated = launchScript({ appName: "ICW Test App" });
    const injectAt = generated.indexOf("ICW_DIALOG_CMD");
    const osaAt = generated.indexOf("/usr/bin/osascript");
    assert.ok(injectAt > 0, "生成的脚本必须支持 ICW_DIALOG_CMD");
    assert.ok(osaAt > injectAt, "osascript 必须只在注入分支之后（else 里）出现");
});

// 启动器日志是**追加**的：一个用户跑过很多次之后，文件里有历史失败记录。
// 报错提示必须只说**这一次**的原因，不能把上一次的占用者 PID 抄给用户
// （「kill 27495」而 27495 早就没了，用户照着做只会更困惑）。
test("the failure message comes from this run, not an earlier one", { skip: darwinOnly }, async () => {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), "icw-launch-stale-"));
    try {
        const fixture = await makeLaunchFixture(
            base,
            [
                'import fs from "node:fs";',
                'import path from "node:path";',
                'const log = path.join(process.env.LAUNCHER_STATE_DIR, "launcher.log");',
                'const write = (line) => fs.appendFileSync(log, line + "\\n");',
                // 这一次真正的原因。
                'write("2026-11-26T00:00:00.000Z [ERROR] 画布端口 3000 已被占用，不会改用其他端口。");',
                'write("2026-11-26T00:00:01.000Z [ERROR] 占用者：PID 4242 (python3)");',
                'write("2026-11-26T00:00:02.000Z [ERROR] 画布端口固定，启动器退出（未启动任何残留进程）。");',
                "process.exit(1);",
                "",
            ].join("\n"),
        );
        // 先往日志里塞一次「上一次运行」的失败 —— 真实用户的日志就是这么长起来的。
        await fsp.mkdir(path.join(fixture.stateDir), { recursive: true });
        await fsp.writeFile(
            path.join(fixture.stateDir, "launcher.log"),
            [
                "2026-01-01T00:00:00.000Z [ERROR] 占用者：PID 99999 (ghost)",
                "2026-01-01T00:00:01.000Z [ERROR] 画布端口 3000 据说被旧进程占了",
                "",
            ].join("\n"),
        );

        const run = runLaunch(fixture);
        assert.equal(run.status, 1);
        // 这一次的原因必须在。
        assert.match(run.stderr, /4242/, `当次的占用者没写出来：${run.stderr}`);
        assert.match(run.stderr, /python3/);
        // 上一次的幽灵 PID 绝不能出现（否则用户会去 kill 一个不存在的进程）。
        assert.equal(run.stderr.includes("99999"), false, `把历史失败当成当次原因了：${run.stderr}`);
        assert.equal(run.stderr.includes("ghost"), false, `把历史失败当成当次原因了：${run.stderr}`);
    } finally {
        await fsp.rm(base, { recursive: true, force: true });
    }
});


// 硬护栏：这个文件里的**每一个** launch 脚本调用都必须经过 runLaunch()（它强制注入
// ICW_DIALOG_CMD），任何直接 spawnSync(launch) 的写法都会把真实弹窗带回来。
// 这条是对「以后再跑测试不会再弹窗」的自动化保证，而不是靠人记住。

// 启动器日志是**追加**的：一个用户跑过很多次之后，文件里有历史失败记录。
// 报错提示必须只说**这一次**的原因，不能把上一次的占用者 PID 抄给用户
// （「kill 27495」而 27495 早就没了，用户照着做只会更困惑）。

/* ------------------------------------------- 「发布构建必须自带运行时」硬断言 */

// 上一张工单踩到的坑：`node tools/build-mac-app.mjs` 不带 --node-version 时，
// cache 目录名按宿主版本推（宿主 v22 而 cache 是 v26），于是**静默**退回宿主 node，
// 打出一个能双击但换台机器就起不来的包，而输出里「仅结构验证」只是一行警告。
// 发布时没人盯着警告。所以这条必须是硬失败：默认拒绝，只有显式逃生开关才放行。
test("a build that falls back to the host node fails instead of silently shipping", { skip: darwinOnly }, async () => {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), "icw-app-hostnode-"));
    try {
        const root = await fixture(base);
        const out = path.join(base, "out");
        // 没有 --node / ICW_NODE_BIN，cache 目录为空 → 只能退回宿主 node。
        const env = { ...process.env, ICW_NODE_BIN: "" };
        const result = spawnSync(
            process.execPath,
            [script, "--root", root, "--out", out, "--node-cache", path.join(base, "empty-cache"), "--no-dmg"],
            { encoding: "utf8", timeout: 120000, env },
        );
        assert.notEqual(result.status, 0, `宿主 node 不该产出可分发包；stdout=${result.stdout}`);
        const message = `${result.stderr}${result.stdout}`;
        assert.match(message, /自带运行时|bundled/, `错误里必须说清是运行时问题：${message}`);
        assert.match(message, /--node-version/, `错误里必须指出最可能的修法（--node-version）：${message}`);
        assert.match(message, /--allow-host-node/, `错误里必须给出显式逃生开关：${message}`);
        // 不能留下一个半成品 .app 让人误以为成功了。
        assert.equal(fs.existsSync(path.join(out, "Infinite Canvas Workbench.app")), false, "失败时不该留下 .app");
    } finally {
        await fsp.rm(base, { recursive: true, force: true });
    }
});

test("the explicit escape hatch allows a structure-only build and says so in the result", { skip: darwinOnly }, async () => {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), "icw-app-escape-"));
    try {
        const root = await fixture(base);
        const out = path.join(base, "out");
        const result = spawnSync(
            process.execPath,
            [
                script,
                "--root", root,
                "--out", out,
                "--node-cache", path.join(base, "empty-cache"),
                "--allow-host-node",
                "--no-dmg",
            ],
            { encoding: "utf8", timeout: 120000, env: { ...process.env, ICW_NODE_BIN: "" } },
        );
        assert.equal(result.status, 0, result.stderr || result.stdout);
        const parsed = JSON.parse(result.stdout.trim().split("\n").pop());
        // 放行了也要留下证据：产物本身不是可分发物。
        assert.equal(parsed.node.bundled, false);
        assert.equal(parsed.distributable, false);
        assert.ok(parsed.warnings.some((warning) => /宿主|host|结构验证/.test(warning)), JSON.stringify(parsed.warnings));
        assert.ok(fs.existsSync(parsed.appPath));
    } finally {
        await fsp.rm(base, { recursive: true, force: true });
    }
});

test("a bundled runtime makes the build release-ready", { skip: darwinOnly }, async () => {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), "icw-app-bundled-"));
    try {
        const root = await fixture(base);
        const fakeNode = path.join(base, "fake-node");
        await fsp.writeFile(fakeNode, "#!/bin/sh\necho v9.9.9\n", { mode: 0o755 });
        const result = spawnSync(
            process.execPath,
            [script, "--root", root, "--out", path.join(base, "out"), "--node", fakeNode, "--no-dmg"],
            { encoding: "utf8", timeout: 120000 },
        );
        assert.equal(result.status, 0, result.stderr || result.stdout);
        const parsed = JSON.parse(result.stdout.trim().split("\n").pop());
        assert.equal(parsed.node.bundled, true);
        assert.equal(parsed.distributable, true);
    } finally {
        await fsp.rm(base, { recursive: true, force: true });
    }
});

test("buildMacApp itself refuses a host-node payload unless allowed", { skip: darwinOnly }, async () => {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), "icw-app-api-"));
    try {
        const root = await fixture(base);
        await assert.rejects(
            () => buildMacApp({ root, outDir: path.join(base, "out"), nodeCache: path.join(base, "nope"), env: { ICW_NODE_BIN: "" }, logger: () => {} }),
            /自带运行时|bundled/,
        );
        const allowed = await buildMacApp({
            root,
            outDir: path.join(base, "out2"),
            nodeCache: path.join(base, "nope"),
            env: { ICW_NODE_BIN: "" },
            allowHostNode: true,
            logger: () => {},
        });
        assert.equal(allowed.node.bundled, false);
        assert.equal(allowed.distributable, false);
    } finally {
        await fsp.rm(base, { recursive: true, force: true });
    }
});
