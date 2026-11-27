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

// 这是行为级用例：真的 spawn 一个 detached 子进程，让它再 spawn 一个孙进程，
// 然后断言 terminateTree 把整组带走，而不是只杀父进程留一个孤儿。
// Windows 没有进程组信号，跳过（那边由 taskkill /T 负责，另有用例覆盖解析部分）。
const posixOnly = process.platform === "win32" ? "Windows 用 taskkill /T 结束树，本用例只覆盖 POSIX 进程组" : false;

test("terminating a detached child takes its grandchild with it", { skip: posixOnly }, async () => {
  const { spawn } = await import("node:child_process");
  const { terminateTree } = await import("../platform/posix.mjs");
  const fsp = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");

  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "killtree-"));
  const grandchildPidFile = path.join(dir, "grandchild.pid");
  // 父进程 spawn 一个长跑孙进程并把它的 pid 写盘，自己也在 sleep。
  const parentScript = `
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 600000)"], { stdio: "ignore" });
    fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(child.pid));
    setTimeout(() => {}, 600000);
  `;
  const parent = spawn(process.execPath, ["-e", parentScript], { detached: true, stdio: "ignore" });
  parent.unref();

  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  let grandchildPid = 0;
  try {
    for (let i = 0; i < 100 && !grandchildPid; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      try {
        grandchildPid = Number((await fsp.readFile(grandchildPidFile, "utf8")).trim()) || 0;
      } catch {
        /* 还没写出来 */
      }
    }
    assert.ok(grandchildPid > 0, "孙进程应当已经起来");
    assert.ok(alive(grandchildPid), "孙进程起来时应当是活的");

    const result = await terminateTree(parent.pid, { groupLeader: true, graceMs: 4000, logger: () => {} });
    assert.equal(result.ok, true);

    // 宽限后再确认：父与孙都不在了。
    for (let i = 0; i < 40; i += 1) {
      if (!alive(grandchildPid) && !alive(parent.pid)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(alive(parent.pid), false, "父进程应当已被结束");
    assert.equal(alive(grandchildPid), false, "孙进程不能变成孤儿");
  } finally {
    // 用例失败也不要留垃圾进程。
    for (const pid of [grandchildPid, parent.pid]) {
      if (pid && alive(pid)) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          /* 已经不是组长了 */
        }
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* 已经没了 */
        }
      }
    }
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("a foreign process is not killed when it is not a group we created", { skip: posixOnly }, async () => {
  const { spawn } = await import("node:child_process");
  const { terminateTree } = await import("../platform/posix.mjs");

  // 一个**不是** detached 的子进程：它和测试进程同一个进程组。
  // 按组杀会打到我们自己，所以必须只杀单进程 —— 这条用例就是防这个事故。
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 600000)"], { stdio: "ignore" });
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  try {
    assert.ok(alive(child.pid));
    const result = await terminateTree(child.pid, { groupLeader: false, graceMs: 3000, logger: () => {} });
    assert.equal(result.ok, true);
    for (let i = 0; i < 40; i += 1) {
      if (!alive(child.pid)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(alive(child.pid), false, "目标子进程应当被结束");
    // 关键断言：我们自己还活着（没有被 -pid 打到本组）。
    assert.ok(alive(process.pid), "绝不能把测试进程自己一起杀了");
  } finally {
    if (alive(child.pid)) {
      try {
        process.kill(child.pid, "SIGKILL");
      } catch {
        /* 已经没了 */
      }
    }
  }
});

// 组长先退出、孙进程忽略 SIGTERM：只检查组长 pid 会误判成「清理干净」。
// 必须问整个进程组还在不在，并在宽限后升级到 SIGKILL。
test("a grandchild that ignores SIGTERM is still killed after the grace period", { skip: posixOnly }, async () => {
  const { spawn } = await import("node:child_process");
  const { terminateTree } = await import("../platform/posix.mjs");
  const fsp = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");

  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "killtree-hang-"));
  const pidFile = path.join(dir, "gc.pid");
  const readyFile = path.join(dir, "gc.ready");
  // 孙进程忽略 SIGTERM，只有 SIGKILL 能带走它。
  //
  // readyFile 是必须的：SIGTERM 的默认动作是终止进程，而「忽略 SIGTERM」要靠
  // 进程自己装上 handler。如果在 handler 装好之前就把信号打过去，孙进程会按默认
  // 动作死掉 —— 于是 stillRunning() 立刻为 false、不会升级到 SIGKILL，
  // 这条用例就随机红（基线分支上 20 次里能红 18 次）。孙进程装好 handler 后
  // 才写 readyFile，测试等它出现再动手。
  const parentScript = `
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    const child = spawn(
      process.execPath,
      ["-e", "process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(" + JSON.stringify(${JSON.stringify(readyFile)}) + ", 'ready');setTimeout(()=>{},600000)"],
      { stdio: "ignore" },
    );
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    setTimeout(() => {}, 600000);
  `;
  const parent = spawn(process.execPath, ["-e", parentScript], { detached: true, stdio: "ignore" });
  parent.unref();

  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  let grandchildPid = 0;
  try {
    for (let i = 0; i < 100 && !grandchildPid; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      try {
        grandchildPid = Number((await fsp.readFile(pidFile, "utf8")).trim()) || 0;
      } catch {
        /* 还没写出来 */
      }
    }
    assert.ok(grandchildPid > 0);

    // 等孙进程真的装好「忽略 SIGTERM」的 handler，否则测的是默认动作而不是升级。
    for (let i = 0; i < 100; i += 1) {
      if (await fsp.readFile(readyFile, "utf8").then(() => true, () => false)) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const result = await terminateTree(parent.pid, { groupLeader: true, graceMs: 1200, logger: () => {} });
    assert.equal(result.ok, true);
    assert.equal(result.escalated, true, "孙进程忽略 SIGTERM 时必须升级到 SIGKILL");

    for (let i = 0; i < 40; i += 1) {
      if (!alive(grandchildPid)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(alive(grandchildPid), false, "忽略 SIGTERM 的孙进程也必须被清掉");
  } finally {
    for (const pid of [grandchildPid, parent.pid]) {
      if (pid && alive(pid)) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          /* ignore */
        }
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* ignore */
        }
      }
    }
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
