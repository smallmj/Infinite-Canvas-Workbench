// 平台层里与运行平台无关的纯函数：命令输出解析、进程树/信号目标计算。
// 两个平台的实现都从这里取这些逻辑，测试也直接测这里，不依赖真的起进程。

/**
 * 解析 `lsof -nP -iTCP:<port> -sTCP:LISTEN -t` 的输出。
 * `-t` 只输出 PID，但同一 PID 有多条监听记录（IPv4/IPv6 双栈）时会重复出现；
 * 也可能夹空行或脏数据，所以逐行 trim + 数字校验 + 去重。
 */
export function parseLsofPids(stdout) {
  if (!stdout) return [];
  const pids = new Set();
  for (const line of String(stdout).split(/\r?\n/)) {
    const value = line.trim();
    // 只保留真实可发的 PID：0 是当前进程组、1 是 launchd，都不是监听者。
    if (/^\d+$/.test(value) && Number(value) > 1) pids.add(String(Number(value)));
  }
  return [...pids];
}

/**
 * 解析 `netstat -ano` 的输出，保留 Windows 既有语义：
 * 只认 LISTENING 行、本地地址以 `:<port>` 结尾、第 5 列是 PID。
 * 这段是原 listenerPids 的逐字等价搬移，不要改判定条件。
 */
export function parseNetstatPids(stdout, port) {
  if (!stdout || !port) return [];
  const pids = new Set();
  for (const line of String(stdout).split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 5 || parts[3] !== "LISTENING" || !parts[1].endsWith(`:${port}`)) continue;
    if (/^\d+$/.test(parts[4])) pids.add(parts[4]);
  }
  return [...pids];
}

/**
 * 决定给哪个目标发信号。
 *
 * `detached: true` 的 spawn 会让子进程成为自己进程组的组长，此时 `-pid` 命中整组，
 * 孙进程跟着一起走；`detached: false` 的子进程（网关）在启动器的进程组里，
 * 对 `-pid` 发信号会打到启动器自己的组——那是灾难，所以只能按单进程杀。
 *
 * 0（当前进程组）、1（launchd/init）、负数、非正整数一律拒绝。
 */
export function killTargetFor(pid, { groupLeader = false } = {}) {
  const value = typeof pid === "number" ? pid : Number(pid);
  if (!Number.isInteger(value) || value <= 1) return null;
  return groupLeader ? -value : value;
}

/**
 * 沿父子关系收集某个 PID 的全部后代（不含自己），广度优先，visited 去重。
 * `childrenOf(pid)` 返回该 PID 的直接子 PID 数组。
 */
export function collectDescendants(rootPid, childrenOf) {
  const root = String(rootPid);
  const seen = new Set([root]);
  const found = [];
  const queue = [root];
  while (queue.length) {
    const current = queue.shift();
    let children = [];
    try {
      children = childrenOf(current) || [];
    } catch {
      children = [];
    }
    for (const child of children) {
      const value = String(child);
      if (!/^\d+$/.test(value) || seen.has(value)) continue;
      seen.add(value);
      found.push(value);
      queue.push(value);
    }
  }
  return found;
}

/**
 * 解析 `vm_stat` 的读数为「已用 / 总量」。
 *
 * 不能用 os.freemem() 反推：macOS 把 inactive / speculative 这些**可回收**页
 * 也算在 free 之外，相减会得到「24GB 机器已用 23.9GB」这种假读数。
 * 这里跟 Activity Monitor 同一口径：已用 = active + wired + compressed。
 *
 * 解析不出来就返回 null —— 面板宁可显示「读取中」，也不要一个编出来的数字。
 */
export function parseVmStatMemory(stdout, totalBytes) {
  const total = Number(totalBytes);
  if (!stdout || !Number.isFinite(total) || total <= 0) return null;
  const text = String(stdout);
  const pageSizeMatch = text.match(/page size of (\d+) bytes/i);
  const read = (label) => {
    const match = text.match(new RegExp(`^${label}:\\s+(\\d+)\\.`, "m"));
    return match ? Number(match[1]) : null;
  };
  const active = read("Pages active");
  const wired = read("Pages wired down");
  const compressed = read("Pages occupied by compressor");
  if (!pageSizeMatch || active === null || wired === null || compressed === null) return null;
  const pageSize = Number(pageSizeMatch[1]);
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;
  const usedBytes = Math.min(total, (active + wired + compressed) * pageSize);
  return { totalBytes: total, usedBytes, freeBytes: Math.max(0, total - usedBytes) };
}
