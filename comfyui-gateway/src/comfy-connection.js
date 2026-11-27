import fsp from "node:fs/promises";
import path from "node:path";

// 连接配置归网关所有：画布设置页与 /admin 读写的都是这一份。
// 启动器只负责在首次探测时给出默认值（mode/url/comfyDir），之后不再当真源。
export const CONNECTION_MODES = ["remote", "adopt", "spawn"];
export const CAPABILITY_LAYERS = ["connection", "resource", "control"];

const FILE_NAME = "comfy-connection.json";
const DEFAULT_MPS_MEMORY_RATIO = 0.6;

function cleanUrl(value) {
    return String(value ?? "").trim().replace(/\/+$/, "");
}

export function normalizeConnection(input = {}, fallback = {}) {
    const merged = { ...fallback, ...(input || {}) };
    const mode = String(merged.mode || "").trim().toLowerCase();
    const ratio = Number(merged.mpsMemoryRatio);
    return {
        mode: CONNECTION_MODES.includes(mode) ? mode : "",
        url: cleanUrl(merged.url) || cleanUrl(fallback.url) || "http://127.0.0.1:8188",
        token: String(merged.token ?? fallback.token ?? "").trim(),
        comfyDir: String(merged.comfyDir ?? fallback.comfyDir ?? "").trim(),
        allowOverseas: merged.allowOverseas === true || merged.allowOverseas === "1",
        mpsMemoryRatio:
            Number.isFinite(ratio) && ratio > 0 && ratio <= 1 ? ratio : DEFAULT_MPS_MEMORY_RATIO,
    };
}

export function createConnectionStore({ dataDir, defaults = {}, logger } = {}) {
    const file = path.join(dataDir, FILE_NAME);
    let current = normalizeConnection(defaults);

    async function load() {
        try {
            const raw = JSON.parse((await fsp.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
            current = normalizeConnection(raw, defaults);
        } catch (error) {
            if (error?.code !== "ENOENT") logger?.warn?.(`读取连接配置失败：${error.message}`);
        }
        return { ...current };
    }

    async function persist() {
        await fsp.mkdir(dataDir, { recursive: true });
        const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
        await fsp.writeFile(temp, JSON.stringify({ version: 1, ...current }, null, 2), "utf8");
        await fsp.rename(temp, file);
    }

    function get() {
        return { ...current };
    }

    async function set(patch = {}) {
        // 校验看的是「用户这次显式给了什么」，不是 normalizeConnection 归一化之后的结果：
        // 归一化会把不认识的模式一起抹成空串，抹完就分不出「没选」和「选错了」。
        const requested =
            patch.mode === undefined ? current.mode : String(patch.mode ?? "").trim().toLowerCase();
        // 空模式是既有语义：从没选过模式，推断交给 resolveCapabilities（#4 定稿）。
        // 只有非空且不认识的值才是非法——放宽空值不能顺带放过这些。
        if (requested && !CONNECTION_MODES.includes(requested)) {
            const error = new Error(`连接模式必须是 ${CONNECTION_MODES.join(" / ")} 之一`);
            error.status = 400;
            error.code = "invalid_connection_mode";
            throw error;
        }
        const next = normalizeConnection({ ...current, ...patch, mode: requested }, current);
        current = next;
        await persist();
        return { ...current };
    }

    return { file, load, get, set };
}

// 启动器事实：它是否持有该执行端的子进程。这是「所有权」的唯一可解释来源，
// 不能用「地址是不是回环」去猜——本机上一个用户自己开的实例同样监听 127.0.0.1。
export async function probeOwnership({ controlUrl = "", fetchImpl = fetch, timeoutMs = 1200 } = {}) {
    if (!controlUrl) {
        return { launcherReachable: false, ownedProcess: false, ownedUrl: "", adoptedUrl: "", pid: null, source: "no-launcher" };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetchImpl(`${controlUrl}/comfy-ownership`, { signal: controller.signal });
        if (!response.ok) {
            return { launcherReachable: false, ownedProcess: false, ownedUrl: "", adoptedUrl: "", pid: null, source: "launcher-error" };
        }
        const data = await response.json().catch(() => ({}));
        const ownedUrl = cleanUrl(data?.url || data?.ownedUrl || "");
        return {
            launcherReachable: true,
            ownedProcess: data?.ownedProcess === true,
            // 启动器持有的是哪一个执行端：所有权要能对上地址，不能只答「我持有某个子进程」。
            ownedUrl,
            adoptedUrl: cleanUrl(data?.adoptedUrl || ""),
            pid: Number(data?.pid) || null,
            source: "launcher",
        };
    } catch {
        return { launcherReachable: false, ownedProcess: false, ownedUrl: "", adoptedUrl: "", pid: null, source: "launcher-unreachable" };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 能力矩阵：按所有权判定，不按地址。
 *
 * - connection 层：任何模式都可用（探活、节点清单、提交、轮询、取回、上传、中断、预览）。
 * - resource 层：需要本机文件系统。spawn/adopt 且能解析到本机实例目录才可用。
 * - control 层：需要进程所有权。spawn 要求启动器确实持有该子进程；
 *   adopt 要求启动器在场（它按端口接管生命周期）；remote 不可用。
 *
 * 配置成 spawn 但启动器并不持有子进程时，降级为 adopt 并写明原因——
 * 这正是「回环实例不会被当成 spawn」的那条判据。
 */
export function resolveCapabilities({ connection = {}, ownership = {}, localRoot = "" } = {}) {
    const requestedMode = CONNECTION_MODES.includes(String(connection.mode || "").trim())
        ? String(connection.mode).trim()
        : "";
    const launcherReachable = ownership.launcherReachable === true;
    const targetUrl = cleanUrl(connection.url);
    const ownedUrl = cleanUrl(ownership.ownedUrl || ownership.url || "");
    // 「我们持有某个子进程」不等于「我们持有你正在连的这个」：
    // 只有启动器持有的地址与配置的目标一致时，才有 spawn 的所有权。
    const ownsTarget = ownership.ownedProcess === true && (!targetUrl || !ownedUrl || targetUrl === ownedUrl);
    const ownedProcess = ownership.ownedProcess === true && ownsTarget;
    const root = String(localRoot || "").trim();

    const notes = [];
    // 没选过模式时按所有权推断：有子进程就是 spawn；能读本机目录就是 adopt；否则 remote。
    // 不能默认成 remote，否则老用户（从来没配过）的资源层会被整块关掉。
    let mode = requestedMode || (ownedProcess ? "spawn" : root ? "adopt" : "remote");
    if (mode === "spawn" && !ownedProcess) {
        mode = "adopt";
        if (!launcherReachable) {
            notes.push("配置为「由工作台托管」，但启动器不可达、无法确认进程所有权，按接管处理");
        } else if (ownership.ownedProcess === true && ownedUrl && targetUrl && ownedUrl !== targetUrl) {
            notes.push(`配置为「由工作台托管」，但启动器持有的是 ${ownedUrl}，不是当前的 ${targetUrl}，按接管处理`);
        } else {
            notes.push("配置为「由工作台托管」，但启动器并未持有该执行端的子进程（实例已在运行或由用户自行启动），按接管处理");
        }
    }

    const connectionLayer = {
        available: true,
        reason: `执行端 ${connection.url || "（未填写地址）"}：探活、节点与模型清单、提交任务、轮询、取回结果、上传素材、中断、预览。`,
    };

    let resourceLayer;
    if (mode === "remote") {
        resourceLayer = {
            available: false,
            reason: "远端模式不拥有执行端的文件系统：无法扫描模型目录、安装权重或自定义节点、写入模型路径映射。",
        };
    } else if (!root) {
        resourceLayer = {
            available: false,
            reason: "没有可用的本机实例目录：无法定位模型与自定义节点目录，资源扫描与安装不可用。",
        };
    } else {
        resourceLayer = {
            available: true,
            reason: `本机实例目录 ${root}：可扫描模型与节点、安装权重与自定义节点、托管模型路径。`,
        };
    }

    let controlLayer;
    if (mode === "remote") {
        controlLayer = {
            available: false,
            reason: "远端模式不拥有执行端进程：无法重启执行端、修改实例目录或清理端口占用。",
        };
    } else if (mode === "spawn") {
        controlLayer = {
            available: true,
            reason: `执行端由工作台启动（PID ${ownership.pid ?? "?"}）：可重启、修改实例目录、清理端口占用。`,
        };
    } else if (launcherReachable) {
        controlLayer = {
            available: true,
            reason: "执行端由启动器接管生命周期：可按端口重启、修改实例目录、清理端口占用。",
        };
    } else {
        controlLayer = {
            available: false,
            reason: "启动器不可达：无法重启执行端、修改实例目录或清理端口占用。请从工作台启动器启动产品。",
        };
    }

    return {
        mode,
        requestedMode: requestedMode || mode,
        degraded: mode !== (requestedMode || mode),
        notes,
        ownership: {
            ownedProcess,
            ownsTarget,
            ownedUrl,
            launcherReachable,
            pid: ownedProcess ? ownership.pid ?? null : null,
            source: ownership.source || "unknown",
        },
        localRoot: root,
        layers: { connection: connectionLayer, resource: resourceLayer, control: controlLayer },
    };
}

export function layerDenial(capabilities, layer) {
    const entry = capabilities?.layers?.[layer];
    if (entry?.available) return null;
    const label = layer === "resource" ? "资源层" : layer === "control" ? "控制层" : "连接层";
    return {
        message: `${label}在当前连接模式下不可用：${entry?.reason || "原因未知"}`,
        status: 409,
        code: `layer_unavailable_${layer}`,
        details: {
            layer,
            mode: capabilities?.mode || "",
            requestedMode: capabilities?.requestedMode || "",
            reason: entry?.reason || "",
            notes: capabilities?.notes || [],
        },
    };
}

// 哪些请求必须依赖哪一层：写操作按「它在动谁的东西」分类。
// 资源层 = 动本机文件；控制层 = 动本机进程。读接口一律放行，
// 这样远端模式下的画布仍能列出模型、提交任务，只是看不到本机资源状态。
const RESOURCE_WRITES = [
    /^\/api\/resources\/.+/,
    /^\/api\/setup\/model-alias$/,
    /^\/api\/setup\/directories(\/scan)?$/,
];
const CONTROL_WRITES = [
    /^\/api\/system\/restart-comfy$/,
    /^\/api\/system\/takeover-comfy$/,
    /^\/api\/setup\/pick-directory$/,
];

export function requiredLayerFor(method, pathname) {
    if (["GET", "HEAD", "OPTIONS"].includes(String(method || "").toUpperCase())) return "";
    if (CONTROL_WRITES.some((pattern) => pattern.test(pathname))) return "control";
    if (RESOURCE_WRITES.some((pattern) => pattern.test(pathname))) return "resource";
    return "";
}

/**
 * 写操作该不该拒：只看连接模式是不是 remote。
 *
 * 这里刻意不看「资源层 available」——资源层不可用还有第二个原因（本机实例目录解析不到），
 * 那是个可以靠配置修好的问题，不该把安装入口整个关掉；而 remote 是所有权边界，
 * 装到别人机器上这件事本机根本做不到，必须整块拒绝。
 */
export function remoteWriteRefusal(capabilities, layer) {
    if (capabilities?.mode !== "remote") return null;
    const denial = layerDenial(capabilities, layer);
    if (!denial) return null;
    return {
        ...denial,
        message: `远端模式下${layer === "resource" ? "资源安装" : "执行端控制"}不可用：${capabilities.layers?.[layer]?.reason || ""}`,
        status: layer === "control" ? 403 : 409,
    };
}
