import { LOCAL_GATEWAY_BASE_URL } from "@/constant/app-mode";
import { gatewayFetch } from "@/services/api/gateway-status";

import type { Capabilities, ConnectionConfig } from "@/lib/comfy-connection";

const gatewayRoot = LOCAL_GATEWAY_BASE_URL.replace(/\/v1\/?$/, "");

export type ComfyConnectionPayload = {
    ok: boolean;
    connection: ConnectionConfig;
    capabilities: Capabilities;
    reachable: boolean;
};

async function readJson(response: Response) {
    return (await response.json().catch(() => ({}))) as Record<string, any>;
}

function errorMessage(data: Record<string, any>, fallback: string) {
    return String(data?.error?.message || data?.message || fallback);
}

// 连接配置存在网关侧（data/comfy-connection.json），画布与 /admin 共用同一份。
export async function fetchComfyConnection(): Promise<ComfyConnectionPayload> {
    const response = await gatewayFetch(`${gatewayRoot}/api/comfy-connection`, { headers: { Accept: "application/json" } });
    const data = await readJson(response);
    if (!response.ok || data.ok === false) throw new Error(errorMessage(data, `读取连接配置失败（HTTP ${response.status}）`));
    return data as ComfyConnectionPayload;
}

export async function saveComfyConnection(patch: Partial<ConnectionConfig>): Promise<ComfyConnectionPayload> {
    const response = await gatewayFetch(`${gatewayRoot}/api/comfy-connection`, {
        method: "PUT",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(patch),
    });
    const data = await readJson(response);
    if (!response.ok || data.ok === false) throw new Error(errorMessage(data, `保存连接配置失败（HTTP ${response.status}）`));
    return data as ComfyConnectionPayload;
}
