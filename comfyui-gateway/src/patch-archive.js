// 代码补丁的共用零件：下载、校验、解压、受保护路径、按文件备份覆盖与回滚。
//
// 这里只放「怎么把一个补丁安全地落到一个目录里」，不判断「该不该更新」。
// 两个消费方：
//   - update.js       Windows 的 archive / git 安装（原有行为，一行未改语义）
//   - update-mac.js   mac 的 .app 原地更新（payload 根就是 update.js 的 appRoot）
//
// 单一实现是有意的：回滚是最容易写错、也最不该出现两份的部分。

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * 补丁永远不许碰的路径（相对安装根，正斜杠）。
 *
 * 用户数据、随包运行时、依赖、配置与本地清单都在这里：补丁只覆盖程序文件，
 * 这几类要么是用户的东西，要么必须由专门流程（依赖修复/运行时下载）处理。
 */
export const PATCH_PROTECTED = [
  ".git",
  ".update",
  ".update-backup",
  "data",
  "models",
  "node",
  "update.json",
  "update-mac.json",
  "launcher/config.json",
  "infinite-canvas/web/dist/config.js",
  "launcher/launcher.log",
  "comfyui-gateway/data",
  "comfyui-gateway/node_modules",
  "comfyui-gateway/resources/bundled",
  "assistant/node_modules",
  "assistant/workspace",
  "assistant/data",
];

export const PATCH_DELETE_LIST = "PATCH-DELETE.txt";

export function isProtectedPath(relative) {
  const normalized = String(relative || "").replace(/\\/g, "/").replace(/^\/+/, "");
  return PATCH_PROTECTED.some((entry) => normalized === entry || normalized.startsWith(`${entry}/`));
}

export function updateError(message, code = "update_failed", status = 409) {
  return Object.assign(new Error(message), { code, status });
}

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

/** 同目录先写后改名，避免留下半截 JSON；已存在的 marker 不覆盖（要保住 pending 现场）。 */
export async function writeMarkerAtomic(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  let handle;
  try {
    handle = await fsp.open(temp, "wx");
    await handle.writeFile(JSON.stringify(value, null, 2), "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await fsp.rename(temp, file);
  } finally {
    await handle?.close().catch(() => {});
    await fsp.rm(temp, { force: true }).catch(() => {});
  }
}

/**
 * 把补丁字节下载到 destination。
 * 体积上限取 max(期望体积, 512MB)，避免一个撒谎的 Content-Length 把磁盘写满。
 */
export async function downloadPatch(url, destination, expectedSize = 0, timeoutMs = 600000, onProgress = null) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("补丁下载超时")), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal, redirect: "follow" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const length = Number(response.headers.get("content-length") || 0);
    const limit = Math.max(Number(expectedSize) || 0, 512 * 1024 * 1024);
    if (length && length > limit) throw new Error("补丁体积异常");
    if (!response.body) throw new Error("补丁响应没有内容");
    const total = length || Number(expectedSize) || 0;
    let received = 0;
    let lastAt = Date.now();
    let lastBytes = 0;
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        received += chunk.length;
        if (received > limit) {
          callback(new Error("补丁体积异常"));
          return;
        }
        const now = Date.now();
        if (now - lastAt >= 250) {
          onProgress?.({ downloaded: received, total, speed: (received - lastBytes) / ((now - lastAt) / 1000) });
          lastAt = now;
          lastBytes = received;
        }
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body), meter, fs.createWriteStream(destination));
    onProgress?.({ downloaded: received, total: total || received, speed: 0 });
    return received;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 解压 zip/tar.gz。
 * mac / Linux 上系统 tar 是 bsdtar，认得 zip；Windows 优先用同名的 bsdtar，退 PowerShell。
 *
 * 兜底手段只在它真的存在的平台上尝试：在 mac 上拼一个 `C:\Windows\...\powershell.exe`
 * 去 spawn，报错里就会带出那个路径 —— 用户看到「Windows 路径」只会以为自己装错了包，
 * 而真正的原因（下载半截 / 不是 zip）被埋掉了。
 */
export async function extractPatch(archive, destination) {
  await fsp.rm(destination, { recursive: true, force: true });
  await fsp.mkdir(destination, { recursive: true });
  const errors = [];
  const systemRoot = process.env.SystemRoot || "";
  const bsdtar = systemRoot ? path.join(systemRoot, "System32", "tar.exe") : "";
  const tarCommand = process.platform === "win32" && bsdtar && fs.existsSync(bsdtar) ? bsdtar : "tar";
  try {
    await execFileAsync(tarCommand, ["-xf", path.basename(archive), "-C", destination], {
      cwd: path.dirname(archive),
      timeout: 120000,
      windowsHide: true,
    });
    return;
  } catch (error) {
    errors.push(`tar: ${firstLine(error?.stderr || error?.message || error)}`);
  }
  if (process.platform !== "win32") {
    // 没有第二条路可走：直说这个包解不开，别把平台外的工具拉进来。
    throw new Error(`补丁解压失败：${errors.join("；")}（文件可能没下载完整，重试一次）`);
  }
  try {
    const powershell = path.join(systemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
    await execFileAsync(
      powershell,
      ["-NoProfile", "-Command", `Expand-Archive -LiteralPath ${quote(archive)} -DestinationPath ${quote(destination)} -Force`],
      { timeout: 120000, windowsHide: true },
    );
  } catch (error) {
    errors.push(`PowerShell: ${firstLine(error?.stderr || error?.message || error)}`);
    throw new Error(`补丁解压失败：${errors.join("；")}`);
  }
}

/** 命令输出常常是多行 + 尾随空行；报错只留第一句有意义的话。 */
function firstLine(value) {
  const text = String(value || "").trim();
  const line = text.split(/\r?\n/).map((part) => part.trim()).find(Boolean) || text;
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

/** 递归列文件（跳过符号链接：补丁里的链接会指到包外）。 */
export async function listFiles(root) {
  const files = [];
  const stack = [{ dir: root, rel: "" }];
  while (stack.length) {
    const current = stack.pop();
    let entries = [];
    try {
      entries = await fsp.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
      const full = path.join(current.dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) stack.push({ dir: full, rel });
      else if (entry.isFile()) files.push({ rel, full });
    }
  }
  return files;
}

export async function readPatchDeleteList(root) {
  try {
    const text = await fsp.readFile(path.join(root, PATCH_DELETE_LIST), "utf8");
    return text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"))
      .map((line) => line.replace(/\\/g, "/").replace(/^\/+/, ""));
  } catch {
    return [];
  }
}

/**
 * 补丁里的文件是不是「真的补丁根」。
 * 打补丁时可能整体套一层目录，这里猜不出来就按原样用 —— 由调用方决定。
 */
export async function resolvePayloadRoot(payload) {
  let files = await listFiles(payload);
  if (files.some((file) => file.rel === "VERSION" || file.rel === "comfyui-gateway")) return { payloadRoot: payload, files };
  const entries = await fsp.readdir(payload, { withFileTypes: true }).catch(() => []);
  const dirs = entries.filter((entry) => entry.isDirectory());
  if (dirs.length !== 1) return { payloadRoot: payload, files };
  const nested = path.join(payload, dirs[0].name);
  files = await listFiles(nested);
  return { payloadRoot: nested, files };
}

function assertInside(root, relative) {
  const target = path.resolve(root, relative);
  if (!target.startsWith(`${path.resolve(root)}${path.sep}`)) {
    throw updateError(`补丁路径非法：${relative}`, "patch_path_invalid");
  }
  return target;
}

/**
 * 把 payloadRoot 里的文件覆盖到 appRoot，删除 deleteList，并在覆盖前逐个备份。
 *
 * 任一步失败：删掉已写入的、把备份全部拷回去，然后抛错 —— 调用方拿到的一定是
 * 「要么全新、要么原样」，不会是中间态。
 *
 * `decide(relative, ctx)`（可以为 async）用来表达「这个文件要覆盖，还是保留本地版本」：
 * 返回 "preserve" 的文件仍然进备份（事后可查），但不写。Windows 用它保住用户
 * 改过的工作流；mac 不用（返回 undefined = 一律覆盖）。
 *
 * 返回 { written, preserved, backups }。
 */
export async function applyPatchFiles({ appRoot, backupDir, payloadRoot, files, deleteList = [], decide = () => "write" }) {
  const written = [];
  const backups = [];
  const preserved = [];
  const root = path.resolve(appRoot);
  await fsp.mkdir(backupDir, { recursive: true });
  try {
    for (const relative of deleteList) {
      if (isProtectedPath(relative)) continue;
      const target = assertInside(root, relative);
      if (!fs.existsSync(target)) continue;
      const backup = assertInside(backupDir, relative);
      await fsp.mkdir(path.dirname(backup), { recursive: true });
      await fsp.copyFile(target, backup);
      backups.push({ target, backup });
      await fsp.rm(target, { force: true });
    }
    for (const file of files) {
      const target = assertInside(root, file.rel);
      const backup = path.join(backupDir, file.rel);
      if (fs.existsSync(target)) {
        await fsp.mkdir(path.dirname(backup), { recursive: true });
        await fsp.copyFile(target, backup);
        backups.push({ target, backup });
      }
      if ((await decide(file.rel, { target, payloadFile: file.full })) === "preserve") {
        preserved.push(file.rel);
        continue;
      }
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.copyFile(file.full || path.join(payloadRoot, file.rel), target);
      written.push(target);
    }
  } catch (error) {
    for (const target of written.reverse()) {
      await fsp.rm(target, { force: true }).catch(() => {});
    }
    for (const item of backups.reverse()) {
      await fsp.mkdir(path.dirname(item.target), { recursive: true }).catch(() => {});
      await fsp.copyFile(item.backup, item.target).catch(() => {});
    }
    throw updateError(`补丁应用失败，已回滚：${error.message}`, "patch_apply_failed");
  }
  return { written, preserved, backups };
}
