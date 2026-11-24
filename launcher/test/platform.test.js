import assert from "node:assert/strict";
import test from "node:test";

import { collectDescendants, killTargetFor, parseLsofPids, parseNetstatPids } from "../platform/common.mjs";

// 这些用例断言的都是纯函数：给定命令输出 / 给定子进程属性，得到什么目标。
// 与运行平台无关，两个平台的 CI 都要跑。

test("lsof -t output yields one de-duplicated PID per line", () => {
  // 真实 lsof -nP -iTCP:8188 -sTCP:LISTEN -t 在有多条监听记录时会重复输出同一 PID。
  const stdout = "4821\n4821\n0000\n\n  913  \nnot-a-pid\n";
  assert.deepEqual(parseLsofPids(stdout), ["4821", "913"]);
  assert.deepEqual(parseLsofPids(""), []);
  assert.deepEqual(parseLsofPids(null), []);
});

test("lsof output keeps every distinct listener when several share the port", () => {
  // 双栈同时监听时 lsof 会分别列出 IPv4 与 IPv6 两个 socket，PID 可能不同。
  assert.deepEqual(parseLsofPids("700\n701\n700\n"), ["700", "701"]);
});

test("netstat LISTENING rows keep the Windows behaviour", () => {
  const stdout = [
    "  Proto  Local Address          Foreign Address        State           PID",
    "  TCP    127.0.0.1:8188         0.0.0.0:0              LISTENING       4821",
    "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       900",
    "  TCP    127.0.0.1:8188         127.0.0.1:55123        ESTABLISHED     4821",
    "  TCP    127.0.0.1:18188        0.0.0.0:0              LISTENING       777",
  ].join("\r\n");
  assert.deepEqual(parseNetstatPids(stdout, 8188), ["4821"]);
  assert.deepEqual(parseNetstatPids(stdout, 18188), ["777"]);
  assert.deepEqual(parseNetstatPids(stdout, 9999), []);
});

test("only a detached child of ours is signalled as a process group", () => {
  // ComfyUI：启动器 spawn 时 detached:true，子进程自己是组长 → 按 -pid 杀整组，
  // 孙进程（ComfyUI 自己的子进程）不会变成孤儿。
  assert.equal(killTargetFor(4821, { groupLeader: true }), -4821);
  // 网关：spawn 时没有 detached，pid 不是组长 → 只能按单进程杀，
  // 否则 -pid 会打到别人的进程组上。
  assert.equal(killTargetFor(4821, { groupLeader: false }), 4821);
  assert.equal(killTargetFor("4821", { groupLeader: false }), 4821);
});

test("never signal pid 0, 1, or a negative group we did not create", () => {
  // 0 = 当前进程组，-1 = 所有进程，1 = launchd/init；都不是我们的子进程。
  for (const pid of [0, 1, -1, -4821, "", null, undefined, "abc", 1.5]) {
    assert.equal(killTargetFor(pid, { groupLeader: true }), null, `pid=${String(pid)} 必须被拒绝`);
  }
});

test("descendants are collected breadth-first without loops", () => {
  const tree = { 100: ["200", "300"], 200: ["400"], 300: [], 400: ["500"], 500: [] };
  const childrenOf = (pid) => tree[pid] || [];
  assert.deepEqual(collectDescendants(100, childrenOf).sort(), ["200", "300", "400", "500"]);
  // 自环也不能无限展开。
  assert.deepEqual(collectDescendants(1, () => ["1", "2"]).sort(), ["2"]);
  assert.deepEqual(collectDescendants(100, () => []), []);
});
