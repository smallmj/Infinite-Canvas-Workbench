// 网关的能力矩阵 → 画布上该说的话。
//
// 这里只做映射，不发请求、不 import react/i18n：组件负责渲染，
// 文案键负责在 zh-CN / en-US 里取字符串。判定逻辑一律留在网关
// （src/comfy-connection.js），界面不重算一遍所有权。

export type ConnectionMode = "remote" | "adopt" | "spawn";

export type CapabilityLayer = "connection" | "resource" | "control";

export type CapabilityEntry = { available: boolean; reason: string };

export type Capabilities = {
    mode: ConnectionMode;
    requestedMode: ConnectionMode;
    degraded: boolean;
    notes: string[];
    ownership: { ownedProcess: boolean; launcherReachable: boolean; pid: number | null; source: string };
    localRoot: string;
    layers: Record<CapabilityLayer, CapabilityEntry>;
};

export type ConnectionConfig = {
    mode: ConnectionMode;
    url: string;
    token: string;
    comfyDir: string;
    allowOverseas: boolean;
    mpsMemoryRatio: number;
};

const ORDER: CapabilityLayer[] = ["connection", "resource", "control"];

export function connectionModeLabels(): ConnectionMode[] {
    return ["remote", "adopt", "spawn"];
}

// 三种模式始终可选：产品要能在远端与本机之间来回切，
// 任何模式下把某个模式本身禁掉都会让用户回不去。
export function modesAllowed(): ConnectionMode[] {
    return connectionModeLabels();
}

export function isModeDisabledReason(_mode: ConnectionMode, _capabilities?: Capabilities | null): string {
    return "";
}

export function describeCapability(layer: CapabilityLayer, entry?: CapabilityEntry | null) {
    const reason = String(entry?.reason || "").trim();
    return {
        layer,
        labelKey: `config.comfyConnection.layers.${layer}`,
        available: entry?.available === true,
        reason,
        // 不可用却没有原因是界面缺陷：调用方据此把一条兜底文案补上。
        reasonMissing: entry?.available !== true && !reason,
    };
}

export function summarizeCapabilities(capabilities: Capabilities, options: { reachable?: boolean } = {}) {
    const rows = ORDER.map((layer) => describeCapability(layer, capabilities?.layers?.[layer]));
    const blockedLayers = rows.filter((row) => !row.available).map((row) => row.layer);
    const reachable = options.reachable;
    return {
        mode: capabilities?.mode,
        requestedMode: capabilities?.requestedMode,
        degraded: capabilities?.degraded === true,
        notes: Array.isArray(capabilities?.notes) ? capabilities.notes : [],
        rows,
        availableCount: rows.filter((row) => row.available).length,
        blockedCount: blockedLayers.length,
        blockedLayers,
        headlineKey: `config.comfyConnection.headline.${capabilities?.mode || "remote"}`,
        reachable,
        unreachableKey: reachable === false ? "config.comfyConnection.unreachable" : "",
    };
}

// 保存后告诉用户「到底变了什么」：只改地址、只改模式、什么都没改。
export function describeConnectionChanged(before: Partial<ConnectionConfig>, after: Partial<ConnectionConfig>) {
    const addressChanged = String(before?.url || "") !== String(after?.url || "");
    const modeChanged = String(before?.mode || "") !== String(after?.mode || "");
    const messageKey = addressChanged
        ? "config.comfyConnection.savedAddressChanged"
        : modeChanged
          ? "config.comfyConnection.savedModeChanged"
          : "config.comfyConnection.savedNothingChanged";
    return { addressChanged, modeChanged, messageKey };
}
