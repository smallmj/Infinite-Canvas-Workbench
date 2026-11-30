import { useEffect, useState } from "react";

import type { Capabilities } from "@/lib/comfy-connection";
import { summarizeCapabilities } from "@/lib/comfy-connection";
import { fetchComfyConnection } from "@/services/api/comfy-connection";

// 资源中心这类「要动本机文件」的入口需要知道当前模式允不允许。
// 判定在网关，这里只读一次结果；读不到就当「不知道」，不因此禁用任何东西 ——
// 老版本网关没有这个接口时，界面也不能突然把安装入口关掉。
export function useResourceCapability() {
    const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
    const [reachable, setReachable] = useState<boolean | undefined>(undefined);

    useEffect(() => {
        let alive = true;
        fetchComfyConnection()
            .then((payload) => {
                if (!alive) return;
                setCapabilities(payload.capabilities);
                setReachable(payload.reachable);
            })
            .catch(() => {
                // 读不到就保持 null：调用方据此判定「不拦」。
            });
        return () => {
            alive = false;
        };
    }, []);

    const summary = capabilities ? summarizeCapabilities(capabilities, { reachable }) : null;
    const blocked = summary ? summary.blockedLayers.includes("resource") : false;
    return {
        capabilities,
        summary,
        blocked,
        // 不可用时把原因原样交给界面；拿不到原因时也留一条兜底，别显示空白。
        reason: blocked ? capabilities?.layers?.resource?.reason || "" : "",
    };
}
