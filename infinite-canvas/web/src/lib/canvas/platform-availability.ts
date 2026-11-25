// 可用性四态到界面文案/动作的映射（ADR 0002）。
//
// 网关已经是判定的唯一来源：它把 problems 归并成 kind + action，前端只负责
// 把 kind 翻成一句人话与一个按钮。纯函数，不碰 DOM，便于单测。

export type AvailabilityKind = "available" | "resource-gap" | "platform-gap" | "restart-needed" | "unknown";

export type AvailabilityAction = "install-resources" | "switch-backend" | "restart-comfy";

export type AvailabilityLike = {
    available?: boolean;
    kind?: string | null;
    action?: string | null;
    checking?: boolean;
    stale?: boolean;
    requiresBackend?: string | null;
    problems?: Array<{ type?: string; message?: string }>;
};

const KIND_LABEL: Record<AvailabilityKind, string> = {
    available: "可用",
    "resource-gap": "缺资源",
    "platform-gap": "这台机器跑不了",
    "restart-needed": "待重启",
    unknown: "检查中",
};

const KIND_LABEL_EN: Record<AvailabilityKind, string> = {
    available: "Ready",
    "resource-gap": "Missing resources",
    "platform-gap": "Not supported on this machine",
    "restart-needed": "Restart needed",
    unknown: "Checking",
};

const KIND_TONE: Record<AvailabilityKind, "green" | "orange" | "red" | "gold"> = {
    available: "green",
    "resource-gap": "orange",
    "platform-gap": "red",
    "restart-needed": "gold",
    unknown: "gold",
};

const ACTION_LABEL: Record<AvailabilityAction, string> = {
    "install-resources": "去资源中心安装",
    "switch-backend": "换权重变体 / 换执行端",
    "restart-comfy": "重启 ComfyUI",
};

const ACTION_LABEL_EN: Record<AvailabilityAction, string> = {
    "install-resources": "Install in the resource center",
    "switch-backend": "Switch weight variant or executor",
    "restart-comfy": "Restart ComfyUI",
};

const BACKEND_LABEL: Record<string, string> = { cuda: "CUDA", mps: "MPS", cpu: "CPU", any: "任意" };

export function normalizeKind(value: unknown): AvailabilityKind {
    const text = String(value ?? "").trim();
    if (text === "available" || text === "resource-gap" || text === "platform-gap" || text === "restart-needed") return text;
    return "unknown";
}

/**
 * 老网关只回 available/problems、不带 kind 时，按同一套规则就地降级推导；
 * 绝不把「未知」说成缺口，也绝不把平台问题说成装点东西就能修。
 */
export function resolveAvailabilityKind(status: AvailabilityLike | null | undefined): AvailabilityKind {
    if (!status) return "unknown";
    if (status.checking === true || status.stale === true) return "unknown";
    if (status.kind) return normalizeKind(status.kind);
    const problems = Array.isArray(status.problems) ? status.problems : [];
    const types = new Set(problems.map((problem) => String(problem?.type || "")));
    if (types.has("platform-gap")) return "platform-gap";
    if (status.available === true) return "available";
    if (!types.size) return status.available === false ? "unknown" : "available";
    if ([...types].every((type) => type === "checking" || type === "offline" || type === "unknown")) return "unknown";
    if ([...types].every((type) => type === "restart")) return "restart-needed";
    return "resource-gap";
}

/** 平台缺口永远不是「去安装」；老网关没给 action 时也据此推导。 */
export function resolveAvailabilityAction(kind: AvailabilityKind, status?: AvailabilityLike | null): AvailabilityAction | null {
    const declared = String(status?.action ?? "").trim();
    if (declared === "install-resources" || declared === "switch-backend" || declared === "restart-comfy") return declared;
    if (kind === "resource-gap") return "install-resources";
    if (kind === "platform-gap") return "switch-backend";
    if (kind === "restart-needed") return "restart-comfy";
    return null;
}

export type AvailabilityBadge = {
    kind: AvailabilityKind;
    label: string;
    tone: "green" | "orange" | "red" | "gold";
    action: AvailabilityAction | null;
    actionLabel: string | null;
    // 平台缺口才需要让用户知道「它要什么执行端」。
    requirement: string | null;
    detail: string;
};

export function availabilityBadge(status: AvailabilityLike | null | undefined, locale: string = "zh"): AvailabilityBadge {
    const kind = resolveAvailabilityKind(status);
    const action = resolveAvailabilityAction(kind, status);
    const english = String(locale).toLowerCase().startsWith("en");
    const label = english ? KIND_LABEL_EN[kind] : KIND_LABEL[kind];
    const actionLabel = action ? (english ? ACTION_LABEL_EN[action] : ACTION_LABEL[action]) : null;
    const required = String(status?.requiresBackend ?? "").trim().toLowerCase();
    const requirement = kind === "platform-gap" && required && required !== "any" ? (BACKEND_LABEL[required] || required.toUpperCase()) : null;
    const problems = Array.isArray(status?.problems) ? status.problems : [];
    const detail =
        problems
            .map((problem) => String(problem?.message || "").trim())
            .filter(Boolean)
            .slice(0, 2)
            .join("；") || label;
    return { kind, label, tone: KIND_TONE[kind], action, actionLabel, requirement, detail };
}
