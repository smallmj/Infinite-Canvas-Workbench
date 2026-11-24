import assert from "node:assert/strict";
import test from "node:test";

import { mergeGpuSnapshot } from "../src/system-stats.js";

const gpu = [{ index: 0, name: "NVIDIA GeForce RTX 4080 SUPER", memoryUsedMb: 18900, memoryTotalMb: 32768, utilization: 99, temperature: 78 }];

test("keeps the last GPU reading when nvidia-smi fails under load", () => {
  const first = mergeGpuSnapshot(null, { gpu, gpuError: null });
  assert.equal(first.gpuStale, false);
  assert.deepEqual(first.gpu, gpu);

  const next = mergeGpuSnapshot(gpu, { gpu: [], gpuError: "timeout" });
  assert.equal(next.gpuStale, true);
  assert.deepEqual(next.gpu, gpu);
  assert.equal(next.gpuError, "timeout");

  const recovered = mergeGpuSnapshot(gpu, { gpu, gpuError: null });
  assert.equal(recovered.gpuStale, false);
});

test("reports an empty GPU list when nothing has ever been read", () => {
  const empty = mergeGpuSnapshot(null, { gpu: [], gpuError: "nvidia-smi not found" });
  assert.equal(empty.gpuStale, false);
  assert.deepEqual(empty.gpu, []);
  assert.match(empty.gpuError, /nvidia-smi/);
});

// mac 上没有 nvidia-smi：不能报错、不能显示假数字，改用统一内存口径，
// 但字段名保持前端已经消费的那几个（gpu[].memoryUsedMb / memoryTotalMb 等）。
test("mac reports unified memory in the GPU fields instead of an error", async () => {
  const { unifiedMemoryGpu } = await import("../src/system-stats.js");
  const gpu = unifiedMemoryGpu({
    totalBytes: 24 * 1024 ** 3,
    usedBytes: 6 * 1024 ** 3,
    chip: "Apple M5 Pro",
  });
  assert.equal(gpu.length, 1);
  const [entry] = gpu;
  assert.equal(entry.name, "Apple M5 Pro（统一内存）");
  assert.equal(entry.memoryTotalMb, 24576);
  assert.equal(entry.memoryUsedMb, 6144);
  assert.equal(entry.index, 0);
  // 统一内存没有独立利用率/温度读数的口径，不能编一个出来。
  assert.equal(entry.utilization, 0);
  assert.equal(entry.temperature, 0);
});

test("mac unified memory never invents numbers when the reading is missing", async () => {
  const { unifiedMemoryGpu } = await import("../src/system-stats.js");
  assert.deepEqual(unifiedMemoryGpu({ totalBytes: 0, usedBytes: 0, chip: "Apple M5 Pro" }), []);
  assert.deepEqual(unifiedMemoryGpu(null), []);
});

test("mac chip name falls back to a neutral label", async () => {
  const { unifiedMemoryGpu } = await import("../src/system-stats.js");
  const [entry] = unifiedMemoryGpu({ totalBytes: 8 * 1024 ** 3, usedBytes: 1024 ** 3, chip: "" });
  assert.equal(entry.name, "Apple Silicon（统一内存）");
});

// 面板实际消费的是这个整包形状：它必须真的带上 gpu 数组与 ram，
// 而不是一个 gpuError。这条用例就是为了把「helper 对不对」和
// 「喂给前端的整包对不对」都钉住（e2e 里发现过前者对后者错的情况）。
test("mac panel payload carries unified memory instead of a gpu error", async () => {
  const { unifiedStatsFromHardware } = await import("../src/system-stats.js");
  const totalBytes = 24 * 1024 ** 3;
  const stats = unifiedStatsFromHardware({
    totalBytes,
    info: { chip: "Apple M5 Pro" },
  });
  assert.equal(stats.gpuError, null, "有统一内存读数就不该报错");
  assert.equal(stats.gpuStale, false);
  assert.equal(stats.gpu.length, 1);
  assert.equal(stats.gpu[0].memoryTotalMb, 24576);
  assert.ok(stats.gpu[0].memoryUsedMb > 0, "已用内存应当来自真实读数");
  assert.ok(stats.gpu[0].memoryUsedMb <= stats.gpu[0].memoryTotalMb);
  assert.equal(stats.ram.totalBytes, totalBytes);
  assert.ok(stats.ram.usedBytes > 0);
});

// mac 的 os.freemem() 把可回收的 inactive/speculative 页也算成「不可用」，
// 直接相减会得到「24GB 机器已用 23.9GB」这种假读数。真正常用的口径是
// Activity Monitor 那一套：已用 = active + wired + compressed。
const VM_STAT_SAMPLE = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     3914.
Pages active:                                 307408.
Pages inactive:                               304094.
Pages speculative:                              1180.
Pages throttled:                                   0.
Pages wired down:                             343227.
Pages purgeable:                                   0.
"Translation faults":                    45085148609.
Pages copy-on-write:                       1745747484.
Pages zero filled:                        43011572788.
Pages reactivated:                         7871523936.
Pages purged:                              1832257420.
File-backed pages:                            198209.
Anonymous pages:                              414473.
Pages stored in compressor:                  3357635.
Pages occupied by compressor:                 553107.
`;

test("mac memory usage follows Activity Monitor, not os.freemem", async () => {
  const { parseMacMemory } = await import("../src/system-stats.js");
  const totalBytes = 24 * 1024 ** 3;
  const usage = parseMacMemory(VM_STAT_SAMPLE, totalBytes);
  const pageSize = 16384;
  const usedPages = 307408 + 343227 + 553107; // active + wired + compressed
  assert.equal(usage.totalBytes, totalBytes);
  assert.equal(usage.usedBytes, usedPages * pageSize);
  assert.equal(usage.freeBytes, totalBytes - usedPages * pageSize);
  // 关键：这个读数不能接近满格。24GB 机器不该报「已用 23.9GB」。
  assert.ok(usage.usedBytes / usage.totalBytes < 0.9, `已用占比不该是 ${usage.usedBytes / usage.totalBytes}`);
});

test("mac memory parsing degrades to no reading instead of inventing one", async () => {
  const { parseMacMemory } = await import("../src/system-stats.js");
  assert.equal(parseMacMemory("", 24 * 1024 ** 3), null);
  assert.equal(parseMacMemory("garbage", 0), null);
  assert.equal(parseMacMemory(null, 1024), null);
});
