import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { normalizeBackend, platformProblems } from "../src/platform-availability.js";

const dir = path.resolve(import.meta.dirname, "..", "workflows");
const resourcesDir = path.resolve(import.meta.dirname, "..", "resources");

// CUDA-only 的依据必须能在工作流文件本身看到：这些 class_type 的实现依赖
// TensorRT / sageattention / Triton，或随包的是 Windows PE 二进制。
//
// 但「工作流里有这个类」只是必要条件 —— 类本身还必须真的随包发出去，否则
// 白名单就成了自我证明（#16：TESpeedQwenImage21 全仓库 0 命中，却被当成
// CUDA 证据把 image-scene3d-seam 判成平台缺口）。见下面的产物用例。
const CUDA_ONLY_CLASSES = [
  "MiniMaxH3TRTVAELoader",
  "MiniMaxH3MemoryEfficientSageAttentionPatch",
  "PathchSageAttentionKJ",
  "SolAttnPatch",
  "TESpeedMiniMaxH3",
  "TESpeedMoss",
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

// ---- 白名单不许自证：每一个「CUDA-only 证据类」都必须真的随包发得出去 ----

const ARCHIVE_EXTENSIONS = new Set([".zip", ".tar", ".tgz", ".gz", ".xz"]);

async function readIfFile(entryPath) {
  const stat = await fsp.stat(entryPath);
  return stat.isDirectory() ? null : fsp.readFile(entryPath);
}

// 随包产物的两种存在形式：解压后的源码/二进制，与未解压的随包压缩包
// （resources/nodes/*.zip 实际是 GNU tar，同样按原始字节找）。
async function shippedBlobs() {
  const blobs = [];
  const walk = async (current) => {
    for (const dirent of await fsp.readdir(current, { withFileTypes: true })) {
      const target = path.join(current, dirent.name);
      if (dirent.isDirectory()) {
        await walk(target);
        continue;
      }
      const ext = path.extname(dirent.name).toLowerCase();
      // 只看实现产物与随包压缩包；图片/权重里的偶然字节不算证据。
      if (ext !== ".py" && ext !== ".pyd" && !ARCHIVE_EXTENSIONS.has(ext)) continue;
      blobs.push(await readIfFile(target));
    }
  };
  await walk(resourcesDir);
  return blobs;
}

function supportsClass(blobs, provides, className) {
  if (provides.has(className)) return true;
  const needle = Buffer.from(className, "utf8");
  return blobs.some((blob) => blob && blob.includes(needle));
}

test("every class named as CUDA-only evidence is actually shipped in resources", async () => {
  const index = await readJson(path.join("..", "resources", "index.json"));
  const provides = new Set((index.resources || []).flatMap((resource) => resource.provides || []));
  const blobs = await shippedBlobs();
  assert.ok(blobs.length > 0, "随包产物为空，证据无从谈起");
  const unshipped = CUDA_ONLY_CLASSES.filter((name) => !supportsClass(blobs, provides, name));
  assert.deepEqual(
    unshipped,
    [],
    `这些类被当成 CUDA-only 证据，但仓库里找不到任何实现产物（resources/nodes 的 pyd/py/压缩包、或 index.json 的 provides）：${unshipped.join(", ")}。` +
      "证据必须来自随包产物，否则就是「白名单里写了它」自己证明自己。",
  );
});

// #16 的回归点：它曾在 MPS 上被判成 platform-gap，直接劝退 mac 用户——而它缺的
// 根本不是一个「后端」问题：两个节点（TaiYangH3ActivationChunk、TESpeedQwenImage21）
// 与 CUDA 无关。这里用真实注册表数据钉住「它没有平台声明」。
// （它不是资源缺口而是内部工具，见文件末尾 #17 的用例。）
test("the seam-repair workflow declares no backend, so MPS never produces a platform gap for it", async () => {
  const registry = await readJson("registry.json");
  const entry = registry.workflows.find((item) => item.id === "image-scene3d-seam");
  assert.ok(entry, "image-scene3d-seam 应该在注册表里");
  const mpsRuntime = {
    system: { os: "posix", ram_total: 68719476736 },
    devices: [{ name: "mps (mock)", type: "mps", index: 0, vram_total: 68719476736 }],
  };
  assert.deepEqual(platformProblems(entry, mpsRuntime), [], "MPS 上不该因为后端类型报案：它缺的是没装的节点，不是 CUDA");
  // 反向也钉住：它确实没有平台声明，而不是换了个说法继续声明。
  assert.equal(normalizeBackend(entry.requiresBackend), "any");
});

// #17 的落点：seam 缺的两个节点（TaiYangH3ActivationChunk、TESpeedQwenImage21）
// 在整个仓库与随包节点里 0 命中，资源中心也就没有可安装项。所以它不是「装一下就好」
// 的资源缺口，而是内部工具：保留 workflow 与注册（3D 场景链要 resolve 它），
// 但不以「缺节点、去装」的形态出现在用户面前。
test("the seam-repair workflow is an internal tool, not a user-installable resource gap", async () => {
  const registry = await readJson("registry.json");
  const entry = registry.workflows.find((item) => item.id === "image-scene3d-seam");
  assert.ok(entry, "image-scene3d-seam 应该在注册表里");
  assert.equal(entry.internal, true, "seam 是内部工具，必须显式声明 internal");
  assert.equal(entry.hidden, true, "内部工具同时没有用户入口");

  // 3D 场景的公开入口仍然指向它：删掉/下架会直接砸掉 /v1/images/scene3d。
  const publicEntry = registry.workflows.find((item) => item.id === "image-scene-3d");
  assert.ok(publicEntry && publicEntry.hidden !== true, "公开的 3D 场景入口必须保持可见");

  // 它缺的两个节点在随包产物里确实找不到 —— 这正是不能补、只能按内部工具呈现的原因。
  const index = await readJson(path.join("..", "resources", "index.json"));
  const provided = new Set((index.resources || []).flatMap((resource) => resource.provides || []));
  const classes = new Set(Object.values(await readJson(entry.file)).map((node) => node.class_type));
  const unshippable = ["TaiYangH3ActivationChunk", "TESpeedQwenImage21"].filter((name) => classes.has(name) && !provided.has(name));
  assert.deepEqual(unshippable, ["TaiYangH3ActivationChunk", "TESpeedQwenImage21"], "这两个节点应仍在 seam 工作流里，且仍无随包实现");
});
