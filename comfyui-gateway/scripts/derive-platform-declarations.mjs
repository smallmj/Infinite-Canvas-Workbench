#!/usr/bin/env node
// 从资源清单派生工作流的平台声明（`minMemoryGb`），写回 workflows/registry.json。
//
//   node scripts/derive-platform-declarations.mjs           # 打印结果
//   node scripts/derive-platform-declarations.mjs --write   # 写回注册表
//
// 这是工单 #6 的数据来源：声明不许拍脑袋，每一个值都必须能从仓库里的资源清单
// （`resources/index.json` 的 `size`）算出来。测试
// `test/registry-memory-declarations.test.js` 用同一份规格反向校验注册表，
// 所以改了资源清单就必须重跑本脚本 —— 否则那条用例会精确指出哪一条对不上。
//
// ── 换算规格 ───────────────────────────────────────────────────────────────
//
//   minMemoryGb = ceil( 最轻一套配置的权重之和 GiB × 0.35 )
//
// **「一套配置」**：一个工作流可以有多套权重组合（`variants` 的功能分支、`tiers` 的
//   精度档位，或功能包 `workflowDependencies[workflowId]` 登记的那一份）。每套配置的
//   权重之和单独算，取其中**最轻**的一套 —— 平台缺口的修法本来就是换更小的权重变体
//   （ADR 0002 的原话），只有连最轻的那套都放不下才是真正的平台缺口。
//
// **权重之和**：该配置里 loader 引用的、能在清单里查到的 model 文件 `size` 之和。
//   证据来源两条，都只认清单里查得到的数：
//     1. 功能包的 `workflowDependencies[workflowId]`（按工作流逐一登记，最准）；
//     2. 没有登记时，解析工作流文件里 loader 的 `*_name` 输入，按清单 `target`
//        的文件名匹配。
//   匹配不上的是用户自备权重（sdxl 底模、ph3 的 w4a8 三件套、pika 的 bf16 底模等），
//   直接跳过，不用猜测的体积补位。
//
// **× 0.35**：ComfyUI 不把全部权重同时压在显存里 —— 它按执行阶段加载，并把文本编码器
//   与暂时用不到的 stage 换出（H3 那套 25 GiB 的 32B 文本编码器就是这样在 24 GB 卡上
//   跑起来的）。0.35 是「必须同时驻留的那一份」占权重总和的比例。
//   取值的硬约束来自仓库里既有的策划数据：资源清单的每个功能包都登记了
//   `requirements.vramFloorGb`（moss 另有 `variants[].requirements`）。
//   派生值**不得高于**这些已上架的门槛，否则平台缺口会在策划上明确支持的机器上误报，
//   而「误报平台缺口比漏报更糟」是 ADR 0002 的原话。
//   `registry-memory-declarations.test.js` 把这条钉成了不变式。
//
// 为什么不用「全部权重 × 1.15」的全量驻留口径：那样 H3 会得到 65 GiB，而清单写着
// `vramFloorGb: 24`，等于宣布旗舰视频工作流在策划支持的 24 GB 卡上「装了也跑不了」。
// 而「不 offload 要多少显存」这个舒适值本来就有地方表达 —— 功能包的 `vramFloorGb` /
// `recommendVramGb`，且它们只影响资源中心的推荐勾选（工单 #8）。
//
// 权重不在清单里的工作流**不给** minMemoryGb：没有可追溯的 size，硬给一个数就是编造。
// 它们的不可用由资源缺口表达，结论依然明确 —— 这与 #16 定下的
// 「不需要声明就省略字段」是同一条口径。

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const GiB = 1024 ** 3;
// 权重之和 → 必须同时驻留的那一份。见文件头的推导与不变式。
export const RESIDENT_RATIO = 0.35;

const root = path.resolve(import.meta.dirname, "..");
const indexFile = path.join(root, "resources", "index.json");
const registryFile = path.join(root, "workflows", "registry.json");

// ComfyUI loader 上「这个节点的这个输入是一个权重文件名」的完整清单。
const LOADER_INPUTS = new Set([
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
]);

export function normalizeSlashes(value) {
  return String(value || "").replace(/\\/g, "/");
}

export function baseName(value) {
  const text = normalizeSlashes(value);
  const cut = text.lastIndexOf("/");
  return cut === -1 ? text : text.slice(cut + 1);
}

function isWeight(resource) {
  return Boolean(resource) && (resource.type === undefined || resource.type === null || resource.type === "model");
}

// 一个工作流会加载的全部工作流文件：主文件 + 各变体 + 各档位各精度的文件。
export function workflowFilesOf(entry) {
  const files = [entry.file];
  for (const variant of Object.values(entry.variants || {})) if (variant?.file) files.push(variant.file);
  for (const tier of Object.values(entry.tiers || {})) {
    for (const file of Object.values(tier?.files || {})) if (file) files.push(file);
  }
  return [...new Set(files.filter(Boolean))];
}

function readWorkflow(file) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, "workflows", file), "utf8"));
  } catch {
    // 可能不存在：workflows/h3-fast-draft.json 是按机器生成的，.gitignore 排除了它。
    // 这时只剩功能包的 workflowDependencies 可用，绝不猜。
    return null;
  }
}

function weightIdsOfFile(file, byFileName) {
  const workflow = readWorkflow(file);
  if (!workflow) return [];
  const ids = new Set();
  for (const node of Object.values(workflow)) {
    for (const [input, value] of Object.entries(node?.inputs || {})) {
      if (!LOADER_INPUTS.has(input)) continue;
      if (typeof value !== "string" || !value) continue;
      for (const resource of byFileName.get(baseName(value)) || []) {
        if (isWeight(resource)) ids.add(resource.id);
      }
    }
  }
  return [...ids];
}

/**
 * 一条工作流的全部「配置」。每个配置是一组资源 id。
 *
 * 只保留能算出体积的配置（至少引用到一个清单里的权重）：一条都没有时返回空数组，
 * 调用方据此省略声明。
 */
export function configsOf(entry, { index, byFileName }) {
  const declared = [];
  for (const pack of index.packs || []) {
    const list = pack?.workflowDependencies?.[entry.id];
    if (Array.isArray(list)) declared.push(...list);
  }
  const byId = new Map((index.resources || []).map((resource) => [resource.id, resource]));
  const declaredWeights = declared.filter((id) => isWeight(byId.get(id)));
  if (declaredWeights.length) {
    // 依赖登记就是「这条工作流自己那套配置」，不再按文件拆分。
    return [{ source: `workflowDependencies[${declaredWeights.length}]`, ids: declaredWeights }];
  }
  const configs = [];
  for (const file of workflowFilesOf(entry)) {
    const ids = weightIdsOfFile(file, byFileName);
    if (ids.length) configs.push({ source: `workflow ${file}`, ids });
  }
  return configs;
}

export function deriveDeclarations({ index, registry }) {
  const byId = new Map((index.resources || []).map((resource) => [resource.id, resource]));
  const byFileName = new Map();
  for (const resource of index.resources || []) {
    if (!resource?.target) continue;
    const name = baseName(resource.target);
    if (!byFileName.has(name)) byFileName.set(name, []);
    byFileName.get(name).push(resource);
  }
  const bytesOf = (ids) => ids.reduce((sum, id) => sum + (Number(byId.get(id)?.size) || 0), 0);

  return (registry.workflows || []).map((entry) => {
    const configs = configsOf(entry, { index, byFileName });
    if (!configs.length) {
      return { id: entry.id, configs: [], weightGib: 0, minMemoryGb: undefined };
    }
    // 最轻的那套配置决定门槛。
    const lightest = configs
      .map((config) => ({ ...config, bytes: bytesOf(config.ids) }))
      .sort((left, right) => left.bytes - right.bytes)[0];
    const weightGib = lightest.bytes / GiB;
    return {
      id: entry.id,
      configs: configs.map((config) => ({ ...config, gib: Number((bytesOf(config.ids) / GiB).toFixed(2)) })),
      lightest: lightest.source,
      weightGib,
      minMemoryGb: weightGib > 0 ? Math.ceil(weightGib * RESIDENT_RATIO) : undefined,
    };
  });
}

function main() {
  const index = JSON.parse(fs.readFileSync(indexFile, "utf8"));
  const registry = JSON.parse(fs.readFileSync(registryFile, "utf8"));
  const derived = deriveDeclarations({ index, registry });
  const write = process.argv.includes("--write");

  for (const row of derived) {
    const value = row.minMemoryGb === undefined ? "(省略)" : String(row.minMemoryGb);
    const note = row.minMemoryGb === undefined ? "清单里查不到权重" : `${row.weightGib.toFixed(2)} GiB × ${RESIDENT_RATIO}（${row.lightest}）`;
    console.log(`${row.id.padEnd(34)} min=${value.padEnd(6)} ${note}`);
  }

  if (!write) {
    console.log("\n（只读；加 --write 写回注册表）");
    return;
  }
  const values = new Map(derived.map((row) => [row.id, row.minMemoryGb]));
  for (const entry of registry.workflows) {
    if (!values.has(entry.id)) continue;
    const value = values.get(entry.id);
    if (value === undefined) delete entry.minMemoryGb;
    else entry.minMemoryGb = value;
  }
  fs.writeFileSync(registryFile, `${JSON.stringify(registry, null, 2)}\n`, "utf8");
  console.log(`\n已写回 ${path.relative(root, registryFile)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
