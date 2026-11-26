import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { listenCanvasServer, resolveStrictCanvasPort } from "../start.mjs";

// 画布端口是「工程数据的位置」：画布把工程存在浏览器 IndexedDB 里，而 IndexedDB 按
// origin 隔离。端口一变 origin 就变，用户看到的是「我的工程不见了」。
//
// 所以这里测的不是「能不能换个端口」，而是两条相反的对外承诺：
//   strict（mac 的 .app 默认）——端口被占就明确报错退出，绝不换端口；
//   非 strict（Windows 既有基线）——保留「跳到下一个空闲端口」的老行为。

async function blocker(port = 0) {
    const server = http.createServer((_req, res) => res.end("occupied"));
    await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
    const actual = server.address().port;
    const close = () => new Promise((resolve) => server.close(resolve));
    return { server, port: actual, close };
}

async function portIsFree(port) {
    const probe = http.createServer();
    const error = await new Promise((resolve) => {
        probe.once("error", resolve);
        probe.listen(port, "127.0.0.1", () => resolve(null));
    });
    await new Promise((resolve) => (error ? resolve() : probe.close(resolve)));
    return error === null;
}

const baseCfg = { canvasDist: os.tmpdir(), gatewayUrl: "http://127.0.0.1:8190", gatewayPort: 8190 };

test("strict canvas port refuses to fall back and names the occupant and the fix", async () => {
    const occupied = await blocker();
    try {
        let winner = null;
        const error = await listenCanvasServer({ ...baseCfg, strictCanvasPort: true }, occupied.port, {
            listeners: (port) => (port === occupied.port ? ["9123"] : []),
            processNameOf: () => "python3",
            logger: () => {},
        }).then(
            (result) => {
                winner = result;
                return null;
            },
            (err) => err,
        );
        if (winner) winner.server.close();
        assert.ok(error, "端口被占时 strict 必须抛错，而不是返回另一个端口");
        assert.match(error.message, new RegExp(String(occupied.port)), "错误信息必须写明是哪个端口");
        assert.match(error.message, /9123/, "错误信息必须写明占用者 PID");
        assert.match(error.message, /python3/, "错误信息必须写明占用者进程名");
        assert.match(error.message, /kill 9123/, "错误信息必须给出可执行的清理办法");
        assert.match(error.message, /CANVAS_PORT/, "错误信息必须写明怎么改端口");
        assert.match(error.message, /IndexedDB|origin|工程/, "错误信息必须说明为什么不能换端口");
        assert.match(error.message, /不会改用其他端口/, "必须明确承诺不换端口");
        assert.equal(await portIsFree(occupied.port + 1), true, "strict 下不许偷偷占用下一个端口");
    } finally {
        await occupied.close();
    }
});

test("non-strict canvas port keeps the Windows baseline fallback", async () => {
    const occupied = await blocker();
    try {
        const result = await listenCanvasServer({ ...baseCfg, strictCanvasPort: false }, occupied.port, {
            listeners: () => [],
            processNameOf: () => "",
            logger: () => {},
        });
        try {
            assert.notEqual(result.port, occupied.port);
            assert.equal(result.port, occupied.port + 1);
        } finally {
            await new Promise((resolve) => result.server.close(resolve));
        }
    } finally {
        await occupied.close();
    }
});

test("strict port resolution keeps Windows on the legacy fallback and makes mac strict", () => {
    // Windows 没设过任何开关 = 老行为（回退），基线一行不变。
    assert.equal(resolveStrictCanvasPort({ platform: "win32" }), false);
    // mac 默认 strict：.app 双击走的就是这条路。
    assert.equal(resolveStrictCanvasPort({ platform: "darwin" }), true);

    // 显式开关：环境变量 > 配置项 > 平台默认。
    assert.equal(resolveStrictCanvasPort({ platform: "darwin", env: { CANVAS_PORT_STRICT: "0" } }), false);
    assert.equal(resolveStrictCanvasPort({ platform: "win32", env: { CANVAS_PORT_STRICT: "1" } }), true);
    assert.equal(resolveStrictCanvasPort({ platform: "win32", config: { strictCanvasPort: true } }), true);
    assert.equal(resolveStrictCanvasPort({ platform: "darwin", config: { strictCanvasPort: false } }), false);
    assert.equal(
        resolveStrictCanvasPort({ platform: "win32", config: { strictCanvasPort: false }, env: { CANVAS_PORT_STRICT: "1" } }),
        true,
        "环境变量优先于配置文件",
    );

    // 认不出来的值不能悄悄翻转语义：按平台默认处理，并交给调用方记日志。
    assert.equal(resolveStrictCanvasPort({ platform: "darwin", env: { CANVAS_PORT_STRICT: "maybe" } }), true);
    assert.equal(resolveStrictCanvasPort({ platform: "win32", env: { CANVAS_PORT_STRICT: "maybe" } }), false);
    // 只有明确的 false 才算关；配置里写字符串 "false" 也不认（避免 JSON 里手写字符串造成误解）。
    assert.equal(resolveStrictCanvasPort({ platform: "darwin", config: { strictCanvasPort: "false" } }), true);

    // 认得的写法：1/0、true/false、on/off、strict/loose。
    for (const [value, expected] of [
        ["1", true],
        ["true", true],
        ["on", true],
        ["strict", true],
        ["0", false],
        ["false", false],
        ["off", false],
        ["loose", false],
    ]) {
        assert.equal(
            resolveStrictCanvasPort({ platform: "win32", env: { CANVAS_PORT_STRICT: value } }),
            expected,
            `CANVAS_PORT_STRICT=${value}`,
        );
    }
});

// 端口被陌生程序占着时，它多半也会对 `/` 回一个 200（随便什么 HTML）。
// 老逻辑只看「回 200 没有」，于是会把这个陌生程序当成「画布已在运行」直接接管，
// 用户打开的是别人的页面 —— 这跟「静默换端口」是同一类错误：假装一切正常。
// strict 下必须能认出「这是我们自己的画布」，认不出就当端口被占处理。
test("canvas identity probe accepts our own server and rejects a stranger", async () => {
    const { createCanvasServer } = await import("../start.mjs");
    const { probeCanvasIdentity } = await import("../start.mjs");

    const ours = createCanvasServer({ canvasDist: path.join(os.tmpdir(), "no-dist"), gatewayUrl: "http://127.0.0.1:8190", gatewayPort: 8190 });
    await new Promise((resolve) => ours.listen(0, "127.0.0.1", resolve));
    const ourPort = ours.address().port;
    const stranger = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<!doctype html><html><body>someone else's app</body></html>");
    });
    await new Promise((resolve) => stranger.listen(0, "127.0.0.1", resolve));
    const strangerPort = stranger.address().port;
    try {
        assert.equal(await probeCanvasIdentity(`http://127.0.0.1:${ourPort}`), true, "我们自己的画布必须被认出来");
        assert.equal(await probeCanvasIdentity(`http://127.0.0.1:${strangerPort}`), false, "陌生程序的 200 不能当成画布");
        // 端口上什么都没跑时也不能算「认出来了」。
        assert.equal(await probeCanvasIdentity("http://127.0.0.1:1", { timeoutMs: 300 }), false);
    } finally {
        await new Promise((resolve) => ours.close(resolve));
        await new Promise((resolve) => stranger.close(resolve));
    }
});

test("a stranger on the canvas port is a port conflict, not an adopted canvas", async () => {
    const stranger = {
        canvasDist: os.tmpdir(),
        gatewayUrl: "http://127.0.0.1:8190",
        gatewayPort: 8190,
    };
    const occupied = await blocker();
    try {
        // strict：陌生程序占着端口 → 依然走「端口被占、明确报错」这条路。
        const error = await listenCanvasServer({ ...stranger, strictCanvasPort: true }, occupied.port, {
            listeners: () => [],
            processNameOf: () => "node",
            logger: () => {},
        }).then(
            () => null,
            (err) => err,
        );
        assert.ok(error, "端口被陌生程序占着时 strict 必须报错");
        assert.match(error.message, /被占用/);
    } finally {
        await occupied.close();
    }
});
