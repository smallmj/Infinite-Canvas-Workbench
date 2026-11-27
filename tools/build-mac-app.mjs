#!/usr/bin/env node
// 打 mac 的 `.app` 与 `.dmg`：零第三方依赖，只用 macOS 自带的 plutil / hdiutil / codesign(可选)。
//
// 用法：
//   node tools/build-mac-app.mjs --out dist/mac [--root .] [--node <path>] [--no-dmg]
//   node tools/build-mac-app.mjs --out dist/mac --node-cache .cache/node
//   node tools/build-mac-app.mjs --out dist/mac --fetch-node     # 从 nodejs.org 下载并校验
//   node tools/build-mac-app.mjs --out dist/mac --allow-host-node # 结构验证（不可分发）
//
// 普通构建**不联网**：内置运行时来自 `--node` / `ICW_NODE_BIN` / `--node-cache` 里已有的
// 官方 tarball 解压结果。一个都没有时**直接失败**（发布包必须自带运行时，否则换台机器
// 就打不开）；只在结构验证时用 `--allow-host-node` 显式放行，产物标记为不可分发。
//
// 产物：
//   dist/mac/Infinite Canvas Workbench.app
//   dist/mac/Infinite Canvas Workbench-<VERSION>-arm64.dmg
//
// 不做签名与公证（#9 明确不做），首次打开要右键 → 打开，见 INSTALL-mac.md。

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const BUNDLE_ID = "cn.infinitecanvas.workbench";
export const APP_NAME = "Infinite Canvas Workbench";
export const MIN_SYSTEM_VERSION = "11.0";

// .app 里 payload 的根：Contents/Resources/app。它必须就是仓库的根布局，
// 因为 launcher/start.mjs 用「自己所在目录的上一级」当 ROOT。
const PAYLOAD_DIR = path.join("Contents", "Resources", "app");

const PAYLOAD_ROOTS = [
    "VERSION",
    // mac 自己的更新清单：.app 里的网关读它（update.json 是 Windows 的，结构不动）。
    "update-mac.json",
    "CHANGELOG.md",
    "README.md",
    "LICENSE",
    "NOTICE.md",
    "THIRD_PARTY_NOTICES.md",
    "GLOSSARY.md",
    "launcher",
    "comfyui-gateway/src",
    "comfyui-gateway/comfyui-bridge",
    "comfyui-gateway/scripts",
    "comfyui-gateway/prompts",
    "comfyui-gateway/workflows",
    "comfyui-gateway/workflow-baseline.json",
    "comfyui-gateway/resources/index.json",
    "comfyui-gateway/resources/nodes",
    "comfyui-gateway/package.json",
    "comfyui-gateway/package-lock.json",
    "assistant",
    "infinite-canvas/web/dist",
    "infinite-canvas/VERSION",
];

// 不该进包的路径（相对仓库根，正斜杠）。判断的是「用户数据 / 构建临时物 / 密钥」，
// 一旦漏出去就是把别人的配置和日志发给了下一个用户。
const EXCLUDE = [
    /^launcher\/test(\/|$)/i,
    /^launcher\/config\.json$/i,
    /^launcher\/[^/]*\.log$/i,
    /^launcher\/[^/]*\.bak[^/]*$/i,
    /^comfyui-gateway\/test(\/|$)/i,
    /^comfyui-gateway\/data(\/|$)/i,
    /^comfyui-gateway\/samples(\/|$)/i,
    /^infinite-canvas\/web\/dist\/config\.js$/i,
    /^assistant\/(workspace|data|backups|logs)(\/|$)/i,
    /^assistant\/runtime\.zip$/i,
    /^assistant\/runtime\.json$/i,
    /^assistant\/agent-provider\.json$/i,
    /^assistant\/fixes\.json$/i,
    /^assistant\/.*\.log$/i,
    /(^|\/)node_modules(\/|$)/i,
    /(^|\/)\.git(\/|$)/i,
    /(^|\/)\.DS_Store$/,
    /(^|\/)__pycache__(\/|$)/,
    /\.pyc$/i,
    /(^|\/)\.env(\.|$)/i,
    /(^|\/)(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(\.|$)/i,
    /resources\/nodes\/unpacked\/[^/]+\/docs(\/|$)/i,
    /\/data\/[^/]+\.db(?:-wal|-shm|-journal)?$/i,
];

/** 返回「相对路径是否应被排除」的判定函数。纯函数，测试直接测它。 */
export function planPayload() {
    return (rel) => {
        const normalized = String(rel || "").replace(/\\/g, "/").replace(/^\.\//, "");
        if (!normalized) return false;
        return EXCLUDE.some((pattern) => pattern.test(normalized));
    };
}

/* ------------------------------------------------------------- Info.plist */

function xmlEscape(value) {
    return String(value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
}

/**
 * 最小 info.plist。只写 Finder / Gatekeeper / 进程管理真正读的键：
 * 标识、显示名、可执行文件名、包类型、版本、最低系统版本。
 * 图标只在真有 .icns 时才写 —— 指向不存在的文件比没有图标更糟（Finder 显示白框）。
 */
export function appInfoPlist({ name, identifier, executable, iconFile = "", version = "", minSystemVersion = MIN_SYSTEM_VERSION }) {
    const shortVersion = String(version || "").replace(/^v/i, "") || "0.0.0";
    const keys = [
        ["CFBundleDevelopmentRegion", "zh_CN"],
        ["CFBundleDisplayName", name],
        ["CFBundleIdentifier", identifier],
        ["CFBundleName", name],
        ["CFBundleExecutable", executable],
        ["CFBundlePackageType", "APPL"],
        ["CFBundleSignature", "????"],
        ["CFBundleShortVersionString", shortVersion],
        ["CFBundleVersion", shortVersion],
        ["CFBundleInfoDictionaryVersion", "6.0"],
        ["LSMinimumSystemVersion", minSystemVersion],
        ["NSHighResolutionCapable", "true"],
        // 这个 app 自己不画界面（画布在浏览器里），但保留普通 app 身份：
        // Dock 里能看到、能退出，退出时启动器会收到 SIGTERM 并清理自己拉起的子进程。
        ["LSApplicationCategoryType", "public.app-category.graphics-design"],
    ];
    if (iconFile) keys.push(["CFBundleIconFile", iconFile]);
    const body = keys
        .map(([key, value]) => {
            const rendered = value === "true" ? "<true/>" : `<string>${xmlEscape(value)}</string>`;
            return `  <key>${xmlEscape(key)}</key>\n  ${rendered}`;
        })
        .join("\n");
    return [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        "<dict>",
        body,
        "</dict>",
        "</plist>",
        "",
    ].join("\n");
}

/* ----------------------------------------------------------- 启动脚本 */

function shQuote(value) {
    return `"${String(value).replace(/(["\\$`])/g, "\\$1")}"`;
}

/**
 * Contents/MacOS/<CFBundleExecutable>。
 *
 * 它做四件事，每一件都对应一个真实的坑：
 *   1. 选 node：包内自带的优先，其次 PATH（只作为兜底，会在日志里标出来）；
 *   2. 把可写状态挪出包外：从下载目录双击时 Gatekeeper 会把包挂成只读；
 *   3. 固定画布端口（strict）并写死 3000，端口被占就报错退出，绝不换端口；
 *   4. 失败时弹一个对话框 —— 双击启动没有终端，静默退出等于「点了没反应」。
 */
export function launchScript({ appName = APP_NAME, bundleId = BUNDLE_ID } = {}) {
    return `#!/bin/bash
# 由 tools/build-mac-app.mjs 生成，请勿手改；改生成器后重新打包。
# 双击 .app 时 Finder 用这个脚本作为 CFBundleExecutable 启动。

set -u

APP_NAME=${shQuote(appName)}
BUNDLE_ID=${shQuote(bundleId)}

# Finder 启动时没有登录 shell，cwd 是 "/"：所有路径都从脚本自己推。
SELF_DIR="$(cd "$(dirname "$0")" && pwd)"        # .../Contents/MacOS
CONTENTS_DIR="$(dirname "$SELF_DIR")"            # .../Contents
APP_ROOT="$CONTENTS_DIR/Resources/app"

# 可写状态（config.json、日志、网关 data/）绝不能落在包内：
# 从「下载」里直接双击时，macOS 会把整个包挂到一个只读的随机路径（App Translocation）。
STATE_DIR="$HOME/Library/Application Support/$APP_NAME"
mkdir -p "$STATE_DIR" 2>/dev/null || true

OUT_LOG="$STATE_DIR/launcher.out"

# 双击启动没有终端；出错必须弹窗，否则用户只会看到「点了没反应」。
#
# 两条硬要求：
#   1. 弹窗命令可注入（ICW_DIALOG_CMD）。测试用它换成只写文件的桩 —— 失败路径的
#      用例必须真的跑一遍脚本，但绝不能弹真实窗口（无人值守会挂死，开发机上就是
#      对着用户桌面轰炸）。
#   2. 弹窗**不能把脚本挂死**。没人点那个框（CI、远程会话、用户正好走开）时也要
#      照常退出。所以无论走哪条分支都放后台跑 + 3 秒后强杀，绝不阻塞。
show_error() {
  local message="$1"
  # osascript 的字符串里不能有双引号与换行，先压平。
  local flat
  flat="$(printf '%s' "$message" | tr '\\n' ' ' | tr -d '"' | cut -c1-1400)"
  # 后台起弹窗命令（不要包一层子 shell），这样 $! 就是它自己的 pid，超时 kill 得掉；
  # 包了子 shell 只能杀掉那层壳，弹窗会一直挂着。
  if [ -n "\${ICW_DIALOG_CMD:-}" ]; then
    "$ICW_DIALOG_CMD" "$flat" >/dev/null 2>&1 &
  else
    /usr/bin/osascript -e "display dialog \\"$flat\\" with title \\"$APP_NAME\\" buttons {\\"好\\"} default button 1 with icon caution giving up after 60" >/dev/null 2>&1 &
  fi
  local dialog_pid=$!
  ( sleep 3; kill -9 "$dialog_pid" >/dev/null 2>&1 ) &
  local reaper_pid=$!
  wait "$dialog_pid" 2>/dev/null || true
  kill -9 "$reaper_pid" >/dev/null 2>&1 || true
  return 0
}

fail() {
  show_error "$1"
  echo "[launch] $1" >&2
  exit 1
}

[ -f "$APP_ROOT/launcher/start.mjs" ] || fail "应用不完整：找不到 launcher/start.mjs。请重新安装。"

# 1. 选 node：包内自带的优先。自带运行时缺失时才退回 PATH，并留下痕迹。
BUNDLED_NODE="$CONTENTS_DIR/Resources/app/node/bin/node"
NODE_BIN=""
if [ -x "$BUNDLED_NODE" ]; then
  NODE_BIN="$BUNDLED_NODE"
  NODE_SOURCE="bundled"
elif NODE_BIN="$(command -v node 2>/dev/null)" && [ -n "$NODE_BIN" ]; then
  NODE_SOURCE="PATH（\${NODE_BIN}）：这个包没有自带运行时，只是回退，请重新安装完整包"
else
  fail "找不到可用的 Node 运行时：包内缺少 Resources/app/node/bin/node，PATH 上也没有 node。请重新下载完整包。"
fi

# 2. 状态目录（含网关的 data/，连接配置与会话都在这里）。
export LAUNCHER_STATE_DIR="$STATE_DIR/launcher"
export DATA_DIR="$STATE_DIR/gateway"
mkdir -p "$LAUNCHER_STATE_DIR" "$DATA_DIR" 2>/dev/null || true

# 3. 固定画布端口：工程数据在绑定 origin 的 IndexedDB 里，换端口 = 换库 = 工程「消失」。
export CANVAS_PORT_STRICT=1
export CANVAS_PORT=3000
export CLOSE_CANVAS_STOPS_BACKEND=0

echo "[launch] $(date '+%Y-%m-%dT%H:%M:%S%z') node=$NODE_BIN source=$NODE_SOURCE" >>"$OUT_LOG"

# 启动器日志是追加写的：先记下当前长度，失败时只读这一次新写的那一段，
# 免得把上一次失败的原因（和早已退出的 PID）当成这一次的报给用户。
LAUNCHER_LOG="$LAUNCHER_STATE_DIR/launcher.log"
LOG_OFFSET=0
[ -f "$LAUNCHER_LOG" ] && LOG_OFFSET=$(wc -c <"$LAUNCHER_LOG" | tr -d ' ')

# 4. 起启动器；有终端时同时打字给它看，没终端时只写日志。
if [ -t 1 ]; then
  "$NODE_BIN" "$APP_ROOT/launcher/start.mjs" "$@" 2>&1 | tee -a "$OUT_LOG"
  STATUS=\${PIPESTATUS[0]}
else
  "$NODE_BIN" "$APP_ROOT/launcher/start.mjs" "$@" >>"$OUT_LOG" 2>&1
  STATUS=$?
fi

if [ "\${STATUS}" -ne 0 ]; then
  # 失败前启动器还会关网关、写收尾日志，所以「尾部 6 行」里常常一条原因都没有。
  # 优先摘 ERROR 行，退而求其次才用尾部；两者都给，让用户一眼看到真正的原因。
  LOGFILE="\${LAUNCHER_LOG}"
  [ -f "$LOGFILE" ] || LOGFILE="$OUT_LOG"
  # 只取这一次运行新追加的那一段（见上面的 LOG_OFFSET），历史失败不参与。
  THIS_RUN="$(tail -c +$(( \${LOG_OFFSET} + 1 )) "$LOGFILE" 2>/dev/null)"
  REASON="$(printf '%s\\n' "$THIS_RUN" | grep -a 'ERROR] ' | head -n 6 | sed 's|^.*ERROR\] ||')"
  [ -n "$REASON" ] || REASON="$(printf '%s\\n' "$THIS_RUN" | tail -n 6)"
  # 变量一律写成花括号形式：紧贴全角标点（例如退出码后面）时，bash 在 UTF-8 locale 下
  # 会把这个多字节字符算进变量名，报 unbound variable —— 用户看到的是脚本自己崩了，
  # 真正的原因（端口被占之类）一个字都露不出来。
  fail "启动失败（退出码 \${STATUS}）。
\${REASON}
完整日志：\${LOGFILE}"
fi

exit 0
`;
}

/* ------------------------------------------------------------- Node 运行时 */

/** 官方 tarball 的目录名与发布地址（只在 --fetch-node 用）。 */
export function nodeTarballInfo({ version = process.version, platform = "darwin", arch = process.arch } = {}) {
    const v = String(version || process.version);
    const name = `node-${v}-${platform}-${arch}`;
    return {
        version: v,
        dirName: name,
        url: `https://nodejs.org/dist/${v}/${name}.tar.gz`,
        shasumsUrl: `https://nodejs.org/dist/${v}/SHASUMS256.txt`,
        archiveName: `${name}.tar.gz`,
    };
}

/** 从 SHASUMS256.txt 里挑出 tarball 的期望 sha256（找不到返回空串）。 */
export function parseShasums(text, archiveName) {
    for (const line of String(text || "").split(/\r?\n/)) {
        const match = line.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
        if (match && match[2].trim() === archiveName) return match[1].toLowerCase();
    }
    return "";
}

/**
 * 决定用哪个 node 二进制，以及它算不算「自带运行时」。
 *
 * 顺序：--node 显式路径 > ICW_NODE_BIN > node-cache 里已解压的官方 tarball > 宿主 node。
 * 只有前三种算 bundled；宿主 node 只能做结构验证，必须如实标注。
 */
export function resolveNodeBinary({
    explicit = "",
    env = process.env,
    cacheRoot = "",
    nodeVersion = "",
    platform = "darwin",
    arch = process.arch,
    hostPath = process.execPath,
} = {}) {
    if (explicit) {
        if (!isExecutableFile(explicit)) throw new Error(`找不到可用的 node：${explicit}（--node 指向的文件不存在或不可执行）`);
        return { path: explicit, source: "explicit", bundled: true, warning: "" };
    }
    const fromEnv = String(env.ICW_NODE_BIN || "").trim();
    if (fromEnv) {
        if (!isExecutableFile(fromEnv)) throw new Error(`找不到可用的 node：${fromEnv}（ICW_NODE_BIN 指向的文件不存在或不可执行）`);
        return { path: fromEnv, source: "env", bundled: true, warning: "" };
    }
    if (cacheRoot) {
        const info = nodeTarballInfo({ version: nodeVersion || process.version, platform, arch });
        const cached = path.join(cacheRoot, info.dirName, "bin", "node");
        if (isExecutableFile(cached)) return { path: cached, source: "cache", bundled: true, warning: "" };
    }
    if (isExecutableFile(hostPath)) {
        return {
            path: hostPath,
            source: "host",
            bundled: false,
            warning:
                `没有找到可用于内嵌的 node 二进制，退回宿主 node（${hostPath}）。` +
                "这个包只能做结构验证，不能当作可分发产物：请在 --node / ICW_NODE_BIN / --node-cache 里提供官方 arm64 运行时，或加 --fetch-node 让脚本下载。",
        };
    }
    throw new Error("找不到可用的 node：既没有 --node / ICW_NODE_BIN / --node-cache，宿主上也没有 node");
}

function isExecutableFile(file) {
    try {
        const stat = fs.statSync(file);
        if (!stat.isFile()) return false;
        fs.accessSync(file, fs.constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

/* ------------------------------------------------------------------ 打包 */

// 拷贝白名单条目。`rel` 一律是「仓库根相对路径」，过滤器与目标布局用同一套口径，
// 不会因为某个条目在根上还是子目录里而漏判。
async function copyPayload(repoRoot, payloadRoot, { filter, warn }) {
    const copied = [];
    let bytes = 0;
    const walk = async (rel) => {
        const source = path.join(repoRoot, rel);
        const stat = await fsp.lstat(source).catch(() => null);
        if (!stat) throw new Error(`缺少待打包文件：${rel}`);
        if (stat.isSymbolicLink()) {
            warn(`跳过符号链接：${rel}`);
            return;
        }
        if (stat.isDirectory()) {
            const entries = await fsp.readdir(source, { withFileTypes: true });
            for (const entry of entries) await walk(`${rel}/${entry.name}`);
            return;
        }
        if (filter(rel)) return;
        const target = path.join(payloadRoot, rel);
        await fsp.mkdir(path.dirname(target), { recursive: true });
        await fsp.copyFile(source, target);
        await fsp.chmod(target, stat.mode & 0o777);
        copied.push(rel);
        bytes += stat.size;
    };
    for (const entry of PAYLOAD_ROOTS) {
        if (!fs.existsSync(path.join(repoRoot, entry))) {
            warn(`跳过不存在的条目：${entry}`);
            continue;
        }
        await walk(entry);
    }
    return { files: copied, bytes };
}

async function dirSize(dir) {
    let total = 0;
    const entries = await fsp.readdir(dir, { withFileTypes: true, recursive: true }).catch(() => []);
    for (const entry of entries) {
        if (!entry.isFile()) continue;
        const full = path.join(entry.parentPath || entry.path || dir, entry.name);
        const stat = await fsp.stat(full).catch(() => null);
        if (stat) total += stat.size;
    }
    return total;
}

function readVersion(root) {
    try {
        return fs.readFileSync(path.join(root, "VERSION"), "utf8").trim() || "0.0.0";
    } catch {
        return "0.0.0";
    }
}

async function installDoc(root) {
    const source = path.join(root, "INSTALL-mac.md");
    const text = await fsp.readFile(source, "utf8").catch(() => "");
    if (text.trim()) return text;
    return [
        `# ${APP_NAME}（macOS）`,
        "",
        "源码树里没有 INSTALL-mac.md；这是打包脚本生成的占位说明。",
        "",
        "本应用未签名、未公证，第一次打开请右键 → 打开。",
        "",
    ].join("\n");
}

/** 把宿主 node 自带的 LICENSE 一起带上，避免分发运行时却不带许可证。 */
async function copyNodeLicense(nodePath, destDir) {
    const candidates = [
        path.join(path.dirname(path.dirname(nodePath)), "LICENSE"),
        path.join(path.dirname(path.dirname(path.dirname(nodePath))), "LICENSE"),
    ];
    for (const candidate of candidates) {
        const text = await fsp.readFile(candidate, "utf8").catch(() => "");
        if (text.trim()) {
            await fsp.mkdir(destDir, { recursive: true });
            await fsp.writeFile(path.join(destDir, "LICENSE"), text, "utf8");
            return candidate;
        }
    }
    return "";
}

/**
 * 打一个 .app。可重复执行：先删旧包再重建，不会出现 `-v2` 之类的产物。
 * 返回结构化结果（路径 + 体积 + node 来源），CLI 直接把它打成 JSON。
 */
export async function buildMacApp({
    root,
    outDir,
    nodeBin = "",
    nodeVersion = "",
    nodeCache = "",
    name = APP_NAME,
    identifier = BUNDLE_ID,
    executable = "launch",
    version = "",
    // 发布构建必须自带运行时：退回宿主 node 的包换台机器就打不开，默认硬失败。
    allowHostNode = false,
    env = process.env,
    logger = () => {},
    warn = () => {},
} = {}) {
    if (!root) throw new Error("缺少 root（仓库根目录）");
    if (!outDir) throw new Error("缺少 outDir（产物目录）");
    const repoRoot = path.resolve(root);
    const versionText = readVersion(repoRoot);
    const appPath = path.join(path.resolve(outDir), `${name}.app`);
    const contentsDir = path.join(appPath, "Contents");
    const payloadRoot = path.join(appPath, PAYLOAD_DIR);

    // 画布产物是硬依赖：缺了它打开就是 404，不如在打包时直接失败。
    if (!fs.existsSync(path.join(repoRoot, "infinite-canvas", "web", "dist", "index.html"))) {
        throw new Error("画布产物缺失：infinite-canvas/web/dist/index.html；请先在 infinite-canvas/web 里跑 npm run build");
    }
    for (const required of ["launcher/start.mjs", "comfyui-gateway/src/server.js", "VERSION"]) {
        if (!fs.existsSync(path.join(repoRoot, required))) throw new Error(`缺少运行时文件：${required}`);
    }

    // 先定运行时再动磁盘：宿主 node 的包只能做结构验证，不能发出去。
    const node = resolveNodeBinary({
        explicit: nodeBin,
        env,
        cacheRoot: nodeCache,
        nodeVersion,
        platform: "darwin",
        arch: process.arch === "x64" ? "x64" : "arm64",
    });
    if (!node.bundled && !allowHostNode) {
        throw new Error(
            [
                "发布构建必须自带 node 运行时，但这次只能退回宿主 node（bundled=false）。",
                "这种包只在开发机上能跑，换一台机器就打不开，不能用做分发产物。",
                "",
                "怎么修（任选一条）：",
                "  --node-version v26.12.1      # 与 .cache/node 里已解压 tarball 的版本对齐",
                "  --node <path>                # 直接给一个官方 arm64 node 二进制",
                "  --fetch-node                 # 联网下载并校验 SHASUMS256",
                "  --allow-host-node            # 仅做结构验证：显式放行（产物不可分发）",
                `当前宿主 node：${node.path}（${process.version}）`,
                node.warning,
            ].join("\n"),
        );
    }

    try {
        return await fillMacApp({ repoRoot, appPath, contentsDir, payloadRoot, name, identifier, executable, version: version || versionText, versionText, node, logger, warn });
    } catch (error) {
        // 失败时不能留下半个 .app：看到目录存在就会被当成打成功了。
        await fsp.rm(appPath, { recursive: true, force: true }).catch(() => {});
        throw error;
    }
}

async function fillMacApp({ repoRoot, appPath, contentsDir, payloadRoot, name, identifier, executable, version, versionText, node, logger, warn }) {
    await fsp.rm(appPath, { recursive: true, force: true });
    await fsp.mkdir(payloadRoot, { recursive: true });
    await fsp.mkdir(path.join(contentsDir, "MacOS"), { recursive: true });
    await fsp.mkdir(path.join(contentsDir, "Resources"), { recursive: true });

    // payload：按白名单逐项拷，排除项在 copyPayload 里生效。
    const copied = await copyPayload(repoRoot, payloadRoot, {
        filter: planPayload(),
        warn: (message) => logger(`  ${message}`),
    });

    // 网关依赖：启动器会自己解压 launcher/gateway-deps.zip，但那是**写进包内**的
    // comfyui-gateway/node_modules —— 包被 Gatekeeper 挂成只读时（从「下载」里双击）
    // 就会失败，网关起不来、画布也就没有后端。所以打包时先解压好，
    // 首次启动不需要再写包里任何一个字节。
    const depsZip = path.join(repoRoot, "launcher", "gateway-deps.zip");
    if (fs.existsSync(depsZip)) {
        const gatewayPayload = path.join(payloadRoot, "comfyui-gateway");
        await fsp.mkdir(gatewayPayload, { recursive: true });
        const unpack = spawnSync("tar", ["-xf", depsZip, "-C", gatewayPayload], { timeout: 300000 });
        if (unpack.status !== 0) throw new Error(`解压网关依赖失败：${depsZip}`);
        logger(`已解压网关依赖到 comfyui-gateway/node_modules`);
    } else {
        warn("缺少 launcher/gateway-deps.zip：首次启动时启动器会尝试下载网关依赖，离线环境下会失败");
    }

    // 内置运行时（已在 buildMacApp 里定好并断言过）。
    const nodeDest = path.join(payloadRoot, "node", "bin", "node");
    await fsp.mkdir(path.dirname(nodeDest), { recursive: true });
    await fsp.copyFile(node.path, nodeDest);
    await fsp.chmod(nodeDest, 0o755);
    const license = await copyNodeLicense(node.path, path.join(payloadRoot, "node"));
    if (!license) warn("没有找到 node 的 LICENSE；分发自带运行时请手工补上许可证");
    const versionProbe = spawnSync(nodeDest, ["--version"], { encoding: "utf8", timeout: 15000 });
    const nodeVersionActual = versionProbe.status === 0 ? String(versionProbe.stdout || "").trim() : "";
    if (node.warning) warn(node.warning);
    logger(`运行时：${node.path}（来源 ${node.source}${nodeVersionActual ? `，${nodeVersionActual}` : ""}）`);

    // Info.plist + 启动脚本。
    const plist = appInfoPlist({ name, identifier, executable, version: version || versionText });
    await fsp.writeFile(path.join(contentsDir, "Info.plist"), plist, "utf8");
    const launcherPath = path.join(contentsDir, "MacOS", executable);
    await fsp.writeFile(launcherPath, launchScript({ appName: name, bundleId: identifier }), "utf8");
    await fsp.chmod(launcherPath, 0o755);

    // 随包说明书（未签名 / 首次右键打开 / 需要一台装了 ComfyUI 的机器）。
    const doc = await installDoc(repoRoot);
    await fsp.writeFile(path.join(contentsDir, "Resources", "INSTALL-mac.md"), doc, "utf8");

    const appSizeBytes = await dirSize(appPath);
    return {
        appPath,
        appSizeBytes,
        payloadFiles: copied.files.length,
        payloadBytes: copied.bytes,
        version: version || versionText,
        node: { path: node.path, source: node.source, bundled: node.bundled, version: nodeVersionActual, warning: node.warning },
        bundledNode: { version: nodeVersionActual, source: node.source, bundled: node.bundled },
        // 只有自带运行时的包才是可分发产物；结构验证包不能被误当成 release。
        distributable: node.bundled,
    };
}

/* -------------------------------------------------------------------- dmg */

/** hdiutil 的参数。`-ov` 覆盖旧产物、`UDZO` 压缩，保证可重复执行。 */
export function dmgCreateArgs({ volumeName = APP_NAME, sourceFolder, outPath }) {
    if (!sourceFolder || !outPath) throw new Error("dmgCreateArgs 需要 sourceFolder 与 outPath");
    return ["create", "-volname", volumeName, "-srcfolder", sourceFolder, "-ov", "-format", "UDZO", outPath];
}

async function buildDmg({ appPath, outDir, name = APP_NAME, version = "", logger = () => {} }) {
    const stage = path.join(outDir, ".dmg-stage");
    await fsp.rm(stage, { recursive: true, force: true });
    await fsp.mkdir(stage, { recursive: true });
    // 用 ditto 而不是 cp -R：它保留扩展属性与资源分支，双击出来的包才不会丢东西。
    execFileSync("ditto", [appPath, path.join(stage, path.basename(appPath))], { timeout: 600000 });
    // 拖进去就是安装。
    await fsp.symlink("/Applications", path.join(stage, "Applications"));
    const doc = path.join(path.dirname(appPath), "INSTALL-mac.md");
    if (fs.existsSync(doc)) await fsp.copyFile(doc, path.join(stage, "INSTALL-mac.md"));

    const dmgPath = path.join(outDir, `${name}${version ? `-${version}` : ""}-${process.arch === "x64" ? "x64" : "arm64"}.dmg`);
    const args = dmgCreateArgs({ volumeName: name, sourceFolder: stage, outPath: dmgPath });
    logger(`hdiutil ${args.join(" ")}`);
    const result = spawnSync("hdiutil", args, { encoding: "utf8", timeout: 600000 });
    await fsp.rm(stage, { recursive: true, force: true });
    if (result.status !== 0) {
        throw new Error(`hdiutil 生成 dmg 失败：${String(result.stderr || result.stdout || "").trim()}`);
    }
    return { dmgPath, dmgSizeBytes: fs.statSync(dmgPath).size };
}

/* -------------------------------------------------------------------- 下载 */

/**
 * 从 nodejs.org 下载官方 tarball 并校验 SHA256（需要显式 --fetch-node）。
 * 默认不跑：普通构建不联网，缺运行时就退回宿主 node 并标注「仅结构验证」。
 */
async function fetchNode({ cacheRoot, version, logger = () => {} }) {
    const info = nodeTarballInfo({ version, platform: "darwin", arch: process.arch === "x64" ? "x64" : "arm64" });
    const destination = path.join(cacheRoot, info.dirName);
    if (isExecutableFile(path.join(destination, "bin", "node"))) {
        logger(`运行时已存在，跳过下载：${destination}`);
        return destination;
    }
    await fsp.mkdir(cacheRoot, { recursive: true });
    logger(`下载 ${info.url}`);
    const download = async (url) => {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`下载失败 ${url}：HTTP ${res.status}`);
        return res;
    };
    const shasums = await (await download(info.shasumsUrl)).text();
    const expected = parseShasums(shasums, info.archiveName);
    if (!expected) throw new Error(`SHASUMS256.txt 里没有 ${info.archiveName}；请确认 node 版本是否存在`);
    const archive = path.join(cacheRoot, info.archiveName);
    const res = await download(info.url);
    const buffer = Buffer.from(await res.arrayBuffer());
    const digest = crypto.createHash("sha256").update(buffer).digest("hex");
    if (digest !== expected) throw new Error(`node tarball 校验失败：期望 ${expected}，实际 ${digest}`);
    await fsp.writeFile(archive, buffer);
    await fsp.mkdir(destination, { recursive: true });
    execFileSync("tar", ["-xzf", archive, "-C", destination, "--strip-components=1"], { timeout: 600000 });
    if (!isExecutableFile(path.join(destination, "bin", "node"))) throw new Error("解压后没有 bin/node；tarball 结构不符合预期");
    return destination;
}

/* -------------------------------------------------------------------- CLI */

function argValue(argv, name, fallback = "") {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 ? argv[index + 1] || fallback : fallback;
}

async function main() {
    const argv = process.argv.slice(2);
    if (process.platform !== "darwin") {
        console.error("这个脚本只产出 macOS 的 .app / .dmg，请在 mac 上运行。");
        process.exit(2);
    }
    const root = path.resolve(argValue(argv, "root", path.join(path.dirname(fileURLToPath(import.meta.url)), "..")));
    const outDir = path.resolve(argValue(argv, "out", path.join(root, "dist", "mac")));
    const name = argValue(argv, "name", APP_NAME);
    const nodeCache = argValue(argv, "node-cache", path.join(root, ".cache", "node"));
    const nodeVersion = argValue(argv, "node-version", "");
    const wantDmg = !argv.includes("--no-dmg");
    const allowHostNode = argv.includes("--allow-host-node");
    const logger = (message) => console.error(message);
    const warnings = [];

    if (argv.includes("--fetch-node")) await fetchNode({ cacheRoot: nodeCache, version: nodeVersion || process.version, logger });

    await fsp.mkdir(outDir, { recursive: true });
    const built = await buildMacApp({
        root,
        outDir,
        nodeBin: argValue(argv, "node", ""),
        nodeCache: fs.existsSync(nodeCache) ? nodeCache : "",
        nodeVersion,
        name,
        allowHostNode,
        version: argValue(argv, "version", ""),
        logger,
        warn: (message) => {
            warnings.push(message);
            logger(`警告：${message}`);
        },
    });
    logger(`已产出 ${built.appPath}（${built.appSizeBytes} 字节）`);

    // 说明书也放一份到 dmg 外层，方便直接看。
    await fsp.copyFile(path.join(built.appPath, "Contents", "Resources", "INSTALL-mac.md"), path.join(outDir, "INSTALL-mac.md")).catch(() => {});

    let dmg = { dmgPath: "", dmgSizeBytes: 0 };
    if (wantDmg) {
        dmg = await buildDmg({ appPath: built.appPath, outDir, name, version: built.version, logger });
        logger(`已产出 ${dmg.dmgPath}（${dmg.dmgSizeBytes} 字节）`);
    }

    const result = {
        ok: true,
        version: built.version,
        appPath: built.appPath,
        appSizeBytes: built.appSizeBytes,
        dmgPath: dmg.dmgPath,
        dmgSizeBytes: dmg.dmgSizeBytes,
        node: built.node,
        distributable: built.distributable,
        writableState: true,
        warnings,
    };
    // 最后一行是给 CI / 脚本读的机器可读结果。
    console.log(JSON.stringify(result));
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
    main().catch((error) => {
        console.error(`打包失败：${error?.message || error}`);
        process.exit(1);
    });
}
