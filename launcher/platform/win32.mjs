// Windows 平台实现。
//
// 这里的内容是 v0.25.x 里 launcher/start.mjs 现有行为的**逐字等价搬移**：
// 命令、参数、判定条件都不改，只是换了个文件放。Windows 的行为是唯一回归基线，
// 改动这一层时必须在 Windows 上跑 launcher/test 全套。

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { killTargetFor, parseNetstatPids } from "./common.mjs";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ 端口 */

export function listenerPids(port) {
  if (!port) return [];
  const netstat = spawnSync("netstat", ["-ano"], { encoding: "utf8", windowsHide: true });
  if (netstat.status !== 0) return [];
  return parseNetstatPids(netstat.stdout, port);
}

/**
 * 某个 PID 的进程名，只用于报错文案。Windows 走 `tasklist /FI`，
 * 读不懂输出就返回空串（宁可少写一个名字，也不编一个）。
 */
export function processNameOf(pid) {
  const value = String(pid || "").trim();
  if (!/^\d+$/.test(value)) return "";
  const result = spawnSync("tasklist", ["/FI", `PID eq ${value}`, "/FO", "CSV", "/NH"], {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  if (result.status !== 0) return "";
  // CSV 首列形如 `"node.exe","1234",...`。
  const match = String(result.stdout || "").match(/^"([^"]+)"/m);
  return match ? match[1] : "";
}

/* ------------------------------------------------------------------ 进程树 */

/**
 * Windows 用 `taskkill /T` 自己处理树，不需要在 JS 里走 ppid。
 * 这里只为平台接口一致而存在，返回空数组。
 */
export function processTree(pid) {
  void pid;
  return [];
}

/**
 * 结束一个进程及其子孙。`taskkill /T /F` 是既有行为：
 * /T 结束子树，/F 强制。`groupLeader` 在 Windows 上没有意义
 * （没有进程组信号），保留参数只为接口一致。
 */
export async function terminateTree(pid, { groupLeader = false, graceMs = 0, logger = () => {} } = {}) {
  void graceMs;
  const target = killTargetFor(pid, { groupLeader: false });
  if (target === null) {
    logger(`拒绝结束进程 ${String(pid)}：不是本启动器可安全操作的目标`, "WARN");
    return { ok: false, killed: [], escalated: false };
  }
  const result = spawnSync("taskkill", ["/PID", String(target), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  if (result.status !== 0) {
    logger(`停止进程（PID ${target}）失败，可手动处理`, "WARN");
    return { ok: false, killed: [], escalated: false };
  }
  return { ok: true, killed: [String(target)], escalated: true };
}

/* --------------------------------------------------------------- 子进程 */

export function spawnOptions({ cwd, detached = false, windowsHide = false, stdio = "ignore" }) {
  return { cwd, detached, stdio, windowsHide };
}

/* ---------------------------------------------------------------- 浏览器 */

export function openBrowser(url, { logger = () => {} } = {}) {
  const comspec = process.env.ComSpec || "C:\\Windows\\System32\\cmd.exe";
  try {
    const child = spawn(comspec, ["/c", "start", "", url], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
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
 * 先试系统自带的 tar.exe（Win10 1803+），失败再退回 PowerShell 的 Expand-Archive。
 * 这是既有行为，两个分支都保留。
 */
export function extractArchive(archive, destination, { timeoutMs = 120000 } = {}) {
  const tar = process.env.SystemRoot ? path.join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
  const result = spawnSync(tar, ["-xf", archive, "-C", destination], { timeout: timeoutMs, windowsHide: true });
  if (result.status === 0) return true;
  const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
  const fallback = spawnSync(
    powershell,
    ["-NoProfile", "-Command", `Expand-Archive -LiteralPath ${quote(archive)} -DestinationPath ${quote(destination)} -Force`],
    { timeout: timeoutMs, windowsHide: true },
  );
  return fallback.status === 0;
}

/* ------------------------------------------------------------------ 硬件 */

/** Windows 上内存由 node 的 os 读取，没有 sysctl。 */
export function totalMemoryBytes() {
  return 0;
}

export function machineInfo() {
  return { model: "", chip: "" };
}

/** Windows 没有统一内存口径；由上层用 os.totalmem/freemem，这里不重复实现。 */
export function memoryUsage() {
  return null;
}

/* ------------------------------------------------------- ComfyUI 安装布局 */

export function mainPyCandidates(dir) {
  return [
    path.join(dir, "ComfyUI", "main.py"),
    path.join(dir, "main.py"),
    path.join(dir, "resources", "ComfyUI", "main.py"),
  ];
}

/** 现有 15 个 `python.exe` 候选，顺序一字不改。 */
export function pythonCandidates(dir, mainPy) {
  return [
    path.join(dir, "python_embeded", "python.exe"),
    path.join(dir, "python_embedded", "python.exe"),
    path.join(dir, "python", "python.exe"),
    path.join(dir, "env", "python.exe"),
    path.join(dir, "env", "python", "python.exe"),
    path.join(dir, "env", "Scripts", "python.exe"),
    path.join(dir, "venv", "Scripts", "python.exe"),
    path.join(dir, ".venv", "Scripts", "python.exe"),
    path.join(dir, "Scripts", "python.exe"),
    path.join(dir, "..", "python", "python.exe"),
    path.join(dir, "..", "env", "python.exe"),
    path.join(dir, "..", "env", "python", "python.exe"),
    path.join(dir, "..", "env", "Scripts", "python.exe"),
    path.join(dir, "..", "python_embeded", "python.exe"),
    mainPy ? path.join(path.dirname(mainPy), "..", "python_embeded", "python.exe") : "",
  ].filter(Boolean);
}

export function electronCandidates(dir) {
  return [path.join(dir, "ComfyUI.exe"), path.join(dir, "ComfyUI Desktop.exe")];
}

/** 启动脚本候选：目录只认 `.bat`/`.cmd`，排序规则与原来一致。 */
export function scriptCandidates(dir, mainPy) {
  void mainPy;
  const rank = (name) => (/^run_nvidia_gpu\.bat$/i.test(name) ? 0 : /^run.*\.(bat|cmd)$/i.test(name) ? 1 : /(启动|一键|开始|start|launch)/i.test(name) ? 2 : 3);
  const bases = [dir];
  const parent = path.dirname(dir);
  if (parent && parent !== path.parse(dir).root) bases.push(parent);
  const found = [];
  for (const base of bases) {
    let list = [];
    try {
      list = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      continue;
    }
    const bats = list
      .filter((entry) => entry.isFile() && /\.(bat|cmd)$/i.test(entry.name))
      .sort((a, b) => rank(a.name) - rank(b.name));
    for (const entry of bats) found.push(path.join(base, entry.name));
  }
  return found;
}

/** Windows 上的 Electron 兜底：目录里任意名字带 comfy 的 .exe。 */
export function fallbackElectronExe(dir, entries) {
  const exe = (entries || []).find((entry) => entry.isFile() && /\.exe$/i.test(entry.name) && /comfy/i.test(entry.name));
  return exe ? path.join(dir, exe.name) : "";
}
