// 可用性四态到界面文案/动作的映射（ADR 0002）。
//
// 网关已经是判定的唯一来源：它把 problems 归并成 kind + action，前端只负责
// 把 kind 翻成一句人话与一个按钮。纯函数，不碰 DOM，便于单测。

export type AvailabilityKind = "available" | "resource-gap" | "platform-gap" | "restart-needed" | "internal" | "unknown";

export type AvailabilityAction = "install-resources" | "switch-backend" | "restart-comfy";

export type AvailabilityLike = {
    available?: boolean;
    kind?: string | null;
    action?: string | null;
    // 内部工具：用户没有直接入口，缺的东西也没有可安装项。
    internal?: boolean;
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
    internal: "内部工具",
    unknown: "检查中",
};

const KIND_LABEL_EN: Record<AvailabilityKind, string> = {
    available: "Ready",
    "resource-gap": "Missing resources",
    "platform-gap": "Not supported on this machine",
    "restart-needed": "Restart needed",
    internal: "Internal tool",
    unknown: "Checking",
};

const KIND_TONE: Record<AvailabilityKind, "green" | "orange" | "red" | "gold"> = {
    available: "green",
    "resource-gap": "orange",
    "platform-gap": "red",
    "restart-needed": "gold",
    internal: "gold",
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
    if (text === "available" || text === "resource-gap" || text === "platform-gap" || text === "restart-needed" || text === "internal") return text;
    return "unknown";
}

/**
 * 老网关只回 available/problems、不带 kind 时，按同一套规则就地降级推导；
 * 绝不把「未知」说成缺口，也绝不把平台问题说成装点东西就能修。
 */
export function resolveAvailabilityKind(status: AvailabilityLike | null | undefined): AvailabilityKind {
    if (!status) return "unknown";
    // 内部身份优先于一切：内部工具即便齐全或正在检查，也不该被读成「用户可选项或缺口」。
    if (status.internal === true || String(status.kind ?? "").trim() === "internal") return "internal";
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

/**
 * 资源中心「工作流行」的状态分类。
 *
 * 顺序即语义，不能随意调：内部工具优先于「缺失 N」—— 否则一个内部工具
 * （没有用户入口、也没有可安装项）会被渲染成橙色的「缺 3 项，去装」，
 * 用户点进去什么也装不到。平台缺口同理优先于缺失数：后端不对时装完也跑不了。
 */
export type WorkflowRowState = "internal" | "platform-gap" | "missing" | "available" | "restart-needed" | "resource-gap" | "mismatch";

export function workflowRowState(row: { available?: boolean; kind?: string | null; internal?: boolean; missing?: number | null; problems?: unknown[] } | null | undefined): WorkflowRowState {
    if (!row) return "mismatch";
    if (row.internal === true || String(row.kind ?? "").trim() === "internal") return "internal";
    if (String(row.kind ?? "").trim() === "platform-gap") return "platform-gap";
    if (Number(row.missing) > 0) return "missing";
    const kind = resolveAvailabilityKind({ available: row.available, kind: row.kind, problems: Array.isArray(row.problems) ? (row.problems as AvailabilityLike["problems"]) : [] });
    if (kind === "internal") return "internal";
    if (kind === "platform-gap") return "platform-gap";
    if (kind === "available") return "available";
    if (kind === "restart-needed") return "restart-needed";
    if (kind === "resource-gap") return "resource-gap";
    return "mismatch";
}

/** 工作流行能不能给一个「装这些东西」的按钮：内部工具与平台缺口都不能。 */
export function workflowRowInstallable(row: { kind?: string | null; internal?: boolean; installIds?: string[] } | null | undefined): boolean {
    if (!row) return false;
    if (row.internal === true || String(row.kind ?? "").trim() === "internal") return false;
    if (String(row.kind ?? "").trim() === "platform-gap") return false;
    return Array.isArray(row.installIds) && row.installIds.length > 0;
}
