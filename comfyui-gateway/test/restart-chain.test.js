import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { planRestart } from "../src/restart-chain.js";

// PLAN §6.6 重启降级链：
//   spawn  → 自杀自启（启动器持有子进程）
//   adopt  → 先请执行端自带的 Manager reboot；不成则给明确提示 + 一个「转由工作台托管并重启」的可选项
//   remote → 不提供重启
//
// 硬约束：任何路径都不自动关闭用户自己的执行端窗口。这不是提示词层面的自律，
// 而是这条链只提供「重启自己拥有的东西」或「给出一个可点的动作」两种出口。

const SPAWN = { mode: "spawn", ownership: { ownedProcess: true, pid: 4242 }, launcherReachable: true };
const ADOPT = { mode: "adopt", ownership: { ownedProcess: false }, launcherReachable: true };
const REMOTE = { mode: "remote", ownership: { ownedProcess: false }, launcherReachable: false };

test("spawn restarts itself: no user action, no adoption offer", () => {
    const plan = planRestart(SPAWN);
    assert.equal(plan.action, "self-restart");
    assert.equal(plan.requiresUserAction, false);
    assert.equal(plan.offerAdoption, false);
    // 自杀自启只动自己拉起的子进程；这一点必须能从计划里读出来。
    assert.equal(plan.killsUserProcess, false);
});

test("adopt tries the executor's own manager first", () => {
    const plan = planRestart(ADOPT);
    assert.equal(plan.action, "manager-reboot");
    assert.equal(plan.requiresUserAction, false);
    assert.equal(plan.killsUserProcess, false);
    // Manager 的 reboot 是写 .reboot 标记等启动方处理；我们从不去杀进程。
    assert.ok(plan.steps.includes("manager-reboot"));
});

test("when manager reboot is unavailable, adopt offers adoption instead of killing anything", () => {
    const plan = planRestart(ADOPT, { managerAvailable: false });
    assert.equal(plan.action, "offer-adoption");
    assert.equal(plan.requiresUserAction, true);
    assert.equal(plan.offerAdoption, true);
    assert.equal(plan.killsUserProcess, false);
    // 用户必须看到一句能理解的话，而不是一个失败码。
    assert.match(plan.message, /接管|托管/);
    // 提示里要说明「不会关掉你正在用的窗口」。
    assert.match(plan.message, /不会|不会自动关闭|不影响你/);
});

test("when manager reboot fails at runtime, adopt still offers adoption", () => {
    const plan = planRestart(ADOPT, { managerAvailable: true, managerError: "403 forbidden" });
    assert.equal(plan.action, "offer-adoption");
    assert.equal(plan.offerAdoption, true);
    assert.equal(plan.killsUserProcess, false);
    assert.match(plan.reason, /403|失败|不可用/);
});

test("remote provides no restart at all, and says why", () => {
    const plan = planRestart(REMOTE);
    assert.equal(plan.action, "unavailable");
    assert.equal(plan.requiresUserAction, false);
    assert.equal(plan.offerAdoption, false);
    assert.equal(plan.killsUserProcess, false);
    assert.match(plan.message, /远端/);
});

test("no plan ever kills a user-owned process, whatever the inputs", () => {
    for (const context of [SPAWN, ADOPT, REMOTE]) {
        for (const options of [{}, { managerAvailable: false }, { managerAvailable: true, managerError: "x" }]) {
            const plan = planRestart(context, options);
            assert.equal(plan.killsUserProcess, false, `${context.mode} ${JSON.stringify(options)} must not kill user processes`);
        }
    }
});

test("a spawn config that the launcher does not actually own degrades to adopt", () => {
    // 配置写着 spawn，但启动器没有持有子进程：这时候「自杀自启」会杀掉用户自己的窗口。
    const plan = planRestart({ mode: "spawn", ownership: { ownedProcess: false }, launcherReachable: true });
    assert.equal(plan.action, "manager-reboot");
    assert.notEqual(plan.action, "self-restart");
    assert.equal(plan.killsUserProcess, false);
});

/* --------------------------------------------------- Manager reboot 的真实调用 */

test("manager reboot posts to /v2/manager/reboot and treats a rejected security level as unavailable", async () => {
    const { requestManagerReboot } = await import("../src/restart-chain.js");
    const calls = [];
    const server = http.createServer((req, res) => {
        calls.push({ method: req.method, url: req.url });
        if (req.url === "/v2/manager/reboot") {
            res.writeHead(403, { "content-type": "text/plain" });
            res.end("Security level mismatch");
            return;
        }
        res.writeHead(404);
        res.end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    try {
        const result = await requestManagerReboot({ comfyUrl: `http://127.0.0.1:${port}` });
        assert.equal(result.ok, false);
        assert.match(String(result.reason), /403|安全|mismatch/);
        assert.deepEqual(calls, [{ method: "POST", url: "/v2/manager/reboot" }]);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

test("a successful manager reboot is reported as ok without waiting for the process to come back", async () => {
    const { requestManagerReboot } = await import("../src/restart-chain.js");
    const server = http.createServer((req, res) => {
        // 真实实现会 exit(0) 或 execv，连接可能在响应前就断；所以我们把「已受理」当成成功。
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("Restarting...");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    try {
        const result = await requestManagerReboot({ comfyUrl: `http://127.0.0.1:${port}` });
        assert.equal(result.ok, true);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

test("a connection that drops mid-reboot still counts as accepted", async () => {
    const { requestManagerReboot } = await import("../src/restart-chain.js");
    const server = http.createServer((req, res) => {
        res.socket?.destroy();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    try {
        const result = await requestManagerReboot({ comfyUrl: `http://127.0.0.1:${port}` });
        // 进程直接退出会让 fetch 抛错；那正是重启成功的常见形态，不能报成失败。
        assert.equal(result.ok, true);
        assert.match(String(result.reason || ""), /连接|断开|已受理/);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});
