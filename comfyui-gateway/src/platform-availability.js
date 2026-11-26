// 平台可用性：注册表声明「我要什么」，执行端自报「我是什么」，两边对账（ADR 0002）。
//
// 声明只是需求，不表达「你能不能跑」；事实只来自 /system_stats，不做任何硬件推断。
// 任一方向缺数据就返回「没有结论」，绝不把未知写成缺口 —— 误报平台缺口比漏报更糟。

export const BACKENDS = ["cuda", "mps", "cpu", "any"];

const BACKEND_LABEL = { cuda: "CUDA", mps: "MPS", cpu: "CPU", any: "任意" };

// 只能有一份「后端类型」词表：写错的声明（nvidia / gpu …）一律当作 any，
// 而不是当作「没有声明」或「某种未知后端」。
export function normalizeBackend(value) {
    const text = String(value ?? "").trim().toLowerCase();
    return BACKENDS.includes(text) ? text : "any";
}

const GB = 1024 ** 3;

function deviceType(device) {
    return String(device?.type ?? "").trim().toLowerCase();
}

function numberOrNull(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

// 执行端自报事实的规范化形状。ComfyUI 保证 devices[0] 是主设备。
export function describeRuntime(systemStats) {
    const devices = Array.isArray(systemStats?.devices) ? systemStats.devices.filter((item) => item && typeof item === "object") : [];
    const backends = [];
    for (const device of devices) {
        const type = deviceType(device);
        if (type && !backends.includes(type)) backends.push(type);
    }
    const primaryBackend = devices.length ? deviceType(devices[0]) : "";
    // 显存/统一内存都按 vram_total（字节）报；0 或缺失表示执行端没量出这个数。
    const memoryBytes = numberOrNull(devices[0]?.vram_total);
    const memoryGb = memoryBytes && memoryBytes > 0 ? memoryBytes / GB : null;
    const os = String(systemStats?.system?.os ?? "").trim();
    return {
        known: devices.length > 0 || Boolean(os),
        os,
        backends,
        primaryBackend,
        memoryGb,
        memoryKnown: memoryGb !== null,
    };
}

function backendAvailable(runtime, backend) {
    if (backend === "any") return true;
    // cpu 是任何执行端都有的兜底通道：执行端即使只报了 GPU，也不把 CPU 声明判成缺口。
    if (backend === "cpu") return true;
    return runtime.backends.includes(backend);
}

function osSuffix(runtime) {
    return runtime.os ? `（${runtime.os}）` : "";
}

function backendGapMessage(required, runtime) {
    const actual = runtime.primaryBackend ? BACKEND_LABEL[runtime.primaryBackend] || runtime.primaryBackend : "未知设备";
    const actualList = runtime.backends.length ? runtime.backends.join(" / ") : "无";
    return `该工作流需要 ${BACKEND_LABEL[required]} 执行端，当前执行端是 ${actual}${osSuffix(runtime)}（设备：${actualList}）。这台机器装了也跑不了：可以换用对应的权重变体，或换一台 ${BACKEND_LABEL[required]} 执行端。`;
}

function memoryGapMessage(required, runtime) {
    const actual = runtime.primaryBackend ? BACKEND_LABEL[runtime.primaryBackend] || runtime.primaryBackend : "执行端";
    return `该工作流需要至少 ${required} GB 显存/统一内存，当前 ${actual} 执行端可用的只有 ${runtime.memoryGb.toFixed(1)} GB。装资源不会变多：请换用更小的权重变体，或换一台内存足够的执行端。`;
}

/**
 * 对账一条注册表声明与一份执行端事实。
 *
 * 返回 `type: "platform-gap"` 的 problem 列表（空数组 = 没有平台缺口）。
 * `code` 区分两个子因：`backend`（后端类型不对）与 `memory`（内存不够）。
 */
export function platformProblems(entry, systemStats) {
    const runtime = describeRuntime(systemStats);
    // 没有事实就不下结论：执行端还没连上、老版本没有该接口，都走「未知」。
    if (!runtime.known || !runtime.backends.length) return [];
    const required = normalizeBackend(entry?.requiresBackend);
    const problems = [];
    if (!backendAvailable(runtime, required)) {
        problems.push({
            type: "platform-gap",
            code: "backend",
            message: backendGapMessage(required, runtime),
            requiresBackend: required,
            actualBackend: runtime.primaryBackend || null,
            actualBackends: runtime.backends,
            os: runtime.os || null,
        });
    }
    const minMemoryGb = Number(entry?.minMemoryGb);
    // 声明了后端却对不上时，内存这一条已无意义，避免同一工作流报两条同源缺口。
    if (!problems.length && Number.isFinite(minMemoryGb) && minMemoryGb > 0 && runtime.memoryKnown && runtime.memoryGb < minMemoryGb) {
        problems.push({
            type: "platform-gap",
            code: "memory",
            message: memoryGapMessage(minMemoryGb, runtime),
            minMemoryGb,
            actualMemoryGb: Number(runtime.memoryGb.toFixed(2)),
        });
    }
    return problems;
}

const NEUTRAL_TYPES = new Set(["checking", "offline", "unknown"]);

/**
 * 四态：available / resource-gap / platform-gap / restart-needed。
 *
 * 另外保留 `unknown`（扫描中、离线、不在快照里）—— 它不是第五种「缺口」，
 * 而是「还没有结论」，既不能算可用，也不能引导用户去装东西。
 *
 * 还有 `internal`：内部工具（3D 场景链的接缝修复这类）用户没有直接入口，
 * 靠公开工作流间接触达，也不会有可安装项。它的不完整不是「用户该去装」，
 * 报成资源缺口就是一条走到头的死路 —— 所以它自成一态，且没有下一步动作。
 * 判定只看注册表的内部声明，不看 problems：内部工具即便自身齐全也不是用户可选项。
 */
export function availabilityKind(status, problems = []) {
    const list = (Array.isArray(problems) ? problems : []).filter((problem) => problem && typeof problem === "object");
    const types = new Set(list.map((problem) => String(problem.type || "")));
    // 内部身份优先于一切：检查中/离线也还是内部工具，不该掉回「可能有缺口」的解读。
    if (status?.internal === true) return "internal";
    if (status?.checking === true || status?.stale === true) return "unknown";
    if (list.length && [...types].every((type) => NEUTRAL_TYPES.has(type))) return "unknown";
    if (status?.available === true) return "available";
    // 后端根本不对时，缺不缺权重都不重要：平台缺口优先于资源缺口。
    if (types.has("platform-gap")) return "platform-gap";
    if (list.length && [...types].every((type) => type === "restart")) return "restart-needed";
    if (!list.length) return "unknown";
    return "resource-gap";
}

// 每类缺口给一条不同的下一步。平台缺口永远不是「去资源中心装」；
// 内部工具连下一步都没有 —— 用户对它无能为力，界面也不该摆一个按钮。
export function availabilityAction(kind) {
    if (kind === "resource-gap") return "install-resources";
    if (kind === "platform-gap") return "switch-backend";
    if (kind === "restart-needed") return "restart-comfy";
    return null;
}
