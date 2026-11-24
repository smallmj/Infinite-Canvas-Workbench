import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";


const execFileAsync = promisify(execFile);
const GPU_FIELDS = "index,name,memory.used,memory.total,utilization.gpu,temperature.gpu";
const GPU_TIMEOUT_MS = 8000;

let cached = null;
let cachedAt = 0;
let pending = null;
let lastGoodGpu = null;

function readRam() {
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  return { totalBytes, freeBytes, usedBytes: Math.max(0, totalBytes - freeBytes) };
}

function nvidiaSmiCandidates() {
  const candidates = ["nvidia-smi"];
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  candidates.push(path.join(systemRoot, "System32", "nvidia-smi.exe"));
  return candidates;
}

// mac 没有 nvidia-smi，也没有「显存」这个概念：Apple Silicon 用的是一块和
// CPU 共享的统一内存。这里把它折算成前端已经在消费的那几个字段
// （memoryUsedMb / memoryTotalMb），字段名一个不改 —— 前端不该为此改。
// 读不到就返回空数组，绝不填假数字；utilization/temperature 没有独立读数口径，保持 0。
export function unifiedMemoryGpu(source) {
  const { totalBytes, usedBytes, chip } = source || {};
  const total = Number(totalBytes);
  const used = Number(usedBytes);
  if (!Number.isFinite(total) || total <= 0) return [];
  const totalMb = Math.round(total / 1024 / 1024);
  const usedMb = Number.isFinite(used) && used > 0 ? Math.min(totalMb, Math.round(used / 1024 / 1024)) : 0;
  return [
    {
      index: 0,
      name: `${chip ? String(chip).trim() : "Apple Silicon"}（统一内存）`,
      memoryUsedMb: usedMb,
      memoryTotalMb: totalMb,
      utilization: 0,
      temperature: 0,
    },
  ];
}

function isAppleSilicon() {
  return process.platform === "darwin";
}

/** mac 上的可用内存档位：统一内存 × 折算比例（默认 0.6），只用于推荐勾选。 */
export function unifiedMemoryBudgetGb({ totalBytes, ratio = 0.6 } = {}) {
  const total = Number(totalBytes);
  const factor = Number(ratio);
  if (!Number.isFinite(total) || total <= 0) return 0;
  const safeRatio = Number.isFinite(factor) && factor > 0 && factor <= 1 ? factor : 0.6;
  return Math.round((total / 1024 ** 3) * safeRatio * 10) / 10;
}

async function readGpu() {
  let lastError = "";
  for (const bin of nvidiaSmiCandidates()) {
    try {
      const { stdout } = await execFileAsync(bin, [`--query-gpu=${GPU_FIELDS}`, "--format=csv,noheader,nounits"], {
        timeout: GPU_TIMEOUT_MS,
        windowsHide: true,
      });
      const gpu = String(stdout || "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line, fallbackIndex) => {
          const [index, name, used, total, utilization, temperature] = line.split(",").map((part) => part.trim());
          return {
            index: Number(index) || fallbackIndex,
            name: name || "GPU",
            memoryUsedMb: Number(used) || 0,
            memoryTotalMb: Number(total) || 0,
            utilization: Number(utilization) || 0,
            temperature: Number(temperature) || 0,
          };
        });
      if (!gpu.length) {
        lastError = "nvidia-smi 没有返回显卡信息";
        continue;
      }
      return { gpu, gpuError: null };
    } catch (error) {
      lastError = error?.message || String(error);
    }
  }
  return { gpu: [], gpuError: lastError || "无法读取显存信息" };
}

// 显卡满载时 nvidia-smi 很容易超时；返回空列表会让界面变成「显存 --」。
// 有上次读数就沿用，并标记 gpuStale，让界面能区分“读取失败”和“真的没显卡”。
export function mergeGpuSnapshot(previous, next) {
  if (Array.isArray(next?.gpu) && next.gpu.length) {
    return { gpu: next.gpu, gpuError: null, gpuStale: false };
  }
  if (Array.isArray(previous) && previous.length) {
    return { gpu: previous, gpuError: next?.gpuError || "读取显存超时", gpuStale: true };
  }
  return { gpu: [], gpuError: next?.gpuError || "无法读取显存信息", gpuStale: false };
}

// 硬件探测只有 mac 才需要，所以按需动态引入平台层：
// Windows 上这个模块连解析都不会发生，行为与改动前完全一致。
async function macHardware() {
  try {
    const platform = await import("../../launcher/platform/index.mjs");
    return { totalMemoryBytes: platform.totalMemoryBytes(), machineInfo: platform.machineInfo() };
  } catch {
    return { totalMemoryBytes: () => 0, machineInfo: () => ({ model: "", chip: "" }) };
  }
}

// mac 的统一内存读数：hw.memsize 与 node 的 os 口径不同（后者受可用上限影响），
// 所以总量优先用 hw.memsize，已用沿用 node 的差值。
function macMemoryBytes(totalBytesFromSysctl) {
  const ram = readRam();
  const totalBytes = totalBytesFromSysctl > 0 ? totalBytesFromSysctl : ram.totalBytes;
  return { ...ram, totalBytes, usedBytes: Math.max(0, totalBytes - ram.freeBytes) };
}

function readUnifiedStats({ totalMemoryBytes, machineInfo }) {
  const ram = macMemoryBytes(totalMemoryBytes());
  const { chip } = machineInfo();
  const gpu = unifiedMemoryGpu({ totalBytes: ram.totalBytes, usedBytes: ram.usedBytes, chip });
  // 拿得到统一内存就不算错误：gpuError 保持 null，前端不会显示「显存信息不可用」。
  return { gpu, gpuError: gpu.length ? null : "无法读取统一内存容量", gpuStale: false, ram };
}

export async function readSystemStats({ cacheMs = 1500 } = {}) {
  const now = Date.now();
  if (cached && now - cachedAt < cacheMs) return cached;
  if (pending) return pending;
  pending = (async () => {
    try {
      if (isAppleSilicon()) {
        const stats = readUnifiedStats(await macHardware());
        cached = { at: new Date().toISOString(), ...stats, unifiedMemory: true };
        cachedAt = Date.now();
        return cached;
      }
      const [gpuInfo, ram] = await Promise.all([readGpu(), Promise.resolve(readRam())]);
      const merged = mergeGpuSnapshot(lastGoodGpu, gpuInfo);
      if (!merged.gpuStale && merged.gpu.length) lastGoodGpu = merged.gpu;
      cached = { at: new Date().toISOString(), ...merged, ram };
      cachedAt = Date.now();
      return cached;
    } finally {
      pending = null;
    }
  })();
  return pending;
}
