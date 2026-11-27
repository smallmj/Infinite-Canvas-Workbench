import { LOCAL_GATEWAY_BASE_URL } from "@/constant/app-mode";
import { gatewayFetch } from "@/services/api/gateway-status";

const gatewayRoot = LOCAL_GATEWAY_BASE_URL.replace(/\/v1\/?$/, "");

export type ResourceSource = {
    url: string;
    label?: string;
};

export type ResourceItem = {
    id: string;
    type: string;
    label: string;
    target: string;
    size: number;
    sha256?: string;
    license?: string;
    note?: string;
    sources: ResourceSource[];
    requires: string[];
    builder?: Record<string, unknown> | null;
    downloadable?: boolean;
    status: "present" | "missing" | "blocked";
    present: boolean;
    registered: boolean;
    exists: boolean;
    matchedFile?: string;
    matchedBy?: string;
    similarScore?: number;
    sizeMismatch?: string;
    actualSize: number;
    installed?: { version?: string; installedAt?: string } | null;
    missingRequires: string[];
    overridden?: boolean;
    overriddenBy?: string;
    wheelVersions?: string[];
    pythonRuntime?: string;
    pythonVersion?: string;
    pipName?: string;
    pipVersion?: string;
    pipRuntime?: { python: string; torch: string; cuda: string } | null;
    pipWheel?: { url: string; size?: number; sha256?: string } | null;
    pipWheelMissing?: boolean;
    pipMinVersion?: string;
    pipOutdated?: boolean;
    pipBroken?: boolean;
    pipChecking?: boolean;
    pipTimedOut?: boolean;
    pipReason?: string;
    restartAfterInstall?: boolean;
};

export type PackMainModelOption = {
    file: string;
    label: string;
    installed: boolean;
    source: "pack" | "local";
    matches?: boolean;
    resourceId?: string;
};

export type PackMainModel = {
    workflowIds: string[];
    files: string[];
    defaultFile: string;
    defaultLabel: string;
    selected: string;
    selectedLabel: string;
    selectedInstalled: boolean;
    available: boolean;
    options: PackMainModelOption[];
};

export type ResourceVariant = {
    id: string;
    label: string;
    tier: string;
    workflows: string[];
    requiredIds: string[];
    eligible: boolean;
    recommended: boolean;
    preferred: boolean;
    offload: boolean;
    resident: boolean;
};

export type WorkflowDependency = {
    id: string;
    label: string;
    available: boolean;
    // 四态与下一步动作由网关判定：resource-gap 装得上，platform-gap 换后端。
    kind?: string | null;
    action?: string | null;
    // 内部工具：用户没有直接入口，缺的东西也没有可安装项，installIds 必为空。
    internal?: boolean;
    requiresBackend?: string | null;
    enabled?: boolean;
    modelVisible?: boolean;
    variantLabels?: Record<string, string>;
    recommended?: boolean;
    problems: Array<{ type?: string; message?: string; classType?: string; input?: string; value?: string; candidates?: string[] }>;
    resources: ResourceItem[];
    missing: number;
    missingSize: number;
    installIds: string[];
};

export type ResourcePack = {
    id: string;
    label: string;
    description: string;
    family?: string;
    tier?: string;
    optional?: boolean;
    standalone?: boolean;
    optionalLabel?: string;
    eligible?: boolean;
    recommended?: boolean;
    recommendedVariant?: string;
    variants?: ResourceVariant[];
    offload?: boolean;
    resident?: boolean;
    planned: boolean;
    workflows: string[];
    resourceIds: string[];
    requiredIds: string[];
    optionalIds: string[];
    resources: ResourceItem[];
    requiredItems: ResourceItem[];
    optionalItems: ResourceItem[];
    mainModel?: PackMainModel | null;
    workflowDependencies?: WorkflowDependency[];
    total: number;
    present: number;
    missing: number;
    missingSize: number;
    optionalTotal: number;
    optionalPresent: number;
    optionalMissing: number;
    optionalSize: number;
};

export type PromptEngineCapability = {
    id: string;
    label: string;
    available: boolean;
    missingResources: Array<{ id: string; label: string }>;
    missingNodes: string[];
    reasons: string[];
};

export type PromptCapabilities = {
    packId: string;
    comfyReachable: boolean;
    engines: Record<string, PromptEngineCapability>;
};

export type ResourceStatus = {
    ok: boolean;
    loadedAt?: string;
    indexSource?: string;
    indexError?: string;
    indexWarning?: string;
    indexVersion?: string;
    channel?: string;
    comfyRoot?: string;
    comfyPython?: string;
    comfyReachable?: boolean;
    promptCapabilities?: PromptCapabilities;
    modelRoots?: Record<string, string[]>;
    hardware?: { gpuName?: string; vramTotalMb?: number; ramTotalBytes?: number; ramFreeBytes?: number; detectedAt?: string; source?: string } | null;
    recommendationAvailable?: boolean;
    packs: ResourcePack[];
    resources: ResourceItem[];
    summary: {
        packs: number;
        resources: number;
        present: number;
        missing: number;
        missingSize: number;
        recommendedPacks?: number;
        recommendedResources?: number;
        recommendedPresent?: number;
        recommendedMissing?: number;
        recommendedMissingSize?: number;
    };
    lock?: { installed?: Record<string, unknown>; updatedAt?: string };
};

export type ResourceJobItem = {
    id: string;
    label: string;
    type: string;
    status: string;
    bytes: number;
    size: number;
    source?: string | null;
    error?: string;
    hint?: string;
    skipped?: boolean;
    importChecked?: boolean;
    message?: string;
    platformGap?: { kind?: string; reason?: string };
};

export type ResourcePlatformGap = {
    id: string;
    label: string;
    kind?: string;
    reason: string;
    hint?: string;
    /** 跑起来之后才发现装不上、已经回滚的那批。 */
    rolledBack?: boolean;
};

export type ResourceJob = {
    id: string;
    status: string;
    message: string;
    createdAt: string;
    updatedAt: string;
    items: ResourceJobItem[];
    completed: number;
    total: number;
    progress: number;
    error?: string;
    /** 任务级平台缺口：开任务时被挡掉 + 跑到一半回滚的两批合一。 */
    platformGaps?: ResourcePlatformGap[];
    restartRequired?: boolean;
};

async function readJson(response: Response) {
    return (await response.json().catch(() => ({}))) as Record<string, any>;
}

function errorMessage(data: Record<string, any>, fallback: string) {
    return String(data?.error?.message || data?.message || fallback);
}

export async function fetchResourceStatus(): Promise<ResourceStatus> {
    const response = await gatewayFetch(`${gatewayRoot}/api/resources/status`, { headers: { Accept: "application/json" } });
    const data = await readJson(response);
    if (!response.ok || data.ok === false) throw new Error(errorMessage(data, `读取资源状态失败（HTTP ${response.status}）`));
    return data as ResourceStatus;
}

export async function refreshResourceStatus(): Promise<ResourceStatus> {
    const response = await gatewayFetch(`${gatewayRoot}/api/resources/refresh`, { method: "POST", headers: { Accept: "application/json" } });
    const data = await readJson(response);
    if (!response.ok || data.ok === false) throw new Error(errorMessage(data, `刷新资源失败（HTTP ${response.status}）`));
    return data as ResourceStatus;
}

export async function setPackMainModel(packId: string, file: string): Promise<ResourceStatus> {
    const response = await gatewayFetch(`${gatewayRoot}/api/resources/packs/${encodeURIComponent(packId)}/main-model`, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ file }),
    });
    const data = await readJson(response);
    if (!response.ok || data.ok === false) throw new Error(errorMessage(data, `切换主模型失败（HTTP ${response.status}）`));
    return data.status as ResourceStatus;
}

// #8：一次选择的三种入口。工作流是用户的心智单位（「这个工作流要装什么」），
// 包是安装单位；两者都由网关展开，界面只负责把选择传下去。
export type ResourceSelection = {
    ids?: string[];
    packs?: string[];
    workflows?: string[];
    /** 用户勾选的可选资源；硬依赖永远由 requiredIds 决定，不在这里。 */
    optionalIds?: string[];
};

export type ResourceDiskState = {
    checked: boolean;
    ok: boolean;
    requiredBytes: number;
    reserveBytes?: number;
    freeBytes: number | null;
    shortfallBytes: number;
    factor?: number;
    dirs?: string[];
    message: string;
};

export type ResourcePlanEntry = {
    id: string;
    label: string;
    type: string;
    /** 对「这次选择」而言是硬依赖还是可选。 */
    group: "required" | "optional";
    /** 默认是否勾选：硬依赖恒 true，可选恒 false。 */
    selected: boolean;
    target: string;
    targetError?: string;
    size: number;
    sha256?: string;
    shaVerified?: boolean;
    sourceCount?: number;
    blockedReason?: string;
    sources?: Array<{ url: string; label: string; kind: string; host: string; size: number; sha256: string }>;
};

export type ResourcePlan = {
    ok: boolean;
    root: string;
    entries: ResourcePlanEntry[];
    platformGaps: Array<{ id: string; label: string; reason: string }>;
    totalBytes: number;
    totalLabel: string;
    disk: ResourceDiskState;
    requiredIds: string[];
    optionalIds: string[];
    groups: { required: ResourcePlanEntry[]; optional: ResourcePlanEntry[] };
    workflows: string[];
    shaVerified: number;
    shaMissing: number;
    allowOverseas: boolean;
    mode: string;
};

export async function fetchResourcePlan(input: ResourceSelection): Promise<ResourcePlan> {
    const response = await gatewayFetch(`${gatewayRoot}/api/resources/plan`, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(input),
    });
    const data = await readJson(response);
    if (!response.ok || data.ok === false) throw new Error(errorMessage(data, `计算安装清单失败（HTTP ${response.status}）`));
    return data.plan as ResourcePlan;
}

export async function installResources(input: ResourceSelection): Promise<ResourceJob> {
    const response = await gatewayFetch(`${gatewayRoot}/api/resources/install`, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(input),
    });
    const data = await readJson(response);
    if (!response.ok || data.ok === false) throw new Error(errorMessage(data, `启动安装失败（HTTP ${response.status}）`));
    return data.job as ResourceJob;
}

export async function fetchResourceJob(id: string): Promise<ResourceJob> {
    const response = await gatewayFetch(`${gatewayRoot}/api/resources/jobs/${encodeURIComponent(id)}`, { headers: { Accept: "application/json" } });
    const data = await readJson(response);
    if (!response.ok || data.ok === false) throw new Error(errorMessage(data, `读取安装进度失败（HTTP ${response.status}）`));
    return data.job as ResourceJob;
}

export async function pickResourceReplacement(resourceId: string): Promise<string> {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 300000);
    try {
        const response = await gatewayFetch(`${gatewayRoot}/api/resources/pick-replacement`, {
            method: "POST",
            headers: { Accept: "application/json", "Content-Type": "application/json" },
            body: JSON.stringify({ resourceId }),
            signal: controller.signal,
        });
        const data = await readJson(response);
        if (!response.ok || data.ok === false) throw new Error(errorMessage(data, `打开文件选择窗口失败（HTTP ${response.status}）`));
        return String(data.file || "");
    } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") throw new Error("文件选择窗口等待超时，请重试");
        throw error;
    } finally {
        window.clearTimeout(timer);
    }
}

export async function setResourceReplacement(resourceId: string, file: string): Promise<ResourceStatus> {
    const response = await gatewayFetch(`${gatewayRoot}/api/resources/replacement`, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ resourceId, file }),
    });
    const data = await readJson(response);
    if (!response.ok || data.ok === false) throw new Error(errorMessage(data, `保存模型替换失败（HTTP ${response.status}）`));
    return data.status as ResourceStatus;
}

export async function setWorkflowVisibility(id: string, enabled: boolean): Promise<void> {
    const response = await gatewayFetch(`${gatewayRoot}/api/workflows/${encodeURIComponent(id)}/visibility`, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
    });
    const data = await readJson(response);
    if (!response.ok || data.ok === false) throw new Error(errorMessage(data, `切换工作流状态失败（HTTP ${response.status}）`));
}

export async function cancelResourceJob(id: string): Promise<ResourceJob> {
    const response = await gatewayFetch(`${gatewayRoot}/api/resources/jobs/${encodeURIComponent(id)}/cancel`, { method: "POST", headers: { Accept: "application/json" } });
    const data = await readJson(response);
    if (!response.ok || data.ok === false) throw new Error(errorMessage(data, `取消安装失败（HTTP ${response.status}）`));
    return data.job as ResourceJob;
}

export function formatBytes(bytes: number) {
    const value = Number(bytes) || 0;
    if (value <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let index = 0;
    let size = value;
    while (size >= 1024 && index < units.length - 1) {
        size /= 1024;
        index += 1;
    }
    return `${size >= 10 || index === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[index]}`;
}
