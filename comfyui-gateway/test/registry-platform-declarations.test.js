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

// #6 补的第二类证据：**节点实现本身**在加载时无条件要求 CUDA。
//
// `FastH3OptimizedLoader` 不能靠「工作流里有这个 class_type」证明：
// 它的工作流文件 h3-fast-draft.json 被 .gitignore 排除（本地实验，不进发布），
// CI 上根本读不到，于是「文件里没有 CUDA 节点」会被读成「不需要 CUDA」。
// 而它的实现写在随包产物里、对谁都可见：
//   resources/nodes/unpacked/comfystreamerh3/nodes.py
//     def check_cuda_backend(...): if not torch.cuda.is_available(): raise RuntimeError("CUDA GPU required")
//     ... ComfyStreamerH3OptimizedLoader.load(): check_cuda_backend(require_sol=...)
// 所以这里的证据是「随包实现里找到了这段硬门槛」，而不是「白名单里写了这个名字」：
// 下面 `SHIPPED_CUDA_GATES` 用例会去 nodes.py 里逐字核对这两处。
const CUDA_ONLY_IMPLEMENTATIONS = [
  {
    className: "FastH3OptimizedLoader",
    bundle: "comfystreamerh3",
    source: "nodes.py",
    requires: ['if not torch.cuda.is_available():', 'raise RuntimeError("CUDA GPU required")'],
    call: "check_cuda_backend(require_sol=",
  },
];

function implementationEvidence(className, blobs) {
  const rule = CUDA_ONLY_IMPLEMENTATIONS.find((item) => item.className === className);
  if (!rule) return null;
  const blob = blobs.find((item) => item.path.includes(rule.bundle) && item.path.endsWith(rule.source));
  if (!blob) return null;
  const text = blob.text;
  if (!text.includes(rule.call)) return null;
  if (!rule.requires.every((needle) => text.includes(needle))) return null;
  return rule;
}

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

// 这条工作流声明的节点包里「提供哪些节点类」—— 第二类证据的入口。
//
// 只读 resources/index.json 的 `provides`，不猜：一个工作流依赖哪个节点包，
// 由功能包的 `workflowDependencies` 说了算。
async function providedClassesOf(entry) {
  const index = await readJson(path.join("..", "resources", "index.json"));
  const byId = new Map((index.resources || []).map((resource) => [resource.id, resource]));
  const classes = new Set();
  for (const pack of index.packs || []) {
    for (const id of pack?.workflowDependencies?.[entry.id] || []) {
      const resource = byId.get(id);
      if (resource?.type !== "node") continue;
      for (const name of resource.provides || []) classes.add(name);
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
  const blobs = await shippedBlobs();
  for (const entry of registry.workflows.filter((item) => item.requiresBackend === "cuda")) {
    const classes = await classesOf(entry);
    const evidence = CUDA_ONLY_CLASSES.filter((name) => classes.has(name));
    if (evidence.length) continue;
    // 第二类证据：它声明的节点包里，类的实现**无条件要求 CUDA**。
    // `video-h3-fast` 走的是这条：它的工作流文件被 .gitignore 排除（本地实验，不进发布），
    // 工作流里根本看不到节点；证据只能来自随包实现本身。
    const provided = CUDA_ONLY_IMPLEMENTATIONS.map((rule) => rule.className).filter((name) => classes.has(name));
    const fromDef = (await providedClassesOf(entry)) || new Set();
    const viaBundle = CUDA_ONLY_IMPLEMENTATIONS.filter((rule) => (fromDef.has(rule.className) || provided.includes(rule.className)) && implementationEvidence(rule.className, blobs));
    assert.ok(viaBundle.length, `${entry.id} 声明了 cuda，但既找不到 CUDA-only 节点，也找不到一个实现里硬要求 CUDA 的节点包`);
  }
});

test("workflows carrying a CUDA-only node are not left undeclared", async () => {
  const registry = await readJson("registry.json");
  const blobs = await shippedBlobs();
  const missed = [];
  for (const entry of registry.workflows) {
    if (entry.requiresBackend === "cuda") continue;
    const classes = await classesOf(entry);
    const evidence = CUDA_ONLY_CLASSES.filter((name) => classes.has(name));
    // 同上：工作流文件不在仓库里时，只能靠它声明的节点包的实现取证。
    const provided = await providedClassesOf(entry);
    for (const rule of CUDA_ONLY_IMPLEMENTATIONS) {
      if (!provided.has(rule.className)) continue;
      if (!implementationEvidence(rule.className, blobs)) continue;
      evidence.push(`${rule.className}（实现硬要求 CUDA）`);
    }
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
//
// 每一条都带 `path`（相对仓库根）：第二类证据要按「哪个包的哪份源码」精确取，
// 不能拿全仓库的字节流碰巧命中当证据。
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
      const bytes = await readIfFile(target);
      if (!bytes) continue;
      blobs.push({
        path: path.relative(path.resolve(import.meta.dirname, ".."), target).split(path.sep).join("/"),
        bytes,
        // 纯文本源码才取 text：二进制（pyd / 压缩包）用 bytes.includes 判定。
        text: ext === ".py" ? bytes.toString("utf8") : "",
      });
    }
  };
  await walk(resourcesDir);
  return blobs;
}

function supportsClass(blobs, provides, className) {
  if (provides.has(className)) return true;
  const needle = Buffer.from(className, "utf8");
  return blobs.some((blob) => blob && blob.bytes.includes(needle));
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

// 第二类证据同样不许自证：`CUDA_ONLY_IMPLEMENTATIONS` 里写的每一处，都要在随包源码里
// **逐字**找到。这样「白名单里写了它」永远不能单独把一条工作流定成 CUDA-only ——
// 必须有实现文本为证。删掉 nodes.py 里那行 raise，这条用例就红。
test("every implementation-based CUDA evidence is verbatim in the shipped source", async () => {
  const blobs = await shippedBlobs();
  for (const rule of CUDA_ONLY_IMPLEMENTATIONS) {
    const evidence = implementationEvidence(rule.className, blobs);
    assert.ok(
      evidence,
      `${rule.className} 被当成「实现硬要求 CUDA」的证据，但 ${rule.bundle}/${rule.source} 里找不到：` +
        `${[...rule.requires, rule.call].join(" / ")}。实现变了就要重新取证，不能靠白名单。`,
    );
  }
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
