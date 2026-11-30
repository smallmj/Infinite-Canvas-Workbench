import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { macLayout } from "./update-mac.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const rootDir = path.resolve(__dirname, "..");
const defaultAppRoot = path.resolve(rootDir, "..");

// .app 的名字（"Infinite Canvas Workbench.app"）就是 Application Support 与 Caches 下的目录名，
// 与 tools/build-mac-app.mjs 的 APP_NAME 同一个常量。打包时会把真实名字写进 plist，
// 读不到就退回默认值（源码树里不会用到这条路径）。
function appName(root = defaultAppRoot) {
  try {
    const text = fs.readFileSync(path.join(root, "Contents", "Info.plist"), "utf8");
    const match = text.match(/<key>\s*CFBundleName\s*<\/key>\s*<string>([^<]*)<\/string>/i);
    if (match && match[1].trim()) return match[1].trim();
  } catch {
    /* 不是 .app 或没有 plist：用默认名 */
  }
  return "Infinite Canvas Workbench";
}

// 平台清单文件名：与 updateManifestPath 的默认值同一个来源，一处判定两处用。
const UPDATE_MANIFEST_NAMES = { windows: "update.json", mac: "update-mac.json" };

function releaseManifestUrl(name) {
    return `https://raw.githubusercontent.com/smallmj/Infinite-Canvas-Workbench/main/${name}`;
}

// 兜底源：Windows 仍是魔搭（存量客户端一直在用它），mac 没有存量客户端，
// 只在 GitHub 不可达时退到同一平台的 GitHub 备份路径。
function releaseManifestUrlBackup(name) {
    if (name === UPDATE_MANIFEST_NAMES.mac) return releaseManifestUrl(name);
    return "https://www.modelscope.cn/datasets/shensanshu/ComfyUI-Local-Infinite-Canvas/resolve/master/update.json";
}

function readVersion(root) {
  try {
    return fs.readFileSync(path.join(root, "VERSION"), "utf8").trim() || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function num(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function count(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function list(value, fallback) {
  const raw = String(value ?? fallback ?? "");
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function loadConfig(overrides = {}) {
  // appRoot 与 platform 可覆盖，只为可测：默认值就是「网关目录的上一级」与当前平台。
  // 在 .app 里，上一级恰好是 Contents/Resources/app —— 即 payload 根。
  const appRoot = path.resolve(overrides.appRoot ?? process.env.ICW_APP_ROOT ?? defaultAppRoot);
  const platform = String(overrides.platform ?? process.platform);
  const layout = macLayout({ appRoot, platform });
  // .app 用 mac 清单，源码树与 Windows 用 Windows 清单。
  const defaultUpdateManifestName = layout.inBundle ? UPDATE_MANIFEST_NAMES.mac : UPDATE_MANIFEST_NAMES.windows;
  const port = num(overrides.port ?? process.env.PORT, 8190);
  const host = overrides.host ?? process.env.HOST ?? "127.0.0.1";
  const allowRemote = overrides.allowRemote === undefined
    ? String(process.env.ALLOW_REMOTE || "").trim() === "1"
    : overrides.allowRemote === true || overrides.allowRemote === "1";
  const loopbackHost = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host);
  if (!loopbackHost && !allowRemote) {
    throw new Error("网关默认只允许绑定本机回环地址；如确需局域网访问，请设置 ALLOW_REMOTE=1。");
  }
  const gatewayToken = String(overrides.gatewayToken ?? process.env.GATEWAY_TOKEN ?? "").trim();
  const publicBaseUrlRaw = String(overrides.publicBaseUrl ?? process.env.PUBLIC_BASE_URL ?? "").trim();
  const maxUploadBytes = num(overrides.maxUploadBytes ?? process.env.MAX_UPLOAD_BYTES, 512 * 1024 * 1024);
  const config = {
    rootDir,
    appRoot,
    port,
    host,
    comfyUrl: String(overrides.comfyUrl ?? process.env.COMFY_URL ?? "http://127.0.0.1:8188").replace(/\/+$/, ""),
    comfyDir: String(overrides.comfyDir ?? process.env.COMFYUI_DIR ?? "").trim(),
    // 连接配置的首次默认值：启动器/环境变量只提供这里，真源是 data/comfy-connection.json。
    comfyConnectionMode: String(overrides.comfyConnectionMode ?? process.env.COMFY_CONNECTION_MODE ?? "").trim().toLowerCase(),
    comfyToken: String(overrides.comfyToken ?? process.env.COMFY_TOKEN ?? "").trim(),
    allowOverseasSources:
      overrides.allowOverseasSources === undefined
        ? String(process.env.ALLOW_OVERSEAS_SOURCES || "").trim() === "1"
        : overrides.allowOverseasSources === true || overrides.allowOverseasSources === "1",
    mpsMemoryRatio: num(overrides.mpsMemoryRatio ?? process.env.MPS_MEMORY_RATIO, 0.6),
    comfyFrontendDir: String(overrides.comfyFrontendDir ?? process.env.COMFY_FRONTEND_DIR ?? "").trim(),
    // Comfy Desktop 放置 settings.json / installations.json / instance-model-paths 的应用目录。
    // 空串 = 按平台标准位置推（正常情况）；只在 Desktop 装在非标准位置时才需要显式给。
    desktopSupportDir: String(overrides.desktopSupportDir ?? process.env.COMFY_DESKTOP_SUPPORT_DIR ?? "").trim(),
    comfyWorkflowsDir: String(overrides.comfyWorkflowsDir ?? process.env.COMFY_WORKFLOWS_DIR ?? "").trim(),
    scanOnStart: overrides.scanOnStart ?? process.env.SCAN_ON_START !== "0",
    watchWorkflows: overrides.watchWorkflows ?? process.env.WATCH_WORKFLOWS !== "0",
    scanDebounceMs: num(overrides.scanDebounceMs ?? process.env.SCAN_DEBOUNCE_MS, 800),
    workflowDir: path.resolve(overrides.workflowDir ?? process.env.WORKFLOW_DIR ?? path.join(rootDir, "workflows")),
    canvasDist: path.resolve(overrides.canvasDist ?? process.env.CANVAS_DIST ?? path.join(appRoot, "infinite-canvas", "web", "dist")),
    dataDir: path.resolve(overrides.dataDir ?? process.env.DATA_DIR ?? path.join(rootDir, "data")),
    outputDir: path.resolve(overrides.outputDir ?? process.env.OUTPUT_DIR ?? path.join(rootDir, "data", "outputs")),
    publicBaseUrl: (publicBaseUrlRaw || `http://${host}:${port}`).replace(/\/+$/, ""),
    publicBaseUrlExplicit: Boolean(publicBaseUrlRaw),
    launcherControlUrl: String(overrides.launcherControlUrl ?? process.env.LAUNCHER_CONTROL_URL ?? "").replace(/\/+$/, ""),
    corsOrigins: overrides.corsOrigins ?? list(process.env.CORS_ORIGINS, "http://localhost:3000,http://127.0.0.1:3000,http://localhost:8188,http://127.0.0.1:8188"),
    requestTimeoutMs: num(overrides.requestTimeoutMs ?? process.env.REQUEST_TIMEOUT_MS, 10 * 60 * 1000),
    videoTimeoutMs: num(overrides.videoTimeoutMs ?? process.env.VIDEO_TIMEOUT_MS, 0),
    interpolationTimeoutMs: num(overrides.interpolationTimeoutMs ?? process.env.INTERPOLATION_TIMEOUT_MS, 30 * 60 * 1000),
    pollIntervalMs: num(overrides.pollIntervalMs ?? process.env.POLL_INTERVAL_MS, 750),
    comfyRetryAttempts: num(overrides.comfyRetryAttempts ?? process.env.COMFY_RETRY_ATTEMPTS, 3),
    comfyRetryDelayMs: num(overrides.comfyRetryDelayMs ?? process.env.COMFY_RETRY_DELAY_MS, 500),
    taskRetentionDays: count(overrides.taskRetentionDays ?? process.env.TASK_RETENTION_DAYS, 0),
    maxStoredTasks: count(overrides.maxStoredTasks ?? process.env.MAX_STORED_TASKS, 0),
    cleanupIntervalMs: num(overrides.cleanupIntervalMs ?? process.env.CLEANUP_INTERVAL_MS, 60 * 60 * 1000),
    sessionStaleSec: num(overrides.sessionStaleSec ?? process.env.SESSION_STALE_SEC, 120),
    maxUploadBytes,
    maxTotalUploadBytes: num(
      overrides.maxTotalUploadBytes ?? process.env.MAX_TOTAL_UPLOAD_BYTES,
      Math.max(maxUploadBytes, 768 * 1024 * 1024),
    ),
    outpaintMaxMegapixels: num(overrides.outpaintMaxMegapixels ?? process.env.OUTPAINT_MAX_MEGAPIXELS, 4),
    maxWorkflowBytes: num(overrides.maxWorkflowBytes ?? process.env.MAX_WORKFLOW_BYTES, 5 * 1024 * 1024),
    maxImageCount: num(overrides.maxImageCount ?? process.env.MAX_IMAGE_COUNT, 15),
    updateEnabled: overrides.updateEnabled ?? process.env.UPDATE_ENABLED !== "0",
    // 平台清单：mac 的 .app 读 update-mac.json（同版本号，指向 mac 的 patch/dmg），
    // Windows 与源码树照旧读 update.json —— 后者是唯一回归基线，结构一个字段都不动。
    updateManifestPath: path.resolve(
      overrides.updateManifestPath ??
        process.env.UPDATE_MANIFEST_PATH ??
        path.join(appRoot, defaultUpdateManifestName),
    ),
    platform,
    macAppBundle: layout.inBundle,
    macAppBundlePath: layout.bundlePath,
    // 仅供测试注入「怎么把 helper 拉起来」；生产里留空 = 用 child_process.spawn。
    macUpdateSpawn: overrides.macUpdateSpawn ?? null,
    macUpdateCacheRoot: String(
      overrides.macUpdateCacheRoot ?? process.env.ICW_UPDATE_CACHE_DIR ?? path.join(os.homedir(), "Library", "Caches", appName(), "update"),
    ),
    // 远端清单地址必须与本地那份同名：.app 读 update-mac.json，就只该去问
    // update-mac.json。两份补丁今天的字节一样，但那是巧合 —— 哪天不一样，
    // mac 客户端会下载并应用一份 Windows 补丁。Windows 与源码树原样不动。
    updateManifestUrl: String(overrides.updateManifestUrl ?? process.env.UPDATE_MANIFEST_URL ?? releaseManifestUrl(defaultUpdateManifestName)).trim(),
    updateManifestUrlBackup: String(overrides.updateManifestUrlBackup ?? process.env.UPDATE_MANIFEST_URL_BACKUP ?? releaseManifestUrlBackup(defaultUpdateManifestName)).trim(),
    updateRemote: String(overrides.updateRemote ?? process.env.UPDATE_REMOTE ?? "origin").trim(),
    updateBranch: String(overrides.updateBranch ?? process.env.UPDATE_BRANCH ?? "main").trim(),
    updateFetchTimeoutMs: num(overrides.updateFetchTimeoutMs ?? process.env.UPDATE_FETCH_TIMEOUT_MS, 30000),
    updateApplyTimeoutMs: num(overrides.updateApplyTimeoutMs ?? process.env.UPDATE_APPLY_TIMEOUT_MS, 600000),
    // 随包资源索引的位置。默认在网关目录下；打包/离线分发（mac 的 .app）里它可能被搬到别处，
    // 与 resourcesIndexUrl 的远端索引是两件事：本地索引优先，远端只在本地缺失时兜底。
    resourcesIndexPath: path.resolve(overrides.resourcesIndexPath ?? process.env.RESOURCES_INDEX_PATH ?? path.join(rootDir, "resources", "index.json")),
    resourcesIndexUrl: String(
        overrides.resourcesIndexUrl ??
            process.env.RESOURCES_INDEX_URL ??
            "https://www.modelscope.cn/datasets/shensanshu/ComfyUI-Local-Infinite-Canvas/resolve/master/comfyui-gateway/resources/index.json",
    ).trim(),
    resourcesIndexUrlBackup: String(
        overrides.resourcesIndexUrlBackup ??
            process.env.RESOURCES_INDEX_URL_BACKUP ??
            "https://raw.githubusercontent.com/smallmj/Infinite-Canvas-Workbench/main/comfyui-gateway/resources/index.json",
    ).trim(),
    resourcesFetchTimeoutMs: num(overrides.resourcesFetchTimeoutMs ?? process.env.RESOURCES_FETCH_TIMEOUT_MS, 8000),
    // 安装任务落盘的位置（PLAN §6.5）。默认在 data/ 里；只有测试与特殊部署才覆盖它。
    resourceJobsPath: String(overrides.resourceJobsPath ?? process.env.RESOURCE_JOBS_PATH ?? "").trim() || undefined,
    resourceConcurrency: num(overrides.resourceConcurrency ?? process.env.RESOURCE_CONCURRENCY, 2),
    allowRemote,
    gatewayToken,
    assistantIdleMs: num(overrides.assistantIdleMs ?? process.env.ASSISTANT_IDLE_MS, 180 * 1000),
    version: readVersion(appRoot),
  };
  if (config.corsOrigins.includes("*") && !allowRemote) {
    throw new Error("CORS_ORIGINS 不能使用通配符；请列出本地画布地址，或设置 ALLOW_REMOTE=1。");
  }
  if (config.comfyWorkflowsDir) config.comfyWorkflowsDir = path.resolve(config.comfyWorkflowsDir);
  if (config.comfyDir) config.comfyDir = path.resolve(config.comfyDir);
  if (config.comfyFrontendDir) config.comfyFrontendDir = path.resolve(config.comfyFrontendDir);
  fs.mkdirSync(config.workflowDir, { recursive: true });
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(config.outputDir, { recursive: true });
  return config;
}

export function createLogger(prefix = "gateway") {
  const write = (level, message, extra) => {
    const line = `[${new Date().toISOString()}] [${prefix}] ${level} ${message}`;
    if (extra === undefined) console.log(line);
    else console.log(line, typeof extra === "string" ? extra : JSON.stringify(extra));
  };
  return {
    info: (message, extra) => write("INFO", message, extra),
    warn: (message, extra) => write("WARN", message, extra),
    error: (message, extra) => write("ERROR", message, extra),
  };
}
