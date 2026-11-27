// 「一次装齐」的界面口径。
//
// 网关已经给出了判定：要下多少、盘上剩多少、差多少、哪些是硬依赖、
// 哪些是可选项、哪些在这台机器上跑不了。这个文件**只做映射**：
// 把那些数字与分组变成界面上该说什么、该给哪个按钮。
// 判定逻辑不在这里重算——重算一份就是两份可能互相矛盾的真相。
//
// 与 comfy-connection.ts 的分工一致：不 import react/i18n，只导出纯函数与文案键。

export type DiskState = {
    checked?: boolean;
    ok?: boolean;
    requiredBytes?: number;
    reserveBytes?: number;
    freeBytes?: number | null;
    shortfallBytes?: number;
    message?: string;
};

export type DiskSummary = {
    /** 有没有真的量过盘。没量过不代表够，也不代表不够。 */
    checked: boolean;
    /** 够不够装。未测量时恒为 false —— 我们不会因为「不知道」去拦人。 */
    blocked: boolean;
    tone: "muted" | "warn" | "danger";
    /** 真的量过、而且够。未测量时是 false，因为「不知道」不是「够」。 */
    ok: boolean;
    text: string;
    requiredBytes: number;
    freeBytes: number | null;
    shortfallBytes: number;
};

export type PlanGroupEntry = {
    id: string;
    label?: string;
    size?: number;
    selected?: boolean;
};

export type PlanLike = {
    requiredIds?: string[];
    optionalIds?: string[];
    groups?: { required?: PlanGroupEntry[]; optional?: PlanGroupEntry[] };
    totalBytes?: number;
    platformGaps?: Array<{ id: string; label?: string; reason?: string }>;
} | null;

export type SelectionSummary = {
    requiredIds: string[];
    optionalIds: string[];
    /** 这一次实际要传给网关的 id 列表（硬依赖 + 已勾选）。 */
    ids: string[];
    requiredCount: number;
    optionalCount: number;
    selectedCount: number;
    selectedBytes: number;
    platformGapCount: number;
    /** 没有任何东西要下（已齐全，或全部被平台缺口挡掉）。 */
    empty: boolean;
};

const UNITS: Array<{ limit: number; suffix: string; decimals: number }> = [
    { limit: 1024 ** 3, suffix: "GB", decimals: 1 },
    { limit: 1024 ** 2, suffix: "MB", decimals: 0 },
    { limit: 1024, suffix: "KB", decimals: 0 },
];

/** 体积文案。与网关的 formatByteSize 同口径：GB 一位小数，更小的单位取整。 */
export function formatShortfall(bytes: number): string {
    const value = Math.max(0, Number(bytes) || 0);
    for (const unit of UNITS) {
        if (value >= unit.limit) return `${(value / unit.limit).toFixed(unit.decimals)} ${unit.suffix}`;
    }
    return `${Math.round(value)} B`;
}

/**
 * 磁盘余量 → 一行提示。
 *
 * 三个数缺一不可：「空间不足」不能让人决定是删缓存还是换盘，
 * 而「还差 11.8 GB」可以。
 */
export function summarizeDisk(disk?: DiskState | null): DiskSummary {
    if (!disk) {
        // 老网关没有这个字段：不拦、也不假装测过。
        return { checked: false, blocked: false, ok: false, tone: "muted", text: "", requiredBytes: 0, freeBytes: null, shortfallBytes: 0 };
    }
    const requiredBytes = Math.max(0, Number(disk.requiredBytes) || 0);
    const freeBytes = disk.freeBytes === null || disk.freeBytes === undefined ? null : Math.max(0, Number(disk.freeBytes) || 0);
    const shortfallBytes = Math.max(0, Number(disk.shortfallBytes) || 0);
    if (disk.checked === false) {
        return {
            checked: false,
            blocked: false,
            ok: false,
            tone: "warn",
            text: String(disk.message || "没有量到目标磁盘的剩余空间，本次未做余量预检。"),
            requiredBytes,
            freeBytes,
            shortfallBytes: 0,
        };
    }
    if (shortfallBytes > 0 || disk.ok === false) {
        const text =
            requiredBytes && freeBytes !== null
                ? `这次要下 ${formatShortfall(requiredBytes)}，目标盘只剩 ${formatShortfall(freeBytes)}，还差 ${formatShortfall(shortfallBytes)}。`
                : String(disk.message || "磁盘空间不足。");
        return { checked: true, blocked: true, ok: false, tone: "danger", text, requiredBytes, freeBytes, shortfallBytes };
    }
    return { checked: true, blocked: false, ok: true, tone: "muted", text: "", requiredBytes, freeBytes, shortfallBytes: 0 };
}

/**
 * 分组 + 勾选 → 这次要传什么、会下多少。
 *
 * 硬依赖不可取消：工作流要它才能跑，允许不装等于允许用户装出一个
 * 跑不起来的组合，然后怪产品。
 */
export function selectionFromGroups(plan: PlanLike, options: { toggleOptional?: string[] } = {}): {
    requiredIds: string[];
    optionalIds: string[];
    ids: string[];
} {
    const requiredIds = [...(plan?.requiredIds || [])];
    const optionalAvailable = new Set(plan?.optionalIds || []);
    const requiredSet = new Set(requiredIds);
    const optionalIds = [...new Set(options.toggleOptional || [])].filter((id) => optionalAvailable.has(id) && !requiredSet.has(id));
    return { requiredIds, optionalIds, ids: [...requiredIds, ...optionalIds] };
}

export function summarizeSelection(plan: PlanLike, options: { toggleOptional?: string[] } = {}): SelectionSummary {
    const picked = selectionFromGroups(plan, options);
    const groupEntries = [...(plan?.groups?.required || []), ...(plan?.groups?.optional || [])];
    const sizeById = new Map(groupEntries.map((entry) => [entry.id, Math.max(0, Number(entry.size) || 0)]));
    const selectedBytes = picked.ids.reduce((sum, id) => sum + (sizeById.get(id) || 0), 0);
    return {
        ...picked,
        requiredCount: picked.requiredIds.length,
        // 「能勾几个」以界面上真的渲染出来的可选行为准；没有分组信息的老网关
        // 退回 optionalIds 的长度。
        optionalCount: plan?.groups?.optional ? plan.groups.optional.length : [...(plan?.optionalIds || [])].length,
        selectedCount: picked.ids.length,
        selectedBytes,
        platformGapCount: (plan?.platformGaps || []).length,
        empty: picked.ids.length === 0,
    };
}

/**
 * 设置页的「允许国外源」开关。
 *
 * 语义：关 = 只走国内源（默认）；开 = 国外源作为**兜底**追加到候选末尾，
 * 不是替换国内源。这条与网关的 selectDownloadSources 是同一条语义，
 * 界面上的说明必须与之相符，否则用户会以为打开它就「改走国外」。
 */
export const OVERSEAS_SOURCE_HINT_KEY = "config.comfyConnection.allowOverseasHint";

export function describeOverseasSwitch(allowOverseas: boolean): { checked: boolean; hintKey: string; onlyDomestic: boolean } {
    return {
        checked: allowOverseas === true,
        hintKey: OVERSEAS_SOURCE_HINT_KEY,
        onlyDomestic: allowOverseas !== true,
    };
}
