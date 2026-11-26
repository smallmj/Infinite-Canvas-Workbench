// macOS / POSIX 平台实现。
//
// 这里只放「怎么在这个平台上做同一件事」，不做业务判断：
// 上层（start.mjs）决定「什么时候查端口、什么时候杀、什么时候解压」。

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { collectDescendants, killTargetFor, parseLsofPids, parseVmStatMemory } from "./common.mjs";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ 端口 */

/**
 * 哪个进程在监听这个端口。
 * `lsof -nP -iTCP:<port> -sTCP:LISTEN -t` 只吐 PID，`-n`/`-P` 关掉反解与端口名。
 * 多个 PID 时逐个返回，去重交给 parseLsofPids。
 */
export function listenerPids(port) {
  if (!port) return [];
  const result = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" });
  if (result.status !== 0) return [];
  return parseLsofPids(result.stdout);
}

/**
 * 某个 PID 的可执行文件名，只用于报错文案（「3000 被谁占用」要能说出是谁）。
 * 拿不到就返回空串 —— 宁可少写一个名字，也不编一个。
 */
export function processNameOf(pid) {
  const value = String(pid || "").trim();
  if (!/^\d+$/.test(value)) return "";
  const result = spawnSync("ps", ["-p", value, "-o", "comm="], { encoding: "utf8", timeout: 3000 });
  if (result.status !== 0) return "";
  const text = String(result.stdout || "").trim();
  if (!text) return "";
  // `ps -o comm=` 给的是完整路径或命令名，只留最后一段。
  return path.basename(text);
}

/* ------------------------------------------------------------------ 进程树 */

/** 一次性读出 pid/ppid 表，避免为每个节点各跑一次 ps。 */
function processTable() {
  const result = spawnSync("ps", ["-Ao", "pid=,ppid="], { encoding: "utf8" });
  if (result.status !== 0) return new Map();
  const children = new Map();
  for (const line of String(result.stdout || "").split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (!match) continue;
    const [, pid, ppid] = match;
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  return children;
}

/** 某个 PID 的全部后代（递归，去掉自己）。 */
export function processTree(pid) {
  const table = processTable();
  return collectDescendants(pid, (current) => table.get(current) || []);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function signal(target) {
  try {
    process.kill(target, "SIGTERM");
    return true;
  } catch {
    return false;
  }
}

function signalHard(target) {
  try {
    process.kill(target, "SIGKILL");
    return true;
  } catch {
    return false;
  }
}

/**
 * 结束一个进程及其子孙。
 *
 * - `groupLeader: true`（启动器用 `detached: true` 拉起的 ComfyUI）：pid 就是进程组号，
 *   对 `-pid` 发信号，整组一起走，孙进程不会变成孤儿。
 * - `groupLeader: false`（接管来的、或非 detached 拉起的）：不能碰进程组（那会打到
 *   启动器自己的组），改成在 ppid 树上找子孙，逐个发信号。
 *
 * 先 SIGTERM 给宽限，还活着再 SIGKILL。返回实际发过信号的 PID。
 */
export async function terminateTree(pid, { groupLeader = false, graceMs = 4000, logger = () => {} } = {}) {
  const target = killTargetFor(pid, { groupLeader });
  if (target === null) {
    logger(`拒绝结束进程 ${String(pid)}：不是本启动器可安全操作的目标`, "WARN");
    return { ok: false, killed: [], escalated: false };
  }
  const own = String(pid);
  const descendants = groupLeader ? [] : processTree(own);
  const members = groupLeader ? [own] : [own, ...descendants];

  // 按组杀时不能只看组长死没死：组长先退出而孙进程忽略 SIGTERM 是常见情形，
  // 只看 pid 会把它当成「已清理干净」。这里直接问整个进程组还在不在。
  const stillRunning = () => {
    if (groupLeader) {
      try {
        process.kill(-Number(own), 0);
        return true;
      } catch {
        return false;
      }
    }
    return members.some((member) => alive(Number(member)));
  };

  signal(target);
  if (!groupLeader) for (const child of descendants.reverse()) signal(Number(child));

  const deadline = Date.now() + Math.max(0, graceMs);
  while (Date.now() < deadline) {
    if (!stillRunning()) return { ok: true, killed: members, escalated: false };
    await delay(100);
  }

  // 宽限用完还活着：整组或逐个强杀。
  let escalated = false;
  if (stillRunning()) {
    escalated = true;
    if (groupLeader) signalHard(target);
    else {
      for (const member of [...members].reverse()) signalHard(Number(member));
      signalHard(Number(own));
    }
  }
  return { ok: true, killed: members, escalated };
}

/* --------------------------------------------------------------- 子进程 */

/**
 * 拉起执行端/网关用的 spawn 选项。
 * 执行端要 `detached: true`：它得成为进程组组长，之后按组杀。
 */
export function spawnOptions({ cwd, detached = false, windowsHide = false, stdio = "ignore" }) {
  void windowsHide;
  return { cwd, detached, stdio };
}

/* ---------------------------------------------------------------- 浏览器 */

/** 用系统 `open` 开默认浏览器；不走 cmd，也不拼 shell 字符串。 */
export function openBrowser(url, { logger = () => {} } = {}) {
  try {
    const child = spawn("open", [url], { detached: true, stdio: "ignore" });
    child.on("error", (err) => logger(`打开浏览器失败：${err.message}`, "WARN"));
    child.unref();
    return true;
  } catch (error) {
    logger(`打开浏览器失败：${error.message}`, "WARN");
    return false;
  }
}

/* ------------------------------------------------------------------ 解压 */

/**
 * 解压 zip/tar.gz 到目录。
 * mac 没有 Expand-Archive，系统自带的 `tar` 认得 zip（libarchive），
 * 所以一条 `tar -xf` 覆盖两种包。
 */
export function extractArchive(archive, destination, { timeoutMs = 120000 } = {}) {
  fs.mkdirSync(destination, { recursive: true });
  const result = spawnSync("tar", ["-xf", String(archive), "-C", String(destination)], { timeout: timeoutMs });
  return result.status === 0;
}

/* ------------------------------------------------------------------ 硬件 */

/** 统一内存总量（字节）。mac 上没有独立显存，用这个替换显存口径。 */
export function totalMemoryBytes() {
  const result = spawnSync("sysctl", ["-n", "hw.memsize"], { encoding: "utf8", timeout: 3000 });
  if (result.status !== 0) return 0;
  const value = Number(String(result.stdout || "").trim());
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * 已用 / 可用内存，Activity Monitor 口径（active + wired + compressed）。
 * 读不到就返回 null，让上层决定怎么降级 —— 不编数字。
 */
export function memoryUsage(totalBytes) {
  const total = Number(totalBytes) > 0 ? Number(totalBytes) : totalMemoryBytes();
  const result = spawnSync("vm_stat", [], { encoding: "utf8", timeout: 3000 });
  if (result.status !== 0) return null;
  return parseVmStatMemory(result.stdout, total);
}

/** 机器型号与芯片名，用于面板上说明「这是什么机器」。读不到就返回空串。 */
export function machineInfo() {
  const read = (key) => {
    const result = spawnSync("sysctl", ["-n", key], { encoding: "utf8", timeout: 3000 });
    return result.status === 0 ? String(result.stdout || "").trim() : "";
  };
  return { model: read("hw.model"), chip: read("machdep.cpu.brand_string") };
}

/* ------------------------------------------------------- ComfyUI 安装布局 */

/** 这台平台上 ComfyUI 本体可能放在安装目录的哪些相对位置。 */
export function mainPyCandidates(dir) {
  return [
    path.join(dir, "ComfyUI", "main.py"),
    path.join(dir, "main.py"),
    path.join(dir, "resources", "ComfyUI", "main.py"),
  ];
}

/**
 * 解释器候选。mac 上是 venv 的 `bin/python3` / `bin/python`，
 * 没有 `python.exe`，也没有 `Scripts/`。
 *
 * 顺序即优先级：先找与 main.py 同目录的 venv（Desktop 实例就是这样：
 * `ComfyUI/ComfyUI/.venv/bin/python3`），再往安装根找。
 */
export function pythonCandidates(dir, mainPy) {
  const mainDir = mainPy ? path.dirname(mainPy) : "";
  const venvNames = [".venv", "venv"];
  const candidates = [];
  const pushVenv = (base) => {
    if (!base) return;
    for (const name of venvNames) {
      candidates.push(path.join(base, name, "bin", "python3"));
      candidates.push(path.join(base, name, "bin", "python"));
    }
  };
  if (mainDir) {
    pushVenv(mainDir);
    // Desktop 形态：main.py 在 `<root>/ComfyUI/`，venv 也常由 Desktop 放在安装根。
    pushVenv(path.dirname(mainDir));
    // 也有把标准 venv 建在 main.py 的上层（`<root>/ComfyUI/main.py` + `<root>/venv`）。
    candidates.push(path.join(mainDir, "..", "standalone-env", "bin", "python3"));
  }
  pushVenv(dir);
  candidates.push(
    path.join(dir, "standalone-env", "bin", "python3"),
    path.join(dir, "..", "standalone-env", "bin", "python3"),
    path.join(dir, "bin", "python3"),
    path.join(dir, "python", "bin", "python3"),
    path.join(dir, "..", "venv", "bin", "python3"),
    path.join(dir, "..", ".venv", "bin", "python3"),
  );
  return candidates.map((value) => path.normalize(value));
}

/** Electron / .app 启动器。mac 上**不**用它拉起（必须无窗口），保留字段以便识别形态。 */
export function electronCandidates(dir) {
  void dir;
  return [];
}

/** 启动脚本。mac 上没有 .bat/.cmd；这里不返回候选，避免去执行不明 shell 脚本。 */
export function scriptCandidates(dir, mainPy) {
  void dir;
  void mainPy;
  return [];
}

/** mac 上没有「任意 comfy 命名的 .exe」这种兜底。 */
export function fallbackElectronExe(dir, entries) {
  void dir;
  void entries;
  return "";
}
