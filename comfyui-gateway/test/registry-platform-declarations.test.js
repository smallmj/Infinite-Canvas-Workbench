import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { normalizeBackend } from "../src/platform-availability.js";

const dir = path.resolve(import.meta.dirname, "..", "workflows");

// CUDA-only 的依据必须能在工作流文件本身看到：这些 class_type 的实现依赖
// TensorRT / sageattention / Triton，或随包的是 Windows PE 二进制。
const CUDA_ONLY_CLASSES = [
  "MiniMaxH3TRTVAELoader",
  "MiniMaxH3MemoryEfficientSageAttentionPatch",
  "PathchSageAttentionKJ",
  "SolAttnPatch",
  "TESpeedMiniMaxH3",
  "TESpeedMoss",
  "TESpeedQwenImage21",
];

async function readJson(file) {
  return JSON.parse(await fsp.readFile(path.join(dir, file), "utf8"));
}

async function workflowFilesOf(entry) {
  const files = [entry.file, ...Object.values(entry.variants || {}).map((variant) => variant?.file)];
  for (const tier of Object.values(entry.tiers || {})) files.push(...Object.values(tier?.files || {}));
  return [...new Set(files.filter(Boolean))];
}

async function classesOf(entry) {
  const classes = new Set();
  for (const file of await workflowFilesOf(entry)) {
    let workflow;
    try {
      workflow = await readJson(file);
    } catch {
      continue;
    }
    for (const node of Object.values(workflow || {})) {
      if (node && typeof node.class_type === "string") classes.add(node.class_type);
    }
  }
  return classes;
}

test("every declaration uses the registry vocabulary and only the obvious CUDA-only workflows are marked", async () => {
  const registry = await readJson("registry.json");
  const entries = registry.workflows;
  const declared = entries.filter((entry) => entry.requiresBackend);
  // 保守填：只标明确 CUDA-only 的那批，不把「没把握」的也算进来。
  assert.ok(declared.length > 0 && declared.length < entries.length, `${declared.length}/${entries.length}`);
  for (const entry of entries) {
    if (entry.requiresBackend === undefined) continue;
    assert.equal(normalizeBackend(entry.requiresBackend), entry.requiresBackend, `${entry.id} 的后端声明必须是 cuda/mps/cpu/any`);
    assert.notEqual(entry.requiresBackend, "any", `${entry.id} 不需要声明 any，省略即可`);
  }
});

test("every workflow marked cuda really contains a CUDA-only node in its own definition", async () => {
  const registry = await readJson("registry.json");
  for (const entry of registry.workflows.filter((item) => item.requiresBackend === "cuda")) {
    const classes = await classesOf(entry);
    const evidence = CUDA_ONLY_CLASSES.filter((name) => classes.has(name));
    assert.ok(evidence.length, `${entry.id} 声明了 cuda，但工作流里找不到 CUDA-only 节点`);
  }
});

test("workflows carrying a CUDA-only node are not left undeclared", async () => {
  const registry = await readJson("registry.json");
  const missed = [];
  for (const entry of registry.workflows) {
    if (entry.requiresBackend === "cuda") continue;
    const classes = await classesOf(entry);
    const evidence = CUDA_ONLY_CLASSES.filter((name) => classes.has(name));
    if (evidence.length) missed.push(`${entry.id}: ${evidence.join(",")}`);
  }
  assert.deepEqual(missed, [], "这些工作流含 CUDA-only 节点却没标 cuda（漏报会让它在 mac 上显示可用）");
});

test("the entropy-heavy but backend-agnostic workflows stay undeclared", async () => {
  const registry = await readJson("registry.json");
  const byId = new Map(registry.workflows.map((entry) => [entry.id, entry]));
  // SeedVR2 自带 MPS 路径、ESRGAN/超分是普通 torch 节点：不标 cuda，避免了误报。
  for (const id of ["image-esrgan-upscale", "video-esrgan_2x", "image-seedvr2-upscale", "video-seedvr2-upscale", "image-remove-bg", "image-sdxl-character", "image-z-image-turbo"]) {
    if (!byId.has(id)) continue;
    assert.notEqual(byId.get(id).requiresBackend, "cuda", `${id} 不该被标成 cuda-only`);
  }
});
