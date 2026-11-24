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
