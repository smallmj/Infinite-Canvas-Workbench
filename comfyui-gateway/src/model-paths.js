import fs from "node:fs";
import path from "node:path";

export const MODEL_DIR_KEYS = {
    diffusion_models: ["diffusion_models", "unet"],
    text_encoders: ["text_encoders", "clip"],
    vae: ["vae"],
    vae_approx: ["vae_approx"],
    loras: ["loras"],
    checkpoints: ["checkpoints"],
    upscale_models: ["upscale_models"],
    latent_upscale_models: ["latent_upscale_models"],
    vdn: ["vdn"],
    clip_vision: ["clip_vision"],
    LLM: ["LLM", "llm"],
    SEEDVR2: ["SEEDVR2", "seedvr2"],
};

/**
 * 解析 `extra_model_paths.yaml` 形态的映射文件。
 *
 * 同一个解析器也要读 Comfy Desktop 生成的 `instance-model-paths/*.yaml`，
 * 而那种文件的键和值都带引号（`'checkpoints': 'checkpoints/'`）。
 * 只认裸键会把整份文件读成空对象——那正是「模型装错树」的根因，
 * 所以这里把引号当成 YAML 的等价写法，而不是两种格式。
 */
export function parseExtraModelPaths(file) {
    let text = "";
    try {
        text = fs.readFileSync(file, "utf8");
    } catch {
        return {};
    }
    const result = {};
    const baseDir = path.dirname(file);
    let section = null;
    let basePath = "";
    let multilineKey = "";
    const unquote = (value) => {
        const raw = String(value || "").trim();
        const wrapped = raw.match(/^(['"])(.*)\1$/);
        return (wrapped ? wrapped[2] : raw).trim();
    };
    const resolvePath = (value) => {
        const raw = unquote(value);
        if (!raw) return "";
        return path.isAbsolute(raw) ? raw : path.resolve(basePath || baseDir, raw);
    };
    for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const indent = line.length - line.trimStart().length;
        if (indent === 0 && /^[^:]+:\s*$/.test(trimmed)) {
            section = unquote(trimmed.replace(/:\s*$/, ""));
            basePath = "";
            multilineKey = "";
            continue;
        }
        if (!section) continue;
        const match = trimmed.match(/^(?:'([^']+)'|"([^"]+)"|([\w.-]+)):\s*(.*)$/);
        if (match && !trimmed.startsWith("-")) {
            const key = match[1] ?? match[2] ?? match[3];
            const value = String(match[4] ?? "").trim();
            multilineKey = "";
            if (key === "base_path") {
                basePath = resolvePath(value);
                continue;
            }
            if (key === "is_default") continue;
            if (/^[|>][-+]?$/.test(value)) {
                if (!result[key]) result[key] = [];
                multilineKey = key;
                continue;
            }
            if (!result[key]) result[key] = [];
            if (value) result[key].push(resolvePath(value));
            continue;
        }
        if (multilineKey && indent > 0) {
            const resolved = resolvePath(trimmed);
            if (resolved) result[multilineKey].push(resolved);
        }
    }
    return result;
}

const extraPathsCache = new Map();

// ComfyUI 便携包通常把 extra_model_paths.yaml 放在 ComfyUI 目录或其上一级；
// 两处都读，另加配置里的 comfyDir，映射盘模型就靠这份清单进入模型根。
export function extraModelPathsFor(root, comfyDir = "") {
    if (!root && !comfyDir) return {};
    const files = [...new Set([
        root ? path.join(root, "extra_model_paths.yaml") : "",
        root ? path.join(path.dirname(root), "extra_model_paths.yaml") : "",
        comfyDir ? path.join(comfyDir, "extra_model_paths.yaml") : "",
    ].filter(Boolean).map((file) => path.resolve(file)))];
    const key = `${root}|${comfyDir}`.toLowerCase();
    const cached = extraPathsCache.get(key);
    if (cached && Date.now() - cached.at < 10000) return cached.paths;
    const merged = {};
    for (const file of files) {
        let isFile = false;
        try {
            isFile = fs.statSync(file).isFile();
        } catch {
            isFile = false;
        }
        if (!isFile) continue;
        const parsed = parseExtraModelPaths(file);
        for (const [name, values] of Object.entries(parsed)) {
            if (!Array.isArray(values) || !values.length) continue;
            // 托管块里的手动目录用于资源卡/文件选择器的存在性判断，ComfyUI 离线也能扫；
            // 工作流可用性仍以 /object_info 为准，重启前不会误报“可用”。
            merged[name] = [...new Set([...(merged[name] || []), ...values])];
        }
    }
    extraPathsCache.set(key, { at: Date.now(), paths: merged });
    return merged;
}

export function clearExtraModelPathsCache() {
    extraPathsCache.clear();
}

/* ------------------------------------------------- Comfy Desktop 实例的模型根 */

/**
 * Comfy Desktop 把它的设置与「实例模型路径映射」放在各平台的标准应用数据目录里。
 * 不写死本机路径：只按 platform + home 推出来，推不出就返回空字符串。
 */
export function desktopAppSupportDir({ home = "", platform = process.platform, env = process.env } = {}) {
    const resolvedHome = home || env.HOME || env.USERPROFILE || "";
    if (!resolvedHome) return "";
    if (platform === "darwin") return path.join(resolvedHome, "Library", "Application Support", "Comfy Desktop");
    if (platform === "win32") {
        const base = env.APPDATA || path.join(resolvedHome, "AppData", "Roaming");
        return path.join(base, "Comfy Desktop");
    }
    const base = env.XDG_CONFIG_HOME || path.join(resolvedHome, ".config");
    return path.join(base, "Comfy Desktop");
}

/** 读 Desktop 自己的 settings.json；缺失/坏 JSON/BOM 都当「没配置」，绝不抛给调用方。 */
export function readDesktopSettings(file) {
    if (!file) return null;
    try {
        const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
        const data = JSON.parse(text);
        return data && typeof data === "object" ? data : null;
    } catch {
        return null;
    }
}

function listDir(dir) {
    try {
        return fs.readdirSync(dir).sort();
    } catch {
        return [];
    }
}

function isFileAt(file) {
    try {
        return fs.statSync(file).isFile();
    } catch {
        return false;
    }
}

/**
 * Desktop 的 `installations.json` 里登记了它自己管的实例。
 * 我们只读它来回答一个问题：**眼前这个 comfyDir 是不是 Desktop 管的**。
 *
 * 这层判断不能省。Desktop 的模型根是「共享模型库」，一旦无条件采信，
 * 任何一个临时目录、测试夹具、或者用户手动指定的别的 ComfyUI 实例，
 * 都会把权重写进用户 Desktop 的共享库——那是越权的写操作，
 * 也是这套移植里最容易悄悄造成损害的一处。
 */
export function desktopInstances(appSupportDir) {
    if (!appSupportDir) return [];
    const file = path.join(appSupportDir, "installations.json");
    let data = null;
    try {
        data = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    } catch {
        return [];
    }
    if (!Array.isArray(data)) return [];
    return data
        .filter((entry) => entry && typeof entry === "object" && typeof entry.installPath === "string" && entry.installPath.trim())
        .map((entry) => ({ id: String(entry.id || ""), installPath: path.resolve(entry.installPath), raw: entry }));
}

function isInsideOrEqual(parent, child) {
    if (!parent || !child) return false;
    const rel = path.relative(parent, child);
    return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}

/**
 * 这个 comfyRoot 对应哪个 Desktop 实例？
 *
 * 返回 `null` 表示「不归 Desktop 管」——调用方必须据此退回 `<comfyDir>/models`，
 * 而不能退回去读 Desktop 的配置。`installations.json` 不存在时返回
 * `{ unknown: true }`：那是老版本 Desktop 或首次启动，只能按「尽力而为」处理。
 */
export function desktopInstanceFor({ appSupportDir = "", comfyRoot = "" } = {}) {
    if (!appSupportDir || !comfyRoot) return null;
    const instances = desktopInstances(appSupportDir);
    if (!instances.length) return { unknown: true, id: "", installPath: "", yamlFile: "" };
    const target = path.resolve(comfyRoot);
    // 实例登记的是安装根（<home>/ComfyUI-Installs/<name>），comfyRoot 通常是它下面的 ComfyUI/；
    // 两个方向都试，避免因为少一层目录就判成「不相干」。
    const match = instances.find((entry) => isInsideOrEqual(entry.installPath, target) || isInsideOrEqual(target, entry.installPath));
    if (!match) return null;
    const yamlFile = match.id ? path.join(appSupportDir, "instance-model-paths", `${match.id}.yaml`) : "";
    return { unknown: false, id: match.id, installPath: match.installPath, yamlFile };
}

/**
 * 从 Desktop 自己生成的 `instance-model-paths/*.yaml` 里取 base_path。
 * 只读：这个文件首行就写着「不要手改」，我们不写、不动、不迁移它。
 * 一个实例一个文件；给了 `instanceId` 就只读那一个。
 */
export function desktopModelRoots({ appSupportDir = "", dir = "", instanceId = "" } = {}) {
    if (!appSupportDir || !dir) return { roots: [], basePaths: [], files: [] };
    const dirPath = path.join(appSupportDir, "instance-model-paths");
    const keys = MODEL_DIR_KEYS[dir] || [dir];
    const roots = [];
    const basePaths = [];
    const files = [];
    const names = listDir(dirPath).filter((name) => name.endsWith(".yaml") || name.endsWith(".yml"));
    const wanted = instanceId ? names.filter((name) => name === `${instanceId}.yaml` || name === `${instanceId}.yml`) : names;
    for (const name of wanted) {
        const file = path.join(dirPath, name);
        if (!isFileAt(file)) continue;
        const parsed = parseExtraModelPaths(file);
        const found = keys.flatMap((key) => (Array.isArray(parsed[key]) ? parsed[key] : []));
        if (!found.length) continue;
        files.push(file);
        for (const base of found) {
            if (!basePaths.includes(base)) basePaths.push(base);
        }
        for (const entry of found) if (!roots.includes(entry)) roots.push(entry);
    }
    return { roots, basePaths, files };
}

/**
 * 该实例原本是用什么参数启动的 —— 只从 Desktop 自己的只读配置里推。
 *
 * 为什么需要它：我们 `spawn` 时只传 `--port`/`--listen`，而 Desktop 自己起的实例
 * 还带着 `--extra-model-paths-config <它自己的 yaml>`。少了这一条，同一个安装目录会
 * 起出两个行为不同的实例：Desktop 那个扫共享库，我们起的那个只扫安装目录。
 * 于是「模型根解析说的目录」与「实例实际在扫的目录」分成两处，权重装进哪边都有
 * 一半场景看不见（#7 实测、#14 要修的正是这个）。
 *
 * 这里只**读** Desktop 的配置，绝不写：`settings.json`、`installations.json`、
 * `instance-model-paths/*.yaml` 全部保持原样（yaml 首行就写着「不要手改」）。
 *
 * 返回值 `matched: false` 表示这个 comfyRoot 不归 Desktop 管——那种情况下
 * 一个参数都不能塞，否则就是把别人的实例改到 Desktop 的模型库上。
 */
export function desktopInstanceLaunchArgs({ appSupportDir = "", comfyRoot = "", comfyDir = "" } = {}) {
    const root = comfyRoot || comfyDir;
    if (!appSupportDir || !root) {
        return { matched: false, reason: "没有 Desktop 应用目录或实例目录", args: [], yamlFile: "", inputDir: "", outputDir: "" };
    }
    const owner = desktopInstanceFor({ appSupportDir, comfyRoot: root });
    if (!owner) {
        return { matched: false, reason: "该实例不归 Comfy Desktop 管", args: [], yamlFile: "", inputDir: "", outputDir: "" };
    }
    const settings = readDesktopSettings(path.join(appSupportDir, "settings.json"));
    // yaml 只在它**确实是这个实例的那份**、并且文件存在时才带上。
    // 编一个不存在的路径会让 ComfyUI 启动时直接失败——那是把「装错目录」换成「起不来」。
    const yamlFile = owner.yamlFile && isFileAt(owner.yamlFile) ? owner.yamlFile : "";
    const inputDir = settings && typeof settings.inputDir === "string" ? settings.inputDir.trim() : "";
    const outputDir = settings && typeof settings.outputDir === "string" ? settings.outputDir.trim() : "";
    const args = [];
    if (yamlFile) args.push("--extra-model-paths-config", yamlFile);
    if (inputDir) args.push("--input-directory", inputDir);
    if (outputDir) args.push("--output-directory", outputDir);
    return { matched: true, reason: "", args, yamlFile, inputDir, outputDir };
}

function desktopSettingsRoots({ settings, dir = "" } = {}) {
    if (!settings || !dir) return [];
    const dirs = Array.isArray(settings.modelsDirs) ? settings.modelsDirs : [];
    const keys = MODEL_DIR_KEYS[dir] || [dir];
    const roots = [];
    for (const base of dirs) {
        const value = String(base || "").trim();
        if (!value) continue;
        for (const key of keys) {
            const candidate = path.join(value, key);
            if (!roots.includes(candidate)) roots.push(candidate);
        }
    }
    return roots;
}

/**
 * PLAN §6.1 的模型根解析顺序（从具体到抽象，后者不覆盖前者）：
 *
 *   1. 用户在设置里显式指定的模型根（`explicitRoots`，最高优先）
 *   2. Desktop 实例：`settings.json` 的 `modelsDirs`
 *   3. Desktop 实例生成的 `instance-model-paths/*.yaml` 的 `base_path`（只读）
 *   4. 执行端自己上报的 folder paths
 *   5. `<comfyDir>/models`
 *   6. `remote` 模式：解析不到，明确不可用
 *
 * 第 4 条不在 §6.1 的原文里，但它排在**盲猜**的 `<comfyDir>/models` 之前：
 * 「执行端此刻真正在扫哪些目录」是它自己报告的实时事实，比按目录结构猜出来
 * 的那条更硬。Desktop 的声明仍按 §6.1 优先于它。
 *
 * 返回值带 `source`，好让上层把「命中哪条规则」说清楚，而不是只给一个路径。
 */
export function resolveModelRootPlan({
    dir,
    mode = "",
    explicitRoots = [],
    folderPaths = {},
    appSupportDir = "",
    desktopSettingsFile = "",
    desktopSettings = null,
    comfyRoot = "",
    comfyDir = "",
} = {}) {
    const keys = MODEL_DIR_KEYS[dir] || [dir];
    const empty = (source, reason) => ({ dir, source, reason, roots: [] });
    if (String(mode || "").toLowerCase() === "remote") {
        return empty("remote", "远端模式不拥有执行端的文件系统：无法解析模型根，资源安装不可用。");
    }
    const explicit = (Array.isArray(explicitRoots) ? explicitRoots : []).filter((entry) => typeof entry === "string" && entry.trim());
    if (explicit.length) {
        return { dir, source: "explicit", reason: "用户在设置里显式指定了模型根", roots: [...new Set(explicit.map((entry) => path.resolve(entry)))] };
    }
    // 执行端此刻**真正在扫**的目录。它是实时事实，而 Desktop 的声明只是一份意图；
    // 两者对不上时，声明不能当成落点用——否则权重会装进一个谁都不看的目录。
    const liveRoots = [...new Set(
        keys
            .flatMap((key) => (Array.isArray(folderPaths?.[key]) ? folderPaths[key] : []))
            .filter((entry) => typeof entry === "string" && entry.trim())
            .map((entry) => path.resolve(entry)),
    )];
    const settings =
        desktopSettings ||
        readDesktopSettings(desktopSettingsFile || (appSupportDir ? path.join(appSupportDir, "settings.json") : ""));
    // Desktop 的模型根只对**它自己管的那个实例**成立。执行端目录不归 Desktop 管时，
    // 采信它的共享库就是把权重写进别人的目录——宁可退回 <comfyDir>/models。
    const owner = desktopInstanceFor({ appSupportDir, comfyRoot: comfyRoot || comfyDir });

    /**
     * 声明与实时事实对账。
     *
     * `liveRoots` 为空表示执行端没上报（老版本没有 /internal/folder_paths，或还没扫描）：
     * 没有证据能反驳声明，照用它，但把 `consistent` 记成 `null`（未校验）而不是 `true`。
     */
    const agree = (declaredRoots) => {
        if (!liveRoots.length) return { consistent: null, roots: declaredRoots };
        const live = new Set(liveRoots.map((entry) => entry.toLowerCase()));
        const agreed = declaredRoots.filter((entry) => live.has(entry.toLowerCase()));
        if (agreed.length) return { consistent: true, roots: agreed };
        return {
            consistent: false,
            roots: [],
            reason:
                `模型根不一致：Desktop 声明「${dir}」在 ${declaredRoots.join("、")}，` +
                `而这个执行端实际在扫 ${liveRoots.join("、")}。` +
                "为避免把权重装进一个谁都看不见的目录，本次不安装；请让工作台以该实例自己的参数拉起它（或改用它实际在扫的那个目录）。",
            declaredRoots,
            liveRoots,
        };
    };

    if (owner) {
        const fromSettings = desktopSettingsRoots({ settings, dir }).map((entry) => path.resolve(entry));
        if (fromSettings.length) {
            const checked = agree(fromSettings);
            if (checked.consistent === false) {
                return {
                    dir,
                    source: "desktop-mismatch",
                    reason: checked.reason,
                    roots: [],
                    consistent: false,
                    declaredRoots: checked.declaredRoots,
                    liveRoots: checked.liveRoots,
                    desktopInstance: owner,
                };
            }
            return {
                dir,
                source: "desktop-settings",
                reason: "Comfy Desktop 设置里的 modelsDirs",
                roots: checked.roots,
                consistent: checked.consistent,
                declaredRoots: checked.consistent === true ? fromSettings : [],
                liveRoots: checked.consistent === true ? liveRoots : [],
                desktopInstance: owner,
            };
        }
        const fromYaml = desktopModelRoots({ appSupportDir, dir, instanceId: owner.id || "" });
        if (fromYaml.roots.length) {
            const declared = fromYaml.roots.map((entry) => path.resolve(entry));
            const checked = agree(declared);
            if (checked.consistent === false) {
                return {
                    dir,
                    source: "desktop-mismatch",
                    reason: checked.reason,
                    roots: [],
                    consistent: false,
                    declaredRoots: checked.declaredRoots,
                    liveRoots: checked.liveRoots,
                    files: fromYaml.files,
                    desktopInstance: owner,
                };
            }
            return {
                dir,
                source: "desktop-yaml",
                reason: "Comfy Desktop 生成的 instance-model-paths 映射（只读）",
                roots: checked.roots,
                consistent: checked.consistent,
                declaredRoots: checked.consistent === true ? declared : [],
                liveRoots: checked.consistent === true ? liveRoots : [],
                files: fromYaml.files,
                desktopInstance: owner,
            };
        }
    }
    if (liveRoots.length) {
        return { dir, source: "folder-paths", reason: "执行端自己上报的 folder paths", roots: liveRoots };
    }
    const base = comfyRoot || comfyDir;
    if (base) {
        return {
            dir,
            source: "comfy-models",
            reason: owner ? "<ComfyUI>/models 兜底（Desktop 没有声明这个类别）" : "执行端目录不归 Comfy Desktop 管，用 <ComfyUI>/models",
            roots: keys.map((key) => path.join(path.resolve(base), "models", key)),
        };
    }
    return empty("unresolved", "没有可用的本机实例目录：无法定位模型根。");
}

export function collectModelRoots({ dir, folderPaths = {}, comfyDir = "", comfyRoot = "", mode = "", explicitRoots = [], desktop = null } = {}) {
    const keys = MODEL_DIR_KEYS[dir] || [dir];
    const roots = [];
    const seen = new Set();
    const add = (value) => {
        if (!value || typeof value !== "string") return;
        let resolved;
        try {
            resolved = path.resolve(value);
        } catch {
            return;
        }
        const key = resolved.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        roots.push(resolved);
    };
    // 用户显式指定的根最优先；Desktop 解析出的根次之；最后才是 <comfyDir>/models 兜底。
    for (const entry of Array.isArray(explicitRoots) ? explicitRoots : []) add(entry);
    for (const key of keys) {
        const list = folderPaths?.[key];
        if (Array.isArray(list)) for (const entry of list) add(entry);
    }
    const base = comfyRoot || comfyDir;
    if (base) {
        const extra = extraModelPathsFor(base, comfyDir);
        for (const key of keys) {
            const list = extra[key];
            if (Array.isArray(list)) for (const entry of list) add(entry);
        }
    }
    const desktopPlan = desktop
        ? resolveModelRootPlan({ dir, folderPaths, comfyRoot: base, comfyDir, ...desktop })
        : null;
    if (desktopPlan) for (const entry of desktopPlan.roots) add(entry);
    for (const baseDir of [comfyRoot, comfyDir]) {
        if (!baseDir) continue;
        for (const key of keys) add(path.join(baseDir, "models", key));
    }
    return roots;
}

function realpathSafe(file) {
    try {
        return fs.realpathSync.native ? fs.realpathSync.native(file) : fs.realpathSync(file);
    } catch {
        return "";
    }
}

function inside(root, file) {
    const rel = path.relative(root, file);
    if (!rel) return "";
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return "";
    return rel;
}

function isDirectoryEntry(dir, entry) {
    if (entry.isDirectory()) return true;
    if (entry.isFile()) return false;
    // Windows 的目录 junction 在 Dirent 里可能既不是目录也不是文件。
    try {
        return fs.statSync(path.join(dir, entry.name)).isDirectory();
    } catch {
        return false;
    }
}

function mappedRelative(root, realTarget) {
    const stack = [{ dir: root, depth: 0 }];
    let visited = 0;
    while (stack.length && visited < 1500) {
        const current = stack.pop();
        visited += 1;
        const realDir = realpathSafe(current.dir);
        if (realDir) {
            const rel = inside(realDir, realTarget);
            if (rel) {
                const prefix = path.relative(root, current.dir);
                return path.join(prefix || "", rel).split(path.sep).join("/");
            }
        }
        if (current.depth >= 4) continue;
        let entries = [];
        try {
            entries = fs.readdirSync(current.dir, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (entry.name.startsWith(".")) continue;
            if (isDirectoryEntry(current.dir, entry)) stack.push({ dir: path.join(current.dir, entry.name), depth: current.depth + 1 });
        }
    }
    return "";
}

// 返回 ComfyUI loader 可见的相对路径；用户从映射盘直接选中的文件，会沿
// junction/symlink 折回模型根里的路径，否则 ComfyUI 根本看不到它。
export function modelRelativePath(roots, absolute) {
    let target;
    try {
        target = path.resolve(String(absolute || ""));
    } catch {
        return null;
    }
    for (const root of roots || []) {
        const rel = inside(root, target);
        if (rel) return { file: rel.split(path.sep).join("/"), root };
    }
    const realTarget = realpathSafe(target);
    if (!realTarget) return null;
    for (const root of roots || []) {
        const rel = mappedRelative(root, realTarget);
        if (rel) return { file: rel, root };
    }
    return null;
}
