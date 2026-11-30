import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { platformProblems } from "../src/platform-availability.js";
import { deriveDeclarations, RESIDENT_RATIO } from "../scripts/derive-platform-declarations.mjs";

// 工单 #6：`minMemoryGb` 必须从资源清单里算出来，不许拍脑袋。
//
// 规格写在 scripts/derive-platform-declarations.mjs 的文件头，这里只做三件事：
//   1. 用**独立实现**（本文件的 pure 函数）反向校验注册表里的每一个值；
//   2. 用几条手算样例钉住规格本身（系数、取整、哪套配置）；
//   3. 用不变式钉住系数不是随便挑的（派生值不得高于清单里已上架的门槛）。
//
// 派生脚本是被测对象之一（它就是数据来源），但断言不靠它给答案：
// 每条数字都在这里独立算一遍，脚本改坏了用例会红。

const dir = path.resolve(import.meta.dirname, "..", "workflows");
const indexFile = path.resolve(import.meta.dirname, "..", "resources", "index.json");
const GiB = 1024 ** 3;

// 权重不在资源清单里的三条：没有可追溯的 size，就不给最小内存声明。
// （sdxl 底模是用户自备的 checkpoint；ph3 的 w4a8 三件套不在清单里 —— 见下面第三条用例。）
const NO_MANIFEST_WEIGHT = ["image-sdxl-character", "video-image-ph3-image-edit", "image-ph3image"];

const loaderInputs = [
  "unet_name",
  "ckpt_name",
  "clip_name",
  "clip_name1",
  "clip_name2",
  "vae_name",
  "lora_name",
  "model_name",
  "clip_vision",
  "control_net_name",
  "gguf_name",
  "model",
  "bg_removal_name",
];

function baseName(value) {
  const text = String(value || "").replace(/\\/g, "/");
  const cut = text.lastIndexOf("/");
  return cut === -1 ? text : text.slice(cut + 1);
}

async function readJson(file) {
  return JSON.parse(await fsp.readFile(file, "utf8"));
}

function isWeight(resource) {
  return Boolean(resource) && (resource.type === undefined || resource.type === null || resource.type === "model");
}

function workflowFilesOf(entry) {
  const files = [entry.file];
  for (const variant of Object.values(entry.variants || {})) if (variant?.file) files.push(variant.file);
  for (const tier of Object.values(entry.tiers || {})) {
    for (const file of Object.values(tier?.files || {})) if (file) files.push(file);
  }
  return [...new Set(files.filter(Boolean))];
}

async function weightIdsOfFile(file, byFileName) {
  let workflow;
  try {
    workflow = await readJson(path.join(dir, file));
  } catch {
    return [];
  }
  const ids = new Set();
  for (const node of Object.values(workflow || {})) {
    for (const [input, value] of Object.entries(node?.inputs || {})) {
      if (!loaderInputs.includes(input)) continue;
      if (typeof value !== "string" || !value) continue;
      for (const resource of byFileName.get(baseName(value)) || []) {
        if (isWeight(resource)) ids.add(resource.id);
      }
    }
  }
  return [...ids];
}

// 一条工作流的全部「配置」，每个配置是一组清单里的权重 id。
async function configsOf(entry, index) {
  const byId = new Map((index.resources || []).map((resource) => [resource.id, resource]));
  const byFileName = new Map();
  for (const resource of index.resources || []) {
    if (!resource?.target) continue;
    const name = baseName(resource.target);
    if (!byFileName.has(name)) byFileName.set(name, []);
    byFileName.get(name).push(resource);
  }
  const declared = [];
  for (const pack of index.packs || []) {
    const list = pack?.workflowDependencies?.[entry.id];
    if (Array.isArray(list)) declared.push(...list);
  }
  const declaredWeights = declared.filter((id) => isWeight(byId.get(id)));
  // 依赖登记就是这条工作流自己那套配置；没有登记时才按工作流文件拆。
  if (declaredWeights.length) return [declaredWeights];
  const configs = [];
  for (const file of workflowFilesOf(entry)) {
    const ids = await weightIdsOfFile(file, byFileName);
    if (ids.length) configs.push(ids);
  }
  return configs;
}

// 清单里已上架的显存门槛（功能包 requirements，或精度变体自己的 requirements）。
//
// 这是「策划上明确支持的机器」：派生出来的最小内存如果高于它，用户会在一个
// 产品文案说「推荐」的显卡上看到「这台机器装了也跑不了」—— 那正是 ADR 0002
// 说的「误报平台缺口比漏报更糟」。所以它是一条硬不变式，不是参考值。
function curatedFloors(index) {
  const floors = new Map();
  const put = (id, value) => {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return;
    const current = floors.get(id);
    floors.set(id, current === undefined ? number : Math.min(current, number));
  };
  for (const pack of index.packs || []) {
    for (const variant of pack.variants || []) {
      const floor = variant?.requirements?.vramFloorGb;
      if (floor === undefined) continue;
      for (const id of variant.workflows || []) put(id, floor);
    }
    for (const id of pack.workflows || []) put(id, pack?.requirements?.vramFloorGb);
    for (const id of Object.keys(pack.workflowDependencies || {})) put(id, pack?.requirements?.vramFloorGb);
  }
  return floors;
}

test("every workflow whose weights are in the manifest declares a floor the manifest explains", async () => {
  const index = await readJson(indexFile);
  const registry = await readJson(path.join(dir, "registry.json"));
  const byId = new Map((index.resources || []).map((resource) => [resource.id, resource]));
  const wrong = [];
  const missing = [];
  for (const entry of registry.workflows) {
    const configs = await configsOf(entry, index);
    if (!configs.length) {
      if (!NO_MANIFEST_WEIGHT.includes(entry.id)) missing.push(entry.id);
      continue;
    }
    // 最轻的那套配置定门槛：平台缺口的修法本来就是换更小的权重变体。
    const lightest = Math.min(...configs.map((ids) => ids.reduce((sum, id) => sum + (Number(byId.get(id)?.size) || 0), 0)));
    const expected = Math.ceil((lightest / GiB) * RESIDENT_RATIO);
    if (entry.minMemoryGb !== expected) {
      wrong.push(`${entry.id}: 声明 ${entry.minMemoryGb ?? "(缺)"}，清单算出 ${expected}（最轻配置 ${(lightest / GiB).toFixed(2)} GiB × ${RESIDENT_RATIO}）`);
    }
  }
  assert.deepEqual(missing, [], "这些工作流的权重能在资源清单里查到，却没给出最小内存");
  assert.deepEqual(wrong, [], "minMemoryGb 必须是资源清单算得出来的数（改了清单就要重跑派生脚本）");
});

test("the derivation script agrees with the independent calculation in this file", async () => {
  const index = await readJson(indexFile);
  const registry = await readJson(path.join(dir, "registry.json"));
  const derived = deriveDeclarations({ index, registry });
  const mismatched = derived.filter((row) => row.minMemoryGb !== registry.workflows.find((entry) => entry.id === row.id)?.minMemoryGb);
  assert.deepEqual(mismatched.map((row) => row.id), [], "派生脚本与注册表不同步：跑 node scripts/derive-platform-declarations.mjs --write");
});

test("the three workflows whose weights are not in the manifest carry no invented number", async () => {
  const index = await readJson(indexFile);
  const byId = new Map((index.resources || []).map((resource) => [resource.id, resource]));
  const registry = await readJson(path.join(dir, "registry.json"));
  for (const id of NO_MANIFEST_WEIGHT) {
    const entry = registry.workflows.find((item) => item.id === id);
    assert.ok(entry, `${id} 应该在注册表里`);
    assert.equal(entry.minMemoryGb, undefined, `${id} 的权重不在清单里，凭空写一个最小内存就是拍脑袋`);
    assert.deepEqual(await configsOf(entry, index), [], `${id} 还应该确实查不到任何清单内的权重`);
  }
  // ph3 三件套是用户自备的 w4a8/int8 权重：名字都不在清单的 target 里。
  const ph3 = registry.workflows.find((item) => item.id === "image-ph3image");
  const names = Object.keys(byId).join(",");
  assert.doesNotMatch(names, /p-h3-image/, "清单里不该突然出现 ph3 的权重（出现了就该给它补声明）");
  assert.ok(ph3, "ph3 条目仍在注册表里：它的不可用由资源缺口表达");
});

// 几条手算样例：数字写在用例里，由「规格」直接得出，不经过上面那段代码。
test("worked examples: the coefficient, the lightest configuration and the rounding", async () => {
  const registry = await readJson(path.join(dir, "registry.json"));
  const byId = new Map(registry.workflows.map((entry) => [entry.id, entry]));

  // image-remove-bg：只有一个 0.41 GiB 的 BiRefNet。
  //   0.41 × 0.35 = 0.144 → 1 GiB（任何跑得动 ComfyUI 的机器都过）。
  assert.equal(byId.get("image-remove-bg").minMemoryGb, 1);

  // MOSS INT8 8 步：int8 UNet 5.04 + TE 9.08 + VAE 0.31 + 8步 LoRA 1.11 = 15.54 GiB。
  //   15.54 × 0.35 = 5.44 → 6 GiB，正好等于清单里 int8 变体的 vramFloorGb: 6。
  assert.equal(byId.get("image-moss-sft-int8-8step").minMemoryGb, 6);

  // H3 文生视频：依赖清单 16 项权重合计 55.96 GiB（32B 文本编码器 25.28 是最大的一项）。
  //   取整前 55.96 × 0.35 = 19.59 → 20 GiB，低于清单里 h3 的 vramFloorGb: 24：
  //   24GB 的卡（vram_total = 24 GiB）不会被误判成平台缺口。
  assert.equal(byId.get("video-h3-ref2va").minMemoryGb, 20);

  // 一个工作流多套精度时取**最轻**的那套：image-moss-image 的档位里有 bf16（19.97 GiB）
  // 也有 int8（14.43 GiB），声明按 int8 算 → 14.43 × 0.35 = 5.05 → 6 GiB。
  assert.equal(byId.get("image-moss-image").minMemoryGb, 6);
});

// 系数不是随手挑的：它必须让「派生值 ≤ 策划门槛」处处成立。
// 反过来也说明为什么不能用「全部权重 × 1.15」的全量驻留口径 —— 那种口径下
// H3 会是 65 GiB，而清单写着 24，等于宣布旗舰视频工作流在推荐的 24GB 卡上跑不了。
test("the coefficient is calibrated so no declared floor outruns the curated floor", async () => {
  const index = await readJson(indexFile);
  const registry = await readJson(path.join(dir, "registry.json"));
  const floors = curatedFloors(index);
  assert.ok(floors.size > 0, "清单里应当登记了策划门槛，否则这条不变式没有约束力");
  const outrun = [];
  for (const entry of registry.workflows) {
    if (!Number.isFinite(entry.minMemoryGb)) continue;
    const floor = floors.get(entry.id);
    if (floor === undefined) continue;
    if (entry.minMemoryGb > floor) outrun.push(`${entry.id}: 声明 ${entry.minMemoryGb} > 策划门槛 ${floor} GiB`);
  }
  assert.deepEqual(outrun, [], "派生值超过了产品自己说「支持」的显存，会让推荐机器上出现假的「装了也跑不了」");

  // 反向检查：系数取到多大就会破这条不变式 —— 钉住「0.35 已经是上限附近的值」，
  // 防止有人把它随手调到 1.0 而不自知后果。
  const ratios = [];
  const byId = new Map((index.resources || []).map((resource) => [resource.id, resource]));
  for (const [id, floor] of floors) {
    const entry = registry.workflows.find((item) => item.id === id);
    if (!entry) continue;
    const configs = await configsOf(entry, index);
    if (!configs.length) continue;
    const lightest = Math.min(...configs.map((ids) => ids.reduce((sum, item) => sum + (Number(byId.get(item)?.size) || 0), 0))) / GiB;
    if (lightest > 0) ratios.push(floor / lightest);
  }
  const tightest = Math.min(...ratios);
  assert.ok(RESIDENT_RATIO < tightest, `系数 ${RESIDENT_RATIO} 必须小于最紧的那条策划约束 ${tightest.toFixed(3)}`);
  assert.ok(RESIDENT_RATIO > tightest * 0.85, `系数 ${RESIDENT_RATIO} 不该无谓地远离上限 ${tightest.toFixed(3)}：那会把门槛定得过低，变成一条没有约束力的声明`);
});

// 边界行为在 seam 上验：正好等于声明值不报，少 1 GiB 就报。
test("the declared floor is exactly where a memory gap starts", async () => {
  const registry = await readJson(path.join(dir, "registry.json"));
  const entry = registry.workflows.find((item) => item.id === "video-h3-ref2va");
  const atFloor = { system: { os: "nt" }, devices: [{ type: "cuda", vram_total: entry.minMemoryGb * GiB }] };
  const below = { system: { os: "nt" }, devices: [{ type: "cuda", vram_total: (entry.minMemoryGb - 1) * GiB }] };
  assert.deepEqual(platformProblems(entry, atFloor), [], "正好等于声明值不算缺口");
  const [problem] = platformProblems(entry, below);
  assert.equal(problem.type, "platform-gap");
  assert.equal(problem.code, "memory");
  assert.equal(problem.minMemoryGb, entry.minMemoryGb);
});

// 后端对不上的那些工作流不该再多报一条内存缺口（同源缺口只报一条）。
test("a backend gap and a memory gap never both fire for one workflow", async () => {
  const registry = await readJson(path.join(dir, "registry.json"));
  // 8 GiB 的 MPS 执行端：既跑不了 cuda，也放不下几乎每一条。
  const tinyMps = { system: { os: "posix" }, devices: [{ type: "mps", vram_total: 8 * GiB }] };
  let backend = 0;
  let memory = 0;
  for (const entry of registry.workflows) {
    const problems = platformProblems(entry, tinyMps);
    assert.ok(problems.length <= 1, `${entry.id} 报了两条缺口`);
    if (problems[0]?.code === "backend") {
      backend += 1;
      assert.equal(entry.requiresBackend, "cuda", `${entry.id} 报了后端缺口却不是 cuda 声明`);
    }
    if (problems[0]?.code === "memory") {
      memory += 1;
      assert.notEqual(entry.requiresBackend, "cuda", `${entry.id} 后端已经对不上了，不该再报内存`);
    }
  }
  assert.ok(backend > 0 && memory > 0, "两种缺口都要在这份数据上出现，否则这条用例什么都没验");
});
