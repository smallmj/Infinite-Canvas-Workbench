// mac 的 .app 原地更新。
//
// 和 Windows 的区别只有一条，但很关键：**正在运行的代码就在被替换的目录里**。
// .app 里的 node 正在执行 Contents/Resources/app/launcher/start.mjs，网关也是这个
// 目录里的 node 进程。所以不能在网关进程里直接把新文件盖上去（会 ETXTBSY / 半截状态），
// 也不能更新完指望 someone 帮你重启。
//
// 做法（三段式）：
//   1. 网关只做「安全的部分」：下载 → sha256 校验 → 解压到 ~/Library/Caches 下的暂存目录，
//      然后启动一个 detached 的 helper，自己立刻返回。此时 .app 一个字节都没变。
//   2. helper 等旧进程把 .app 让出来（退出），再用 patch-archive 的同一套语义覆盖 payload
//      （逐文件备份 → 覆盖 → 失败全量回滚），顺带把 Info.plist 的版本号改成新的。
//   3. helper 用 `open -a` 把 .app 重新拉起来；无论成功还是回滚都拉，用户不该停在打不开的状态。
//
// 数据库/配置/执行端资源一律不碰：payload 里这几条路径由 PATCH_PROTECTED 挡住，
// 而真正的数据目录本来就在 .app 之外（~/Library/Application Support/<AppName>）。

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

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
  writeMarkerAtomic,
} from "./patch-archive.js";

/** .app 里 payload 的根，与 tools/build-mac-app.mjs 的 PAYLOAD_DIR 是同一件事。 */
const PAYLOAD_SEGMENTS = ["Contents", "Resources", "app"];

export const HELPER_ENTRY_NAME = "update-mac-helper.mjs";
const HELPER_SOURCES = ["update-mac.js", "patch-archive.js"];

/**
 * 从 appRoot 反推 .app 的位置。
 *
 * 这是整个流程里最容易错的一步，所以单独成一个纯函数、有专门用例：
 * 网关的 appRoot = path.resolve(rootDir, "..")，rootDir 是 comfyui-gateway/，
 * 于是 appRoot 在源码树里是仓库根，在 .app 里**恰好就是 Contents/Resources/app**。
 * 因此 `.app` 是 appRoot 往上三层，而不是往上四层或两层。
 *
 * 源码树（dev / git 安装）里没有 Contents/Resources/app 这三段，返回 inBundle=false：
 * 那种安装走 update.js 原来的 git / archive 路径，不该被这里接管。
 */
export function macLayout({ appRoot, platform = process.platform } = {}) {
    const root = path.resolve(String(appRoot || ""));
    const segments = root.split(path.sep);
    const tail = segments.slice(-PAYLOAD_SEGMENTS.length);
    const looksLikePayload = tail.length === PAYLOAD_SEGMENTS.length && tail.every((part, index) => part === PAYLOAD_SEGMENTS[index]);
    if (!looksLikePayload || platform !== "darwin") {
        return { inBundle: false, payloadRoot: "", bundlePath: "", contentsPath: "", infoPlistPath: "", executablePath: "", executable: "" };
    }
    const contentsPath = path.dirname(path.dirname(root));
    const bundlePath = path.dirname(contentsPath);
    if (!bundlePath.toLowerCase().endsWith(".app")) {
        return { inBundle: false, payloadRoot: "", bundlePath: "", contentsPath: "", infoPlistPath: "", executablePath: "", executable: "" };
    }
    const infoPlistPath = path.join(contentsPath, "Info.plist");
    const executable = readPlistValue(infoPlistPath, "CFBundleExecutable") || "launch";
    return {
        inBundle: true,
        payloadRoot: root,
        bundlePath,
        contentsPath,
        infoPlistPath,
        executable,
        executablePath: path.join(contentsPath, "MacOS", executable),
    };
}

/* --------------------------------------------------------------- Info.plist */

/** 最小 plist 读取：只要 `<key>X</key><string>Y</string>` 这一种。够用且不引依赖。 */
export function readPlistValue(plistPath, key) {
    let text = "";
    try {
        text = fs.readFileSync(plistPath, "utf8");
    } catch {
        return "";
    }
    const pattern = new RegExp(`<key>\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*</key>\\s*<string>([^<]*)</string>`, "i");
    const match = text.match(pattern);
    return match ? match[1].trim() : "";
}

export function readBundleVersion(plistPath) {
    return readPlistValue(plistPath, "CFBundleShortVersionString");
}

/**
 * 把 Info.plist 里的版本号改成新版本，同时保留文件其它内容。
 * Finder「显示简介」读的是这里；不改的话用户更新完看到的还是旧版本号。
 */
export function rewriteBundleVersion(plistPath, version) {
    let text;
    try {
        text = fs.readFileSync(plistPath, "utf8");
    } catch {
        return false;
    }
    const display = String(version || "").replace(/^v/i, "");
    if (!display) return false;
    let next = text;
    for (const key of ["CFBundleShortVersionString", "CFBundleVersion"]) {
        const pattern = new RegExp(`(<key>\\s*${key}\\s*</key>\\s*)<string>[^<]*</string>`, "gi");
        if (pattern.test(next)) next = next.replace(pattern, `$1<string>${display}</string>`);
    }
    if (next === text) return false;
    fs.writeFileSync(plistPath, next, "utf8");
    return true;
}

/* ------------------------------------------------------------------ 暂存 */

/**
 * 暂存与备份根目录。
 * 绝不放进 Application Support：那是用户的数据目录，而这里放的是会被删掉的下载物
 * 和一份用于回滚的旧副本 —— 混在一起就分不清「哪些能删」。
 */
export function macUpdateCacheRoot({ home = os.homedir(), appName = "Infinite Canvas Workbench" } = {}) {
    return path.join(home, "Library", "Caches", appName, "update");
}

function helperSourceDir() {
    return path.dirname(fileURLToPath(import.meta.url));
}

async function stageHelper(destination) {
    await fsp.mkdir(destination, { recursive: true });
    await fsp.copyFile(path.join(helperSourceDir(), HELPER_ENTRY_NAME), path.join(destination, HELPER_ENTRY_NAME));
    for (const name of HELPER_SOURCES) {
        await fsp.copyFile(path.join(helperSourceDir(), name), path.join(destination, name));
    }
    // package.json 让 helper 以 ESM 起（.mjs 已经够，但目录里带一份更稳）。
    await fsp.writeFile(path.join(destination, "package.json"), `${JSON.stringify({ type: "module" }, null, 2)}\n`, "utf8");
}

/**
 * 只做「安全的部分」：下载、校验、解压，然后把工作交给 detached 的 helper。
 *
 * 返回时 .app 一定还是旧版 —— 覆盖发生在网关进程退出之后。
 */
export async function applyMacAppUpdate(config, { patch, version }, { spawnDetached = spawn, logger = () => {} } = {}) {
    if (!patch?.url || !patch?.sha256) throw updateError("更新清单缺少代码补丁", "patch_missing");
    const layout = macLayout({ appRoot: config.appRoot });
    if (!layout.inBundle) throw updateError("当前安装不在 .app 里，mac 原地更新不适用", "not_app_bundle");
    const cacheRoot = config.macUpdateCacheRoot || macUpdateCacheRoot();
    const workDir = path.join(cacheRoot, version);
    const archive = path.join(workDir, "patch.zip");
    const payloadDir = path.join(workDir, "payload");
    const helperDir = path.join(workDir, "helper");

    await fsp.rm(workDir, { recursive: true, force: true });
    await fsp.mkdir(workDir, { recursive: true });
    const downloaded = await downloadPatch(patch.url, archive, Number(patch.size) || 0, config.updateApplyTimeoutMs || 600000);
    if (patch.size && downloaded !== Number(patch.size)) {
        throw updateError(`补丁大小不一致（${downloaded} / ${patch.size}）`, "patch_size_mismatch");
    }
    const digest = await sha256File(archive);
    if (digest.toLowerCase() !== String(patch.sha256).toLowerCase()) {
        throw updateError("补丁 SHA256 校验失败", "patch_hash_mismatch");
    }
    await extractPatch(archive, payloadDir);
    const { payloadRoot, files } = await resolvePayloadRoot(payloadDir);
    const deleteList = await readPatchDeleteList(payloadRoot);
    if (!files.length && !deleteList.length) throw updateError("补丁内没有可更新的文件", "patch_empty");

    await stageHelper(helperDir);
    const jobFile = path.join(workDir, "job.json");
    const job = {
        version,
        payloadRoot: layout.payloadRoot,
        bundlePath: layout.bundlePath,
        infoPlistPath: layout.infoPlistPath,
        executablePath: layout.executablePath,
        stagedPayload: payloadRoot,
        stagingDir: workDir,
        cacheRoot,
        createdAt: new Date().toISOString(),
        deleteList,
        // 只在 helper 里执行，不信任 patch 自带的 PATCH-DELETE 之外的东西。
        files: files.map((file) => file.rel),
    };
    await writeMarkerAtomic(jobFile, job);
    logger(`补丁已校验并暂存：${workDir}（${files.length} 个文件），交给更新 helper`);

    const child = spawnDetached(process.execPath, [path.join(helperDir, HELPER_ENTRY_NAME), jobFile], {
        detached: true,
        stdio: "ignore",
        cwd: helperDir,
        env: { ...process.env, ICW_UPDATE_JOB: jobFile },
    });
    child?.unref?.();
    return {
        staged: true,
        version,
        jobFile,
        stagingDir: workDir,
        helperPid: child?.pid || 0,
        bundlePath: layout.bundlePath,
        fileCount: files.length,
    };
}

/* ------------------------------------------------------------------ helper */

function defaultRelaunch(bundlePath, { logger = () => {} } = {}) {
    // `open -a` 用绝对路径打开这个 .app：更新后仍指向同一个包，不会命中 LaunchServices
    // 里另一个同名 app 的缓存。detached + ignore：helper 退出不该带走它。
    const child = spawn("open", ["-a", bundlePath], { detached: true, stdio: "ignore" });
    child.on("error", (error) => logger(`重新拉起失败：${error.message}`));
    child.unref();
    return true;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 等旧进程松开 .app。
 *
 * 光等「端口不再应答」是不够的：node 进程退出前还在读 dist。所以这里既等一个明确的
 * predicate（网关关机），也给一个固定宽限 —— 之后才动文件。
 */
async function waitForOldProcess({ predicate, timeoutMs = 30000, graceMs = 1500, sleep = delay, logger = () => {} }) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            if (await predicate()) break;
        } catch {
            /* predicate 自己出错当作「还没放开」 */
        }
        await sleep(250);
    }
    await sleep(graceMs);
    logger("旧进程已放开 .app，开始替换 payload");
}

/**
 * helper 主流程：覆盖 payload → 改 Info.plist → 重新拉起。
 * 覆盖失败则整批回滚，然后**照样**重新拉起（旧版还能用）。
 */
export async function runUpdateHelper(
    jobFile,
    {
        relaunch = defaultRelaunch,
        sleep = delay,
        waitForRelease = async () => true,
        applyPatchFiles: applyImpl = applyPatchFiles,
        logger = () => {},
    } = {},
) {
    const job = JSON.parse(await fsp.readFile(jobFile, "utf8"));
    const outDir = path.join(job.cacheRoot || path.dirname(job.stagingDir), job.version || "update");
    const markerFile = path.join(outDir, "result.json");
    const backupDir = path.join(job.stagingDir, "backup");
    const startedAt = new Date().toISOString();

    await waitForRelease({ timeoutMs: 30000, sleep, logger });

    const files = await listFiles(job.stagedPayload);
    const deleteList = Array.isArray(job.deleteList) ? job.deleteList : [];
    const ignored = [];
    const candidates = files.filter((file) => {
        if (isProtectedPath(file.rel) || file.rel === PATCH_DELETE_LIST) {
            ignored.push(file.rel);
            return false;
        }
        return true;
    });
    const safeDeletes = deleteList.filter((relative) => {
        if (!isProtectedPath(relative)) return true;
        ignored.push(relative);
        return false;
    });

    let status = "ok";
    let error = "";
    try {
        if (!candidates.length && !safeDeletes.length) throw updateError("补丁内没有可更新的文件", "patch_empty");
        await writeMarkerAtomic(path.join(job.stagingDir, ".pending.json"), {
            version: job.version,
            startedAt,
            files: candidates.map((file) => file.rel),
            deleteList: safeDeletes,
        });
        await applyImpl({
            appRoot: job.payloadRoot,
            backupDir,
            payloadRoot: job.stagedPayload,
            files: candidates,
            deleteList: safeDeletes,
        });
        rewriteBundleVersion(job.infoPlistPath, job.version);
    } catch (applyError) {
        status = "rolled_back";
        error = String(applyError?.message || applyError);
        logger(`更新失败，已回滚到旧版：${error}`);
        // 回滚由 applyPatchFiles 自己完成（它保证「要么全新、要么原样」），
        // 这里只需要把 Info.plist 的版本号也退回去。
        const previous = readBundleVersion(job.infoPlistPath);
        if (previous) rewriteBundleVersion(job.infoPlistPath, previous);
    }

    let relaunchError = "";
    try {
        relaunch(job.bundlePath);
    } catch (relaunchFailure) {
        relaunchError = String(relaunchFailure?.message || relaunchFailure);
        logger(`重新拉起失败，请手动打开：${job.bundlePath}（${relaunchError}）`);
    }

    const result = {
        status,
        error,
        relaunchError,
        version: job.version,
        bundlePath: job.bundlePath,
        startedAt,
        finishedAt: new Date().toISOString(),
        changedFiles: candidates.length,
        ignored,
    };
    await fsp.mkdir(outDir, { recursive: true });
    await writeMarkerAtomic(markerFile, result);
    await fsp.rm(path.join(job.stagingDir, ".pending.json"), { force: true }).catch(() => {});
    // 暂存里的 payload 可以删了；备份留一份，失败时用户还有最后的现场。
    await fsp.rm(job.stagedPayload, { recursive: true, force: true }).catch(() => {});
    return { ...result, markerFile };
}

/** 上一次更新留下什么结果（给网关启动时读，界面上要能说清）。 */
export async function readLastMacUpdateResult({ cacheRoot, version } = {}) {
    if (!cacheRoot) return null;
    let entries = [];
    try {
        entries = await fsp.readdir(cacheRoot, { withFileTypes: true });
    } catch {
        return null;
    }
    const candidates = [];
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (version && entry.name !== version) continue;
        const file = path.join(cacheRoot, entry.name, "result.json");
        try {
            candidates.push({ file, value: JSON.parse(await fsp.readFile(file, "utf8")) });
        } catch {
            /* 没结果或半截 JSON：跳过 */
        }
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => String(b.value.finishedAt || "").localeCompare(String(a.value.finishedAt || "")));
    return candidates[0].value;
}

export { HELPER_SOURCES };
