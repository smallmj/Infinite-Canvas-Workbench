import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// mac 的原地更新要在「旧进程全部退出」之后才能覆盖 .app 里的文件。
// 网关自己不能原地重启（它就在被替换的目录里跑），所以必须由持有子进程的启动器
// 整体退出 —— 这就是这个控制接口存在的全部理由。
//
// 这里测的是它的对外契约：只认本机回环 POST，返回可读结果，并且只在这条路径上
// 允许「退出而不关掉用户的 ComfyUI 窗口」。

const source = fs.readFileSync(new URL("../start.mjs", import.meta.url), "utf8");

test("the launcher exposes quit-for-update as a loopback-only POST", () => {
    // 路由必须在信任检查之后（与其它控制接口同一条规则）。
    const trustAt = source.indexOf("if (req.method === \"POST\" && !isTrustedControlRequest(req))");
    const routeAt = source.indexOf('pathname === "/quit-for-update"');
    assert.ok(trustAt > 0, "控制口必须有回环来源校验");
    assert.ok(routeAt > trustAt, "quit-for-update 必须排在来源校验之后，否则公网能关掉用户的工作台");
});

test("quitting for an update does not stop the user's own ComfyUI window", () => {
    // 更新完会自动重新拉起，用户开着的 ComfyUI 不该被顺手关掉（ADR 0001：adopt 不夺所有权）。
    const at = source.indexOf('pathname === "/quit-for-update"');
    const block = source.slice(at, at + 1200);
    assert.match(block, /stopAdoptedComfy\s*:\s*false/, "更新退出不能停止接管的 ComfyUI");
    assert.match(block, /shutdown\(/, "必须真的走 shutdown 流程（否则网关子进程会变孤儿）");
});
