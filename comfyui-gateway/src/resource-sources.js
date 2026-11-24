// PLAN §6.2 源策略：国内源优先，国外源默认不参与。
//
// 关键取舍：过滤与重排放在**代码**里，不放进 `resources/index.json`——
// 索引是随包与远端共用的发布物，改它的结构等于改协议，
// 而且旧远端索引/缓存里根本没有新字段，改了也读不到。
// 所以判定按两件事做：显式标注优先，其次按主机名归类。

// 国内（含国内镜像与 GitHub 加速代理）的已知主机。
// 只列“确定是境内可达”的；没列到的主机按国外处理，宁可少下一个源，
// 也不要把用户的下载默认导去境外——这正是 §6.2 的方向。
const DOMESTIC_HOSTS = [
    "modelscope.cn",
    "hf-mirror.com",
    "aliyun.com",
    "aliyuncs.com",
    "aifasthub.com",
    "gh-proxy.com",
    "ghfast.top",
    "ghproxy.net",
    "mirror.ghproxy.com",
    "tsinghua.edu.cn",
    "ustc.edu.cn",
    "163.com",
    "cn",
];

// 明确属于境外的常见源。列出来是为了让 isOverseasHost 对它们**永远**判 true，
// 即使将来有人不小心把某个境内镜像加到 DOMESTIC_HOSTS 里也不会被认错。
const OVERSEAS_HOSTS = [
    "github.com",
    "githubusercontent.com",
    "githubassets.com",
    "huggingface.co",
    "hf.co",
    "civitai.com",
    "civitai.work",
    "pypi.org",
    "pythonhosted.org",
    "files.pythonhosted.org",
];

function hostnameOf(value) {
    const raw = String(value || "").trim();
    if (!raw) return "";
    try {
        return new URL(raw).hostname.toLowerCase();
    } catch {
        return "";
    }
}

function matchesHost(host, entry) {
    return host === entry || host.endsWith(`.${entry}`);
}

/** 主机归类：`overseas` / `domestic` / `unknown`（未列到的域名由调用方决定）。 */
export function classifyHost(hostOrUrl) {
    const raw = String(hostOrUrl || "").trim().toLowerCase();
    if (!raw) return "unknown";
    const host = raw.includes("://") ? hostnameOf(raw) : raw.replace(/^\.+/, "");
    if (!host) return "unknown";
    if (host === "localhost" || host === "::1" || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return "domestic";
    if (OVERSEAS_HOSTS.some((entry) => matchesHost(host, entry))) return "overseas";
    if (DOMESTIC_HOSTS.some((entry) => matchesHost(host, entry))) return "domestic";
    return "unknown";
}

export function isOverseasHost(hostOrUrl) {
    const kind = classifyHost(hostOrUrl);
    if (kind !== "unknown") return kind === "overseas";
    // 未列到的主机按国外处理：默认只走国内源，宁可少一个候选也不要偷偷出境。
    return Boolean(String(hostOrUrl || "").trim());
}

function safeUrl(value) {
    try {
        const url = new URL(String(value));
        return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : "";
    } catch {
        return "";
    }
}

function normalizeOne(source) {
    if (typeof source === "string") return { url: safeUrl(source) };
    if (!source || typeof source !== "object") return null;
    const bundled = source.kind === "bundled" || source.kind === "bundled-dir" || Boolean(source.path);
    if (bundled && !source.url) return { ...source };
    return { ...source, url: source.url ? safeUrl(source.url) : "" };
}

function isOverseas(source) {
    return isOverseasHost(source?.url || "");
}

/**
 * 一次下载的重试顺序。
 *
 * - 本地/随包源永远保留（它们不产生网络请求）。
 * - `sources` 里标记为境外的源默认剔除；`sourcesOverseas` 只在开关打开时**追加**到末尾。
 * - 顺序严格保持资源自己声明的数组顺序：这是既有「换源重试」语义的一部分，
 *   不能按主机偏好重排，否则同一个坏源每次都被优先重试。
 */
export function selectDownloadSources(resource, { allowOverseas = false } = {}) {
    const local = [];
    const domestic = [];
    const overseas = [];
    for (const raw of Array.isArray(resource?.sources) ? resource.sources : []) {
        const source = normalizeOne(raw);
        if (!source) continue;
        if (!source.url) {
            if (source.path) local.push(source);
            continue;
        }
        (isOverseas(source) ? overseas : domestic).push(source);
    }
    const extraOverseas = (Array.isArray(resource?.sourcesOverseas) ? resource.sourcesOverseas : [])
        .map(normalizeOne)
        .filter((source) => source?.url);
    const picked = [...local, ...domestic];
    if (allowOverseas) picked.push(...overseas, ...extraOverseas);
    return picked;
}

export const OVERSEAS_SOURCE_HOSTS = OVERSEAS_HOSTS;
export const DOMESTIC_SOURCE_HOSTS = DOMESTIC_HOSTS;
