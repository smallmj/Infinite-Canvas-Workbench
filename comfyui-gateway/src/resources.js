import fs from "node:fs";
import os from "node:os";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";

import { findUnetLoader } from "./base-models.js";
import { MODEL_LOADER_SPECS } from "./model-loaders.js";
import { findSimilarModel, FUZZY_MODEL_EXTENSIONS } from "./model-match.js";
import { collectModelRoots, clearExtraModelPathsCache, desktopAppSupportDir, readDesktopSettings, resolveModelRootPlan } from "./model-paths.js";
import { isManualModelCategory, manualCustomNodeRoots, manualModelRoots } from "./directories.js";
import { classifyHost, selectDownloadSources } from "./resource-sources.js";
import { nowIso, truncate, writeJsonAtomic } from "./util.js";

const MODEL_DIRS = new Set(["diffusion_models", "text_encoders", "vae", "vae_approx", "loras", "checkpoints", "upscale_models", "latent_upscale_models", "vdn", "clip_vision", "clip_projections", "background_removal", "geometry_estimation", "LLM", "SEEDVR2"]);
const VDN_STAGE_RESOURCE_PREFIX = "h3_vdn_stage_";
const RETIRED_RESOURCE_IDS = new Set(["h3_character_swap_lora", "h3_vdn_node", "qwen21_outpaint_lora"]);
const H3_PACK_ID = "h3";
const H3_PUBLIC_WORKFLOW_IDS = ["video-h3-ref2va-novdn"];
const FOUR_VIEW_PACK_ID = "krea2-four-view";
const FOUR_VIEW_WORKFLOW_ID = "image-krea2-four-view";
const FOUR_VIEW_RESOURCE_IDS = ["krea2_turbo_fp8_scaled", "qwen3vl_4b_fp8_scaled", "qwen_image_vae", "krea2_four_view_lora"];
const WEIGHT_FILE_EXTENSIONS = /\.(safetensors|sft|ckpt|pt|pth|bin|gguf|onnx|data|engine)$/i;
const LOADER_BY_DIR = {
    diffusion_models: { classType: "UNETLoader", input: "unet_name" },
    text_encoders: { classType: "CLIPLoader", input: "clip_name" },
    vae: { classType: "VAELoader", input: "vae_name" },
    loras: { classType: "LoraLoaderModelOnly", input: "lora_name" },
    checkpoints: { classType: "CheckpointLoaderSimple", input: "ckpt_name" },
    upscale_models: { classType: "UpscaleModelLoader", input: "model_name" },
    clip_vision: { classType: "CLIPVisionLoader", input: "clip_name" },
};
const JOB_LIMIT = 20;

function isFile(file) {
    try {
        return fs.statSync(file).isFile();
    } catch {
        return false;
    }
}

function isDir(dir) {
    try {
        return fs.statSync(dir).isDirectory();
    } catch {
        return false;
    }
}

// Windows 下 child.kill() 只结束包装脚本，编译器孙进程会继续占 GPU；
// 取消时必须整棵进程树一起结束。
function killChildTree(child) {
    if (!child || !child.pid) return;
    if (process.platform === "win32") {
        const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        killer.on("error", () => {
            try {
                child.kill();
            } catch {
                // 子进程已退出。
            }
        });
        return;
    }
    try {
        child.kill();
    } catch {
        // 子进程已退出。
    }
}

function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    } catch {
        return null;
    }
}

// 面向用户的体积文案。GB 保留一位、MB/字节不保留小数，
// 这样「还差 11.0 GB」这种句子里不会出现无意义的精度。
function formatByteSize(bytes) {
    const value = Math.max(0, Number(bytes) || 0);
    if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`;
    if (value >= 1024 ** 2) return `${Math.round(value / 1024 ** 2)} MB`;
    if (value >= 1024) return `${Math.round(value / 1024)} KB`;
    return `${Math.round(value)} B`;
}

function targetParts(target) {
    const parts = String(target || "").replace(/\\/g, "/").split("/").filter(Boolean);
    if (!parts.length || parts.some((part) => part === ".." || part === ".")) throw new Error(`非法资源路径：${target}`);
    const dir = parts.shift();
    if (!MODEL_DIRS.has(dir) && dir !== "custom_nodes") throw new Error(`不支持的资源目录：${dir}`);
    return { dir, file: parts.join("/") };
}

function resolveComfyRoot(config) {
    const candidates = [];
    const add = (value) => {
        if (!value) return;
        const resolved = path.resolve(value);
        candidates.push(resolved);
        candidates.push(path.join(resolved, "ComfyUI"));
    };
    const explicit = String(config.comfyDir || "").trim();
    if (explicit) {
        // 用户显式指定的目录只认它自己；无效时绝不回退到别的 ComfyUI 安装。
        add(explicit);
    } else {
        add(config.comfyFrontendDir);
        let cursor = config.comfyWorkflowsDir ? path.resolve(config.comfyWorkflowsDir) : "";
        for (let i = 0; cursor && i < 6; i += 1) {
            candidates.push(cursor);
            const parent = path.dirname(cursor);
            if (parent === cursor) break;
            cursor = parent;
        }
        const home = os.homedir();
        for (const fallback of [
            "C:/ComfyUI",
            "D:/ComfyUI",
            "E:/ComfyUI",
            "C:/ComfyUI_windows_portable",
            path.join(home, "ComfyUI"),
            path.join(home, "Documents", "ComfyUI"),
        ]) {
            add(fallback);
        }
    }
    const seen = new Set();
    for (const dir of candidates) {
        const key = dir.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        if (isFile(path.join(dir, "main.py")) || isDir(path.join(dir, "custom_nodes")) || isDir(path.join(dir, "models"))) return dir;
    }
    return "";
}

export function inferComfyRootFromFolderPaths(folderPaths = {}) {
    const strict = [];
    const loose = [];
    for (const value of Object.values(folderPaths || {})) {
        if (!Array.isArray(value)) continue;
        for (const entry of value) {
            if (typeof entry !== "string" || !entry.trim()) continue;
            const resolved = path.resolve(entry);
            const parts = resolved.split(path.sep);
            for (let index = parts.length - 1; index > 0; index -= 1) {
                if (parts[index].toLowerCase() !== "models") continue;
                const candidate = parts.slice(0, index).join(path.sep);
                if (!candidate) continue;
                if (isFile(path.join(candidate, "main.py")) || isDir(path.join(candidate, "custom_nodes"))) {
                    strict.push(candidate);
                } else if (isDir(path.join(candidate, "models")) && path.parse(candidate).root !== candidate) {
                    loose.push(candidate);
                }
            }
        }
    }
    return strict[0] || loose[0] || "";
}

function pythonFromBat(bat) {
    try {
        const text = fs.readFileSync(bat, "utf8");
        const match = text.match(/(?:^|[\s"'])((?:[A-Za-z]:)?[^"'\r\n]*?python(?:w)?\.exe)\b/i);
        if (!match) return "";
        const token = match[1].trim().replace(/^"|"$/g, "");
        return path.isAbsolute(token) ? token : path.resolve(path.dirname(bat), token);
    } catch {
        return "";
    }
}

const processPythonCache = new Map();

// 从监听 ComfyUI 端口的进程反查它真实的 Python，兼容非便携版/conda/自定义启动脚本。
function pythonFromRunningComfy(config) {
    if (process.platform !== "win32") return "";
    let port = 8188;
    try {
        const url = new URL(config.comfyUrl || "http://127.0.0.1:8188");
        port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
    } catch {
        port = 8188;
    }
    const cached = processPythonCache.get(port);
    if (cached && Date.now() - cached.at < 30000) return cached.value;
    const systemRoot = process.env.SystemRoot || "C:\\Windows";
    const powershell = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const script = [
        `$conn = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1`,
        "if ($conn) {",
        "  $proc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $conn.OwningProcess)",
        // 控制台按系统代码页输出，中文路径会被读成乱码；用 UTF-8 Base64 回传。
        "  if ($proc) { [Console]::Out.Write([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($proc.ExecutablePath))) }",
        "}",
    ].join("\n");
    let found = "";
    try {
        const output = execFileSync(powershell, ["-NoProfile", "-Command", script], {
            timeout: 4000,
            windowsHide: true,
            encoding: "utf8",
            maxBuffer: 64 * 1024,
        });
        const encoded = String(output || "").split(/\r?\n/).map((line) => line.trim()).find(Boolean) || "";
        const first = encoded ? Buffer.from(encoded, "base64").toString("utf8").trim() : "";
        if (first && /python(?:w)?\.exe$/i.test(first) && isFile(first)) found = first;
    } catch {
        found = "";
    }
    processPythonCache.set(port, { value: found, at: Date.now() });
    return found;
}

const pythonProbeCache = new Map();

function pythonRuns(file) {
    if (!file) return false;
    const cached = pythonProbeCache.get(file);
    if (cached && Date.now() - cached.at < 300000) return cached.ok;
    let ok = false;
    try {
        const stdout = execFileSync(file, ["-c", "import sys;print(sys.version_info[0])"], {
            timeout: 8000,
            windowsHide: true,
            encoding: "utf8",
        });
        ok = /^\s*3\s*$/m.test(String(stdout || ""));
    } catch {
        ok = false;
    }
    pythonProbeCache.set(file, { at: Date.now(), ok });
    return ok;
}

function resolveComfyPython(config, root, { probeProcess = false } = {}) {
    const candidates = [];
    const add = (value) => {
        if (value) candidates.push(value);
    };
    add(process.env.COMFY_PYTHON);
    // POSIX 布局：Desktop 的实例用 <安装根>/ComfyUI/.venv，独立版另有 standalone-env。
    // 这些路径在 Windows 上不存在，加了也不影响那边的行为。
    const addPosix = (base) => {
        add(path.join(base, ".venv", "bin", "python3"));
        add(path.join(base, ".venv", "bin", "python"));
        add(path.join(base, "venv", "bin", "python3"));
        add(path.join(base, "venv", "bin", "python"));
        add(path.join(base, "bin", "python3"));
        add(path.join(base, "bin", "python"));
        // <安装根>/standalone-env/bin/python3（Desktop 独立版）
        add(path.join(path.dirname(base), "standalone-env", "bin", "python3"));
        add(path.join(path.dirname(base), "standalone-env", "bin", "python"));
    };
    const roots = [root, config.comfyDir].filter(Boolean);
    for (const base of roots) {
        add(path.join(base, "python.exe"));
        add(path.join(base, "python_embeded", "python.exe"));
        add(path.join(base, "python_embedded", "python.exe"));
        // 整合包常见布局：环境根目录下的 python/python.exe 或 env/Scripts、env/python。
        add(path.join(base, "python", "python.exe"));
        add(path.join(base, "env", "python.exe"));
        add(path.join(base, "env", "python", "python.exe"));
        add(path.join(base, "env", "Scripts", "python.exe"));
        add(path.join(base, "venv", "Scripts", "python.exe"));
        add(path.join(base, ".venv", "Scripts", "python.exe"));
        add(path.join(base, "Scripts", "python.exe"));
        add(path.join(base, "miniconda3", "python.exe"));
        add(path.join(base, "miniforge3", "python.exe"));
        add(path.join(base, "anaconda3", "python.exe"));
        add(pythonFromBat(path.join(base, "run_nvidia_gpu.bat")));
        addPosix(base);
        try {
            const envs = path.join(base, "envs");
            for (const name of fs.readdirSync(envs)) {
                add(path.join(envs, name, "python.exe"));
                add(path.join(envs, name, "Scripts", "python.exe"));
                add(path.join(envs, name, "bin", "python3"));
            }
        } catch {
            // 没有 conda envs 目录。
        }
    }
    if (root) {
        const parent = path.dirname(root);
        add(path.join(parent, "python", "python.exe"));
        add(path.join(parent, "env", "python.exe"));
        add(path.join(parent, "env", "python", "python.exe"));
        add(path.join(parent, "env", "Scripts", "python.exe"));
        add(path.join(parent, "standalone-env", "bin", "python3"));
        add(pythonFromBat(path.join(parent, "run_nvidia_gpu.bat")));
    }
    if (probeProcess) {
        // pip 安装必须先确认真能跑：整合包里可能存在一个坏掉的 env\Scripts\python.exe。
        const working = candidates.find((candidate) => isFile(candidate) && pythonRuns(candidate));
        if (working) return working;
        return pythonFromRunningComfy(config);
    }
    return candidates.find(isFile) || "";
}

function safeUrl(value) {
    try {
        const url = new URL(String(value));
        return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : "";
    } catch {
        return "";
    }
}

function normalizeSources(resource) {
    return (Array.isArray(resource.sources) ? resource.sources : [])
        .map((source) => (typeof source === "string" ? { url: source } : source))
        .map((source) => ({ ...source, url: source?.url ? safeUrl(source.url) : "" }))
        .filter((source) => source.url || ((source.kind === "bundled" || source.kind === "bundled-dir") && source.path));
}

// 下载候选 = 按 §6.2 过滤后的源。`status()` 仍列出全部（并标注境外），
// 但真正的网络请求只走这一份，避免「界面上看着有源、实际被静默跳过」。
function downloadableSources(resource, allowOverseas) {
    return selectDownloadSources(resource, { allowOverseas: Boolean(allowOverseas) });
}

/**
 * 安装时要走的源；一个都不可用时给一句人话。
 *
 * 「只剩国外源」与「根本没配源」是两种完全不同的故障：前者用户只要打开开关
 * 就能继续，所以必须点名是国外源被挡掉了，而不是报一句「没有配置下载源」。
 */
function installSources(resource, allowOverseas, { kind = "下载源" } = {}) {
    const available = downloadableSources(resource, allowOverseas);
    if (available.length) return available;
    const all = normalizeSources(resource);
    if (all.length && !allowOverseas) {
        const hosts = [...new Set(all.map((source) => (source.url ? classifyHost(source.url) === "overseas" ? new URL(source.url).hostname : "" : "")).filter(Boolean))];
        throw new Error(
            `只有国外源，已在默认策略下跳过（${hosts.join("、") || "境外主机"}）。` +
                `国内源不可用时可打开设置里的「允许国外源」再试。`,
        );
    }
    throw new Error(`没有配置${kind}`);
}

function execFileText(file, args) {
    return new Promise((resolve, reject) => {
        execFile(file, args, { timeout: 4000, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => {
            if (error) reject(error);
            else resolve(String(stdout || ""));
        });
    });
}

function validateIndex(index) {
    if (!index || index.schema !== 1 || !Array.isArray(index.packs) || !Array.isArray(index.resources)) {
        throw new Error("资源索引格式不正确");
    }
    const ids = new Set();
    for (const resource of index.resources) {
        if (!resource?.id || ids.has(resource.id)) throw new Error(`资源 ID 缺失或重复：${resource?.id}`);
        ids.add(resource.id);
        targetParts(resource.target);
    }
    for (const pack of index.packs) {
        if (!pack?.id) throw new Error("功能包缺少 ID");
        for (const id of pack.resources || []) {
            if (!ids.has(id)) throw new Error(`功能包 ${pack.id} 引用了不存在的资源 ${id}`);
        }
        for (const [workflowId, workflowIds] of Object.entries(pack.workflowDependencies || {})) {
            if (!Array.isArray(workflowIds)) throw new Error(`功能包 ${pack.id} 的工作流 ${workflowId} 依赖格式不正确`);
            for (const id of workflowIds) {
                if (!ids.has(id)) throw new Error(`工作流 ${workflowId} 引用了不存在的资源 ${id}`);
            }
        }
    }
    return index;
}

export function isRetiredResourceId(id) {
    const value = String(id || "");
    return value.startsWith(VDN_STAGE_RESOURCE_PREFIX) || RETIRED_RESOURCE_IDS.has(value);
}

function mergeFourViewIds(value) {
    const merged = [...FOUR_VIEW_RESOURCE_IDS];
    for (const id of Array.isArray(value) ? value : []) {
        if (!merged.includes(id)) merged.push(id);
    }
    return merged;
}

// 旧远端/旧缓存索引没有独立四视图包和 downloadable 标记；本地、远端、缓存三条
// 加载路径都先过这里，保证索引来源不再改变资源入口和 VDN 下载禁令。
export function normalizeResourceIndex(index) {
    if (!index || typeof index !== "object" || !Array.isArray(index.packs) || !Array.isArray(index.resources)) return index;
    for (const resource of index.resources) {
        if (!resource || !isRetiredResourceId(resource.id)) continue;
        resource.downloadable = false;
        if (resource.id === "h3_vdn_node") resource.autoInstall = false;
    }
    const availableIds = new Set(index.resources.map((resource) => resource?.id));
    const packs = index.packs;
    let fourView = packs.find((pack) => pack && pack.id === FOUR_VIEW_PACK_ID);
    const krea2Pack = packs.find((pack) => pack && pack.id === "krea2");
    if (!fourView && krea2Pack && FOUR_VIEW_RESOURCE_IDS.every((id) => availableIds.has(id))) {
        fourView = {
            id: FOUR_VIEW_PACK_ID,
            label: "Krea2 角色四视图",
            description: "在 Krea2 底模上生成角色四视图设定图",
            family: krea2Pack.family || "krea2",
            tier: krea2Pack.tier || "standard",
            optional: true,
            standalone: true,
            autoRecommend: false,
            workflows: [FOUR_VIEW_WORKFLOW_ID],
            resources: [...FOUR_VIEW_RESOURCE_IDS],
            optionalResources: [...FOUR_VIEW_RESOURCE_IDS],
            workflowDependencies: { [FOUR_VIEW_WORKFLOW_ID]: [...FOUR_VIEW_RESOURCE_IDS] },
        };
        packs.push(fourView);
    }
    if (fourView) {
        fourView.standalone = true;
        if (fourView.optional === undefined) fourView.optional = true;
        fourView.resources = mergeFourViewIds(fourView.resources);
        fourView.optionalResources = mergeFourViewIds(fourView.optionalResources);
        fourView.workflowDependencies = fourView.workflowDependencies && typeof fourView.workflowDependencies === "object" ? fourView.workflowDependencies : {};
        fourView.workflowDependencies[FOUR_VIEW_WORKFLOW_ID] = mergeFourViewIds(fourView.workflowDependencies[FOUR_VIEW_WORKFLOW_ID]);
        const workflows = Array.isArray(fourView.workflows) ? fourView.workflows : [];
        if (!workflows.includes(FOUR_VIEW_WORKFLOW_ID)) fourView.workflows = [FOUR_VIEW_WORKFLOW_ID, ...workflows];
    }
    for (const pack of packs) {
        if (!pack || typeof pack !== "object") continue;
        if (pack.id === "krea2") {
            if (Array.isArray(pack.resources)) pack.resources = pack.resources.filter((id) => id !== "krea2_four_view_lora");
            if (Array.isArray(pack.optionalResources)) pack.optionalResources = pack.optionalResources.filter((id) => id !== "krea2_four_view_lora");
        }
        if (pack.id !== H3_PACK_ID) continue;
        if (Array.isArray(pack.resources)) pack.resources = pack.resources.filter((id) => !isRetiredResourceId(id));
        if (Array.isArray(pack.optionalResources)) pack.optionalResources = pack.optionalResources.filter((id) => !isRetiredResourceId(id));
        if (Array.isArray(pack.workflows)) pack.workflows = H3_PUBLIC_WORKFLOW_IDS.filter((id) => pack.workflows.includes(id));
        // workflowDependencies 保留 VDN 原样：setup/runtimeProblemsFor 靠它判断已安装用户是否完整。
    }
    return index;
}

export function buildTrtCompileHint({ python, compiler, input, output, device = 0 }) {
    const quote = (value) => (/[\s"]/.test(value) ? `"${String(value).replace(/"/g, '\\"')}"` : value);
    const command = [python, compiler, "--input", input, "--output", output, "--device", String(device)].map(quote).join(" ");
    return [
        "H3 的 TensorRT VAE engine 没有编译成功，视频工作流暂时用不了。",
        "可以把下面这段话直接发给你的 AI Agent：",
        `「请在这台机器的 ComfyUI 环境里安装与本机 CUDA/驱动匹配的 tensorrt，然后重新编译 H3 的 VAE engine：${command}。如果编译仍然报错，把完整报错贴给你。」`,
    ].join("\n");
}

function versionParts(value) {
    const match = String(value || "").match(/(\d+)\.(\d+)(?:\.(\d+))?/);
    return match ? [Number(match[1]), Number(match[2]), Number(match[3] || 0)] : null;
}

function compareVersionParts(left, right) {
    for (let index = 0; index < 3; index += 1) {
        if (left[index] !== right[index]) return left[index] > right[index] ? 1 : -1;
    }
    return 0;
}

function satisfiesVersion(value, spec) {
    const current = versionParts(value);
    if (!current) return false;
    const text = String(spec || "").trim();
    if (!text) return true;
    return text.split(",").every((part) => {
        const match = part.trim().match(/^(>=|<=|>|<|=)?\s*v?(.+)$/);
        if (!match) return false;
        const target = versionParts(match[2]);
        if (!target) return false;
        const compared = compareVersionParts(current, target);
        switch (match[1] || "=") {
            case ">=":
                return compared >= 0;
            case "<=":
                return compared <= 0;
            case ">":
                return compared > 0;
            case "<":
                return compared < 0;
            default:
                return compared === 0;
        }
    });
}

function cudaMatches(value, expected) {
    const current = String(value || "").trim();
    const target = String(expected || "").trim();
    if (!current || !target) return false;
    return current === target || current.startsWith(`${target}.`);
}

// 预编译轮的平台标签。索引里全部是 Windows/CUDA 产物，mac 上装不了——
// 那是平台缺口，不是「缺资源」，两者对用户是两条完全不同的路。
const WHEEL_PLATFORM_TAGS = {
    windows: /(?:^|[-_.])(win_amd64|win32|win-arm64)(?:[-_.]|$)/i,
    macos: /(?:^|[-_.])(macosx[_-][\w.]+|universal2|arm64)(?:[-_.]|$)/i,
    pure: /(?:^|[-_.])(py\d*|py2\.py3)[-_]none[-_]any\.whl$/i,
};

function platformOf(runtime) {
    if (runtime?.platform) return String(runtime.platform);
    return process.platform;
}

function wheelPlatformTag(url) {
    const name = String(url || "").split("/").pop() || "";
    const file = decodeURIComponent(name).toLowerCase();
    if (!file.endsWith(".whl")) return "unknown";
    if (WHEEL_PLATFORM_TAGS.pure.test(file)) return "pure";
    if (WHEEL_PLATFORM_TAGS.windows.test(file)) return "windows";
    if (WHEEL_PLATFORM_TAGS.macos.test(file)) return "macos";
    return "unknown";
}

/** 轮文件名里的具体平台段（win_amd64 / macosx_11_0_arm64 / any），用来说明缺口。 */
function wheelPlatformDetail(url) {
    const file = decodeURIComponent(String(url || "").split("/").pop() || "").toLowerCase();
    if (!file.endsWith(".whl")) return "";
    const parts = file.replace(/\.whl$/, "").split("-");
    // wheel 名形如 name-version[-build]-python-abi-platform。
    return parts.length >= 5 ? parts[parts.length - 1] : "";
}

function wheelUsable(entry, platform) {
    const tag = wheelPlatformTag(entry?.url);
    if (tag === "pure" || tag === "unknown") return true;
    if (platform === "win32") return tag === "windows";
    // darwin / linux 等非 Windows 平台：Windows 专用轮一律不可用。
    return tag !== "windows";
}

function wheelIsCudaOnly(entry) {
    // 带 cuda 约束的预编译轮是给 NVIDIA 显卡构建的：MPS 上没有路径。
    if (entry?.cuda) return true;
    return /(?:^|[-_.+])(cu\d{2,3})(?:[-_.]|$)/i.test(decodeURIComponent(String(entry?.url || "")));
}

/**
 * 这台机器到底有没有可用的预编译轮。
 *
 * 返回 `null` = 有（或这条资源根本不靠预编译轮）；否则给一个**平台缺口**，
 * 带 `kind: "platform"` 与可读原因。调用方据此把它排除出安装清单，
 * 而不是等到 pip 报错再让用户去猜。
 *
 * 只对预编译轮生效：纯 Python 包（py3-none-any）在任何平台都照常。
 */
export function pipPlatformGap(resource, runtime = {}) {
    const platform = platformOf(runtime);
    if (platform === "win32") return null; // Windows 是回归基线，行为一行不改。
    const matrix = Array.isArray(resource?.wheelMatrix) ? resource.wheelMatrix : [];
    const legacy = resource?.wheels && typeof resource.wheels === "object" ? Object.values(resource.wheels) : [];
    const entries = [...matrix, ...legacy.map((url) => ({ url }))].filter((entry) => entry?.url);
    if (!entries.length) return null;
    if (entries.some((entry) => wheelUsable(entry, platform) && !wheelIsCudaOnly(entry))) return null;
    const usable = entries.filter((entry) => wheelUsable(entry, platform));
    const windowsOnly = entries.filter((entry) => wheelPlatformTag(entry.url) === "windows");
    // 细节用具体的平台段（win_amd64），比「windows」这种归类更能让用户对上号。
    const details = [
        ...new Set(entries.map((entry) => wheelPlatformDetail(entry.url) || wheelPlatformTag(entry.url)).filter((tag) => tag && tag !== "unknown")),
    ];
    if (windowsOnly.length && !usable.length) {
        return {
            kind: "platform",
            reason: `只有 Windows 预编译轮（${details.join(" / ")}），当前平台 ${platform} 装不了`,
            details,
        };
    }
    if (!usable.length) {
        return { kind: "platform", reason: `没有适配当前平台 ${platform} 的预编译轮`, details };
    }
    // 剩下的都是 CUDA 专属轮：即使平台标签对得上，MPS 上也没有可用实现。
    return {
        kind: "platform",
        reason: `只有 CUDA 专属预编译轮（${details.join(" / ") || "cu"}），mac 的 MPS 上没有对应实现`,
        details,
    };
}

export function selectPipWheelForRuntime(resource, runtime, { platform = process.platform } = {}) {
    const matrix = Array.isArray(resource?.wheelMatrix) ? resource.wheelMatrix : [];
    if (!matrix.length) return null;
    for (const entry of matrix) {
        if (!entry?.url) continue;
        if (entry.python && !satisfiesVersion(runtime?.python, entry.python)) continue;
        if (entry.torch && !satisfiesVersion(runtime?.torch, entry.torch)) continue;
        if (entry.cuda && !cudaMatches(runtime?.cuda, entry.cuda)) continue;
        // 平台过滤放在选轮里：CUDA 轮在 mac 上永远不该被选中，
        // 哪怕它的 python/torch 都对得上。
        if (!wheelUsable(entry, platform)) continue;
        if (platform !== "win32" && wheelIsCudaOnly(entry)) continue;
        return {
            url: String(entry.url),
            size: Number(entry.size) || 0,
            sha256: String(entry.sha256 || ""),
            label: String(entry.label || ""),
        };
    }
    return null;
}

export function createResourceManager({
    config,
    setup,
    registry,
    logger,
    workflowVisibility = null,
    mainModels = null,
    hardware: hardwareOverride = null,
    // 连接模式与「允许国外源」由网关注入；未注入时按默认（非 remote、只用国内源）处理，
    // 这样单独使用这个模块的调用方（含测试）行为不变。
    connectionMode = () => "",
    allowOverseas = () => false,
    // 平台判定必须可注入：mac 上判平台缺口、Windows 上不判，这在上层是多平台 CI 的硬要求。
    platform = () => process.platform,
    // 节点装后 import 复验用的解释器：执行端自己的那个。空串表示解析不到。
    nodePython = null,
    // 目标目录的可用字节数。注入是为了让「差多少」这件事可测：
    // 真机上造不出一个「刚好差 11GB」的文件系统，而这条断言正是本工单的核心。
    // 返回 null / undefined 表示测不出来（不是 0）——那样的话不许假装够。
    freeBytes = null,
} = {}) {
    const indexPath = config.resourcesIndexPath || path.join(config.rootDir, "resources", "index.json");
    const indexCachePath = path.join(config.dataDir, "resources-index.json");
    const lockPath = path.join(config.dataDir, "resource-lock.json");
    // 任务落盘（PLAN §6.5）。网关重启后靠这份文件把没装完的任务接着跑完，
    // 只靠内存的话「下载中断后能续」这件事要等用户再点一次安装才成立。
    const jobsPath = config.resourceJobsPath || path.join(config.dataDir, "resource-jobs.json");
    const jobs = new Map();
    const inventoryCache = new Map();
    let index = null;
    let hardware = hardwareOverride;
    let indexSource = "local";
    let indexError = "";
    let indexWarning = "";
    let lock = { version: 1, installed: {} };
    let loadedAt = null;

    function comfyRoot() {
        const resolved = resolveComfyRoot(config);
        if (resolved) return resolved;
        // 显式配置无效时不改写成另一套 ComfyUI，交给调用方报出原路径。
        if (String(config.comfyDir || "").trim()) return "";
        return inferComfyRootFromFolderPaths(setup?.folderPaths?.() || {});
    }

    function comfyPython(root = comfyRoot()) {
        return resolveComfyPython(config, root);
    }

    // 装后 import 复验要用执行端自己的解释器：它才是将要加载这个节点的那个 Python。
    // 允许注入（测试与上层复用），否则按本机布局解析。
    function executorPython(root = comfyRoot()) {
        if (nodePython) {
            const injected = typeof nodePython === "function" ? nodePython() : nodePython;
            if (injected !== null && injected !== undefined) return String(injected);
        }
        return comfyPython(root);
    }

    function comfyPythonForBake(root = comfyRoot()) {
        return resolveComfyPython(config, root, { probeProcess: true });
    }

    // 写入前的可写性预检。
    //
    // 为什么不能只靠后面 fsp.mkdir / rename 的报错：mac 上的 TCC 与只读挂载会让
    // 写入在**很深的地方**才失败（.part 打开时 EACCES），用户看到的是
    // 「permission denied + 一个临时文件路径」，既看不懂也不知道该改哪里。
    // 这里先在目标目录真的写一个探针文件，把失败翻译成一句人话。
    async function assertWritable(dir) {
        const probe = path.join(dir, `.icw-write-probe-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
        try {
            await fsp.mkdir(dir, { recursive: true });
            await fsp.writeFile(probe, "1", "utf8");
            await fsp.unlink(probe);
        } catch (error) {
            await fsp.unlink(probe).catch(() => {});
            const hint =
                error?.code === "EACCES" || error?.code === "EPERM"
                    ? "目录不可写（只读挂载、权限不足，或系统隐私保护挡住了这个位置）。"
                    : error?.code === "EROFS"
                      ? "目录位于只读文件系统。"
                      : "无法写入目标目录。";
            const wrapped = new Error(`目标目录不可写：${dir}。${hint}`);
            wrapped.hint = `请确认这个目录的权限，或在设置里把它换成一个可写的模型目录。原始错误：${error?.code || ""} ${error?.message || ""}`.trim();
            throw wrapped;
        }
    }

    function canWrite(dir) {
        try {
            fs.accessSync(dir, fs.constants.W_OK);
            return true;
        } catch {
            return false;
        }
    }

    function desktopContext() {
        // Desktop 的配置只读：我们不写、不改、不迁移它的 settings.json 与 instance-model-paths。
        // 位置默认按平台标准目录推；配了 desktopSupportDir 就以它为准（非标准安装）。
        const appSupportDir = config.desktopSupportDir || desktopAppSupportDir();
        if (!appSupportDir) return null;
        const settingsFile = path.join(appSupportDir, "settings.json");
        return {
            appSupportDir,
            desktopSettingsFile: settingsFile,
            desktopSettings: readDesktopSettings(settingsFile),
        };
    }

    function modelRootPlan(dir, root = comfyRoot()) {
        return resolveModelRootPlan({
            dir,
            mode: connectionMode?.() || "",
            explicitRoots: manualRootsFor(dir),
            folderPaths: setup?.folderPaths?.() || {},
            comfyRoot: root,
            comfyDir: config.comfyDir,
            ...(desktopContext() || {}),
        });
    }

    function modelRoots(dir, root = comfyRoot()) {
        return collectModelRoots({
            dir,
            folderPaths: setup?.folderPaths?.() || {},
            comfyDir: config.comfyDir,
            comfyRoot: root,
            explicitRoots: manualRootsFor(dir),
            desktop: desktopContext(),
        });
    }

    function manualRootsFor(dir) {
        return manualModelRoots(setup?.getDirectorySettings?.() || null, dir);
    }

    function manualNodeRoots() {
        return manualCustomNodeRoots(setup?.getDirectorySettings?.() || null);
    }

    function customNodeRoots(root = comfyRoot()) {
        const roots = [...manualNodeRoots()];
        if (root) roots.push(path.join(root, "custom_nodes"));
        return [...new Set(roots.map((entry) => path.resolve(entry)))];
    }

    function modelFileCandidates(resource, root = comfyRoot()) {
        const { dir, file } = targetParts(resource.target);
        if (dir === "custom_nodes") return customNodeRoots(root).map((entry) => path.join(entry, file));
        return modelRoots(dir, root).map((entry) => path.join(entry, file));
    }

    function normalizeRelName(value) {
        return String(value || "").replace(/\\/g, "/").replace(/^\.?\//, "").trim().toLowerCase();
    }

    // 「这个名字对应的文件在磁盘上吗？」
    //
    // 清单（目录扫描结果 + 执行端 loader 上报的名字）只是**相对路径的来源**，
    // 从不是「存在」的证据：目录扫描有 5 秒缓存，而执行端的 loader 列表在它自己
    // 重启前根本不刷新。删掉文件后两者都还会报旧名字，把它们的名字直接当成
    // 「已安装」就会在删除后立刻点安装时报「资源已齐全」却什么也没下（#15）。
    // 所以凡是要判「存在」的地方，一律回到磁盘 stat 一次。
    function locateOnDisk(dir, root, relOrAbs) {
        const raw = String(relOrAbs || "").replace(/\\/g, "/").replace(/^\.?\//, "");
        if (!raw) return null;
        const candidates = path.isAbsolute(raw) ? [raw] : modelRoots(dir, root).map((base) => path.join(base, raw));
        for (const candidate of candidates) {
            if (!isFile(candidate)) continue;
            try {
                return { abs: candidate, size: fs.statSync(candidate).size };
            } catch {
                // 读不到就当作不存在：判定要继续往下走，不能因此报已安装。
            }
        }
        return null;
    }

    // ComfyUI 的 loader 只给相对文件名；用户可能放在子目录或重命名。这里把
    // “文件系统里的相对路径 + loader 列表”合成一份清单，按路径/文件名/体积匹配。
    function inventoryFor(dir, root) {
        const roots = modelRoots(dir, root);
        const key = `${dir}|${roots.join("|").toLowerCase()}`;
        const cached = inventoryCache.get(key);
        if (cached && Date.now() - cached.at < 5000) return cached.items;
        const items = [];
        const byRel = new Map();
        const addItem = (rel, absPath, size, fromLoader) => {
            const normalized = normalizeRelName(rel);
            if (!normalized) return;
            const existing = byRel.get(normalized);
            if (existing) {
                if (absPath && !existing.abs) {
                    existing.abs = absPath;
                    existing.size = size;
                }
                return;
            }
            const item = { rel: normalized, abs: absPath || "", size: Number(size) || 0, fromLoader: Boolean(fromLoader) };
            byRel.set(normalized, item);
            items.push(item);
        };
        for (const base of roots) {
            if (!isDir(base)) continue;
            const stack = [{ dir: base, depth: 0 }];
            const visited = new Set();
            const started = Date.now();
            while (stack.length && Date.now() - started < 2500) {
                const current = stack.pop();
                let real = "";
                try {
                    real = fs.realpathSync(current.dir).toLowerCase();
                } catch {
                    continue;
                }
                if (visited.has(real)) continue;
                visited.add(real);
                let entries = [];
                try {
                    entries = fs.readdirSync(current.dir, { withFileTypes: true });
                } catch {
                    continue;
                }
                for (const entry of entries) {
                    if (entry.name.startsWith(".")) continue;
                    const full = path.join(current.dir, entry.name);
                    if (entry.isDirectory()) {
                        if (current.depth < 5) stack.push({ dir: full, depth: current.depth + 1 });
                        continue;
                    }
                    if (!entry.isFile() || !WEIGHT_FILE_EXTENSIONS.test(entry.name)) continue;
                    let size = 0;
                    try {
                        size = fs.statSync(full).size;
                    } catch {
                        size = 0;
                    }
                    addItem(path.relative(base, full), full, size, false);
                }
            }
        }
        const spec = LOADER_BY_DIR[dir];
        const options = spec ? setup?.loaderOptions?.()?.[spec.classType] : null;
        if (Array.isArray(options)) {
            for (const name of options) {
                if (typeof name !== "string") continue;
                // 必须先落到真实文件才算存在；只有加载器列表里的旧名字不算，
                // 否则删除/移动文件后会一直显示已安装并跳过重新下载。
                const existsOnDisk = roots.some((base) => isFile(path.join(base, name)));
                if (existsOnDisk) addItem(name, path.join(roots.find((base) => isFile(path.join(base, name))), name), 0, true);
            }
        }
        inventoryCache.set(key, { at: Date.now(), items });
        return items;
    }

    function resourceMatch(resource, root = comfyRoot()) {
        const explicitRoot = String(config.comfyDir || "").trim();
        if (!root && explicitRoot) {
            return { present: false, path: "", rel: "", size: 0, matchedBy: "", mismatch: `配置的 ComfyUI 目录无效：${explicitRoot}` };
        }
        const { dir, file } = targetParts(resource.target);
        if (resource.type === "dir") {
            for (const base of modelRoots(dir, root)) {
                const candidate = path.join(base, file);
                if (isDir(candidate) && (isFile(path.join(candidate, "config.json")) || isFile(path.join(candidate, "model.safetensors")))) {
                    return { present: true, path: candidate, rel: root ? path.relative(root, candidate) : candidate, size: 0, matchedBy: "path", mismatch: "" };
                }
            }
            return { present: false, path: "", rel: "", size: 0, matchedBy: "", mismatch: "" };
        }
        if (dir === "custom_nodes") {
            for (const base of customNodeRoots(root)) {
                const target = path.join(base, file);
                if (isDir(target)) return { present: true, path: target, rel: root ? path.relative(root, target) : target, size: 0, matchedBy: "path", mismatch: "" };
            }
            return { present: false, path: "", rel: file, size: 0, matchedBy: "", mismatch: "" };
        }
        const wanted = normalizeRelName(file);
        const wantedBase = wanted.split("/").pop() || wanted;
        const expectedSize = Number(resource.size) || 0;
        const sameSize = (item) => !expectedSize || !item.size || item.size === expectedSize;
        let directMismatch = "";
        for (const candidate of modelFileCandidates(resource, root)) {
            if (!isFile(candidate)) continue;
            let candidateSize = 0;
            try {
                candidateSize = fs.statSync(candidate).size;
            } catch {
                candidateSize = 0;
            }
            if (sameSize({ size: candidateSize })) {
                return { present: true, path: candidate, rel: root ? path.relative(root, candidate) : candidate, size: candidateSize, matchedBy: "path", mismatch: "" };
            }
            if (expectedSize && candidateSize) {
                directMismatch = `本机同名文件大小不一致（${candidateSize} / 资源包 ${expectedSize}）`;
            }
        }
        const inventory = inventoryFor(dir, root);
        const exact = inventory.filter((item) => item.rel === wanted);
        const byBase = inventory.filter((item) => (item.rel.split("/").pop() || item.rel) === wantedBase);
        // 清单是「扫描那一刻」的快照：它带 5 秒缓存，而执行端自己的 loader 列表在重启前
        // 根本不会刷新。文件被删除后清单里仍有旧条目，先前的实现据此判「已安装」，
        // 于是删掉文件立刻点安装会报「资源已齐全」却什么都没下（#15）。
        // 所以清单只用来提供相对路径/别名，是否真的存在一律回到磁盘上确认。
        const roots = modelRoots(dir, root);
        const onDisk = (item) => {
            if (!item) return null;
            // 缓存里记下的绝对路径可能已经失效（文件被删/移走），不能因此就断定没有：
            // 同名文件可能还在别的模型根里，所以退回按相对路径在所有根下找一遍。
            const candidates = [...new Set([item.abs, ...roots.map((base) => path.join(base, item.rel))].filter(Boolean))];
            const abs = candidates.find((candidate) => isFile(candidate));
            if (!abs) return null;
            let size = 0;
            try {
                size = fs.statSync(abs).size;
            } catch {
                return null;
            }
            return { ...item, abs, size };
        };
        const choose = (items) => {
            for (const item of items) {
                const checked = onDisk(item);
                // 体积也以磁盘为准：缓存里的 size 可能来自被替换掉的旧文件。
                if (checked && sameSize(checked)) return checked;
            }
            return null;
        };
        let found = choose(exact) || choose(byBase);
        let matchedBy = found ? (found.rel === wanted ? "path" : "name") : "";
        let mismatch = "";
        if (!found) {
            const nameCandidate = onDisk(exact[0]) || onDisk(byBase[0]);
            if (nameCandidate) {
                found = nameCandidate;
                matchedBy = nameCandidate.rel === wanted ? "path" : "name";
                if (expectedSize && nameCandidate.size && nameCandidate.size !== expectedSize) {
                    mismatch = `本机同名文件大小不一致（${nameCandidate.size} / 资源包 ${expectedSize}），可能不是同一版本`;
                }
            }
        }
        if (!found && expectedSize > 0) {
            // 先按缓存体积筛，再逐个落盘确认；只有唯一候选才认，仍然要求真实存在。
            const sized = inventory.filter((item) => item.size === expectedSize && item.size > 0).map(onDisk).filter(Boolean);
            if (sized.length === 1) {
                found = sized[0];
                matchedBy = "size";
            }
        }
        let similarScore = 0;
        // 格式相同、名称相似度 ≥50% 的同类模型（不同量化/版本）识别；
        // 只对普通权重生效，.onnx/.engine 编译产物不做模糊匹配。
        if (!found && String(resource.type || "model") === "model") {
            const targetExt = path.extname(wantedBase).toLowerCase();
            if (FUZZY_MODEL_EXTENSIONS.has(targetExt)) {
                const similar = findSimilarModel(wantedBase, inventory.map((item) => item.rel));
                if (similar.file) {
                    const candidate = inventory.find((item) => item.rel === similar.file);
                    const checked = candidate ? onDisk(candidate) : null;
                    if (checked) {
                        found = checked;
                        matchedBy = "similar";
                        similarScore = similar.score;
                    }
                }
            }
        }
        if (found) {
            return { present: true, path: found.abs, rel: found.rel, size: found.size, matchedBy, mismatch: mismatch || directMismatch, similarScore };
        }
        return {
            present: false,
            path: "",
            rel: "",
            size: 0,
            matchedBy: "",
            mismatch: directMismatch,
        };
    }

    function existingPath(resource, root = comfyRoot()) {
        return resourceMatch(resource, root).path;
    }

    // 安装落点：优先 ComfyUI 实际在用、且可写的模型目录（含 extra_model_paths / 目录映射），
    // 都不可写时退回 <ComfyUI>/models/<类型>。
    function targetPath(resource, root = comfyRoot()) {
        const { dir, file } = targetParts(resource.target);
        if (dir === "custom_nodes") {
            // 用户显式配置了插件目录时，插件/目录资源只写该目录。
            const manual = manualNodeRoots();
            if (manual.length) {
                const writable = manual.find((entry) => isDir(entry) && canWrite(entry));
                if (writable) return path.join(writable, file);
                throw new Error(`手动插件目录不可用：${manual.join("、")}（目录不存在或不可写）`);
            }
            if (!root) throw new Error("未找到 ComfyUI 安装目录");
            return path.join(root, "custom_nodes", file);
        }
        // 手动配置了该类别目录时，只写手动目录；无效/不可写直接报错，不回退默认目录。
        const manual = manualRootsFor(dir);
        if (manual.length) {
            const writable = manual.find((entry) => isDir(entry) && canWrite(entry));
            if (writable) return path.join(writable, file);
            throw new Error(`手动模型目录不可用：${manual.join("、")}（目录不存在或不可写）`);
        }
        // 手动目录存在、但没有任何一个映射当前类别时也不能写回默认目录，
        // 否则用户仍然会在配置的目录里找不到刚下载的模型。
        const manualSettings = setup?.getDirectorySettings?.() || null;
        if (isManualModelCategory(dir) && manualSettings?.mode === "manual" && (manualSettings.modelDirs || []).length) {
            throw new Error(`手动模型目录未映射「${dir}」：${manualSettings.modelDirs.join("、")}（已阻止写入默认目录；请为该类别调整手动目录，或改回自动识别）`);
        }
        // 显式配置无效时不得从 folder_paths 或别的安装兜底写入。
        if (!root && String(config.comfyDir || "").trim()) throw new Error(`配置的 ComfyUI 目录无效：${config.comfyDir}（缺少 main.py / models / custom_nodes）`);
        // 解析出的落点必须与这个实例**实际在扫**的目录一致（#14）。
        // 不一致时按顺序硬写会把权重放进一个谁都看不见的目录，所以宁可在这里停下并说明。
        const plan = modelRootPlan(dir, root);
        if (plan.source === "desktop-mismatch") throw new Error(plan.reason);
        const writable = modelRoots(dir, root).find((entry) => isDir(entry) && canWrite(entry));
        if (writable) return path.join(writable, file);
        if (root) return path.join(root, "models", dir, file);
        if (String(config.comfyDir || "").trim()) throw new Error(`配置的 ComfyUI 目录无效：${config.comfyDir}（缺少 main.py / models / custom_nodes）`);
        throw new Error("未找到可写的 ComfyUI 模型目录；请确认 ComfyUI 已启动，并且「添加工作流」能识别到模型目录");
    }

    function restartRequiredFor(dir, target) {
        // 新插件/目录资源只有重启 ComfyUI 后才会被扫描加载。
        if (dir === "custom_nodes") return true;
        const manual = manualRootsFor(dir);
        if (!manual.length) return false;
        const normalized = path.resolve(target).toLowerCase();
        const root = manual.find((entry) => {
            const base = path.resolve(entry).toLowerCase();
            return normalized === base || normalized.startsWith(`${base}${path.sep}`);
        });
        if (!root) return false;
        const live = (setup?.folderPaths?.()?.[dir] || []).map((entry) => path.resolve(entry).toLowerCase());
        return !live.includes(path.resolve(root).toLowerCase());
    }

    async function loadLock() {
        const data = readJson(lockPath);
        if (data && data.version === 1 && data.installed && typeof data.installed === "object") lock = data;
    }

    async function saveLock() {
        await writeJsonAtomic(lockPath, lock);
    }

    async function loadIndex({ forceRemote = false } = {}) {
        indexError = "";
        indexWarning = "";
        indexSource = "local";
        let local = null;
        let localError = "";
        const localExists = fs.existsSync(indexPath);
        try {
            local = normalizeResourceIndex(validateIndex(readJson(indexPath)));
        } catch (error) {
            localError = localExists ? error.message : "文件不存在";
        }
        let cached = null;
        if (!local) {
            try {
                cached = normalizeResourceIndex(validateIndex(readJson(indexCachePath)));
            } catch {
                cached = null;
            }
        }
        const remoteUrls = [config.resourcesIndexUrl, config.resourcesIndexUrlBackup].filter(Boolean);
        const shouldFetchRemote = forceRemote || !local;
        if (shouldFetchRemote && remoteUrls.length) {
            let lastError = null;
            let remoteLoaded = false;
            for (const [urlIndex, url] of remoteUrls.entries()) {
                try {
                    const response = await fetch(url, {
                        signal: AbortSignal.timeout(config.resourcesFetchTimeoutMs || 8000),
                        headers: { Accept: "application/json" },
                    });
                    if (!response.ok) throw new Error(`HTTP ${response.status}`);
                    const remote = normalizeResourceIndex(validateIndex(await response.json()));
                    index = remote;
                    indexSource = urlIndex === 0 && config.resourcesIndexUrl ? "remote" : "remote-backup";
                    indexWarning = localError ? `本地索引不可用（${localError}），已从镜像加载` : "";
                    remoteLoaded = true;
                    await fsp.mkdir(config.dataDir, { recursive: true });
                    await writeJsonAtomic(indexCachePath, remote).catch(() => {});
                    break;
                } catch (error) {
                    lastError = error;
                }
            }
            if (!remoteLoaded) {
                if (local) {
                    index = local;
                    indexSource = "local";
                    indexWarning = `远端索引不可用：${lastError?.message || "未知错误"}，已使用本地索引`;
                } else if (cached) {
                    index = cached;
                    indexSource = "cache";
                    indexWarning = `本地索引不可用（${localError || "未知错误"}），远端也不可用（${lastError?.message || "未知错误"}），已使用缓存`;
                } else {
                    index = null;
                    indexSource = "none";
                    indexError = `本地索引不可用：${localError || "未知错误"}；远端索引不可用：${lastError?.message || "未知错误"}`;
                }
            }
        } else if (local) {
            index = local;
            indexSource = "local";
        } else if (cached) {
            index = cached;
            indexSource = "cache";
            indexWarning = `本地索引不可用（${localError || "未知错误"}），已使用缓存`;
        } else {
            index = null;
            indexSource = "none";
            indexError = `本地索引不可用：${localError || "未知错误"}`;
        }
        loadedAt = nowIso();
        return index;
    }

    async function probeHardware() {
        const ramTotalBytes = os.totalmem();
        const ramFreeBytes = os.freemem();
        const args = ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"];
        const commands = [
            ["nvidia-smi", args],
            [path.join(process.env.SystemRoot || "C:\\Windows", "System32", "nvidia-smi.exe"), args],
        ];
        for (const [file, commandArgs] of commands) {
            try {
                const output = await execFileText(file, commandArgs);
                const line = output.trim().split(/\r?\n/)[0];
                if (!line) continue;
                const comma = line.lastIndexOf(",");
                if (comma < 0) continue;
                const gpuName = line.slice(0, comma).trim();
                const vramTotalMb = Number(line.slice(comma + 1).trim());
                if (!gpuName || !Number.isFinite(vramTotalMb) || vramTotalMb <= 0) continue;
                return { gpuName, vramTotalMb: Math.round(vramTotalMb), ramTotalBytes, ramFreeBytes, detectedAt: nowIso(), source: "nvidia-smi" };
            } catch {
                // 试下一个 nvidia-smi 路径。
            }
        }
        return { gpuName: "", vramTotalMb: 0, ramTotalBytes, ramFreeBytes, detectedAt: nowIso(), source: "none" };
    }

    async function copyBundledSource(source, destination, jobItem, signal) {
        const root = path.resolve(config.rootDir);
        const file = path.resolve(root, String(source.path || "").replace(/^[/\\]+/, ""));
        if (!file.startsWith(`${root}${path.sep}`)) throw new Error("非法内置资源路径");
        if (!isFile(file)) throw new Error("内置资源不存在");
        if (signal?.aborted) throw new Error("已取消");
        const size = fs.statSync(file).size;
        await fsp.copyFile(file, destination);
        jobItem.bytes = size;
        updateJob(jobItem.job);
        return size;
    }

    function resourceLoaderSpecs(resource) {
        let dir = "";
        let file = "";
        try {
            ({ dir, file } = targetParts(resource.target));
        } catch {
            return [];
        }
        // llama-cpp 的 GGUF 不在标准 MODEL_LOADER_SPECS 里：主模型和 mmproj 是两个不同输入。
        if (dir === "LLM") {
            return [{
                classType: "llama_cpp_model_loader",
                input: /mmproj/i.test(file) ? "mmproj" : "model",
                from: file,
            }];
        }
        return MODEL_LOADER_SPECS.filter((spec) => (spec.dirs || []).includes(dir)).map((spec) => ({
            classType: spec.classType,
            input: spec.input,
            from: file,
        }));
    }

    function resourceAliasFor(resource) {
        for (const spec of resourceLoaderSpecs(resource)) {
            // 只有用户显式「自选替换」才显示为已替换；自动/相似别名由文件匹配呈现。
            const to = setup?.userModelAliasFor?.(spec.classType, spec.input, spec.from) || "";
            if (to) return { ...spec, to };
        }
        return null;
    }

    async function pickResourceReplacement(resourceId) {
        const resource = resourceById(resourceId);
        if (!resource) throw new Error("资源不存在");
        if (!["model", "bake"].includes(resource.type || "model")) throw new Error("这个资源不支持替换");
        let dir = "";
        try {
            dir = targetParts(resource.target).dir;
        } catch {
            throw new Error("这个资源不支持替换");
        }
        const picked = await setup.pickModelFile({ dir });
        return picked?.file || "";
    }

    async function setResourceReplacement(resourceId, file) {
        const resource = resourceById(resourceId);
        if (!resource) throw new Error("资源不存在");
        if (!["model", "bake"].includes(resource.type || "model")) throw new Error("这个资源不支持替换");
        const specs = resourceLoaderSpecs(resource);
        if (!specs.length) throw new Error("这个资源不支持替换");
        // 底模替换时清掉旧的“按包主模型”选择，避免旧的 UNET 覆盖压过新的资源替换。
        const dir = targetParts(resource.target).dir;
        if (dir === "diffusion_models" && mainModels?.setForWorkflow) {
            const targetFile = targetParts(resource.target).file;
            for (const pack of index?.packs || []) {
                if (!(pack.resources || []).includes(resourceId)) continue;
                const workflowIds = [...new Set([...(pack.workflows || []), ...Object.keys(pack.workflowDependencies || {})])];
                for (const workflowId of workflowIds) {
                    const entry = registry?.resolve?.(workflowId);
                    const defaultFile = findUnetLoader(entry?.workflow)?.file || "";
                    if (defaultFile && defaultFile.replace(/\\/g, "/") === targetFile) {
                        await mainModels.setForWorkflow(workflowId, "");
                    }
                }
            }
        }
        await setup.setModelAliases(specs.map((spec) => ({ ...spec, to: file })));
        inventoryCache.clear();
        clearExtraModelPathsCache();
        return status();
    }

    function registeredModel(modelDir, file) {
        const spec = LOADER_BY_DIR[modelDir];
        if (!spec) return false;
        const options = setup?.loaderOptions?.() || {};
        const list = Array.isArray(options[spec.classType]) ? options[spec.classType] : [];
        return list.includes(file);
    }

    const pipCheckCache = new Map();
    const pythonVersionCache = new Map();

    function pythonVersionFor(python) {
        if (!python) return "";
        const cached = pythonVersionCache.get(python);
        if (cached && Date.now() - cached.at < 600000) return cached.version;
        let version = "";
        try {
            version = String(execFileSync(python, ["-c", "import sys;print(f'{sys.version_info.major}.{sys.version_info.minor}')"], {
                timeout: 10000,
                windowsHide: true,
                encoding: "utf8",
            })).trim();
        } catch {
            version = "";
        }
        pythonVersionCache.set(python, { at: Date.now(), version });
        return version;
    }

    function pipImportStatus(python, module, { fresh = false, distribution = "", deep = false } = {}) {
        if (!python || !module) return { present: false, version: "", reason: "未找到 ComfyUI 的 Python" };
        const key = `${python}|${module}`.toLowerCase();
        const cached = pipCheckCache.get(key);
        if (!fresh && cached && Date.now() - cached.at < (cached.present ? 600000 : cached.unknown ? 15000 : 60000)) return cached;
        const distributionName = String(distribution || module).trim() || module;
        // 资源状态只需快速确认“装没装”：find_spec 不 import torch，冷启动时不会因为
        // 和 ComfyUI 抢磁盘/CPU 而误报缺失。真实 import 只在安装后验证时做。
        const code = deep
            ? [
                `import ${module} as _m`,
                "import importlib.metadata as _md",
                "try:",
                `    _v = _md.version(${JSON.stringify(distributionName)})`,
                "except Exception:",
                '    _v = ""',
                'print(getattr(_m, "__version__", "") or _v)',
            ].join("\n")
            : [
                "import importlib.util",
                "import importlib.metadata as _md",
                `_spec = importlib.util.find_spec(${JSON.stringify(module)})`,
                "if _spec is None:",
                "    raise SystemExit(3)",
                "try:",
                `    print(_md.version(${JSON.stringify(distributionName)}))`,
                "except Exception:",
                '    print("")',
            ].join("\n");
        try {
            const stdout = execFileSync(python, ["-c", code], {
                timeout: deep ? 60000 : 8000,
                windowsHide: true,
                encoding: "utf8",
            });
            // 第三方库可能在 stdout 打日志，版本号取最后一行。
            const lines = String(stdout || "").trim().split(/\r?\n/).filter(Boolean);
            const result = { present: true, version: lines.pop() || "", reason: "", method: deep ? "import" : "spec", at: Date.now() };
            pipCheckCache.set(key, result);
            return result;
        } catch (error) {
            const timedOut = error?.code === "ETIMEDOUT" || error?.killed === true || error?.signal === "SIGTERM";
            const missing = !deep && Number(error?.status) === 3;
            const reason = timedOut
                ? "运行库检测超时（Python 环境繁忙或 ComfyUI 正在启动）"
                : missing
                  ? `Python 环境缺少 ${module}`
                  : `无法确认 ${module} 状态：${truncate(String(error?.stderr || error?.message || error), 200)}`;
            const result = {
                present: false,
                version: "",
                reason,
                method: deep ? "import" : "spec",
                unknown: !missing,
                timedOut,
                at: Date.now(),
            };
            pipCheckCache.set(key, result);
            return result;
        }
    }

    function pipStatusFor(resource, root) {
        const python = comfyPythonForBake(root);
        const module = String(resource.module || resource.importName || "").trim();
        const distribution = String(resource.pipName || module).trim();
        const imported = pipImportStatus(python, module, { distribution });
        const distributionVersion = imported.present || imported.unknown ? "" : pipDistributionVersion(python, distribution);
        return { python, ...imported, distributionVersion };
    }

    function pipDistributionVersion(python, distribution) {
        if (!python || !distribution) return "";
        try {
            return String(
                execFileSync(python, ["-c", `import importlib.metadata as m;print(m.version(${JSON.stringify(String(distribution))}))`], {
                    timeout: 10000,
                    windowsHide: true,
                    encoding: "utf8",
                }),
            ).trim();
        } catch {
            return "";
        }
    }

    const pipRuntimeCache = new Map();

    function pipRuntimeFor(python) {
        if (!python) return { python: "", torch: "", cuda: "" };
        const cached = pipRuntimeCache.get(python);
        if (cached && Date.now() - cached.at < 1800000) return cached.info;
        let info = { python: pythonVersionFor(python), torch: "", cuda: "" };
        try {
            const stdout = execFileSync(
                python,
                [
                    "-c",
                    "import sys,json,torch;print(json.dumps({'python':f'{sys.version_info.major}.{sys.version_info.minor}','torch':torch.__version__,'cuda':torch.version.cuda or ''}))",
                ],
                { timeout: 20000, windowsHide: true, encoding: "utf8" },
            );
            const lines = String(stdout || "").trim().split(/\r?\n/).filter(Boolean).reverse();
            for (const line of lines) {
                const text = line.trim();
                if (!text.startsWith("{")) continue;
                const parsed = JSON.parse(text);
                info = {
                    python: String(parsed.python || info.python),
                    torch: String(parsed.torch || ""),
                    cuda: String(parsed.cuda || ""),
                };
                break;
            }
        } catch {
            // torch 导入失败时保留 Python 版本，wheel 选择会按缺失 Torch 处理。
        }
        pipRuntimeCache.set(python, { at: Date.now(), info });
        return info;
    }

    function pickPipWheel(resource, python) {
        const matrix = Array.isArray(resource?.wheelMatrix) ? resource.wheelMatrix : [];
        if (matrix.length) {
            const runtime = pipRuntimeFor(python);
            const selected = selectPipWheelForRuntime(resource, runtime);
            if (selected) return { ...selected, runtime };
            return { url: "", size: 0, sha256: "", label: "", runtime, missing: true };
        }
        const version = pythonVersionFor(python);
        const wheels = resource?.wheels && typeof resource.wheels === "object" ? resource.wheels : {};
        const url = String(wheels[version] || resource?.wheel || "").trim();
        return {
            url,
            size: 0,
            sha256: "",
            label: "",
            runtime: { python: version, torch: "", cuda: "" },
            missing: !url,
        };
    }

    function resourceStatus(resource, root) {
        const { dir, file } = targetParts(resource.target);
        const isNode = dir === "custom_nodes" || resource.type === "node";
        const isPip = resource.type === "pip";
        const pip = isPip ? pipStatusFor(resource, root) : null;
        const directMatch = isPip || isNode ? null : resourceMatch(resource, root);
        // 用户显式「自选替换」是基本功能：无论自动结果是精确、同名、体积还是相似，
        // 只要用户选过就以用户选择为准；自动匹配只在没有自选时生效。
        const alias = isPip || isNode ? null : resourceAliasFor(resource);
        // 别名同样可能是从执行端的**陈旧** loader 快照里解析出来的名字（用户选过的那个
        // 文件被删掉后，loader 不重启就还在列表里）。别名只决定「用哪个文件名」，
        // 到底在不在仍以磁盘为准——否则删完立刻装会报「已齐全」却什么都没装（#15）。
        const aliasFile = alias ? locateOnDisk(dir, root, alias.to) : null;
        const match = alias && aliasFile
            ? { present: true, path: aliasFile.abs, rel: alias.to, size: aliasFile.size, matchedBy: "alias", mismatch: "" }
            : isPip
              ? { present: Boolean(pip.present), path: "", rel: "", size: 0, matchedBy: pip.present ? "python" : "", mismatch: "" }
              : isNode
                ? (() => {
                      const nodeMatch = resourceMatch(resource, root);
                      const dirPresent = nodeMatch.present;
                      // 用户可能装的是同名插件的另一个目录（大小写/后缀不同），
                      // 只要能提供同样的节点类就算已装，避免重复下载。
                      const provides = Array.isArray(resource.provides) ? resource.provides.filter(Boolean) : [];
                      const classPresent = provides.length > 0 && provides.every((name) => setup?.hasNodeClass?.(name));
                      const present = dirPresent || classPresent;
                      return { present, path: dirPresent ? nodeMatch.path : "", rel: file, size: 0, matchedBy: dirPresent ? "path" : classPresent ? "class" : "", mismatch: "" };
                  })()
                : directMatch;
        const exists = Boolean(match.present);
        let size = Number(match.size) || 0;
        if (!size && match.path) {
            try {
                size = fs.statSync(match.path).size;
            } catch {
                size = 0;
            }
        }
        const registered = dir !== "custom_nodes" ? exists : false;
        const isBake = resource.type === "bake";
        const wheelMatrix = isPip && Array.isArray(resource.wheelMatrix) ? resource.wheelMatrix : [];
        const wheelPlan = isPip ? pickPipWheel(resource, pip?.python || "") : null;
        const wheelVersions = isPip
            ? wheelMatrix.length
                ? wheelMatrix.map((item) => `${item.cuda || "*"} / torch ${item.torch || "*"}`)
                : Object.keys(resource.wheels || {})
            : [];
        const pythonVersion = isPip ? (wheelPlan?.runtime?.python || pythonVersionFor(pip?.python || "")) : "";
        const missingRequires = isBake ? (resource.requires || []).filter((id) => {
            const dependency = index?.resources?.find((item) => item.id === id);
            if (!dependency) return true;
            if (!root) return true;
            return !resourceMatch(dependency, root).present;
        }) : [];
        // 平台缺口优先于「缺资源」：装了也跑不了的东西不该出现在待装清单里，
        // 也不该被算进 missing 让用户以为重试有救。
        const gap = isPip && !exists ? pipPlatformGap(resource, { platform: platform() }) : null;
        const status = gap
            ? "platform-gap"
            : isBake
              ? (exists ? "present" : missingRequires.length ? "blocked" : "missing")
              : isNode
                ? exists ? "present" : "missing"
                : exists
                  ? "present"
                  : "missing";
        const installed = lock.installed?.[resource.id] || null;
        return {
            id: resource.id,
            type: resource.type || "model",
            label: resource.label || resource.id,
            target: resource.target,
            size: Number(resource.size) || 0,
            sha256: resource.sha256 || "",
            license: resource.license || "",
            note: resource.note || "",
            sources: (() => {
                // 列全，但把「会/不会被真正请求」标出来：用户看到清单与开关的关系才解释得通。
                const sources = normalizeSources(resource).map((source) => ({
                    ...source,
                    overseas: source.url ? classifyHost(source.url) === "overseas" : false,
                }));
                return resource.bundleDir ? [{ kind: "bundled-dir", path: resource.bundleDir, label: "内置目录", overseas: false }, ...sources] : sources;
            })(),
            // 一个可下载的候选都没有时，原因要么是没配源、要么是只剩国外源被挡掉了。
            sourcesAvailable: downloadableSources(resource, allowOverseas?.()).length,
            overseasBlocked:
                !downloadableSources(resource, allowOverseas?.()).length &&
                normalizeSources(resource).some((source) => source.url && classifyHost(source.url) === "overseas"),
            requires: resource.requires || [],
            builder: resource.builder || null,
            downloadable: resource.downloadable !== false && !isRetiredResourceId(resource.id),
            status,
            present: status === "present",
            // 平台缺口与资源缺口在接口上分开：前者装不上，后者装得上。
            platformGap: gap ? { kind: gap.kind, reason: gap.reason, details: gap.details || [] } : undefined,
            registered,
            exists,
            matchedFile: match.rel || "",
            matchedBy: match.matchedBy || "",
            similarScore: Number(match.similarScore) || 0,
            sizeMismatch: resource.type === "bake" ? "" : match.mismatch || "",
            actualSize: size,
            installed,
            missingRequires,
            ...(alias ? { overridden: true, overriddenBy: alias.to, matchedFile: alias.to } : {}),
            ...(isPip
                ? {
                      pythonRuntime: pip.python || "",
                      pythonVersion,
                      pipVersion: pip.present ? pip.version || "" : pip.distributionVersion || "",
                      pipBroken: Boolean(!pip.present && pip.distributionVersion && !pip.unknown),
                      pipChecking: Boolean(pip.unknown),
                      pipTimedOut: Boolean(pip.timedOut),
                      pipReason: pip.reason || "",
                      pipName: String(resource.pipName || resource.module || ""),
                      wheelVersions,
                      pipRuntime: wheelPlan?.runtime || null,
                      pipWheel: wheelPlan?.url ? { url: wheelPlan.url, size: wheelPlan.size || 0, sha256: wheelPlan.sha256 || "" } : null,
                      pipWheelMissing: Boolean(pythonVersion && wheelPlan?.missing),
                      pipMinVersion: String(resource.minVersion || ""),
                      pipOutdated: Boolean(
                          pip.present &&
                              resource.minVersion &&
                              (!pip.version || !satisfiesVersion(pip.version, `>=${resource.minVersion}`)),
                      ),
                      restartAfterInstall: Boolean(resource.restartAfterInstall),
                  }
                : {}),
        };
    }

    function resourceFile(resource) {
        try {
            return targetParts(resource.target).file;
        } catch {
            return "";
        }
    }

    function mainModelInfo(pack, installed) {
        const workflowIds = [...new Set([...(pack.workflows || []), ...Object.keys(pack.workflowDependencies || {})])];
        if (!workflowIds.length) return null;
        const resolved = workflowIds.map((id) => ({ id, entry: registry?.resolve?.(id) })).filter((item) => item.entry);
        const files = [...new Set(resolved.map(({ entry }) => findUnetLoader(entry.workflow)?.file).filter(Boolean))];
        if (!files.length) return null;
        // 编译产物不是可替换的底模，主模型覆盖不能套到它上面
        const bakeFiles = new Set((index?.resources || []).filter((item) => item.type === "bake").map((item) => resourceFile(item)).filter(Boolean));
        const overrideIds = resolved.filter(({ entry }) => !bakeFiles.has(findUnetLoader(entry.workflow)?.file || "")).map((item) => item.id);
        const selected = mainModels?.fileForPack?.(pack.id) || "";
        const selectedInstalled = Boolean(selected && installed.has(selected));
        const filter = resolved.map(({ entry }) => entry.baseModels?.filter).find(Boolean) || "";
        const matchesFamily = (file) => {
            if (!filter) return true;
            try {
                return new RegExp(filter, "i").test(file);
            } catch {
                return true;
            }
        };
        const options = new Map();
        for (const id of pack.resources || []) {
            const resource = index?.resources?.find((item) => item.id === id);
            if (!resource || resource.type === "bake" || !resourceFile(resource)) continue;
            let dir = "";
            try {
                dir = targetParts(resource.target).dir;
            } catch {
                continue;
            }
            if (dir !== "diffusion_models") continue;
            const file = resourceFile(resource);
            options.set(file, { file, label: resource.label || file, installed: installed.has(file), source: "pack", matches: true, resourceId: resource.id });
        }
        for (const file of installed) {
            if (options.has(file) || bakeFiles.has(file)) continue;
            options.set(file, { file, label: path.basename(file, path.extname(file)), installed: true, source: "local", matches: matchesFamily(file) });
        }
        if (selected && !options.has(selected)) {
            options.set(selected, { file: selected, label: path.basename(selected, path.extname(selected)), installed: false, source: "local" });
        }
        const defaultResource = (pack.resources || [])
            .map((id) => index?.resources?.find((item) => item.id === id))
            .find((resource) => resource && resourceFile(resource) === files[0]);
        return {
            workflowIds: overrideIds,
            files,
            defaultFile: files.find((file) => !bakeFiles.has(file)) || files[0],
            defaultLabel: files.length > 1 ? "各工作流原底模" : defaultResource?.label || path.basename(files[0], path.extname(files[0])),
            selected,
            selectedLabel: options.get(selected)?.label || "",
            selectedInstalled,
            options: [...options.values()].sort((a, b) => {
                if (a.source !== b.source) return a.source === "pack" ? -1 : 1;
                return a.label.localeCompare(b.label);
            }),
        };
    }

    function workflowMainModelInfo(pack, workflowId, installed) {
        const base = mainModelInfo(pack, installed);
        if (!base || !base.workflowIds.includes(workflowId)) return null;
        const entry = registry?.resolve?.(workflowId);
        const file = findUnetLoader(entry?.workflow)?.file || "";
        if (!file) return null;
        const raw = mainModels?.fileForWorkflow?.(workflowId) || "";
        const selected = raw === file ? "" : raw;
        const defaultResource = (index?.resources || []).find((resource) => resourceFile(resource) === file);
        return {
            workflowId,
            defaultFile: file,
            defaultLabel: defaultResource?.label || path.basename(file, path.extname(file)),
            selected,
            selectedLabel: base.options.find((option) => option.file === selected)?.label || "",
            selectedInstalled: Boolean(selected && installed.has(selected)),
            options: base.options.filter((option) => option.file !== file),
        };
    }

    const PROMPT_ENGINES = [
        {
            id: "qwen",
            label: "Qwen3.5-9B",
            resourceIds: ["prompt_qwen_gguf", "prompt_qwen_mmproj", "prompt_llama_node", "prompt_te_man", "prompt_llama_python"],
            nodeClasses: ["llama_cpp_model_loader", "llama_cpp_instruct_adv", "TE_text_display"],
        },
        {
            id: "florence",
            label: "Florence-2 PromptGen",
            resourceIds: ["prompt_florence_node", "prompt_florence_model", "prompt_te_man"],
            nodeClasses: ["DownloadAndLoadFlorence2Model", "Florence2Run", "TE_text_display"],
        },
        {
            id: "teMan",
            label: "本地提示词优化",
            resourceIds: ["prompt_te_man"],
            nodeClasses: ["TE_H3_Prompt_Enhancer", "TE_Qwen_Image_2_1_Prompt_Enhancer"],
        },
        {
            id: "imagePe",
            label: "本地生图提示词优化",
            resourceIds: ["prompt_te_man", "qwen3.5_9b_int8_convrot"],
            nodeClasses: ["TE_Qwen_Image_2_1_Prompt_Enhancer"],
        },
    ];

    function promptCapabilities(resources) {
        const byId = new Map((resources || []).map((item) => [item.id, item]));
        const reachable = Boolean(setup?.status?.().comfyReachable);
        const engines = {};
        for (const spec of PROMPT_ENGINES) {
            const missingResources = [];
            const missingNodes = [];
            const reasons = [];
            for (const id of spec.resourceIds) {
                const item = byId.get(id);
                if (!item) {
                    missingResources.push({ id, label: id });
                    reasons.push(`资源索引缺少 ${id}`);
                    continue;
                }
                if (isPlatformGap(item)) {
                    // 平台缺口如实说成「这台机器装不了」，不能混进「缺资源」。
                    missingResources.push({ id, label: item.label, platformGap: item.platformGap });
                    reasons.push(`${item.label}：${item.platformGap?.reason || "当前平台不可用"}`);
                    continue;
                }
                if (item.status !== "present") {
                    missingResources.push({ id, label: item.label });
                    reasons.push(item.pipReason || `缺少 ${item.label}`);
                }
            }
            for (const classType of spec.nodeClasses) {
                if (!setup?.hasNodeClass?.(classType)) {
                    missingNodes.push(classType);
                    reasons.push(`缺少节点 ${classType}`);
                }
            }
            if (!reachable) reasons.unshift("ComfyUI 未连接");
            engines[spec.id] = {
                id: spec.id,
                label: spec.label,
                available: reachable && missingResources.length === 0 && missingNodes.length === 0,
                missingResources,
                missingNodes,
                reasons,
            };
        }
        return { packId: "prompt-local", comfyReachable: reachable, engines };
    }

    // 「还差东西」与「装了也没用」是两件事。平台缺口不进待装清单、不算进
    // missing 计数、也不进 installIds——否则用户会一直点一个注定失败的按钮。
    function needsInstall(item) {
        return Boolean(item) && item.status !== "present" && item.status !== "platform-gap";
    }

    function isPlatformGap(item) {
        return Boolean(item) && item.status === "platform-gap";
    }

    function status() {
        const root = comfyRoot();
        const installedModels = new Set(Array.isArray(setup?.loaderOptions?.()?.UNETLoader) ? setup.loaderOptions().UNETLoader : []);
        const packMainModels = new Map();
        const overriddenResources = new Map();
        for (const pack of index?.packs || []) {
            const info = mainModelInfo(pack, installedModels);
            if (!info) continue;
            packMainModels.set(pack.id, info);
            if (!info.selectedInstalled) continue;
            for (const resource of index?.resources || []) {
                let dir = "";
                try {
                    dir = targetParts(resource.target).dir;
                } catch {
                    continue;
                }
                if (dir === "diffusion_models" && resource.type !== "bake" && info.files.includes(resourceFile(resource))) overriddenResources.set(resource.id, info.selected);
            }
        }
        const resources = (index?.resources || []).map((resource) => {
            const item = resourceStatus(resource, root);
            const overriddenBy = overriddenResources.get(item.id);
            if (overriddenBy) Object.assign(item, { status: "present", present: true, overridden: true, overriddenBy });
            return item;
        });
        const byId = new Map(resources.map((resource) => [resource.id, resource]));
        const rawPackById = new Map((index?.packs || []).map((item) => [item.id, item]));
        const packs = (index?.packs || []).filter((pack) => pack && typeof pack === "object" && pack.hidden !== true).map((pack) => {
            const resourceIds = (pack.resources || []).filter((id) => !isRetiredResourceId(id));
            const optionalResourceIds = (pack.optionalResources || []).filter((id) => !isRetiredResourceId(id));
            const items = resourceIds.map((id) => byId.get(id)).filter(Boolean);
            const optionalIds = new Set(optionalResourceIds);
            const requiredItems = items.filter((item) => !optionalIds.has(item.id));
            const optionalItems = items.filter((item) => optionalIds.has(item.id));
            const requiredMissing = requiredItems.filter(needsInstall);
            const optionalMissing = optionalItems.filter(needsInstall);
            const workflowDependencies = Object.entries(pack.workflowDependencies || {})
                // 退休资源按实际依赖识别：VDN Stage 和角色替换 LoRA 都不再作为安装入口。
                .filter(([, dependencyIds]) => !(dependencyIds || []).some(isRetiredResourceId))
                .map(([workflowId, dependencyIds]) => {
                const dependencyItems = dependencyIds.map((id) => byId.get(id)).filter(Boolean);
                const missingItems = dependencyItems.filter(needsInstall);
                const installIds = new Set();
                for (const item of missingItems) {
                    installIds.add(item.id);
                    if (item.type === "bake") {
                        for (const requiredId of item.requires || []) {
                            const required = byId.get(requiredId);
                            if (needsInstall(required)) installIds.add(requiredId);
                        }
                    }
                }
                const availability = setup?.workflowStatus?.(workflowId) || { available: true, problems: [] };
                const entry = registry?.resolve?.(workflowId);
                // 内部工具（3D 场景链的接缝修复这类）缺的东西没有可安装来源：
                // 它的行可以留（资源中心要知道谁依赖了什么），但绝不给安装入口 ——
                // 一个点了注定失败的按钮比没有按钮更糟。
                const internal = entry?.internal === true || availability.kind === "internal";
                return {
                    id: workflowId,
                    label: entry?.label || entry?.name || workflowId,
                    available: availability.available !== false,
                    // 四态透到资源卡：平台缺口要把「安装」按钮换成「换后端」，两者不能共用一套动作。
                    kind: internal ? "internal" : availability.kind || null,
                    action: internal ? null : availability.action ?? null,
                    internal,
                    requiresBackend: entry?.requiresBackend || null,
                    enabled: !workflowVisibility?.isHidden?.(workflowId),
                    modelVisible: entry?.hidden !== true,
                    variantLabels: entry?.variantLabels || {},
                    problems: availability.problems || [],
                    recommended: false,
                    mainModel: workflowMainModelInfo(pack, workflowId, installedModels),
                    resources: dependencyItems,
                    missing: missingItems.length,
                    missingSize: missingItems.reduce((sum, item) => sum + (item.size || 0), 0),
                    installIds: internal ? [] : [...installIds].filter((id) => needsInstall(byId.get(id))),
                };
            });
            const workflowMissingMap = new Map();
            for (const workflow of workflowDependencies) {
                for (const item of workflow.resources) {
                    if (needsInstall(item)) workflowMissingMap.set(item.id, item);
                }
            }
            const workflowMissing = workflowMissingMap;
            const workflowMissingSize = [...workflowMissingMap.values()].reduce((sum, item) => sum + (item.size || 0), 0);
            const variants = (rawPackById.get(pack.id)?.variants || []).map((variant) => {
                const derived = [...new Set((variant.workflows || []).flatMap((workflowId) => (pack.workflowDependencies || {})[workflowId] || []))]
                    .filter((id) => !optionalIds.has(id) && !isRetiredResourceId(id));
                return {
                    id: variant.id,
                    label: variant.label || variant.id,
                    tier: variant.tier || pack.tier || "standard",
                    workflows: variant.workflows || [],
                    requiredIds: variant.requiredResources?.length ? variant.requiredResources : derived,
                    requirements: variant.requirements || null,
                    eligible: true,
                    recommended: false,
                    preferred: false,
                    offload: false,
                    resident: false,
                };
            });
            return {
                id: pack.id,
                label: pack.label || pack.id,
                description: pack.description || "",
                kind: pack.kind || "",
                runtime: pack.runtime || null,
                family: pack.family || pack.id,
                tier: pack.tier || "standard",
                optional: Boolean(pack.optional),
                standalone: Boolean(pack.standalone),
                optionalLabel: pack.optionalLabel || "",
                autoRecommend: pack.autoRecommend !== false,
                planned: Boolean(pack.planned),
                eligible: true,
                recommended: false,
                recommendedVariant: "",
                variants,
                preferred: false,
                offload: false,
                resident: false,
                workflows: pack.workflows || [],
                resourceIds,
                requiredIds: requiredItems.map((item) => item.id),
                optionalIds: optionalItems.map((item) => item.id),
                resources: items,
                requiredItems,
                optionalItems,
                mainModel: packMainModels.get(pack.id) || null,
                workflowDependencies,
                total: requiredItems.length,
                present: requiredItems.length - requiredMissing.length,
                missing: pack.planned ? 0 : requiredMissing.length,
                missingSize: requiredMissing.reduce((sum, item) => sum + (item.size || 0), 0),
                optionalTotal: optionalItems.length,
                optionalPresent: optionalItems.length - optionalMissing.length,
                optionalMissing: optionalMissing.length,
                optionalSize: optionalMissing.reduce((sum, item) => sum + (item.size || 0), 0),
            };
        });

        for (const pack of packs) {
            if (!pack.mainModel) continue;
            pack.mainModel.available = pack.mainModel.workflowIds.some((id) => setup?.workflowStatus?.(id)?.available);
        }

        const hardwareAvailable = Boolean(hardware?.gpuName && hardware.vramTotalMb > 0);
        const tierRank = { quality: 4, balanced: 3, standard: 2, lite: 1, core: 0 };
        if (hardwareAvailable) {
            const vramGb = hardware.vramTotalMb / 1024;
            const ramGb = hardware.ramTotalBytes / 1024 ** 3;
            const evaluate = (requirements, items) => {
                const floor = Number(requirements.vramFloorGb || 0);
                const weights = Number(requirements.weightsGb || 0);
                const usable = Math.max(0, vramGb - floor);
                const offloadGb = Math.max(0, weights - usable);
                let ramNeed = Number(requirements.ramBaseGb || 8) + offloadGb * (1 + Number(requirements.safety || 0.15));
                const bakeResource = (items || []).find((item) => item.type === "bake");
                const bakeNeeded = Boolean(bakeResource && bakeResource.status !== "present");
                if (requirements.installRamGb && bakeNeeded) ramNeed = Math.max(ramNeed, Number(requirements.installRamGb));
                const eligible = vramGb >= floor && ramGb >= ramNeed;
                const offload = eligible && weights > Math.max(0, usable - 2);
                return {
                    eligible,
                    preferred: eligible && vramGb >= Number(requirements.recommendVramGb || 0),
                    offload,
                    resident: eligible && !offload && ramGb >= Number(requirements.ramBaseGb || 8),
                };
            };
            const groups = new Map();
            for (const pack of packs) {
                if (pack.planned || pack.id === "core") continue;
                if (!pack.autoRecommend) continue;
                const requirements = rawPackById.get(pack.id)?.requirements;
                if (pack.variants.length) {
                    // 同一模型家族的 BF16/INT8 合并为一张卡，推荐档位在变体之间选。
                    let best = null;
                    for (const variant of pack.variants) {
                        const variantRequirements = variant.requirements || requirements;
                        if (!variantRequirements) {
                            variant.eligible = false;
                            continue;
                        }
                        Object.assign(variant, evaluate(variantRequirements, pack.resources));
                        if (variant.eligible && variant.preferred && (!best || (tierRank[variant.tier] || 0) > (tierRank[best.tier] || 0))) best = variant;
                    }
                    pack.eligible = pack.variants.some((variant) => variant.eligible);
                    if (best) {
                        best.recommended = true;
                        pack.recommended = true;
                        pack.recommendedVariant = best.id;
                        pack.preferred = true;
                        pack.offload = best.offload;
                        pack.resident = best.resident;
                    } else {
                        const fallback = pack.variants.find((variant) => variant.eligible && variant.offload) || pack.variants.find((variant) => variant.eligible);
                        pack.preferred = false;
                        pack.offload = Boolean(fallback?.offload);
                        pack.resident = Boolean(fallback?.resident);
                    }
                    continue;
                }
                if (!requirements) continue;
                Object.assign(pack, evaluate(requirements, pack.resources));
                if (!pack.eligible) continue;
                const list = groups.get(pack.family) || [];
                list.push({ pack, rank: tierRank[pack.tier] || 0, preferred: pack.preferred });
                groups.set(pack.family, list);
            }
            for (const list of groups.values()) {
                const preferred = list.filter((item) => item.preferred);
                preferred.sort((a, b) => b.rank - a.rank);
                if (preferred[0]) preferred[0].pack.recommended = true;
            }
            for (const pack of packs) {
                if (!pack.recommendedVariant) continue;
                const variant = pack.variants.find((item) => item.id === pack.recommendedVariant);
                if (!variant) continue;
                const requiredItems = variant.requiredIds.map((id) => byId.get(id)).filter(Boolean);
                const requiredMissing = requiredItems.filter(needsInstall);
                pack.requiredItems = requiredItems;
                pack.requiredIds = requiredItems.map((item) => item.id);
                pack.total = requiredItems.length;
                pack.present = requiredItems.length - requiredMissing.length;
                for (const workflow of pack.workflowDependencies) {
                    workflow.recommended = variant.workflows.includes(workflow.id);
                }
            }
        }

        const workflowResourceIds = new Set();
        for (const pack of packs) {
            for (const workflow of pack.workflowDependencies || []) {
                for (const item of workflow.resources) {
                    workflowResourceIds.add(item.id);
                    for (const dep of item.requires || []) workflowResourceIds.add(dep);
                }
            }
        }
        for (const pack of packs) {
            if (pack.workflowDependencies?.length) continue;
            for (const item of pack.resources || []) workflowResourceIds.add(item.id);
        }
        const workflowResources = resources.filter((item) => workflowResourceIds.has(item.id));
        const workflowMissing = workflowResources.filter(needsInstall);
        const recommendedPacks = packs.filter((pack) => pack.recommended);
        const recommendedIds = new Set(recommendedPacks.flatMap((pack) => pack.requiredIds || pack.resourceIds));
        const recommendedResources = resources.filter((resource) => recommendedIds.has(resource.id));
        const recommendedMissing = recommendedResources.filter(needsInstall);
        return {
            ok: true,
            loadedAt,
            indexSource,
            indexError,
            indexWarning,
            indexVersion: index?.version || "",
            channel: index?.channel || "",
            comfyRoot: root,
            comfyPython: comfyPython(root),
            modelRoots: (() => {
                const map = {};
                for (const dir of MODEL_DIRS) {
                    const roots = modelRoots(dir, root).filter(isDir);
                    if (roots.length) map[dir] = roots;
                }
                return map;
            })(),
            // 落点与「实例实际在扫的目录」是否一致，逐类别给出来（#14）。
            // 不一致的类别不会给出任何落点（roots 为空），并在 reason 里写清两个目录，
            // 这样界面能把「为什么这个类别装不了」直接说明白，而不是等安装时才失败。
            rootPlans: (() => {
                const map = {};
                for (const dir of MODEL_DIRS) {
                    try {
                        const plan = modelRootPlan(dir, root);
                        map[dir] = {
                            source: plan.source,
                            reason: plan.reason,
                            roots: plan.roots,
                            consistent: plan.consistent === undefined ? null : plan.consistent,
                            declaredRoots: plan.declaredRoots || [],
                            liveRoots: plan.liveRoots || [],
                        };
                    } catch (error) {
                        map[dir] = { source: "unresolved", reason: error.message, roots: [], consistent: false, declaredRoots: [], liveRoots: [] };
                    }
                }
                return map;
            })(),
            comfyReachable: Boolean(setup?.status?.().comfyReachable),
            promptCapabilities: promptCapabilities(resources),
            hardware: hardware || null,
            recommendationAvailable: hardwareAvailable && recommendedPacks.length > 0,
            packs,
            resources,
            summary: {
                packs: packs.filter((pack) => !pack.planned).length,
                resources: workflowResources.length,
                present: workflowResources.length - workflowMissing.length,
                missing: workflowMissing.length,
                missingSize: workflowMissing.reduce((sum, item) => sum + (item.size || 0), 0),
                allResources: resources.length,
                recommendedPacks: recommendedPacks.length,
                recommendedResources: recommendedResources.length,
                recommendedPresent: recommendedResources.length - recommendedMissing.length,
                recommendedMissing: recommendedMissing.length,
                recommendedMissingSize: recommendedMissing.reduce((sum, item) => sum + (item.size || 0), 0),
            },
            lock: { installed: lock.installed || {}, updatedAt: lock.updatedAt || "" },
        };
    }

    async function setMainModel(packId, file) {
        const pack = index?.packs?.find((item) => item.id === packId);
        if (!pack) throw new Error("功能包不存在");
        if (!mainModels) throw new Error("主模型选择未启用");
        const installed = new Set(Array.isArray(setup?.loaderOptions?.()?.UNETLoader) ? setup.loaderOptions().UNETLoader : []);
        const info = mainModelInfo(pack, installed);
        if (!info) throw new Error("该功能包没有可切换的主模型");
        const raw = String(file || "").trim();
        const value = raw === info.defaultFile ? "" : raw;
        const bakeFiles = new Set((index?.resources || []).filter((item) => item.type === "bake").map((item) => resourceFile(item)).filter(Boolean));
        if (value && bakeFiles.has(value)) throw new Error("烘焙产物不能作为主模型");
        if (value && !installed.has(value)) throw new Error("所选主模型尚未安装");
        await mainModels.set(pack.id, { file: value, workflows: info.workflowIds });
        try {
            runtimeStatusCache.clear();
            await setup?.scan?.("main-model");
        } catch (error) {
            logger?.warn?.(`切换主模型后扫描失败：${error.message}`);
        }
        return status();
    }

    function jobSnapshot(job) {
        const items = job.items.map((item) => ({
            id: item.id,
            label: item.label,
            type: item.type,
            status: item.status,
            bytes: item.bytes,
            size: item.size,
            source: item.source,
            error: item.error,
            hint: item.hint || "",
            path: item.path || "",
            restartRequired: Boolean(item.restartRequired),
            skipped: item.skipped,
            // 节点装了以后到底能不能加载，是用户最需要知道的那一句。
            importChecked: Boolean(item.importChecked),
            message: item.message || "",
            platformGap: item.platformGap || undefined,
        }));
        const known = items.filter((item) => item.size > 0 && item.status !== "skipped");
        const totalBytes = known.reduce((sum, item) => sum + item.size, 0);
        const doneBytes = known.reduce((sum, item) => sum + Math.min(item.bytes || 0, item.size), 0);
        const finished = items.filter((item) => ["done", "skipped", "error"].includes(item.status)).length;
        return {
            id: job.id,
            status: job.status,
            message: job.message,
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
            items,
            platformGaps: job.platformGaps || [],
            completed: finished,
            total: items.length,
            progress: totalBytes > 0 ? Math.min(100, Math.round((doneBytes / totalBytes) * 100)) : items.length ? Math.round((finished / items.length) * 100) : 100,
            restartRequired: Boolean(job.restartRequired || items.some((item) => item.restartRequired)),
            error: job.error || "",
        };
    }

    function updateJob(job) {
        job.updatedAt = nowIso();
        job.restartRequired = Boolean(job.items?.some((item) => item.restartRequired));
        // 任务级平台缺口 = 开任务时就被挡在门外的那批（platformGaps）+ 跑到一半
        // 发现「装上了但加载不了」而回滚的那批（item.platformGap）。
        // 两者对用户是同一句话：这台机器跑不了它，重试没有意义。
        const skipped = (job.skippedPlatformGaps || []).map((entry) => ({ ...entry, kind: "platform" }));
        const fromItems = (job.items || [])
            .filter((item) => item.platformGap)
            .map((item) => ({
                id: item.id,
                label: item.label || item.id,
                kind: item.platformGap.kind || "platform",
                reason: item.platformGap.reason || item.error || "",
                hint: item.hint || "",
                rolledBack: item.status === "error",
            }));
        const merged = new Map();
        for (const entry of [...skipped, ...fromItems]) merged.set(entry.id, entry);
        job.platformGaps = [...merged.values()];
        jobs.set(job.id, job);
        while (jobs.size > JOB_LIMIT) {
            const oldest = [...jobs.keys()].find((id) => jobs.get(id)?.status !== "running");
            if (!oldest) break;
            jobs.delete(oldest);
        }
        persistJobs();
    }

    // ---- 任务落盘 ----------------------------------------------------------
    //
    // 存什么：恢复一个任务**只需要**五件事——它要装哪些资源、每项到了哪一步、
    // 已经下了多少字节、什么时候建的、最后是什么状态。所以磁盘上就存这些，
    // 不存 controllers / AbortController 这类只属于当前进程的东西。
    //
    // 不存什么：`job` 对象本身（含 Map 与 signal）不能序列化，一旦整份写盘就会
    // 在重启后读出半截结构，反而更难排查。这里做的是显式的白名单投影。

    function persistedJob(job) {
        return {
            id: job.id,
            status: job.status,
            message: job.message || "",
            error: job.error || "",
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
            // 恢复时要按同一组 id 重新选一次资源：索引可能在重启期间换过版本，
            // 重放字符串 id 让 selectResources 做它本来就在做的依赖闭包与退休过滤。
            ids: Array.isArray(job.request?.ids) ? job.request.ids : job.items.map((item) => item.id),
            packs: Array.isArray(job.request?.packs) ? job.request.packs : [],
            workflows: Array.isArray(job.request?.workflows) ? job.request.workflows : [],
            optionalIds: Array.isArray(job.request?.optionalIds) ? job.request.optionalIds : [],
            items: (job.items || []).map((item) => ({
                id: item.id,
                label: item.label || item.id,
                type: item.type || "model",
                status: item.status,
                bytes: Number(item.bytes) || 0,
                size: Number(item.size) || 0,
                source: item.source || null,
                error: item.error || "",
                hint: item.hint || "",
                path: item.path || "",
                skipped: Boolean(item.skipped),
                restartRequired: Boolean(item.restartRequired),
                importChecked: Boolean(item.importChecked),
                platformGap: item.platformGap || undefined,
            })),
            platformGaps: job.platformGaps || [],
            skippedPlatformGaps: job.skippedPlatformGaps || [],
        };
    }

    // 直接排进 writeJsonAtomic 的串行队列，不用定时器合并。
    //
    // 这里刻意不延迟：延迟写会在「任务刚好结束、用户刚好关掉网关」时留下一个
    // 待触发的定时器，而它随后会用 mkdir 把已经删掉的目录重新变出来
    // （测试清理与真实的目录迁移都会撞上这个形状）。进度更新本身已经被
    // 下载侧的 250ms 节流过，直接排队的写频率是可接受的。
    // 同步写。
    //
    // 这里用同步写不是偷懒：任务落盘的全部价值在于「进程被杀掉的那一刻，磁盘上
    // 的记录是对的」。异步写会让「中断」与「落盘」之间出现一个窗口，窗口里被杀
    // 就等于什么都没存；而这份 JSON 只有几 KB、写入频率被下载侧的 250ms 节流，
    // 同步写一次是微秒级的事。代价明确且远小于「记录丢了」。
    function persistJobs() {
        const dir = path.dirname(jobsPath);
        // dataDir 归 config 所有（网关启动时就建好了），这里不替它造目录：
        // 一旦允许 mkdir，一个收尾中的写入就会把「刚被清理掉的目录」重新变出来。
        if (!fs.existsSync(dir)) return;
        const payload = { version: 1, updatedAt: nowIso(), jobs: [...jobs.values()].map((job) => persistedJob(job)) };
        const temp = `${jobsPath}.${process.pid}.tmp`;
        try {
            fs.writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
            fs.renameSync(temp, jobsPath);
        } catch (error) {
            try {
                fs.rmSync(temp, { force: true });
            } catch {
                /* 临时文件清不掉不影响主流程 */
            }
            logger?.warn?.(`任务落盘失败：${error.message}`);
        }
    }

    function loadPersistedJobs() {
        const data = readJson(jobsPath);
        if (!data || data.version !== 1 || !Array.isArray(data.jobs)) return [];
        return data.jobs.filter((entry) => entry && typeof entry.id === "string" && Array.isArray(entry.items));
    }

    // 启动时把上次没跑完的任务接着跑。
    //
    // 三类记录分别处理：
    //   - 终态（done/error/canceled）：只恢复成可读的记录，不再执行；
    //   - running：重建 job 并对仍是 queued 的项重新排队，从 .part 续下；
    //   - 引用的资源已不在索引里：直接判 error 并写明原因——不能让它永远 running，
    //     那既会让界面一直转圈，也会一直占着单飞锁。
    async function resumePersistedJobs() {
        const stored = loadPersistedJobs();
        if (!stored.length) return;
        for (const entry of stored) {
            if (jobs.has(entry.id)) continue;
            const job = {
                id: entry.id,
                status: entry.status,
                message: entry.message || "",
                createdAt: entry.createdAt || nowIso(),
                updatedAt: entry.updatedAt || nowIso(),
                error: entry.error || "",
                request: {
                    ids: entry.ids || [],
                    packs: entry.packs || [],
                    workflows: entry.workflows || [],
                    optionalIds: entry.optionalIds || [],
                },
                items: (entry.items || []).map((item) => ({ ...item })),
                platformGaps: entry.platformGaps || [],
                skippedPlatformGaps: entry.skippedPlatformGaps || [],
                controllers: new Map(),
            };
            jobs.set(job.id, job);
            if (job.status !== "running") continue;
            const unfinished = job.items.filter((item) => item.status !== "done" && item.status !== "skipped");
            if (!unfinished.length) {
                job.status = "done";
                job.message = "资源已就绪";
                continue;
            }
            // 已经装好的项不再重下；剩下的回到队列，落点重算（索引可能变过）。
            const runnable = [];
            const unknown = [];
            for (const item of unfinished) {
                const resource = resourceById(item.id);
                if (!resource) {
                    unknown.push(item);
                    continue;
                }
                item.status = "queued";
                item.error = "";
                runnable.push(item);
            }
            for (const item of unknown) {
                item.status = "error";
                item.error = "这个资源已经不在当前资源索引里，无法续传；请重新扫描后再次安装。";
            }
            if (!runnable.length) {
                job.status = "error";
                job.message = "上次的安装无法续传：索引已变化";
                job.error = "所有未完成的资源都不在当前索引里";
                continue;
            }
            job.status = "running";
            job.message = `继续上次未完成的安装（${runnable.length} 项）`;
            logger?.info?.(`恢复未完成的资源安装 ${job.id}：${runnable.length} 项`);
            // 真实重启后的第一件事就是续下：不占用 activeJob 的互斥语义之外的路径，
            // 但也绝不能让两个恢复任务并行。
            if (activeJob) continue;
            activeJob = job;
            void runJob(job)
                .catch((error) => {
                    job.status = "error";
                    job.error = truncate(error.message || String(error), 500);
                    updateJob(job);
                })
                .finally(() => {
                    if (activeJob === job) activeJob = null;
                });
        }
    }

    function resourceById(id) {
        return index?.resources?.find((resource) => resource.id === id) || null;
    }

    const runtimeStatusCache = new Map();

    function cachedResourceStatus(resource, root) {
        const key = `${resource.id}|${root}`;
        const cached = runtimeStatusCache.get(key);
        if (cached && Date.now() - cached.at < 30000) return cached.value;
        const value = resourceStatus(resource, root);
        runtimeStatusCache.set(key, { at: Date.now(), value });
        return value;
    }

    // VDN 需要整套目录（model + turbo/default adapter + config），不能只看 loader 里的文件名。
    function vdnResourcePresent(resource, root = comfyRoot()) {
        if (!root) return false;
        const { dir, file } = targetParts(resource.target);
        return modelRoots(dir, root).some((base) => isFile(path.join(base, file)));
    }

    // 可用性扫描补运行期依赖：pip 运行库、TRT 编译产物、自定义节点、VDN 整套目录。
    // 普通模型由 setup 的 loader 校验负责，这里不重复报。
    function runtimeProblemsFor(workflowId) {
        if (!index) return [];
        const ids = new Set();
        for (const pack of index.packs || []) {
            const deps = pack.workflowDependencies?.[workflowId];
            if (Array.isArray(deps)) for (const id of deps) ids.add(id);
        }
        const problems = [];
        const missingVdn = [];
        for (const id of ids) {
            const resource = resourceById(id);
            if (!resource) continue;
            if (String(id).startsWith("h3_vdn_stage_")) {
                if (!vdnResourcePresent(resource)) missingVdn.push(resource);
                continue;
            }
            const type = String(resource.type || "model");
            if (!["pip", "bake", "node"].includes(type)) continue;
            const state = cachedResourceStatus(resource, comfyRoot());
            // 快速探测超时/无法确认时不把工作流判死；用户仍可重扫或直接运行。
            if (state.present || state.pipChecking) continue;
            const blocked = state.missingRequires?.length ? `（先安装 ${state.missingRequires.join("、")}）` : "";
            problems.push({
                type: "runtime",
                message: `缺少运行期依赖：${state.label}${blocked}`,
                resourceId: id,
            });
        }
        if (String(workflowId).startsWith("video-h3-")) {
            const python = comfyPythonForBake(comfyRoot());
            const tensorrt = python ? pipImportStatus(python, "tensorrt", { distribution: "tensorrt" }) : null;
            // 快速探测超时/无法确认时不误杀；只有明确未安装才给出可执行提示。
            if (tensorrt && !tensorrt.present && !tensorrt.unknown) {
                problems.push({
                    type: "runtime",
                    resourceId: "h3_trt_vae_decoder_engine",
                    message: "缺少 TensorRT Python 运行库（H3 TRT VAE 必需）。请在 ComfyUI 使用同一个 Python 环境安装与本机 CUDA/驱动匹配的 tensorrt，然后重启 ComfyUI；画布不会自动替换 torch/CUDA。",
                });
            }
        }
        if (missingVdn.length) {
            const stageB = missingVdn.find((resource) => resource.id === "h3_vdn_stage_default_adapter");
            problems.push({
                type: "model",
                resourceId: stageB ? stageB.id : missingVdn[0].id,
                message: stageB
                    ? "VDN 模型不完整：缺少 Stage-B 适配器（vdn/stage-dmd-step-250/adapters/default/adapter_model.safetensors）。请在资源中心重新下载完整的 stage-dmd-step-250 目录（保留内部结构），重启 ComfyUI 后重试。"
                    : `VDN 模型不完整：缺少 ${missingVdn.map((resource) => resource.label).join("、")}。请在资源中心重新下载完整的 stage-dmd-step-250 目录（保留内部结构），重启 ComfyUI 后重试。`,
            });
        }
        return problems;
    }

    // 一个工作流 id 背后的功能包与硬依赖。
    //
    // 用户的入口是「工作流」，功能的单位是「包」。两者必须能对上：
    // 包里的 workflowDependencies 就是那个对应关系；只在 pack.workflows 里
    // 出现、没有依赖条目的工作流，退化成「这个包除可选资源以外的全部资源」。
    function workflowSelection(workflowId) {
        const id = String(workflowId || "");
        const found = { pack: null, required: [], optional: [] };
        for (const pack of index?.packs || []) {
            if (!pack || typeof pack !== "object") continue;
            const deps = pack.workflowDependencies || {};
            const declared = Object.prototype.hasOwnProperty.call(deps, id);
            const listed = Array.isArray(pack.workflows) && pack.workflows.includes(id);
            if (!declared && !listed) continue;
            found.pack = pack;
            const optional = new Set((pack.optionalResources || []).filter((entry) => !isRetiredResourceId(entry)));
            const ids = declared
                ? (deps[id] || [])
                : // 没有依赖声明：按包内容取，可选资源仍要用户自己勾。
                  (pack.resources || []).filter((entry) => !optional.has(entry));
            found.required = ids.filter((entry) => !isRetiredResourceId(entry));
            found.optional = [...optional];
            break;
        }
        return found;
    }

    /**
     * 一次选择的完整展开结果。
     *
     * 与 `selectResources` 的差别只在**分组**：同一个资源可能既是某个工作流的
     * 硬依赖、又出现在某个包的可选清单里。分组的口径是「对这次选择而言」——
     * 硬依赖永远算 required（可选被硬依赖了就不再可选），剩下的才算 optional。
     */
    function resolveSelection({ ids = [], packs = [], workflows = [], optionalIds = [] } = {}) {
        const required = new Set();
        const add = (id) => {
            const resource = resourceById(id);
            if (!resource) throw new Error(`资源不存在：${id}`);
            required.add(String(id));
            for (const dependency of resource.requires || []) add(dependency);
        };
        for (const id of ids) add(String(id));
        for (const workflowId of workflows) {
            const found = workflowSelection(workflowId);
            if (!found.pack) throw new Error(`工作流不存在或没有声明资源依赖：${workflowId}`);
            for (const id of found.required) add(id);
        }
        for (const packId of packs) {
            const pack = index?.packs?.find((item) => item.id === packId);
            if (!pack) throw new Error(`功能包不存在：${packId}`);
            // 旧索引的 H3 pack 仍列着退休资源；整包安装跳过它们，而不是整单失败。
            for (const id of pack.resources || []) {
                if (isRetiredResourceId(id)) continue;
                add(id);
            }
        }
        // 可选集合：本次涉及的工作流/包声明出来的可选资源，减去已经是硬依赖的那些。
        const optional = new Set();
        const packsInvolved = new Set();
        for (const workflowId of workflows) {
            const found = workflowSelection(workflowId);
            if (found.pack) packsInvolved.add(found.pack.id);
        }
        for (const packId of packs) packsInvolved.add(String(packId));
        for (const packId of packsInvolved) {
            const pack = index?.packs?.find((item) => item.id === packId);
            for (const id of pack?.optionalResources || []) {
                if (isRetiredResourceId(id)) continue;
                if (required.has(String(id))) continue;
                optional.add(String(id));
            }
        }
        // 用户勾了的可选资源：进安装清单，但**分组仍是可选**——
        // 把它改判成硬依赖会让界面显示「这个工作流必须装它」，那是错的。
        const requestedOptional = new Set();
        for (const id of optionalIds) {
            if (!resourceById(id)) throw new Error(`资源不存在：${id}`);
            requestedOptional.add(String(id));
            optional.delete(String(id));
            for (const dependency of resourceById(id).requires || []) add(dependency);
        }
        // Dependencies first so bake jobs can run after their inputs.
        const ordered = [];
        const seen = new Set();
        const visit = (id) => {
            if (seen.has(id)) return;
            seen.add(id);
            const resource = resourceById(id);
            for (const dependency of resource?.requires || []) visit(dependency);
            ordered.push(resource);
        };
        for (const id of required) visit(id);
        for (const id of requestedOptional) visit(id);
        const optionalList = [...optional].filter((id) => resourceById(id) && !required.has(id) && !requestedOptional.has(id));
        return {
            requiredIds: [...required].filter((id) => resourceById(id)),
            optionalIds: optionalList,
            requestedOptionalIds: [...requestedOptional],
            // plan 要展示全部（含默认不选的可选）；install 只跑 required + 勾选的。
            displayOrdered: [...ordered, ...optionalList.map((id) => resourceById(id)).filter(Boolean)],
            ordered,
        };
    }

    function selectResources(options = {}) {
        return resolveSelection(options).ordered;
    }

    function throwIfCanceled(signal) {
        if (signal?.aborted) throw new Error("已取消");
    }

    function newInstallRoot(root, resourceId) {
        return path.join(root, ".canvas-install", `${resourceId}-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
    }

    async function downloadSource(url, partPath, jobItem, signal, onBytes) {
        let offset = 0;
        try {
            offset = (await fsp.stat(partPath)).size;
        } catch {
            offset = 0;
        }
        const headers = { Accept: "*/*", "User-Agent": "ComfyUI-Workbench-ResourceManager/1.0" };
        if (offset > 0) headers.Range = `bytes=${offset}-`;
        const controller = new AbortController();
        const abort = () => controller.abort(signal?.reason || new Error("已取消"));
        if (signal) signal.addEventListener("abort", abort, { once: true });
        const headerTimer = setTimeout(() => controller.abort(new Error("下载源响应超时")), 20000);
        let response;
        try {
            response = await fetch(url, { headers, redirect: "follow", signal: controller.signal });
        } finally {
            clearTimeout(headerTimer);
        }
        if (!response.ok) {
            if (response.status === 416 && offset > 0) return offset;
            throw new Error(`HTTP ${response.status}`);
        }
        if (!response.body) throw new Error("下载源没有响应体");
        const append = response.status === 206 && offset > 0;
        const writeStream = fs.createWriteStream(partPath, { flags: append ? "a" : "w" });
        let received = append ? offset : 0;
        let lastReport = 0;
        const meter = new Transform({
            transform(chunk, _encoding, callback) {
                received += chunk.length;
                const now = Date.now();
                if (now - lastReport > 250) {
                    lastReport = now;
                    onBytes?.(received);
                }
                callback(null, chunk);
            },
        });
        try {
            await pipeline(Readable.fromWeb(response.body), meter, writeStream);
        } catch (error) {
            if (signal?.aborted) throw new Error("已取消");
            throw error;
        } finally {
            if (signal) signal.removeEventListener("abort", abort);
        }
        onBytes?.(received);
        return received;
    }

    async function sha256File(file, signal) {
        const hash = crypto.createHash("sha256");
        const stream = fs.createReadStream(file);
        try {
            for await (const chunk of stream) {
                if (signal?.aborted) throw new Error("已取消");
                hash.update(chunk);
            }
        } finally {
            stream.destroy();
        }
        return hash.digest("hex");
    }

    async function repairUnderscoredTarget(resource, root, target, jobItem, signal) {
        if (!root || resource.type === "node" || resource.type === "dir" || resource.type === "custom_nodes") return false;
        const { dir, file } = targetParts(resource.target);
        const names = [`${file}_`, `${path.basename(file)}_`];
        const candidates = [];
        for (const base of modelRoots(dir, root)) {
            for (const name of names) {
                const candidate = path.join(base, name);
                if (isFile(candidate) && !candidates.includes(candidate)) candidates.push(candidate);
            }
        }
        for (const candidate of candidates) {
            const actualSize = fs.statSync(candidate).size;
            if (resource.size && actualSize !== Number(resource.size)) continue;
            if (resource.sha256) {
                throwIfCanceled(signal);
                const digest = await sha256File(candidate, signal);
                if (digest.toLowerCase() !== String(resource.sha256).toLowerCase()) continue;
            }
            throwIfCanceled(signal);
            await fsp.rename(candidate, target);
            jobItem.status = "done";
            jobItem.bytes = actualSize;
            jobItem.hint = `已把 ${path.basename(candidate)} 恢复为正式文件名。`;
            lock.installed = lock.installed || {};
            lock.installed[resource.id] = { version: index?.version || "", target: resource.target, sha256: resource.sha256 || "", size: actualSize, installedAt: nowIso() };
            lock.updatedAt = nowIso();
            await saveLock();
            logger?.info?.(`资源文件名修复：${path.basename(candidate)} -> ${path.basename(target)}`);
            return true;
        }
        return false;
    }

    async function downloadResource(resource, jobItem, signal) {
        const root = comfyRoot();
        const existing = resourceStatus(resource, root);
        if (existing.status === "present") {
            jobItem.status = "skipped";
            jobItem.skipped = true;
            jobItem.bytes = existing.actualSize || 0;
            jobItem.size = jobItem.size || jobItem.bytes;
            return;
        }
        const target = targetPath(resource, root);
        const { dir } = targetParts(resource.target);
        // 先尝试把同大小/同哈希的临时名恢复成正式名，避免重复下载 1GB。
        const repaired = await repairUnderscoredTarget(resource, root, target, jobItem, signal);
        if (repaired) return;
        const part = `${target}.part`;
        // 先确认能写，再谈下载：不要在拉了几百 MB 之后才在 .part 打开时炸。
        await assertWritable(path.dirname(target));
        const sources = installSources(resource, allowOverseas?.());
        if (resource.size) {
            // 与开任务前的预检同一套口径（同一个系数、同一种说法）：
            // 两处不一致会让用户先看到「够」再看到「不够」。
            const free = await fsp.statfs(path.dirname(target)).catch(() => null);
            const need = Math.round(Number(resource.size) * DISK_SAFETY_FACTOR);
            if (free && free.bavail * free.bsize < need) {
                const shortfall = need - Math.round(free.bavail * free.bsize);
                const error = new Error(
                    `磁盘空间不足：这个文件要 ${formatByteSize(resource.size)}（盘上需 ${formatByteSize(need)}），` +
                        `目标盘只剩 ${formatByteSize(free.bavail * free.bsize)}，还差 ${formatByteSize(shortfall)}。`,
                );
                error.code = "insufficient_disk_space";
                throw error;
            }
        }
        let lastError = null;
        let partSource = "";
        for (const source of sources) {
            let deletePart = false;
            const sourceKey = String(source.url || source.path || source.kind || "");
            try {
                if (partSource && sourceKey !== partSource && isFile(part)) {
                    await fsp.unlink(part).catch(() => {});
                    jobItem.bytes = 0;
                }
                partSource = sourceKey;
                jobItem.status = "downloading";
                jobItem.source = source.label || (source.url ? new URL(source.url).hostname : "内置");
                jobItem.bytes = 0;
                if (source.kind === "bundled" || source.path) {
                    await copyBundledSource(source, part, jobItem, signal);
                } else {
                    await downloadSource(source.url, part, jobItem, signal, (bytes) => {
                        jobItem.bytes = bytes;
                        updateJob(jobItem.job);
                    });
                }
                jobItem.status = "verifying";
                const actualSize = (await fsp.stat(part)).size;
                if (resource.size && actualSize !== resource.size) {
                    deletePart = true;
                    throw new Error(`大小不一致（${actualSize}/${resource.size}）`);
                }
                if (resource.sha256) {
                    const digest = await sha256File(part, signal);
                    if (digest.toLowerCase() !== String(resource.sha256).toLowerCase()) {
                        deletePart = true;
                        throw new Error("SHA256 校验失败");
                    }
                }
                throwIfCanceled(signal);
                await fsp.rename(part, target);
                lock.installed = lock.installed || {};
                lock.installed[resource.id] = { version: index?.version || "", target: resource.target, sha256: resource.sha256 || "", size: resource.size || actualSize, installedAt: nowIso() };
                lock.updatedAt = nowIso();
                await saveLock();
                jobItem.status = "done";
                jobItem.bytes = actualSize;
                jobItem.path = target;
                jobItem.restartRequired = restartRequiredFor(dir, target);
                return;
            } catch (error) {
                lastError = error;
                if (signal?.aborted) throw new Error("已取消");
                logger?.warn?.(`资源下载失败 ${resource.id} ← ${jobItem.source}: ${error.message}`);
                try {
                    if (deletePart && isFile(part)) await fsp.unlink(part);
                } catch {
                    // 保留可续传的临时文件；校验失败时下一轮会重新下载。
                }
            }
        }
        throw lastError || new Error("所有下载源均失败");
    }

    async function extractArchive(archive, destination) {
        await fsp.rm(destination, { recursive: true, force: true });
        await fsp.mkdir(destination, { recursive: true });
        const run = (file, args, options = {}) => new Promise((resolve, reject) => {
            const child = spawn(file, args, { windowsHide: true, ...options });
            let stderr = "";
            child.stderr.on("data", (data) => { stderr += String(data); });
            child.on("error", reject);
            child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(stderr || `解压失败（exit ${code}）`))));
        });
        try {
            // archive 用 basename + cwd，避免 Git 的 GNU tar 把 C: 当远程主机；-C 用绝对路径，支持跨盘。
            await run("tar", ["-xf", path.basename(archive), "-C", destination.replace(/\\/g, "/")], { cwd: path.dirname(archive) });
        } catch (error) {
            const powershell = process.env.SystemRoot ? path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
            const quoted = (value) => `'${String(value).replace(/'/g, "''")}'`;
            await run(powershell, ["-NoProfile", "-Command", `Expand-Archive -LiteralPath ${quoted(archive)} -DestinationPath ${quoted(destination)} -Force`]).catch(() => {
                throw new Error(`无法解压节点包：${error.message}`);
            });
        }
    }

    async function findNodeRoot(directory, depth = 0) {
        if (depth > 3) return "";
        if (isFile(path.join(directory, "__init__.py"))) return directory;
        const entries = await fsp.readdir(directory, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const candidate = path.join(directory, entry.name);
            if (isFile(path.join(candidate, "__init__.py"))) return candidate;
        }
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const nested = await findNodeRoot(path.join(directory, entry.name), depth + 1);
            if (nested) return nested;
        }
        return "";
    }

    async function verifyNodeArchive(archive, resource, source, signal) {
        const bundled = source.kind === "bundled" || Boolean(source.path);
        const expectedSize = Number(source.size ?? resource.size) || 0;
        const expectedSha = String(source.sha256 ?? resource.sha256 ?? "");
        // 节点包含可执行 Python；可变分支 ZIP 没有可信摘要时绝不能直接安装。
        if (!bundled && (source.verify === false || !/^[0-9a-f]{64}$/i.test(expectedSha))) {
            throw new Error("节点包缺少可信 SHA256，已拒绝安装可执行代码；请使用随包内置目录，或由维护者固定版本并填写 sha256 后重试");
        }
        if (expectedSize) {
            const size = (await fsp.stat(archive)).size;
            if (size !== expectedSize) throw new Error(`节点包大小不一致（${size}/${expectedSize}）`);
        }
        if (expectedSha) {
            if (!/^[0-9a-f]{64}$/i.test(expectedSha)) throw new Error("节点包 SHA256 配置格式无效，请由维护者修正资源索引");
            const digest = await sha256File(archive, signal);
            if (digest.toLowerCase() !== expectedSha.toLowerCase()) throw new Error("节点包 SHA256 校验失败");
        }
    }

    /**
     * 用**执行端自己的解释器**把刚装好的节点真的 import 一遍。
     *
     * 「装上了」不等于「加载得动」：节点里写了 CUDA 专属 import、或者依赖没装，
     * 都要到下一次 ComfyUI 启动才炸，那时用户已经以为装好了。所以装完就验。
     *
     * 返回 { checked, ok, reason }。`checked: false` 表示没有可用的解释器，
     * 那不是通过——调用方必须如实告诉用户「无法复验」，而不是假装成功。
     */
    async function importCheckNode(target, python, executorRoot = "") {
        if (!python) return { checked: false, ok: false, reason: "没有可用的解释器，无法复验节点能否加载" };
        // 与 ComfyUI 加载自定义节点的方式保持一致：
        //   - 工作目录是执行端根目录（ComfyUI 自己就是从那里跑的）；
        //   - 根目录在 sys.path 上，所以 `import comfy` / `import folder_paths`
        //     这些顶层模块能解析到。
        // 少了这一条，几乎每个真实节点都会被误判成「加载不了」并回滚。
        const script = [
            "import importlib.util, os, sys, traceback",
            "root = sys.argv[2]",
            "if root and root not in sys.path:",
            "    sys.path.insert(0, root)",
            "target = sys.argv[1]",
            "name = os.path.basename(target.rstrip(os.sep))",
            "try:",
            "    spec = importlib.util.spec_from_file_location(name, os.path.join(target, '__init__.py'))",
            "    module = importlib.util.module_from_spec(spec)",
            "    sys.modules[name] = module",
            "    spec.loader.exec_module(module)",
            "except Exception as exc:",
            "    traceback.print_exc()",
            "    sys.stderr.write('IMPORT_FAILED: %s\\n' % exc)",
            "    sys.exit(3)",
            "sys.exit(0)",
        ].join("\n");
        return await new Promise((resolve) => {
            const child = spawn(python, ["-c", script, target, executorRoot || ""], {
                cwd: executorRoot || path.dirname(target),
                env: { ...process.env, PYTHONIOENCODING: "utf-8" },
            });
            let output = "";
            const collect = (data) => {
                output += String(data);
                if (output.length > 8000) output = output.slice(-8000);
            };
            child.stdout.on("data", collect);
            child.stderr.on("data", collect);
            const finish = (code, error) => {
                if (error) {
                    resolve({ checked: true, ok: false, reason: `无法运行解释器：${error.message}` });
                    return;
                }
                if (code === 0) {
                    resolve({ checked: true, ok: true, reason: "" });
                    return;
                }
                const line = output.split(/\r?\n/).reverse().find((entry) => entry.includes("IMPORT_FAILED:")) || "";
                const detail = line ? line.replace(/^.*IMPORT_FAILED:\s*/, "") : truncate(output.trim(), 400);
                resolve({ checked: true, ok: false, reason: detail || `节点导入失败（exit ${code}）` });
            };
            child.on("error", (error) => finish(null, error));
            child.on("exit", (code) => finish(code, null));
        });
    }

    // 平台缺口：节点在这台机器上装得上但加载不了（CUDA 专属依赖、平台不支持等）。
    // 回滚已经发生，这里只负责把结论如实带给用户。
    function platformGapError(message, hint) {
        const error = new Error(message);
        if (hint) error.hint = hint;
        error.platformGap = { kind: "platform", reason: message };
        return error;
    }

    // 安装完成前的最后一道关：它能被加载吗？
    //
    // 只有非 Windows 平台跑这一步——Windows 是回归基线，它的行为一行不改
    // （那边历史上就没有这道检查，加载失败由 ComfyUI 启动时报出来）。
    async function verifyInstalledNode({ target, python, jobItem }) {
        if (platform() === "win32") {
            jobItem.importChecked = false;
            return { ok: true, checked: false };
        }
        jobItem.status = "verifying";
        jobItem.message = "正在复验节点能否加载…";
        updateJob(jobItem.job);
        const check = await importCheckNode(target, python, comfyRoot());
        jobItem.importChecked = check.checked && check.ok;
        if (!check.checked) {
            // 没有解释器就说没有：不假装通过，也不因此回滚一个可能完全正常的节点。
            jobItem.hint = `${check.reason}；节点已落盘，重启 ComfyUI 后以其加载日志为准。`;
            return { ok: true, checked: false };
        }
        if (check.ok) return { ok: true, checked: true };
        // 回滚：目标目录整体删掉，不留半成品。
        await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
        const label = jobItem.label || jobItem.id;
        return {
            ok: false,
            checked: true,
            error: platformGapError(
                `${label} 装上了但加载不了，已回滚：${check.reason}`,
                `这类节点依赖当前平台没有的东西（常见是 CUDA 算子或 Windows 专用扩展）。` +
                    `可以换一个在 ${platform()} 上可用的工作流变体，或者到支持该平台的执行端上安装。`,
            ),
        };
    }

    async function installNode(resource, jobItem, signal) {
        const root = comfyRoot();
        if (!root) throw new Error("未找到 ComfyUI 安装目录");
        const target = targetPath(resource, root);
        if (isDir(target)) {
            jobItem.status = "skipped";
            jobItem.skipped = true;
            return;
        }
        const sources = downloadableSources(resource, allowOverseas?.());
        const bundleDir = resource.bundleDir ? path.resolve(config.rootDir, String(resource.bundleDir)) : "";
        if (bundleDir && !bundleDir.startsWith(`${path.resolve(config.rootDir)}${path.sep}`)) {
            throw new Error(`节点内置目录越界：${resource.bundleDir}`);
        }
        // 随包目录是本地来源，不受国外源开关影响；一条网络源都没有时它仍然能把节点装上。
        if (!sources.length && !(bundleDir && isDir(bundleDir))) {
            installSources(resource, allowOverseas?.(), { kind: "节点下载源" });
            throw new Error("没有配置节点下载源");
        }
        // 每次任务独占 archive/extract，取消后的旧任务不会与新任务共享临时文件。
        const installRoot = newInstallRoot(root, resource.id);
        const temp = path.join(installRoot, "payload");
        const archive = path.join(installRoot, "payload.zip");
        const extract = path.join(installRoot, "extract");
        await fsp.mkdir(installRoot, { recursive: true });
        let lastError = null;
        try {
            if (bundleDir && isDir(bundleDir)) {
                try {
                    jobItem.status = "copying";
                    jobItem.source = "内置目录";
                    jobItem.bytes = 0;
                    updateJob(jobItem.job);
                    await fsp.cp(bundleDir, temp, { recursive: true });
                    throwIfCanceled(signal);
                    const sourceDir = await findNodeRoot(temp);
                    if (!sourceDir) throw new Error("内置目录里没有找到 __init__.py");
                    await fsp.mkdir(path.dirname(target), { recursive: true });
                    throwIfCanceled(signal);
                    if (!isDir(target)) await fsp.rename(sourceDir, target);
                    // mac 额外做一次 import 复验；失败必须回滚，不能留一个加载不了的插件。
                    const copyCheck = await verifyInstalledNode({ target, python: executorPython(), jobItem });
                    if (!copyCheck.ok) throw copyCheck.error;
                    lock.installed = lock.installed || {};
                    lock.installed[resource.id] = { version: index?.version || "", target: resource.target, size: resource.size || 0, installedAt: nowIso() };
                    lock.updatedAt = nowIso();
                    await saveLock();
                    jobItem.status = "done";
                    jobItem.bytes = resource.size || 0;
                    jobItem.path = target;
                    jobItem.restartRequired = true;
                    return;
                } catch (error) {
                    lastError = error;
                    throwIfCanceled(signal);
                    logger?.warn?.(`内置节点复制失败 ${resource.id}: ${error.message}，尝试下载源`);
                }
            }
            for (const source of sources) {
                try {
                    if (source.kind === "bundled-dir") continue;
                    await fsp.rm(archive, { force: true });
                    jobItem.status = "downloading";
                    jobItem.source = source.label || (source.url ? new URL(source.url).hostname : "内置");
                    jobItem.bytes = 0;
                    if (source.kind === "bundled" || source.path) {
                        await copyBundledSource(source, archive, jobItem, signal);
                    } else {
                        await downloadSource(source.url, archive, jobItem, signal, (bytes) => {
                            jobItem.bytes = bytes;
                            updateJob(jobItem.job);
                        });
                    }
                    jobItem.status = "verifying";
                    await verifyNodeArchive(archive, resource, source, signal);
                    jobItem.status = "extracting";
                    updateJob(jobItem.job);
                    await extractArchive(archive, extract);
                    throwIfCanceled(signal);
                    const sourceDir = await findNodeRoot(extract);
                    if (!sourceDir) throw new Error("节点包里没有找到 __init__.py");
                    await fsp.mkdir(path.dirname(target), { recursive: true });
                    const backup = path.join(installRoot, "backup");
                    let movedBackup = false;
                    throwIfCanceled(signal);
                    if (isDir(target)) {
                        await fsp.rename(target, backup);
                        movedBackup = true;
                    }
                    try {
                        await fsp.rename(sourceDir, target);
                    } catch (error) {
                        if (movedBackup) await fsp.rename(backup, target).catch(() => {});
                        throw error;
                    }
                    const importCheck = await verifyInstalledNode({ target, python: executorPython(), jobItem });
                    if (!importCheck.ok) throw importCheck.error;
                    lock.installed = lock.installed || {};
                    lock.installed[resource.id] = { version: index?.version || "", target: resource.target, size: resource.size || 0, installedAt: nowIso() };
                    lock.updatedAt = nowIso();
                    await saveLock();
                    jobItem.status = "done";
                    jobItem.bytes = resource.size || jobItem.bytes;
                    jobItem.path = target;
                    jobItem.restartRequired = true;
                    return;
                } catch (error) {
                    lastError = error;
                    throwIfCanceled(signal);
                    logger?.warn?.(`节点安装失败 ${resource.id} ← ${jobItem.source}: ${error.message}`);
                }
            }
            throw lastError || new Error("所有节点下载源均失败");
        } finally {
            await fsp.rm(installRoot, { recursive: true, force: true }).catch(() => {});
        }
    }

    async function findConfigDir(directory, depth = 0) {
        if (depth > 2) return "";
        if (isFile(path.join(directory, "config.json"))) return directory;
        const entries = await fsp.readdir(directory, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const found = await findConfigDir(path.join(directory, entry.name), depth + 1);
            if (found) return found;
        }
        return "";
    }

    // 目录型模型（如 Florence-2）以 zip 分发，解压后整体落到 models/LLM/<目录名>。
    async function installDirectoryResource(resource, jobItem, signal) {
        const root = comfyRoot();
        if (!root) throw new Error("未找到 ComfyUI 安装目录");
        const existing = resourceMatch(resource, root);
        if (existing.present) {
            jobItem.status = "skipped";
            jobItem.skipped = true;
            return;
        }
        const target = targetPath(resource, root);
        const { dir } = targetParts(resource.target);
        const installRoot = newInstallRoot(root, resource.id);
        const archive = path.join(installRoot, "payload.zip");
        const extract = path.join(installRoot, "extract");
        await fsp.mkdir(installRoot, { recursive: true });
        const sources = installSources(resource, allowOverseas?.());
        let lastError = null;
        for (const source of sources) {
            try {
                await fsp.rm(archive, { force: true });
                jobItem.status = "downloading";
                jobItem.source = source.label || (source.url ? new URL(source.url).hostname : "内置");
                jobItem.bytes = 0;
                if (source.kind === "bundled" || source.path) {
                    await copyBundledSource(source, archive, jobItem, signal);
                } else {
                    await downloadSource(source.url, archive, jobItem, signal, (bytes) => {
                        jobItem.bytes = bytes;
                        updateJob(jobItem.job);
                    });
                }
                jobItem.status = "verifying";
                if (source.verify !== false) {
                    const expectedSize = Number(source.size ?? resource.size) || 0;
                    const expectedSha = String(source.sha256 ?? resource.sha256 ?? "");
                    if (expectedSize) {
                        const size = (await fsp.stat(archive)).size;
                        if (size !== expectedSize) throw new Error(`模型包大小不一致（${size}/${expectedSize}）`);
                    }
                    if (expectedSha) {
                        const digest = await sha256File(archive, signal);
                        if (digest.toLowerCase() !== expectedSha.toLowerCase()) throw new Error("模型包 SHA256 校验失败");
                    }
                }
                jobItem.status = "extracting";
                updateJob(jobItem.job);
                await extractArchive(archive, extract);
                throwIfCanceled(signal);
                const sourceDir = await findConfigDir(extract);
                if (!sourceDir) throw new Error("模型包里没有找到 config.json");
                await fsp.mkdir(path.dirname(target), { recursive: true });
                const backup = path.join(installRoot, "backup");
                let movedBackup = false;
                throwIfCanceled(signal);
                if (isDir(target)) {
                    await fsp.rename(target, backup);
                    movedBackup = true;
                }
                try {
                    await fsp.rename(sourceDir, target);
                } catch (error) {
                    if (movedBackup) await fsp.rename(backup, target).catch(() => {});
                    throw error;
                }
                lock.installed = lock.installed || {};
                lock.installed[resource.id] = { version: index?.version || "", target: resource.target, size: resource.size || 0, installedAt: nowIso() };
                lock.updatedAt = nowIso();
                await saveLock();
                jobItem.status = "done";
                jobItem.bytes = resource.size || jobItem.bytes;
                jobItem.path = target;
                jobItem.restartRequired = restartRequiredFor(dir, target);
                await fsp.rm(installRoot, { recursive: true, force: true }).catch(() => {});
                return;
            } catch (error) {
                lastError = error;
                if (signal?.aborted) throw new Error("已取消");
                logger?.warn?.(`目录模型安装失败 ${resource.id} ← ${jobItem.source}: ${error.message}`);
            }
        }
        await fsp.rm(installRoot, { recursive: true, force: true }).catch(() => {});
        throw lastError || new Error("所有下载源均失败");
    }

    function pipSitePackages(python) {
        try {
            return String(
                execFileSync(python, ["-c", "import sysconfig;print(sysconfig.get_paths().get('purelib') or '')"], {
                    timeout: 10000,
                    windowsHide: true,
                    encoding: "utf8",
                }),
            ).trim();
        } catch {
            return "";
        }
    }

    function pipDistributionKey(value) {
        return String(value || "").toLowerCase().replace(/[-_.]+/g, "_");
    }

    function pipDistributionEntries(site, distribution) {
        const key = pipDistributionKey(distribution);
        if (!site || !isDir(site)) return [];
        return fs.readdirSync(site).filter((name) => name.toLowerCase().endsWith(".dist-info") && pipDistributionKey(name).startsWith(`${key}_`));
    }

    async function backupPipPackage(python, module, distribution) {
        const site = pipSitePackages(python);
        if (!site) return "";
        const packageDir = path.join(site, module);
        const distEntries = pipDistributionEntries(site, distribution);
        if (!isDir(packageDir) && !distEntries.length) return "";
        const backupDir = path.join(config.dataDir, "runtime-cache", `${module}-backup-${Date.now()}`);
        await fsp.mkdir(backupDir, { recursive: true });
        if (isDir(packageDir)) await fsp.cp(packageDir, path.join(backupDir, module), { recursive: true, force: true });
        for (const entry of distEntries) {
            await fsp.cp(path.join(site, entry), path.join(backupDir, entry), { recursive: true, force: true });
        }
        return backupDir;
    }

    async function restorePipBackup(python, module, distribution, backupDir) {
        if (!backupDir || !isDir(backupDir)) return false;
        const site = pipSitePackages(python);
        if (!site) return false;
        await fsp.rm(path.join(site, module), { recursive: true, force: true }).catch(() => {});
        for (const entry of pipDistributionEntries(site, distribution)) {
            await fsp.rm(path.join(site, entry), { recursive: true, force: true }).catch(() => {});
        }
        for (const entry of fs.readdirSync(backupDir)) {
            await fsp.cp(path.join(backupDir, entry), path.join(site, entry), { recursive: true, force: true });
        }
        return true;
    }

    async function revertPipInstall(python, module, distribution, backupDir) {
        if (backupDir) return restorePipBackup(python, module, distribution, backupDir);
        try {
            execFileSync(python, ["-m", "pip", "uninstall", "-y", distribution], {
                timeout: 60000,
                windowsHide: true,
                encoding: "utf8",
            });
        } catch {
            // 清理失败不覆盖原始安装错误。
        }
        return false;
    }

    function pipFailureHint({ resource, python, error, command = "", backupDir = "", distributionVersion = "" }) {
        const runtime = pipRuntimeFor(python);
        const distribution = String(resource?.pipName || resource?.module || resource?.label || "运行库").trim();
        const label = resource?.label || distribution;
        const lines = [
            `请在我的 ComfyUI 环境里修复「${label}」（${distribution}）。`,
            "要求：只处理这个运行库，不要升级或替换 torch、CUDA、ComfyUI 本体或其他包。",
            `环境：Python ${runtime.python || "?"} / Torch ${runtime.torch || "?"} / CUDA ${runtime.cuda || "?"}；ComfyUI Python：${python}`,
            distributionVersion ? `当前已安装版本：${distributionVersion}` : "",
            `遇到的问题：${truncate(String(error || "未知错误"), 400)}`,
            command ? `手动命令：${command}` : "",
            backupDir ? `旧包备份：${backupDir}` : "",
            "安装后验证：import sageattention；from sageattention.core import get_cuda_arch_versions；并重启 ComfyUI。",
            "如果仍然失败，请把完整报错、Python/Torch/CUDA 版本和显卡型号贴给我。",
        ];
        return lines.filter(Boolean).join("\n");
    }

    async function installPipResource(resource, jobItem, signal) {
        const root = comfyRoot();
        const python = comfyPythonForBake(root);
        if (!python) throw new Error("未找到 ComfyUI 的 Python，无法安装运行库；请先确认 ComfyUI 能正常启动");
        const module = String(resource.module || resource.importName || "").trim();
        if (!module) throw new Error("运行库资源缺少 module 字段");
        const distribution = String(resource.pipName || module).trim();
        const imported = pipImportStatus(python, module, { fresh: true, distribution, deep: true });
        if (imported.present) {
            jobItem.status = "skipped";
            jobItem.skipped = true;
            return;
        }
        const installedVersion = pipDistributionVersion(python, distribution);
        const pipName = String(resource.pipName || module).trim();
        const manualCommand = `"${python}" -m pip install --no-deps ${pipName}`;
        if (installedVersion) {
            const error = new Error(`检测到已安装 ${distribution} ${installedVersion}，但无法导入。为保护环境，画布不会自动覆盖；请手动修复或交给 AI Agent。`);
            error.hint = pipFailureHint({ resource, python, error, command: manualCommand, distributionVersion: installedVersion });
            throw error;
        }
        const plan = pickPipWheel(resource, python);
        const runtimeLabel = [plan.runtime?.python ? `Python ${plan.runtime.python}` : "", plan.runtime?.torch ? `Torch ${plan.runtime.torch}` : "", plan.runtime?.cuda ? `CUDA ${plan.runtime.cuda}` : ""]
            .filter(Boolean)
            .join(" / ");
        if (!plan.url) {
            const error = new Error(
                `当前 ComfyUI 环境（${runtimeLabel || "版本未知"}）没有匹配的预编译运行库。` +
                    `画布不会自动安装或猜版本；请手动安装或交给 AI Agent。`,
            );
            error.hint = pipFailureHint({ resource, python, error, command: manualCommand, distributionVersion: installedVersion });
            throw error;
        }
        let wheel = plan.url;
        let wheelSize = plan.size || 0;
        if (plan.sha256) {
            const cacheDir = path.join(config.dataDir, "runtime-cache");
            await fsp.mkdir(cacheDir, { recursive: true });
            const fileName = decodeURIComponent(path.basename(new URL(plan.url).pathname)) || `${resource.id}.whl`;
            const cached = path.join(cacheDir, fileName);
            let valid = false;
            if (isFile(cached)) {
                const stat = fs.statSync(cached);
                valid =
                    (!plan.size || stat.size === plan.size) &&
                    (await sha256File(cached, signal)).toLowerCase() === plan.sha256.toLowerCase();
            }
            if (!valid) {
                jobItem.status = "downloading";
                jobItem.source = "Python 运行库";
                const response = await fetch(plan.url, { signal });
                if (!response.ok) throw new Error(`运行库下载失败：HTTP ${response.status}`);
                const buffer = Buffer.from(await response.arrayBuffer());
                if (signal?.aborted) throw new Error("已取消");
                if (plan.size && buffer.length !== plan.size) throw new Error(`运行库大小不一致（${buffer.length}/${plan.size}）`);
                const digest = crypto.createHash("sha256").update(buffer).digest("hex");
                if (digest.toLowerCase() !== plan.sha256.toLowerCase()) throw new Error("运行库 SHA256 校验失败");
                await fsp.writeFile(cached, buffer);
                wheelSize = buffer.length;
            } else {
                wheelSize = fs.statSync(cached).size;
            }
            wheel = cached;
        }
        const backupDir = Array.isArray(resource.wheelMatrix) ? await backupPipPackage(python, module, distribution) : "";
        const forceReinstall = Array.isArray(resource.wheelMatrix);
        const installCommand = `"${python}" -m pip install --no-deps ${forceReinstall ? "--force-reinstall " : ""}"${wheel}"`;
        jobItem.status = "installing";
        jobItem.source = "Python 运行库";
        jobItem.size = wheelSize || jobItem.size;
        const pipArgs = ["-m", "pip", "install", "--disable-pip-version-check", "--no-input"];
        if (forceReinstall) pipArgs.push("--force-reinstall", "--no-deps");
        pipArgs.push(wheel);
        try {
            await new Promise((resolve, reject) => {
                const child = spawn(python, pipArgs, {
                    windowsHide: true,
                    env: { ...process.env, PIP_DISABLE_PIP_VERSION_CHECK: "1" },
                });
                jobItem.child = child;
                let output = "";
                const onData = (data) => {
                    output += String(data);
                    if (output.length > 4000) output = output.slice(-4000);
                    logger?.info?.(`[pip] ${String(data).trim()}`);
                };
                child.stdout.on("data", onData);
                child.stderr.on("data", onData);
                child.on("error", reject);
                child.on("exit", (code) => {
                    jobItem.child = null;
                    if (signal?.aborted) return reject(new Error("已取消"));
                    if (code !== 0) return reject(new Error(`运行库安装失败（exit ${code}）${output ? `：${truncate(output, 400)}` : ""}`));
                    resolve();
                });
            });
        } catch (error) {
            await revertPipInstall(python, module, distribution, backupDir);
            pipCheckCache.delete(`${python}|${module}`.toLowerCase());
            error.hint = error.hint || pipFailureHint({ resource, python, error, command: installCommand, backupDir });
            throw error;
        }
        pipCheckCache.delete(`${python}|${module}`.toLowerCase());
        const recheck = pipImportStatus(python, module, { fresh: true, distribution, deep: true });
        if (!recheck.present) {
            const error = new Error(`运行库安装后仍无法导入 ${module}：${recheck.reason || "未知原因"}`);
            await revertPipInstall(python, module, distribution, backupDir);
            error.hint = pipFailureHint({ resource, python, error, command: installCommand, backupDir });
            throw error;
        }
        if (module === "sageattention") {
            try {
                execFileSync(python, ["-c", "from sageattention.core import get_cuda_arch_versions as g;print(','.join(g()))"], {
                    timeout: 30000,
                    windowsHide: true,
                    encoding: "utf8",
                });
            } catch (cause) {
                const error = new Error(`SageAttention 安装后仍不可用：${truncate(String(cause?.stderr || cause?.message || cause), 300)}`);
                await revertPipInstall(python, module, distribution, backupDir);
                error.hint = pipFailureHint({ resource, python, error, command: installCommand, backupDir });
                throw error;
            }
        }
        lock.installed = lock.installed || {};
        lock.installed[resource.id] = { version: index?.version || "", target: resource.target, size: resource.size || 0, installedAt: nowIso() };
        lock.updatedAt = nowIso();
        await saveLock();
        jobItem.bytes = jobItem.size;
        if (resource.restartAfterInstall) {
            jobItem.restartRequired = true;
            const control = String(config.launcherControlUrl || "").replace(/\/+$/, "");
            if (control) {
                jobItem.status = "installing";
                jobItem.message = "正在重启 ComfyUI…";
                updateJob(jobItem.job);
                try {
                    const response = await fetch(`${control}/restart-comfy`, {
                        method: "POST",
                        signal: AbortSignal.timeout(360000),
                    });
                    if (!response.ok) throw new Error(`HTTP ${response.status}`);
                    jobItem.restarted = true;
                    jobItem.restartRequired = false;
                    jobItem.message = "运行库已安装，ComfyUI 已重启";
                } catch (cause) {
                    jobItem.restartError = truncate(cause?.message || String(cause), 200);
                    jobItem.hint = `运行库已安装，但自动重启 ComfyUI 失败：${jobItem.restartError}。请手动关闭并重新启动 start-local.bat，或把下面这段发给你的 AI Agent：\n请在我的 Windows 机器上重启 ComfyUI（安装目录 ${comfyRoot()}），检查 launcher.log 里的错误；不要重装 SageAttention。`;
                }
            } else {
                jobItem.message = "安装完成，请手动重启 ComfyUI";
            }
        }
        jobItem.path = python;
        jobItem.status = "done";
    }

    async function runBake(resource, jobItem, signal) {
        const root = comfyRoot();
        if (!root) throw new Error("未找到 ComfyUI 安装目录");
        const python = comfyPythonForBake(root);
        if (!python) throw new Error("未找到 ComfyUI 的 Python");
        const target = targetPath(resource, root);
        const h3Trt = resource.builder?.kind === "h3-trt-vae";
        if (!h3Trt) throw new Error("不支持的本地编译类型");
        // 先写 .part，成功后再改名；避免取消或磁盘写满留下被当成已装的半成品 engine
        const bakeOutput = `${target}.part`;
        let args;
        let trtInput = "";
        let trtCompiler = "";
        const script = path.join(config.rootDir, "scripts", "build-h3-trt-vae.py");
        if (!isFile(script)) throw new Error("缺少编译脚本 scripts/build-h3-trt-vae.py");
        const inputResource = resourceById(resource.builder?.input || resource.requires?.[0]);
        if (!inputResource) throw new Error("TRT 编译缺少 ONNX 输入资源");
        const input = existingPath(inputResource, root);
        if (!input) throw new Error("TRT 编译依赖的 ONNX 尚未就绪");
        const compiler = path.join(root, "custom_nodes", "ComfyUI-H3VAE_TRT", "compile.py");
        if (!isFile(compiler)) throw new Error("缺少 ComfyUI-H3VAE_TRT/compile.py，请先安装 H3 TRT VAE 节点");
        trtInput = input;
        trtCompiler = compiler;
        args = [script, "--compiler", compiler, "--input", input, "--output", bakeOutput, "--device", String(resource.builder?.device ?? 0)];
        jobItem.status = "baking";
        jobItem.source = "本机编译 TRT Engine";
        await fsp.mkdir(path.dirname(target), { recursive: true });
        await fsp.rm(bakeOutput, { force: true }).catch(() => {});
        try {
            await new Promise((resolve, reject) => {
                const child = spawn(python, args, { cwd: config.rootDir, windowsHide: true });
                jobItem.child = child;
                let stderr = "";
                child.stdout.on("data", (data) => logger?.info?.(`[bake] ${String(data).trim()}`));
                child.stderr.on("data", (data) => {
                    stderr += String(data);
                    if (stderr.length > 4000) stderr = stderr.slice(-4000);
                });
                child.on("error", reject);
                child.on("exit", (code) => {
                    jobItem.child = null;
                    if (signal?.aborted) return reject(new Error("已取消"));
                    if (code !== 0 || !isFile(bakeOutput)) return reject(new Error(`烘焙失败（exit ${code}）${stderr ? `：${truncate(stderr, 500)}` : ""}`));
                    resolve();
                });
            });
            throwIfCanceled(signal);
            await fsp.rename(bakeOutput, target);
        } catch (error) {
            await fsp.rm(bakeOutput, { force: true }).catch(() => {});
            if (!signal?.aborted) {
                error.hint = buildTrtCompileHint({ python, compiler: trtCompiler, input: trtInput, output: target, device: resource.builder?.device ?? 0 });
            }
            throw error;
        }
        lock.installed = lock.installed || {};
        lock.installed[resource.id] = { version: index?.version || "", target: resource.target, size: resource.size || 0, installedAt: nowIso(), baked: true };
        lock.updatedAt = nowIso();
        await saveLock();
        jobItem.status = "done";
        jobItem.bytes = jobItem.size;
    }

    async function runJob(job) {
        const jobsToRun = job.items.filter((item) => item.status === "queued");
        const downloads = jobsToRun.filter((item) => !["bake", "node", "dir", "pip"].includes(item.type));
        const nodeJobs = jobsToRun.filter((item) => item.type === "node");
        const dirJobs = jobsToRun.filter((item) => item.type === "dir");
        const pipJobs = jobsToRun.filter((item) => item.type === "pip");
        const bakes = jobsToRun.filter((item) => item.type === "bake");
        const limit = Math.max(1, Number(config.resourceConcurrency) || 2);
        const queue = [...downloads];
        const worker = async () => {
            while (queue.length && job.status === "running") {
                const item = queue.shift();
                if (!item || item.status !== "queued") continue;
                const controller = new AbortController();
                item.job = job;
                job.controllers.set(item.id, controller);
                try {
                    const resource = resourceById(item.id);
                    await downloadResource(resource, item, controller.signal);
                } catch (error) {
                    item.status = "error";
                    item.error = truncate(error.message || String(error), 500);
                    // 可操作提示（怎么改权限、该换哪个目录）必须随错误一起到用户面前，
                    // 否则「目录不可写」等于什么也没说。
                    if (error.hint) item.hint = error.hint;
                    logger?.warn?.(`资源安装失败 ${item.id}: ${item.error}`);
                } finally {
                    job.controllers.delete(item.id);
                    updateJob(job);
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, worker));
        for (const item of nodeJobs) {
            if (job.status !== "running") break;
            const controller = new AbortController();
            item.job = job;
            job.controllers.set(item.id, controller);
            try {
                await installNode(resourceById(item.id), item, controller.signal);
            } catch (error) {
                item.status = "error";
                item.error = truncate(error.message || String(error), 500);
                if (error.hint) item.hint = error.hint;
                // 平台缺口与「下载失败」是两件事：前者装不上，后者可以重试。
                if (error.platformGap) item.platformGap = error.platformGap;
                logger?.warn?.(`节点安装失败 ${item.id}: ${item.error}`);
            } finally {
                job.controllers.delete(item.id);
                updateJob(job);
            }
        }
        for (const item of pipJobs) {
            if (job.status !== "running") break;
            const controller = new AbortController();
            item.job = job;
            job.controllers.set(item.id, controller);
            try {
                await installPipResource(resourceById(item.id), item, controller.signal);
            } catch (error) {
                item.status = "error";
                item.error = truncate(error.message || String(error), 500);
                if (error.hint) {
                    item.hint = error.hint;
                } else {
                    const resource = resourceById(item.id);
                    const python = comfyPythonForBake(comfyRoot());
                    item.hint = pipFailureHint({
                        resource,
                        python,
                        error: item.error,
                        command: `"${python || "python"}" -m pip install --no-deps ${resource?.pipName || resource?.module || item.id}`,
                    });
                }
                logger?.warn?.(`运行库安装失败 ${item.id}: ${item.error}`);
            } finally {
                job.controllers.delete(item.id);
                updateJob(job);
            }
        }
        for (const item of dirJobs) {
            if (job.status !== "running") break;
            const controller = new AbortController();
            item.job = job;
            job.controllers.set(item.id, controller);
            try {
                await installDirectoryResource(resourceById(item.id), item, controller.signal);
            } catch (error) {
                item.status = "error";
                item.error = truncate(error.message || String(error), 500);
                logger?.warn?.(`目录模型安装失败 ${item.id}: ${item.error}`);
            } finally {
                job.controllers.delete(item.id);
                updateJob(job);
            }
        }
        for (const item of bakes) {
            if (job.status !== "running") break;
            const controller = new AbortController();
            job.controllers.set(item.id, controller);
            try {
                const resource = resourceById(item.id);
                await runBake(resource, item, controller.signal);
            } catch (error) {
                item.status = "error";
                item.error = truncate(error.message || String(error), 500);
                if (error.hint) item.hint = error.hint;
                logger?.warn?.(`资源烘焙失败 ${item.id}: ${item.error}`);
            } finally {
                job.controllers.delete(item.id);
                updateJob(job);
            }
        }
        inventoryCache.clear();
        clearExtraModelPathsCache();
        if (job.status === "running") {
            const failedItems = job.items.filter((item) => item.status === "error");
            const failed = failedItems.length;
            const hinted = job.items.some((item) => item.status === "error" && item.hint);
            // 「联网失败可以重试」与「这台机器跑不了」是两句不同的话。
            // 只报「N 项失败，用备用源重试」会把用户送进一个注定失败的重试循环。
            const gaps = failedItems.filter((item) => item.platformGap).length + (job.skippedPlatformGaps || []).length;
            job.status = failed ? "error" : "done";
            job.message = failed
                ? gaps && gaps === failed + (job.skippedPlatformGaps || []).length
                    ? `${gaps} 项在当前平台不可用（已跳过或回滚），重试不会改变结果`
                    : hinted
                      ? `${failed} 项失败，其中本机编译失败，请按提示交给 AI Agent 处理`
                      : `${failed} 项失败，请查看日志或用备用源重试`
                : gaps
                  ? `资源已就绪（${gaps} 项在当前平台不可用，已跳过）`
                  : "资源已就绪";
            job.error = failed ? "部分资源安装失败" : "";
        }
        updateJob(job);
        try {
            runtimeStatusCache.clear();
            await setup?.scan?.("resources-install");
        } catch (error) {
            logger?.warn?.(`资源安装后重新扫描失败：${error.message}`);
        }
    }

    let activeJob = null;

    // 下载盘余量预检的保守系数：解压、临时 .part、节点 scratch 都要地方。
    // 这个数原本只活在下载那一处；现在提前到开任务之前，两处必须同一个值，
    // 否则用户会看到「清单说够」然后「下载说不够」。
    const DISK_SAFETY_FACTOR = 1.05;

    // 可用字节。注入优先（测试要能造出「刚好差一截」的盘），否则问文件系统。
    //
    // 注入函数返回 null 表示「读不出来」（不是 0）；此时不许当成够。
    // 用同步 statfs 是刻意的：`plan()` 是只读清单，调用方（含 HTTP 路由）把它当
    // 一次同步取值来用；为了一个数字把整条链路改成 async 会波及所有既有调用点。
    function freeBytesAt(dir) {
        if (typeof freeBytes === "function") {
            const injected = freeBytes(dir);
            return injected === null || injected === undefined ? null : Math.max(0, Number(injected));
        }
        if (freeBytes !== null && freeBytes !== undefined) return Math.max(0, Number(freeBytes));
        try {
            const statfs = fs.statfsSync(dir);
            return Math.max(0, Number(statfs.bavail) * Number(statfs.bsize));
        } catch {
            return null;
        }
    }

    // 把「要下多少 / 要占多少 / 剩多少 / 差多少」算成一组数字。
    //
    // 为什么都要：「空间不足」是一句正确的废话，用户没法据此行动。
    // 差 200MB 的人会去删一个缓存，差 120GB 的人会去换盘——判据就是这个差值。
    // 每个落点单独算：一次安装可能跨两个盘（模型盘 + 插件盘），按最小值判。
    function diskHeadroomFor(entries) {
        const requiredBytes = entries.reduce((sum, entry) => sum + Math.max(0, Number(entry.size) || 0), 0);
        if (!requiredBytes) return { checked: true, ok: true, requiredBytes: 0, reserveBytes: 0, freeBytes: null, shortfallBytes: 0, message: "" };
        // 下载量是用户看到的「要下多少」；盘上真实占用还要算上解压与 .part 的余量。
        const reserveBytes = Math.round(requiredBytes * DISK_SAFETY_FACTOR);
        const dirs = [...new Set(entries.map((entry) => path.dirname(entry.target)).filter(Boolean))];
        let free = null;
        for (const dir of dirs) {
            const value = freeBytesAt(dir);
            // 一个落点测不出来时不当成够：宁可少报，不可虚报。
            if (value === null) {
                free = null;
                break;
            }
            free = free === null ? value : Math.min(free, value);
        }
        if (free === null) {
            return {
                checked: false,
                ok: true,
                requiredBytes,
                reserveBytes,
                freeBytes: null,
                shortfallBytes: 0,
                message: "无法读取目标磁盘的剩余空间（statfs 失败），本次没有做余量预检。",
            };
        }
        const shortfallBytes = Math.max(0, reserveBytes - free);
        return {
            checked: true,
            ok: shortfallBytes === 0,
            requiredBytes,
            reserveBytes,
            freeBytes: free,
            shortfallBytes,
            dirs,
            factor: DISK_SAFETY_FACTOR,
            message:
                shortfallBytes === 0
                    ? ""
                    : `磁盘空间不足：这次要下 ${formatByteSize(requiredBytes)}（盘上需 ${formatByteSize(reserveBytes)}），` +
                      `目标盘只剩 ${formatByteSize(free)}，还差 ${formatByteSize(shortfallBytes)}。`,
        };
    }

    function diskHeadroomError(headroom) {
        const error = new Error(headroom.message);
        error.status = 409;
        error.code = "insufficient_disk_space";
        // 结构化一份：界面要拿它排版，不该去正则里抠数字。
        error.disk = {
            requiredBytes: headroom.requiredBytes,
            freeBytes: headroom.freeBytes,
            shortfallBytes: headroom.shortfallBytes,
            targets: headroom.dirs || [],
        };
        return error;
    }

    /**
     * 只读清单：不下载、不写盘，把「这次安装会做什么」先算出来给用户看。
     *
     * 这是运行任何安装前的必经一步——先看清要下哪些文件、从哪来、多大、
     * 落到哪里、有没有 sha 校验，再决定是否落盘。体积是估算的最大值，
     * 不是承诺值：来源顺序会变，但不会比它更大。
     */
    function plan({ ids = [], packs = [], workflows = [], optionalIds = [] } = {}) {
        if (!index) throw new Error("资源索引尚未加载");
        const selection = resolveSelection({ ids, packs, workflows, optionalIds });
        // 清单展示 required + optional 全部；体积与余量只算**这次真的会装**的
        // （硬依赖 + 用户勾了的可选），否则默认不选的东西会把「要下多少」虚高。
        const selected = selection.displayOrdered;
        const requiredSet = new Set(selection.requiredIds);
        const selectedSet = new Set([...selection.requiredIds, ...selection.requestedOptionalIds]);
        const root = comfyRoot();
        const entries = [];
        const gaps = [];
        let totalBytes = 0;
        let shaCount = 0;
        for (const resource of selected) {
            const statusItem = resourceStatus(resource, root);
            if (statusItem.status === "present") continue;
            if (statusItem.status === "platform-gap") {
                gaps.push({ id: resource.id, label: resource.label || resource.id, reason: statusItem.platformGap?.reason || "" });
                continue;
            }
            const sources = (() => {
                try {
                    return installSources(resource, allowOverseas?.());
                } catch (error) {
                    // 清单阶段不抛错：把「这个资源下不了」作为一行展示，用户自己决定。
                    return [];
                }
            })();
            let target = "";
            let targetError = "";
            try {
                target = targetPath(resource, root);
            } catch (error) {
                targetError = error.message;
            }
            const size = Number(resource.size) || 0;
            const isSelected = selectedSet.has(resource.id);
            if (isSelected) {
                totalBytes += size;
                if (resource.sha256 || sources.some((source) => source.sha256)) shaCount += 1;
            }
            entries.push({
                id: resource.id,
                label: resource.label || resource.id,
                type: resource.type || "model",
                // 分组对「这次选择」成立：硬依赖永远 required，其余才算 optional。
                group: requiredSet.has(resource.id) ? "required" : "optional",
                selected: isSelected,
                target,
                targetError,
                size,
                sha256: resource.sha256 || "",
                shaVerified: Boolean(resource.sha256 || sources.some((source) => source.sha256)),
                // 真实的候选顺序（已按国内源优先过滤）。
                sources: sources.map((source) => ({
                    url: source.url || "",
                    label: source.label || "",
                    kind: source.kind || "",
                    host: (() => {
                        try {
                            return source.url ? new URL(source.url).hostname : "";
                        } catch {
                            return "";
                        }
                    })(),
                    size: Number(source.size) || 0,
                    sha256: String(source.sha256 || ""),
                })),
                sourceCount: sources.length,
                blockedReason: sources.length ? "" : targetError || "没有可用的下载源（只剩国外源，或索引未配置）",
            });
        }
        const writableRoots = [...new Set(entries.map((entry) => path.dirname(entry.target)).filter(Boolean))];
        const disk = diskHeadroomFor(entries.filter((entry) => entry.selected));
        return {
            ok: true,
            root,
            rootPlan: (() => {
                try {
                    return modelRootPlan("upscale_models");
                } catch {
                    return null;
                }
            })(),
            entries,
            platformGaps: gaps,
            totalBytes,
            totalLabel: totalBytes ? `${(totalBytes / 1024 ** 3).toFixed(2)} GB` : "0",
            // 装之前的三个数字：要下多少、盘上还剩多少、差多少。
            disk,
            shaVerified: shaCount,
            shaMissing: entries.length - shaCount,
            targets: writableRoots,
            // 两组：required 默认全选，optional 默认不选。
            // 界面直接渲染这两个数组，不需要自己拿 group 字段再分一次类。
            requiredIds: entries.filter((entry) => entry.group === "required").map((entry) => entry.id),
            optionalIds: entries.filter((entry) => entry.group === "optional").map((entry) => entry.id),
            groups: {
                required: entries.filter((entry) => entry.group === "required"),
                optional: entries.filter((entry) => entry.group === "optional"),
            },
            workflows: workflows.map(String),
            allowOverseas: Boolean(allowOverseas?.()),
            mode: connectionMode?.() || "",
        };
    }

    function install({ ids = [], packs = [], workflows = [], optionalIds = [] } = {}) {
        if (!index) throw new Error("资源索引尚未加载");
        // 取消仅表示不再开始新项；activeJob 必须保留到异步下载/解压/清理收尾完成。
        if (activeJob) {
            const finishing = activeJob.status === "canceled" ? "，上一任务正在取消并清理临时文件" : "";
            throw new Error(`已有安装任务在进行中（${activeJob.items.filter((item) => item.status !== "done").length} 项未完成）${finishing}，请稍候`);
        }
        const selection = resolveSelection({ ids, packs, workflows, optionalIds });
        const selected = selection.ordered;
        const root = comfyRoot();
        const missing = [];
        const skippedGaps = [];
        for (const resource of selected) {
            const statusItem = resourceStatus(resource, root);
            if (statusItem.status === "present") continue;
            // 平台缺口不进安装清单：装了也跑不了，把它排进队列只会让用户等一次注定失败。
            if (statusItem.status === "platform-gap") {
                skippedGaps.push({
                    id: resource.id,
                    label: resource.label || resource.id,
                    reason: statusItem.platformGap?.reason || "当前平台不可用",
                });
                continue;
            }
            // 落点必须与这个实例实际在扫的目录一致（#14）。不一致时在**开任务之前**就拒绝：
            // 否则用户会先看到一个「安装中」的任务，再看到它失败，而且失败发生在写入阶段。
            if (String(resource.type || "model") === "model") {
                const dir = targetParts(resource.target).dir;
                const plan = modelRootPlan(dir, root);
                if (plan.source === "desktop-mismatch") throw new Error(plan.reason);
            }
            // 索引可能来自旧远端或旧缓存：下载禁令按资源 ID 判定，不能依赖 downloadable 字段。
            if (isRetiredResourceId(resource.id) || resource.downloadable === false) {
                throw new Error(`${resource.label || resource.id} 已停止提供新下载；已有文件可继续使用。`);
            }
            if (resource.type === "bake" && statusItem.status === "blocked") {
                // Dependencies are added by selectResources; keep the bake queued.
            }
            missing.push(resource);
        }
        // 余量预检在**开任务之前**做完。
        //
        // 放在这里而不是沿用下载时的单文件检查，是因为用户点的是「一次装齐」：
        // 逐个文件检查意味着他已经等了二十分钟、装完前三个，才在第四个上撞墙。
        // 一次算总数、一次拒绝，并且把差额说清楚。
        if (missing.length) {
            const headroom = diskHeadroomFor(
                missing.map((resource) => {
                    let target = "";
                    try {
                        target = targetPath(resource, root);
                    } catch {
                        target = "";
                    }
                    return { target, size: Number(resource.size) || 0 };
                }),
            );
            if (!headroom.ok) throw diskHeadroomError(headroom);
        }
        const job = {
            id: `res_${crypto.randomBytes(6).toString("hex")}`,
            status: "running",
            // 原始请求要留下：重启后按同一组参数重新选资源（索引可能换过版本），
            // 比重放一份旧的依赖快照更准。
            request: {
                ids: [...ids].map(String),
                packs: [...packs].map(String),
                workflows: [...workflows].map(String),
                optionalIds: [...optionalIds].map(String),
            },
            message: missing.length ? "安装中" : "资源已齐全",
            createdAt: nowIso(),
            updatedAt: nowIso(),
            items: missing.map((resource) => ({
                id: resource.id,
                label: resource.label || resource.id,
                type: resource.type || "model",
                status: "queued",
                bytes: 0,
                size: Number(resource.size) || 0,
                source: null,
                error: "",
                skipped: false,
            })),
            controllers: new Map(),
            error: "",
            // 被平台缺口挡在外面的条目：明确列出来，别让「已齐全」听起来像都装好了。
            // 单独存一份，updateJob 会把它们与运行期发现的缺口合并成 job.platformGaps。
            skippedPlatformGaps: skippedGaps,
            platformGaps: skippedGaps,
        };
        updateJob(job);
        if (!missing.length) {
            job.status = "done";
            job.message = skippedGaps.length ? `没有可安装的资源（${skippedGaps.length} 项当前平台不可用）` : "资源已齐全";
            updateJob(job);
            return jobSnapshot(job);
        }
        activeJob = job;
        void runJob(job)
            .catch((error) => {
                job.status = "error";
                job.error = truncate(error.message || String(error), 500);
                updateJob(job);
            })
            .finally(() => {
                if (activeJob === job) activeJob = null;
            });
        return jobSnapshot(job);
    }

    function getJob(id) {
        const job = jobs.get(String(id || ""));
        return job ? jobSnapshot(job) : null;
    }

    function cancelJob(id) {
        const job = jobs.get(String(id || ""));
        if (!job) return null;
        if (job.status !== "running") return jobSnapshot(job);
        job.status = "canceled";
        job.message = "已取消";
        for (const controller of job.controllers.values()) controller.abort(new Error("用户取消"));
        for (const item of job.items) {
            if (item.child) killChildTree(item.child);
            if (["queued", "downloading", "verifying", "baking"].includes(item.status)) item.status = "error", item.error = "已取消";
        }
        updateJob(job);
        return jobSnapshot(job);
    }

    async function refresh() {
        inventoryCache.clear();
        clearExtraModelPathsCache();
        if (!hardwareOverride) hardware = await probeHardware();
        // 重新扫描只重算本机安装状态；远端索引可能落后于随包 authored 索引，不能用它覆盖本地新增卡。
        await loadIndex();
        try {
            runtimeStatusCache.clear();
            await setup?.scan?.("resources-refresh");
        } catch (error) {
            logger?.warn?.(`资源刷新扫描失败：${error.message}`);
        }
        return status();
    }

    async function pruneMainModels() {
        if (!mainModels?.snapshot) return;
        const installed = new Set(Array.isArray(setup?.loaderOptions?.()?.UNETLoader) ? setup.loaderOptions().UNETLoader : []);
        const snapshot = mainModels.snapshot();
        for (const pack of index?.packs || []) {
            const stored = snapshot?.[pack.id];
            const file = String(stored?.file || "");
            if (!file) continue;
            const info = mainModelInfo(pack, installed);
            if (!info) continue;
            const current = Array.isArray(stored.workflows) ? stored.workflows : [];
            const same = current.length === info.workflowIds.length && current.every((id) => info.workflowIds.includes(id));
            if (!same) await mainModels.set(pack.id, { file, workflows: info.workflowIds });
        }
    }

    async function init({ resume = true } = {}) {
        if (!hardwareOverride) hardware = await probeHardware();
        await loadLock();
        await loadIndex();
        try {
            await pruneMainModels();
        } catch (error) {
            logger?.warn?.(`主模型覆盖范围校正失败：${error.message}`);
        }
        // 续跑必须在索引加载之后：恢复时要按 id 重新解析资源。
        if (resume) {
            try {
                await resumePersistedJobs();
            } catch (error) {
                logger?.warn?.(`恢复未完成的资源安装失败：${error.message}`);
            }
        }
        return status();
    }

    function invalidate() {
        inventoryCache.clear();
        clearExtraModelPathsCache();
        runtimeStatusCache.clear();
    }

    return { init, status, refresh, plan, install, setMainModel, setResourceReplacement, pickResourceReplacement, getJob, cancelJob, invalidate, runtimeProblemsFor, comfyRoot, comfyPython, indexPath };
}
