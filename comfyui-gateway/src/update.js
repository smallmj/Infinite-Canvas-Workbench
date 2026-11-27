import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { applyMacAppUpdate, macLayout } from "./update-mac.js";

import {
  applyPatchFiles,
  downloadPatch,
  extractPatch,
  isProtectedPath,
  listFiles,
  PATCH_DELETE_LIST,
  readPatchDeleteList,
  resolvePayloadRoot,
  sha256File,
  updateError,
  writeMarkerAtomic as writeUpdateMarkerAtomic,
} from "./patch-archive.js";

export { isProtectedPath, sha256File } from "./patch-archive.js";

const execFileAsync = promisify(execFile);
let applying = false;
let updateProgress = { phase: "idle", percent: 0, downloaded: 0, total: 0, speed: 0, message: "", updatedAt: 0 };

function setUpdateProgress(patch) {
  updateProgress = { ...updateProgress, ...patch, updatedAt: Date.now() };
}

export function getUpdateProgress() {
  return { ...updateProgress };
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function cleanVersion(value) {
  return String(value || "").trim();
}

function parseVersion(value) {
  const match = cleanVersion(value).match(/^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return 0;
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  return 0;
}

function isGitRepo(config) {
  return fs.existsSync(path.join(config.appRoot, ".git"));
}

// 启动器每次启动都会重写这个文件；它被 git 跟踪时会让所有 git 安装永远显示“未提交修改”。
const RUNTIME_DIRTY_PATHS = ["infinite-canvas/web/dist/config.js"];

function isRuntimeDirtyPath(relative) {
  return RUNTIME_DIRTY_PATHS.includes(String(relative || "").replace(/\\/g, "/").replace(/^\/+/, ""));
}

function parseGitStatusPaths(output) {
  return String(output || "")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => {
      let relative = line.slice(3).trim();
      if (relative.startsWith('"') && relative.endsWith('"')) relative = relative.slice(1, -1);
      const rename = relative.lastIndexOf(" -> ");
      if (rename >= 0) relative = relative.slice(rename + 4);
      return relative.replace(/\\/g, "/");
    })
    .filter(Boolean);
}

const WORKFLOW_BASELINE_FILE = "comfyui-gateway/workflow-baseline.json";

function isWorkflowJson(relative) {
  const normalized = String(relative || "").replace(/\\/g, "/");
  return /^comfyui-gateway\/workflows\/[^/]+\.json$/i.test(normalized) && !/^comfyui-gateway\/workflows\/registry\.json$/i.test(normalized);
}

// v0.22.11 及更早的更新器会先备份再覆盖 workflows。
// 新版本启动时用官方基线判断备份里哪些是用户改过的，自动恢复，避免升级后又丢 Z/K 的路径修复。
export async function recoverWorkflowBackups(config) {
  const baselinePath = path.join(config.rootDir, "workflow-baseline.json");
  let baseline;
  try {
    baseline = JSON.parse(await fsp.readFile(baselinePath, "utf8"));
  } catch {
    return { restored: [] };
  }
  const backupRoot = path.join(config.appRoot, ".update-backup", String(config.version || ""));
  const workflowsBackup = path.join(backupRoot, "comfyui-gateway", "workflows");
  if (!fs.existsSync(workflowsBackup)) return { restored: [] };
  const marker = path.join(backupRoot, ".workflow-recovery.json");
  if (fs.existsSync(marker)) return { restored: [] };
  const officialDir = path.join(backupRoot, "official-new");
  const restored = [];
  const entries = await fsp.readdir(workflowsBackup, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".json") || /^registry\.json$/i.test(entry.name)) continue;
    const relative = `comfyui-gateway/workflows/${entry.name}`;
    const backupFile = path.join(workflowsBackup, entry.name);
    const liveFile = path.join(config.appRoot, ...relative.split("/"));
    if (!fs.existsSync(liveFile)) continue;
    const backupHash = await sha256File(backupFile);
    const known = Array.isArray(baseline.previous?.[relative]) ? baseline.previous[relative] : [];
    if (known.includes(backupHash)) continue;
    const liveHash = await sha256File(liveFile);
    if (liveHash === backupHash) continue;
    const officialFile = path.join(officialDir, ...relative.split("/"));
    await fsp.mkdir(path.dirname(officialFile), { recursive: true });
    await fsp.copyFile(liveFile, officialFile);
    await fsp.copyFile(backupFile, liveFile);
    restored.push(relative);
  }
  await fsp.mkdir(backupRoot, { recursive: true });
  await fsp.writeFile(marker, JSON.stringify({ at: new Date().toISOString(), restored }, null, 2), "utf8");
  return { restored };
}

function git(config, args, timeoutMs = config.updateFetchTimeoutMs) {
  return execFileAsync("git", ["-C", config.appRoot, ...args], {
    cwd: config.appRoot,
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
}

function describeGitError(error) {
  return String(error?.stderr || error?.stdout || error?.message || "git 命令失败").trim();
}

function readLocalManifest(config) {
  const manifest = readJson(config.updateManifestPath);
  return manifest && typeof manifest === "object" ? manifest : null;
}

function readCurrentVersion(config) {
  const appVersion = readText(path.join(config.appRoot, "VERSION"));
  if (appVersion) return cleanVersion(appVersion);
  const canvasVersion = readText(path.join(config.appRoot, "infinite-canvas", "VERSION"));
  if (canvasVersion) return cleanVersion(canvasVersion);
  return cleanVersion(readLocalManifest(config)?.version) || "v0.0.0";
}

async function resolveBranch(config) {
  const remote = config.updateRemote;
  const candidates = [];
  if (config.updateBranch) candidates.push(config.updateBranch);
  try {
    const { stdout } = await git(config, ["symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`], 3000);
    const head = stdout.trim().replace(new RegExp(`^${remote}/`), "");
    if (head) candidates.push(head);
  } catch {
    // origin/HEAD 不存在时按 main/master 探测。
  }
  candidates.push("main", "master");
  const seen = new Set();
  for (const branch of candidates) {
    if (!branch || seen.has(branch)) continue;
    seen.add(branch);
    try {
      await git(config, ["rev-parse", "--verify", `refs/remotes/${remote}/${branch}`], 3000);
      return branch;
    } catch {
      // 试下一个分支。
    }
  }
  return config.updateBranch || "main";
}

async function readRemoteManifest(config, branch) {
  await git(config, ["fetch", "--quiet", "--prune", config.updateRemote, branch], config.updateFetchTimeoutMs);
  const ref = `${config.updateRemote}/${branch}`;
  try {
    const { stdout } = await git(config, ["show", `${ref}:update.json`], 10000);
    const manifest = JSON.parse(stdout);
    if (!manifest?.version) throw new Error("update.json 缺少 version");
    return manifest;
  } catch (error) {
    try {
      const { stdout } = await git(config, ["show", `${ref}:infinite-canvas/VERSION`], 10000);
      const version = stdout.trim();
      if (version) return { version };
    } catch {
      // 落到下面的统一错误。
    }
    throw error;
  }
}

async function readRemoteManifestNoFetch(config, branch) {
  try {
    const ref = `${config.updateRemote}/${branch}`;
    const { stdout } = await git(config, ["show", `${ref}:update.json`], 5000);
    const manifest = JSON.parse(stdout);
    return manifest?.version ? manifest : null;
  } catch {
    return null;
  }
}

async function fetchManifestUrl(config) {
  const urls = [config.updateManifestUrl, config.updateManifestUrlBackup].filter(Boolean);
  if (!urls.length) throw new Error("未配置更新清单地址");
  const errors = [];
  for (const url of urls) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(config.updateFetchTimeoutMs),
        headers: { Accept: "application/json" },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const manifest = await response.json();
      if (!manifest?.version) throw new Error("update.json 缺少 version");
      return manifest;
    } catch (error) {
      errors.push(`${new URL(url).hostname}: ${error.message}`);
    }
  }
  throw new Error(`更新清单不可用（${errors.join("；")}）`);
}

async function syncLocalManifest(config) {
  if (!config.updateManifestUrl) return;
  try {
    const manifest = await fetchManifestUrl(config);
    await fsp.writeFile(config.updateManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  } catch {
    // 本地清单只用于离线展示；下载失败不应让已完成的更新回滚。
  }
}

async function applyArchivePatch(config, { patch, version, dryRun = false }) {
  if (!patch?.url || !patch?.sha256) throw updateError("更新清单缺少代码补丁", "patch_missing");
  const staging = path.join(config.appRoot, ".update", version);
  const backupDir = path.join(config.appRoot, ".update-backup", version);
  const archive = path.join(staging, "patch.zip");
  const payload = path.join(staging, "payload");
  await fsp.mkdir(staging, { recursive: true });
  setUpdateProgress({ phase: "downloading", percent: 0, downloaded: 0, total: Number(patch.size) || 0, speed: 0, message: "" });
  let downloaded = 0;
  try {
    downloaded = await downloadPatch(patch.url, archive, Number(patch.size) || 0, config.updateApplyTimeoutMs || 600000, ({ downloaded: received, total, speed }) => {
      setUpdateProgress({
        phase: "downloading",
        downloaded: received,
        total,
        speed,
        percent: total ? Math.min(84, Math.round((received / total) * 84)) : 0,
      });
    });
    if (patch.size && downloaded !== Number(patch.size)) throw updateError(`补丁大小不一致（${downloaded} / ${patch.size}）`, "patch_size_mismatch");
    setUpdateProgress({ phase: "verifying", percent: 86, downloaded, total: Number(patch.size) || downloaded, speed: 0 });
    const digest = await sha256File(archive);
    if (digest.toLowerCase() !== String(patch.sha256).toLowerCase()) throw updateError("补丁 SHA256 校验失败", "patch_hash_mismatch");
    setUpdateProgress({ phase: "extracting", percent: 90, speed: 0 });
    await extractPatch(archive, payload);

    const { payloadRoot, files } = await resolvePayloadRoot(payload);
    const deleteList = await readPatchDeleteList(payloadRoot);
    const deleteSet = new Set(deleteList.map((rel) => rel.toLowerCase()));
    const candidates = files.filter(
      (file) => !isProtectedPath(file.rel) && file.rel !== PATCH_DELETE_LIST && !deleteSet.has(file.rel.toLowerCase()),
    );
    let workflowBaseline = null;
    try {
      const baselineFile = files.find((file) => file.rel === WORKFLOW_BASELINE_FILE);
      if (baselineFile) workflowBaseline = JSON.parse(await fsp.readFile(baselineFile.full, "utf8"));
    } catch {
      workflowBaseline = null;
    }
    if (!candidates.length && !deleteList.length) throw updateError("补丁内没有可更新的文件", "patch_empty");
    if (dryRun) return { files: candidates.map((file) => file.rel), deleted: deleteList };

    const pendingFile = path.join(backupDir, ".pending.json");
    const completeFile = path.join(backupDir, ".complete.json");
    const candidateFiles = candidates.map((file) => file.rel);
    const existing = [];
    for (const relative of candidateFiles) {
      const target = path.resolve(config.appRoot, relative);
      if (!target.startsWith(`${path.resolve(config.appRoot)}${path.sep}`)) continue;
      if (fs.existsSync(target)) existing.push(relative);
    }
    const launcherFiles = [...new Set([...candidateFiles, ...deleteList].filter((relative) => relative.startsWith("launcher/")))];
    const launcherBefore = new Map();
    for (const relative of launcherFiles) {
      const target = path.resolve(config.appRoot, relative);
      launcherBefore.set(relative, fs.existsSync(target) ? await sha256File(target) : null);
    }
    await fsp.mkdir(backupDir, { recursive: true });
    await writeUpdateMarkerAtomic(pendingFile, { version, startedAt: new Date().toISOString(), files: candidateFiles, deleteList, existing });

    setUpdateProgress({ phase: "applying", percent: 95, speed: 0 });

    // 官方基线和本地不一致 = 用户改过模型路径/TRT/编码；保留本地，更新后仍可用。
    const decide = async (relative, { target }) => {
      if (!workflowBaseline || !isWorkflowJson(relative) || !fs.existsSync(target)) return "write";
      const localHash = await sha256File(target);
      const known = Array.isArray(workflowBaseline.previous?.[relative]) ? workflowBaseline.previous[relative] : [];
      return known.includes(localHash) ? "write" : "preserve";
    };
    let applied;
    try {
      applied = await applyPatchFiles({ appRoot: config.appRoot, backupDir, payloadRoot, files: candidates, deleteList, decide });
    } catch (error) {
      await fsp.rm(pendingFile, { force: true }).catch(() => {});
      throw error;
    }
    const { preserved } = applied;
    let launcherChanged = false;
    for (const relative of launcherFiles) {
      const target = path.resolve(config.appRoot, relative);
      const after = fs.existsSync(target) ? await sha256File(target) : null;
      if (after !== launcherBefore.get(relative)) {
        launcherChanged = true;
        break;
      }
    }
    await syncLocalManifest(config);
    await writeUpdateMarkerAtomic(completeFile, { version, finishedAt: new Date().toISOString(), files: candidateFiles, deleted: deleteList });
    await fsp.rm(pendingFile, { force: true }).catch(() => {});
    await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
    setUpdateProgress({ phase: "done", percent: 100, speed: 0, message: "更新完成" });
    return { files: candidates.map((file) => file.rel), deleted: deleteList, changedFiles: candidates.length, preserved, launcherChanged };
  } finally {
    await fsp.rm(payload, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Compare the local manifest with the remote/tracking manifest.
 * A git install fetches only when fetchRemote is true; a plain archive install can use UPDATE_MANIFEST_URL.
 */
// 更新进程在复制文件中途被杀时，.pending.json 会留下；启动/健康检查可据此提示。
export async function detectInterruptedUpdate(config) {
  const root = path.join(config.appRoot, ".update-backup");
  let entries = [];
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return { pending: false };
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const backupDir = path.join(root, entry.name);
    const pendingFile = path.join(backupDir, ".pending.json");
    const completeFile = path.join(backupDir, ".complete.json");
    if (!fs.existsSync(pendingFile)) continue;
    if (fs.existsSync(completeFile)) continue;
    try {
      const pending = JSON.parse(await fsp.readFile(pendingFile, "utf8"));
      return {
        pending: true,
        version: String(pending.version || entry.name),
        currentVersion: String(config.version || ""),
        backupDir,
        files: Array.isArray(pending.files) ? pending.files : [],
        deleteList: Array.isArray(pending.deleteList) ? pending.deleteList : [],
        existing: Array.isArray(pending.existing) ? pending.existing : [],
        startedAt: pending.startedAt || "",
      };
    } catch {
      return {
        pending: true,
        version: entry.name,
        currentVersion: String(config.version || ""),
        backupDir,
        files: [],
        deleteList: [],
        existing: [],
        startedAt: "",
        unreadable: true,
      };
    }
  }
  return { pending: false };
}

// 手动恢复入口：只回滚 pending 记录的补丁文件，不碰 data/models/config。
export async function restoreInterruptedUpdate(config) {
  const info = await detectInterruptedUpdate(config);
  if (!info.pending) return { restored: false, reason: "没有待恢复的更新" };
  if (info.unreadable) {
    return {
      restored: false,
      unreadable: true,
      version: info.version,
      reason: "待恢复记录损坏，已保留 .pending.json 和备份现场；请人工检查后再恢复",
    };
  }
  const root = path.resolve(config.appRoot);
  const backupRoot = path.resolve(info.backupDir);
  let restored = 0;
  let removed = 0;
  const existing = new Set(info.existing);
  for (const relative of info.files) {
    const target = path.resolve(root, relative);
    if (!target.startsWith(`${root}${path.sep}`)) continue;
    const backup = path.resolve(backupRoot, relative);
    if (!backup.startsWith(`${backupRoot}${path.sep}`)) continue;
    if (fs.existsSync(backup)) {
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.copyFile(backup, target);
      restored += 1;
    } else if (!existing.has(relative) && fs.existsSync(target)) {
      await fsp.rm(target, { force: true });
      removed += 1;
    }
  }
  for (const relative of info.deleteList) {
    const target = path.resolve(root, relative);
    if (!target.startsWith(`${root}${path.sep}`)) continue;
    const backup = path.resolve(backupRoot, relative);
    if (!backup.startsWith(`${backupRoot}${path.sep}`) || !fs.existsSync(backup)) continue;
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.copyFile(backup, target);
    restored += 1;
  }
  await fsp.writeFile(path.join(info.backupDir, ".recovered.json"), JSON.stringify({ at: new Date().toISOString(), restored, removed }, null, 2), "utf8").catch(() => {});
  await fsp.rm(path.join(info.backupDir, ".pending.json"), { force: true }).catch(() => {});
  return { restored: true, version: info.version, files: restored, removed };
}

export async function checkForUpdate(config, { fetchRemote = false } = {}) {
  const currentVersion = readCurrentVersion(config);
  // mac 的 .app：产物里没有 .git，走的仍然是 archive 路径，但「怎么落地」不一样
  // （原地换 payload + 自动重新拉起），所以对外明确报一个 installMode。
  const layout = macLayout({ appRoot: config.appRoot, platform: config.platform || process.platform });
  const macBundle = config.macAppBundle === true || layout.inBundle;
  const installType = isGitRepo(config) ? "git" : "archive";
  const warnings = [];
  let manifest = readLocalManifest(config);
  let source = manifest ? "local" : "none";
  let dirty = false;
  let dirtyFiles = [];
  let ignoredDirtyFiles = [];
  let gitError = "";
  let branch = config.updateBranch;

  if (installType === "git") {
    branch = await resolveBranch(config);
    try {
      const status = await git(config, ["status", "--porcelain", "--untracked-files=no"], 8000);
      const changedPaths = parseGitStatusPaths(status.stdout);
      ignoredDirtyFiles = changedPaths.filter(isRuntimeDirtyPath);
      dirtyFiles = changedPaths.filter((relative) => !isRuntimeDirtyPath(relative));
      dirty = dirtyFiles.length > 0;
    } catch (error) {
      gitError = describeGitError(error);
      dirty = true;
      warnings.push(`无法读取 Git 状态：${gitError}`);
    }

    if (fetchRemote) {
      try {
        manifest = await readRemoteManifest(config, branch);
        source = "git";
      } catch (error) {
        warnings.push(`无法获取远端更新：${describeGitError(error)}`);
      }
    } else {
      const remoteManifest = await readRemoteManifestNoFetch(config, branch);
      if (remoteManifest) {
        manifest = remoteManifest;
        source = "git-tracking";
      }
    }
  } else if (fetchRemote && config.updateManifestUrl) {
    try {
      manifest = await fetchManifestUrl(config);
      source = "url";
    } catch (error) {
      warnings.push(`无法获取更新清单：${error.message}`);
    }
  }

  const latestVersion = cleanVersion(manifest?.version) || currentVersion;
  const updateAvailable = compareVersions(latestVersion, currentVersion) > 0;
  let patch = null;
  const rawPatch = manifest?.patch && typeof manifest.patch === "object" ? manifest.patch : null;
  if (rawPatch?.url && rawPatch?.sha256) {
    try {
      patch = {
        url: new URL(String(rawPatch.url), config.updateManifestUrl || config.updateManifestUrlBackup || "https://modelscope.cn").toString(),
        sha256: String(rawPatch.sha256),
        size: Number(rawPatch.size) || 0,
      };
    } catch {
      patch = null;
    }
  }
  const patchAvailable = Boolean(patch);
  let applyReason = "";
  if (!config.updateEnabled) applyReason = "自动更新已关闭";
  else if (!updateAvailable) applyReason = "已是最新版本";
  else if (installType === "git" && gitError) applyReason = `Git 不可用：${gitError}`;
  else if (installType === "git" && dirty) applyReason = "工作区有未提交的修改，已拒绝自动更新";
  else if (installType !== "git" && !patchAvailable) applyReason = "当前安装不是 Git 克隆，且此版本没有代码补丁；请下载完整包";

  const canApply = config.updateEnabled && updateAvailable && (installType === "git" ? !dirty && !gitError : patchAvailable);
  // 真脏或 Git 不可用时，仍可用已签名的代码补丁强制更新；补丁只覆盖程序文件。
  const forceAvailable = Boolean(config.updateEnabled && updateAvailable && installType === "git" && patchAvailable && (dirty || gitError));
  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    currentVersion,
    latestVersion,
    updateAvailable,
    canApply,
    applyReason,
    installType,
    source,
    dirty,
    dirtyFiles,
    ignoredDirtyFiles,
    gitError,
    forceAvailable,
    patch,
    patchAvailable,
    // 界面据此决定文案：app-bundle 是原地更新（不用重下整包），source 是源码树。
    installMode: config.macAppBundle === false ? "source" : macBundle ? "app-bundle" : "source",
    manifestPath: config.updateManifestPath,
    notes: String(manifest?.notes || ""),
    publishedAt: String(manifest?.publishedAt || ""),
    repository: String(manifest?.repository || ""),
    downloadUrl: String(manifest?.downloadUrl || ""),
    remote: { name: config.updateRemote, branch, fetched: fetchRemote },
    warnings,
  };
}

/**
 * 请启动器整体退出（不是只重启网关）。
 *
 * mac 的原地更新必须让 .app 里的 node 进程全部消失才能换文件；只重启网关的话，
 * 旧启动器仍在跑，helper 会撞上「文件被占用」，而用户看到的是「更新成功但还是旧版」。
 */
async function requestLauncherQuit(config, { timeoutMs = 5000 } = {}) {
  if (!config.macAppBundle) return false;
  if (!config.launcherControlUrl) return false;
  try {
    const response = await fetch(`${config.launcherControlUrl}/quit-for-update`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    // 启动器不在也没关系：helper 会等一阵再动手，实在不行还能靠用户手动重开。
    return false;
  }
}

function scheduleGatewayRestart(config) {
  if (!config.launcherControlUrl) return false;
  setTimeout(() => {
    fetch(`${config.launcherControlUrl}/restart-gateway`, { method: "POST" }).catch(() => {});
  }, 1500).unref?.();
  return true;
}

/**
 * Apply an update. Git installs fast-forward; archive installs apply a signed code patch.
 * Config/data/models/bundled weights are never touched; a restart is required.
 */
export async function applyUpdate(config, { dryRun = false, force = false } = {}) {
  if (applying) throw updateError("更新正在进行中", "update_in_progress");
  if (!config.updateEnabled) throw updateError("自动更新已关闭", "update_disabled");

  applying = true;
  setUpdateProgress({ phase: "checking", percent: 0, downloaded: 0, total: 0, speed: 0, message: "" });
  try {
    const check = await checkForUpdate(config, { fetchRemote: true });
    if (!check.updateAvailable) throw updateError("已是最新版本", "up_to_date");
    if (check.installType !== "git" && check.installMode === "app-bundle") {
      if (!check.patch) throw updateError(check.applyReason || "此版本没有代码补丁，请下载完整包", "not_git_install");
      // mac 的 .app：只能「暂存 + 交接」。覆盖发生在网关退出之后（见 update-mac.js），
      // 因为要替换的代码此刻正在这个进程里跑。
      if (dryRun) {
        return { ok: true, dryRun: true, installMode: "app-bundle", currentVersion: check.currentVersion, latestVersion: check.latestVersion };
      }
      setUpdateProgress({ phase: "downloading", percent: 0, message: "" });
      const staged = await applyMacAppUpdate(
        config,
        { patch: check.patch, version: check.latestVersion },
        { spawnDetached: config.macUpdateSpawn, logger: (message) => setUpdateProgress({ message }) },
      );
      // 让启动器整个退出：.app 里的 node 正在跑这个网关，不退出就没法安全替换。
      // 覆盖与重新拉起由已 detached 的 helper 完成，是它一直在等这一刻。
      const quitRequested = await requestLauncherQuit(config);
      setUpdateProgress({ phase: "done", percent: 100, message: "更新已就绪，正在重启" });
      return {
        ok: true,
        dryRun: false,
        installMode: "app-bundle",
        staged: true,
        currentVersion: check.currentVersion,
        latestVersion: check.latestVersion,
        version: staged.version,
        jobFile: staged.jobFile,
        bundlePath: staged.bundlePath,
        changedFiles: staged.fileCount,
        restartRequired: true,
        // 不走「刷新网关」那条：整个 .app 会退出再起来，页面刷新会打在已关闭的端口上。
        restarting: false,
        autoRelaunch: true,
        quitRequested,
        message: "更新已就绪，工作台会自动退出并重新打开新版（无需手动操作）",
      };
    }
    if (check.installType !== "git") {
      if (!check.patch) throw updateError(check.applyReason || "此版本没有代码补丁，请下载完整包", "not_git_install");
      const result = await applyArchivePatch(config, { patch: check.patch, version: check.latestVersion, dryRun });
      if (dryRun) {
        return { ok: true, dryRun: true, currentVersion: check.currentVersion, latestVersion: check.latestVersion, files: result.files };
      }
      const launcherChanged = result.launcherChanged === true;
      const restarting = launcherChanged ? false : scheduleGatewayRestart(config);
      const preserved = result.preserved || [];
      return {
        ok: true,
        dryRun: false,
        currentVersion: check.currentVersion,
        latestVersion: check.latestVersion,
        changedFiles: result.files,
        preservedWorkflows: preserved,
        deletedFiles: result.deleted || [],
        launcherChanged,
        fullRestartRequired: launcherChanged,
        restartRequired: true,
        restarting,
        message: (launcherChanged
          ? "更新完成，启动器文件已实际变化，请完全退出工作台后重新双击 start-local.bat（仅刷新网关不足）"
          : restarting
            ? "更新完成，网关正在重启，页面将自动刷新…"
            : "更新完成，请关闭工作台窗口后重新双击 start-local.bat") +
          (preserved.length ? `；保留 ${preserved.length} 个本地修改的工作流（已备份）` : ""),
      };
    }
    if (check.dirty || check.gitError) {
      if (!check.patch) throw updateError("工作区有未提交的修改，且此版本没有代码补丁；请先处理本地改动或下载完整包", "dirty_no_patch");
      if (!force) throw updateError(check.applyReason || "工作区有未提交的修改", "dirty_worktree");
      const result = await applyArchivePatch(config, { patch: check.patch, version: check.latestVersion, dryRun });
      if (dryRun) {
        return { ok: true, dryRun: true, forced: true, currentVersion: check.currentVersion, latestVersion: check.latestVersion, files: result.files };
      }
      const launcherChanged = result.launcherChanged === true;
      const restarting = launcherChanged ? false : scheduleGatewayRestart(config);
      const preserved = result.preserved || [];
      return {
        ok: true,
        dryRun: false,
        forced: true,
        currentVersion: check.currentVersion,
        latestVersion: check.latestVersion,
        changedFiles: result.files,
        preservedWorkflows: preserved,
        deletedFiles: result.deleted || [],
        launcherChanged,
        fullRestartRequired: launcherChanged,
        restartRequired: true,
        restarting,
        message: (launcherChanged
          ? "已强制更新，启动器文件已实际变化，请完全退出工作台后重新双击 start-local.bat（仅刷新网关不足）"
          : restarting
            ? "已强制更新，网关正在重启，页面将自动刷新…"
            : "已强制更新，请关闭工作台窗口后重新双击 start-local.bat") +
          (preserved.length ? `；保留 ${preserved.length} 个本地修改的工作流（已备份）` : ""),
      };
    }

    const branch = check.remote?.branch || config.updateBranch;
    const commands = [`git fetch ${config.updateRemote} ${branch}`, `git pull --ff-only ${config.updateRemote} ${branch}`];
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        currentVersion: check.currentVersion,
        latestVersion: check.latestVersion,
        commands,
      };
    }

    const beforeHead = (await git(config, ["rev-parse", "HEAD"], 8000)).stdout.trim();
    setUpdateProgress({ phase: "pulling", percent: 35, speed: 0, message: "正在拉取更新" });
    let pullOutput = "";
    try {
      pullOutput = (await git(config, ["pull", "--ff-only", config.updateRemote, branch], config.updateApplyTimeoutMs)).stdout;
    } catch (error) {
      throw updateError(`git pull 失败：${describeGitError(error)}`, "pull_failed");
    }
    const afterHead = (await git(config, ["rev-parse", "HEAD"], 8000)).stdout.trim();
    setUpdateProgress({ phase: "applying", percent: 90, speed: 0 });

    let changedFiles = [];
    if (beforeHead && afterHead && beforeHead !== afterHead) {
      const diff = await git(config, ["diff", "--name-only", beforeHead, afterHead], 10000);
      changedFiles = diff.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    }
    const installRequired = changedFiles.some((file) => /(^|\/)package-lock\.json$/.test(file));
    setUpdateProgress({ phase: "done", percent: 100, speed: 0, message: "更新完成" });
    return {
      ok: true,
      dryRun: false,
      currentVersion: check.currentVersion,
      latestVersion: check.latestVersion,
      beforeHead,
      afterHead,
      changedFiles,
      installRequired,
      restartRequired: true,
      summary: String(pullOutput || "").trim(),
      message: installRequired
        ? "更新完成，请先在 comfyui-gateway 运行 npm install，再重启 start-local.bat"
        : "更新完成，请重启 start-local.bat",
    };
  } catch (error) {
    setUpdateProgress({ phase: "error", speed: 0, message: error?.message || "更新失败" });
    throw error;
  } finally {
    applying = false;
  }
}
