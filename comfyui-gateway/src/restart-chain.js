// PLAN §6.6：重启降级链。
//
//   spawn  → 自杀自启（启动器持有该子进程）
//   adopt  → 先请执行端自带的 Manager reboot；不成则给明确提示 + 一个
//            「转由工作台托管并重启」的可选项
//   remote → 不提供重启
//
// **任何路径都不自动关闭用户自己的执行端窗口。**
// 这条约束落在实现里只有一个办法：这条链只做两件事之一——
//   1. 重启我们**确实拥有**的东西（spawn 的自己的子进程）；
//   2. 交出一个「用户点了才会执行」的动作。
// 它从不主动去 kill 一个不是我们拉起的进程。

const MANAGER_REBOOT_PATH = "/v2/manager/reboot";

/**
 * 纯函数：给定连接事实，算出该走哪条路。
 *
 * 不读写任何东西，也不做网络请求——这样它可以在 HTTP 契约层被断言，
 * 而真正执行时再按 action 分派。
 */
export function planRestart({ mode = "", ownership = {}, launcherReachable = false } = {}, { managerAvailable = true, managerError = "" } = {}) {
    const requested = String(mode || "").trim();
    // 「配置写着 spawn，但启动器并不持有该子进程」是最危险的一种输入：
    // 按 spawn 自杀自启会打到用户自己开的那个窗口。按 adopt 处理。
    const owned = ownership?.ownedProcess === true;
    const effective = requested === "spawn" && !owned ? "adopt" : requested;

    if (effective === "remote" || (!effective && !launcherReachable)) {
        return {
            action: "unavailable",
            requiresUserAction: false,
            offerAdoption: false,
            killsUserProcess: false,
            steps: [],
            message: "远端模式不提供重启：执行端不在本机，工作台无法控制它的进程。请在执行端那台机器上自行重启。",
            reason: "远端模式",
        };
    }

    if (effective === "spawn") {
        return {
            action: "self-restart",
            requiresUserAction: false,
            offerAdoption: false,
            killsUserProcess: false,
            steps: ["stop-owned-child", "spawn-child", "wait-ready"],
            message: "执行端由工作台启动：将结束它并重新拉起（只动工作台自己的子进程）。",
            reason: "",
        };
    }

    // adopt（含从 spawn 降级来的）
    if (!managerAvailable || managerError) {
        return {
            action: "offer-adoption",
            requiresUserAction: true,
            offerAdoption: true,
            killsUserProcess: false,
            steps: ["manager-reboot"],
            message:
                "这个执行端由你自己的 ComfyUI 管理，工作台无权重启它。" +
                "可以点「转由工作台托管并重启」——那只会在你同意后接管该实例并重启，" +
                "不会自动关闭你当前开着的窗口；也可以自己在 ComfyUI 里重启一次。",
            reason: managerError || "执行端没有可用的扩展管理器",
        };
    }

    return {
        action: "manager-reboot",
        requiresUserAction: false,
        offerAdoption: false,
        killsUserProcess: false,
        steps: ["manager-reboot"],
        message: "已请求执行端自带的扩展管理器重启；它会交给启动它的那一方处理，我们不结束任何进程。",
        reason: "",
    };
}

/**
 * 真的去请 Manager reboot。
 *
 * 三种响应都要正确归类：
 *   - 2xx：已受理（管理器会写 .reboot 标记或直接 execv）
 *   - 连接在中途断掉：**也是成功**——进程 exit(0) 时连接就会断，这是最常见的形态
 *   - 4xx/5xx：失败，把状态码与正文带回去，让调用方决定要不要降级
 */
export async function requestManagerReboot({ comfyUrl = "", timeoutMs = 15000, fetchImpl = fetch } = {}) {
    const base = String(comfyUrl || "").replace(/\/+$/, "");
    if (!base) return { ok: false, reason: "没有执行端地址" };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetchImpl(`${base}${MANAGER_REBOOT_PATH}`, { method: "POST", signal: controller.signal });
        if (response.ok) {
            // 不读 body：真实实现可能在被读之前就退出。
            response.body?.cancel?.().catch?.(() => {});
            return { ok: true, reason: "已受理" };
        }
        const text = await response.text().catch(() => "");
        return { ok: false, status: response.status, reason: `HTTP ${response.status}${text ? `：${text.slice(0, 200)}` : ""}` };
    } catch (error) {
        // 连接被重置/中断 = 进程正在退出，按已受理处理；超时则不是。
        const message = String(error?.message || error);
        if (error?.name === "AbortError" || /aborted|timeout/i.test(message)) {
            return { ok: false, reason: `请求超时：${message}` };
        }
        return { ok: true, reason: `连接已断开（执行端正在重启）：${message}` };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 按计划执行。返回值永远带 `userActionRequired`，
 * 好让上层把「需要用户点一下」与「已经重启好了」分开呈现。
 */
export async function runRestartPlan(plan, { comfyUrl = "", fetchImpl = fetch } = {}) {
    if (!plan || plan.action === "unavailable") {
        return { ...plan, executed: false, userActionRequired: false };
    }
    if (plan.action === "manager-reboot") {
        const result = await requestManagerReboot({ comfyUrl, fetchImpl });
        if (result.ok) return { ...plan, executed: true, userActionRequired: false, detail: result.reason };
        // Manager 拒绝/超时：降级为「给一个可点的动作」，绝不自己去 kill。
        const fallback = planRestart({ mode: "adopt" }, { managerAvailable: false, managerError: result.reason });
        return { ...fallback, executed: false, userActionRequired: true, reason: result.reason };
    }
    // self-restart 的执行体在启动器那侧（它才持有子进程与控制口），这里不越过它。
    return { ...plan, executed: false, userActionRequired: false };
}

export { MANAGER_REBOOT_PATH };
