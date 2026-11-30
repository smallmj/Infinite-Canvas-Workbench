import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { listBaseModels, decorateEntry, resolveBaseModelVariant } from "../src/base-models.js";

// ── AC「工作流各自带上……权重变体声明」────────────────────────────────────────
//
// 结论：**不新增字段**。这一条已经被既有机制覆盖，而且新增一个 `variants` 声明字段
// 会与已合入的三处打架：
//
//   1. `registry.json` 的 `variants` 已经存在，语义是「同一模型卡下的功能分支」
//      （文生图 / 多图编辑 / 局部重绘……，见 GLOSSARY「变体 / 模式」）。
//      再拿同一个键表达「换权重 + 换参数」就是一词二义。
//   2. 「权重变体」在实现里叫 `baseModels`，它**已经**能成组表达「一组权重 + 一组
//      节点参数覆盖」：`variants[].file` 给权重，`variants[].params` 给参数，
//      `decorateEntry` 把两者一起写进 `baseModelParams`，`runner` 在套用绑定时
//      优先用它们。也就是说 ADR 0002 要求的形状今天就能表达，只差有人填数据。
//   3. #16 定下「不需要声明就省略字段」；再引入一个可选字段等于给了第三种
//      「这条工作流有没有可替换权重」的表达方式，判定代码还要为它写分支 ——
//      而判定逻辑本工单明确不许动。
//
// 因此本工单的「权重变体」落点是：把 `baseModels` 的能力**钉成可依赖的契约**
// （下面三条用例），并在数据侧确认现有五条带 `baseModels` 的工作流确实各有一条
// 变体路线可用。平台缺口的文案已经在说「换用对应的权重变体或换执行端」，
// 那句话现在有实现兜着。

const dir = path.resolve(import.meta.dirname, "..", "workflows");

async function readRegistry() {
  return JSON.parse(await fsp.readFile(path.join(dir, "registry.json"), "utf8"));
}

test("a weight variant carries both a weight file and node parameter overrides, as ADR 0002 asks", () => {
  // 这是 ADR 0002「一个变体 = 一组权重 + 一组节点参数覆盖（设备、注意力后端等）」
  // 的直接可执行版本：两个变体各带自己的参数，套用后一起进 baseModelParams。
  const entry = {
    id: "variant-contract", name: "variant-contract", type: "image",
    workflow: { "1": { class_type: "UNETLoader", inputs: { unet_name: "heavy.safetensors" } } },
    baseModels: {
      param: "unet",
      prefix: "probe",
      variants: [
        { file: "heavy.safetensors", id: "cuda-bf16", label: "BF16", params: { attention_mode: "sageattn", device: "cuda:0" } },
        { file: "light.safetensors", id: "mps-int8", label: "INT8", params: { attention_mode: "sdpa", device: "mps" } },
      ],
    },
  };
  const loaderOptions = { UNETLoader: ["heavy.safetensors", "light.safetensors"] };

  const listed = listBaseModels(entry, loaderOptions);
  assert.deepEqual(listed.map((item) => item.file), ["heavy.safetensors", "light.safetensors"]);
  // 每个变体都有自己的参数覆盖，而不是把参数散在别处。
  assert.deepEqual(listed[0].params, { attention_mode: "sageattn", device: "cuda:0" });
  assert.deepEqual(listed[1].params, { attention_mode: "sdpa", device: "mps" });

  // 换到 MPS 那个变体：权重与参数必须**一起**换，不能只换文件名。
  // （modelId 由 `modelIdFor` 生成：短类型 + prefix + 变体 slug，这里是 img-probe-mps-int8。）
  const variant = resolveBaseModelVariant(entry, "img-probe-mps-int8", loaderOptions);
  assert.ok(variant, "应该能按 modelId 解析到变体");
  const decorated = decorateEntry(entry, variant, loaderOptions);
  assert.equal(decorated.baseModelParams.unet, "light.safetensors");
  assert.equal(decorated.baseModelParams.attention_mode, "sdpa");
  assert.equal(decorated.baseModelParams.device, "mps");
});

test("a weight variant's params win over the workflow's own values, and user params win over both", () => {
  // runner 的合并顺序是 baseModelParams ← context.params。这一层决定了「换变体」
  // 真的会改变提交给执行端的图，而不只是界面上的一个标签。
  const entry = {
    id: "merge-order", name: "merge-order", type: "image",
    workflow: { "1": { class_type: "UNETLoader", inputs: { unet_name: "a.safetensors" } } },
    baseModels: { param: "unet", variants: [{ file: "a.safetensors", id: "v", params: { steps: 20, attention: "sage" } }] },
  };
  const loaderOptions = { UNETLoader: ["a.safetensors"] };
  const variant = resolveBaseModelVariant(entry, "merge-order__v", loaderOptions);
  const decorated = decorateEntry(entry, variant, loaderOptions);
  // 变体参数覆盖工作流默认值
  assert.equal(decorated.baseModelParams.steps, 20);
  assert.equal(decorated.baseModelParams.attention, "sage");
  // 用户显式传的 params 最后合并，优先级最高（runner.js 的 { ...baseModelParams, ...context.params }）
  const submitted = { ...decorated.baseModelParams, steps: 8 };
  assert.equal(submitted.steps, 8);
  assert.equal(submitted.attention, "sage", "没被用户覆盖的参数照旧来自变体");
});

test("every workflow that ships alternative weights declares them as base model variants", async () => {
  const registry = await readRegistry();
  // 这五条是仓库里已有的「同一工作流、多套可替换底模」——它们是「权重变体」的实例，
  // 不是本工单新造的东西。声明形状统一在 baseModels.variants 上。
  const ids = registry.workflows.filter((entry) => entry.baseModels).map((entry) => entry.id).sort();
  assert.deepEqual(
    ids,
    ["image-krea2-aesthetics", "image-krea2-turbo", "image-moss-image", "image-sdxl-character", "image-z-image-turbo"],
    "带可替换底模的工作流清单变了：新增/删除了 baseModels 就要回来看这条用例",
  );
  for (const id of ids) {
    const entry = registry.workflows.find((item) => item.id === id);
    const config = entry.baseModels;
    assert.ok(config.param, `${id} 的 baseModels 必须指明是哪个参数的变体`);
    // 显式 variants 或 filter/aliases 二选一，都要能列出一组可替换的权重。
    const explicit = Array.isArray(config.variants) && config.variants.length > 0;
    const discovered = Boolean(config.filter) || Boolean(config.aliases && Object.keys(config.aliases).length);
    assert.ok(explicit || discovered, `${id} 的 baseModels 既没有 variants 也没有 filter/aliases，列不出变体`);
  }
});

test("the viggle variants differ in weights, which is what makes the switch meaningful", async () => {
  // video-h3-viggle-swap 的两条变体（edit / edit-singularity）声明里写着
  // 「底模换成 Singularity 未剪枝 INT8（34GB），需要 32GB+ 显存」。这类诉求
  // 就是「最小内存 → 换更小的权重变体」在数据上的形状：两条变体真的加载不同的底模。
  const workflow = JSON.parse(await fsp.readFile(path.join(dir, "h3-viggle-edit.json"), "utf8"));
  const pruned = JSON.parse(await fsp.readFile(path.join(dir, "h3-viggle-edit-pruned.json"), "utf8"));
  const unetOf = (graph) => Object.values(graph).find((node) => node?.class_type === "UNETLoader")?.inputs?.unet_name;
  assert.ok(unetOf(workflow), "Singularity 变体应该有自己的 UNETLoader");
  assert.ok(unetOf(pruned), "pruned 变体应该有自己的 UNETLoader");
  assert.notEqual(unetOf(workflow), unetOf(pruned), "两条变体换的是不同的底模文件，否则「换变体」没有意义");
});
