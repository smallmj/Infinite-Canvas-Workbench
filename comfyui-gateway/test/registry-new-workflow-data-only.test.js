import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { createResourceManager } from "../src/resources.js";
import { availabilityAction, availabilityKind, platformProblems } from "../src/platform-availability.js";

// ── AC「新增一条工作流只需要加数据即可获得正确结论」──────────────────────────────
//
// 这条 AC 的检验方式是把整条链路当成**数据驱动的**黑盒：
// 造一条只带声明的注册表条目（外加它引用的工作流文件与资源），
// 不碰任何判定代码，看它是否能自己走到正确结论。
//
// 两个 seam：
//   1. `platformProblems` / `availabilityKind` —— 判定层：从声明 + 执行端事实到四态；
//   2. `POST /api/resources/plan`（经 `createResourceManager`）—— 资源层：
//      从工作流 id 到「要装什么」，以及 CUDA 专属运行库不进清单。
//
// 这是**新造的场景**，不是现有注册表的回放：新增工作流的作者能照着这两个用例
// 判断「我是不是只需要写数据」。

const GiB = 1024 ** 3;

// 一份只带声明的新工作流：GPU 上才跑、要 16 GiB、依赖两个权重 + 一个 CUDA 专属运行库
// + 一个纯 Python 依赖 + 一个自定义节点。
const NEW_WORKFLOW_ID = "image-brand-new-probe";
const NEW_ENTRY = {
  id: NEW_WORKFLOW_ID,
  name: NEW_WORKFLOW_ID,
  type: "image",
  // 只有这三行是「新作者必须写的东西」：工作流文件、后端、最小内存。
  file: "brand-new.json",
  requiresBackend: "cuda",
  minMemoryGb: 16,
};

const CUDA_ONLY_PIP = {
  id: "brand_new_cuda_runtime",
  type: "pip",
  module: "sageattention_probe",
  label: "CUDA 专属注意力运行库",
  target: "LLM/sageattention_probe",
  // win_amd64 + cu 轮：这台 mac 装了也没有实现，只有 Windows/NVIDIA 上能跑。
  wheelMatrix: [
    { python: ">=3.10", torch: ">=2.10.0", cuda: "13.0", url: "https://example.test/sageattention_probe-1.0%2Bcu130-cp310-abi3-win_amd64.whl" },
  ],
};

// 纯 Python 依赖：同样进不了「CUDA 专属」的黑名单，必须在 mac 上照常可见。
const PURE_PIP = {
  id: "brand_new_pure_dep",
  type: "pip",
  module: "einops",
  label: "纯 Python 依赖",
  target: "LLM/brand_new_pure_dep",
  wheelMatrix: [{ url: "https://example.test/einops-0.8.1-py3-none-any.whl" }],
};

const WEIGHT = {
  id: "brand_new_weight",
  type: "model",
  label: "新工作流底模",
  target: "diffusion_models/brand_new.safetensors",
  size: 8 * GiB,
  sources: [{ url: "https://www.modelscope.cn/datasets/x/resolve/master/brand_new.safetensors" }],
};

const INDEX = {
  schema: 1,
  version: "brand-new",
  resources: [WEIGHT, CUDA_ONLY_PIP, PURE_PIP],
  packs: [
    {
      id: "brand-new",
      label: "新工作流",
      workflows: [NEW_WORKFLOW_ID],
      resources: [WEIGHT.id, CUDA_ONLY_PIP.id, PURE_PIP.id],
      workflowDependencies: { [NEW_WORKFLOW_ID]: [WEIGHT.id, CUDA_ONLY_PIP.id, PURE_PIP.id] },
    },
  ],
};

let tempDir;
let manager;

before(async () => {
  tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "brand-new-workflow-"));
  const resourcesDir = path.join(tempDir, "resources");
  await fsp.mkdir(resourcesDir, { recursive: true });
  await fsp.writeFile(path.join(resourcesDir, "index.json"), JSON.stringify(INDEX), "utf8");
  const comfy = path.join(tempDir, "ComfyUI");
  await fsp.mkdir(path.join(comfy, "models", "diffusion_models"), { recursive: true });
  // 平台判定必须可注入，这正是「mac 上判平台缺口、Windows 上不判」的可测性来源。
  manager = createResourceManager({
    config: {
      rootDir: tempDir,
      dataDir: path.join(tempDir, "data"),
      comfyDir: comfy,
      comfyWorkflowsDir: "",
      resourcesIndexUrl: "",
      resourcesFetchTimeoutMs: 500,
      resourceConcurrency: 1,
    },
    setup: { loaderOptions: () => ({}), status: () => ({ comfyReachable: true }), scan: async () => ({}) },
    logger: null,
    platform: () => "darwin",
  });
  await manager.init();
});

after(async () => {
  if (tempDir) await fsp.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ── seam 1：判定层 ────────────────────────────────────────────────────────────

test("a brand-new declaration gets the right conclusion without touching the decision code", () => {
  // 三个执行端身份：MPS（后端不对）、8 GiB CUDA（内存不够）、24 GiB CUDA（能跑）。
  const mps = { system: { os: "posix" }, devices: [{ type: "mps", vram_total: 64 * GiB }] };
  const smallCuda = { system: { os: "nt" }, devices: [{ type: "cuda", vram_total: 8 * GiB }] };
  const bigCuda = { system: { os: "nt" }, devices: [{ type: "cuda", vram_total: 24 * GiB }] };

  const onMps = platformProblems(NEW_ENTRY, mps);
  assert.equal(onMps.length, 1);
  assert.equal(onMps[0].code, "backend");
  assert.equal(availabilityKind({ available: false }, onMps), "platform-gap");
  assert.equal(availabilityAction("platform-gap"), "switch-backend");

  const onSmall = platformProblems(NEW_ENTRY, smallCuda);
  assert.equal(onSmall.length, 1);
  assert.equal(onSmall[0].code, "memory");
  assert.equal(onSmall[0].minMemoryGb, 16);
  assert.equal(availabilityKind({ available: false }, onSmall), "platform-gap");

  // 后端与内存都对得上时没有任何平台缺口：结论落到「可用」。
  assert.deepEqual(platformProblems(NEW_ENTRY, bigCuda), []);
  assert.equal(availabilityKind({ available: true }, []), "available");
});

test("the same brand-new declaration is also a resource gap when the weights are missing", () => {
  // 平台对得上、权重没装：这是资源缺口，不是平台缺口 —— 两类缺口的区分同样由数据决定。
  const bigCuda = { system: { os: "nt" }, devices: [{ type: "cuda", vram_total: 24 * GiB }] };
  const problems = [
    ...platformProblems(NEW_ENTRY, bigCuda),
    { type: "model", message: "缺少 新工作流底模" },
  ];
  assert.equal(availabilityKind({ available: false }, problems), "resource-gap");
  assert.equal(availabilityAction("resource-gap"), "install-resources");
});

// ── seam 2：资源层（plan）──────────────────────────────────────────────────────

test("on mac a CUDA-only runtime is a platform gap and never enters the install list", async () => {
  const plan = manager.plan({ workflows: [NEW_WORKFLOW_ID] });
  const ids = plan.entries.map((entry) => entry.id);
  // CUDA 专属运行库不进清单：装了也跑不了，排进队列只会让用户等一次注定失败。
  assert.equal(ids.includes(CUDA_ONLY_PIP.id), false, `plan 里不该有 CUDA 专属运行库：${ids.join(",")}`);
  assert.deepEqual(
    (plan.platformGaps || []).map((gap) => gap.id),
    [CUDA_ONLY_PIP.id],
    "它必须出现在 platformGaps 里，界面才有东西可以解释",
  );
  // 纯 Python 依赖照常可见 —— 「CUDA 专属」不是一刀切掉所有运行库。
  assert.ok(ids.includes(PURE_PIP.id), `纯 Python 依赖应该在清单里：${ids.join(",")}`);
  assert.ok(ids.includes(WEIGHT.id), "权重当然要在清单里");
  // 平台缺口不计入待下载体积：清单里那两项的体积之和就是全部，没有第三项偷偷加进去。
  const listedBytes = plan.entries
    .filter((entry) => entry.selected)
    .reduce((sum, entry) => sum + (Number(entry.size) || 0), 0);
  assert.equal(plan.totalBytes, listedBytes, "totalBytes 只能来自清单里的项");
  // 具体数字更好盯：权重 8 GiB + 纯 Python 轮 0 字节，CUDA 那项一行都不能进。
  assert.equal(plan.totalBytes, WEIGHT.size, "总体积只该是「权重 + 纯 Python 依赖」的体积");
});

test("the same index on Windows keeps the CUDA runtime in the list", async () => {
  // 回归基线：Windows 是唯一既有行为，一行不改。
  const windowsManager = createResourceManager({
    config: {
      rootDir: tempDir,
      dataDir: path.join(tempDir, "data-windows"),
      comfyDir: path.join(tempDir, "ComfyUI"),
      comfyWorkflowsDir: "",
      resourcesIndexUrl: "",
      resourcesFetchTimeoutMs: 500,
      resourceConcurrency: 1,
    },
    setup: { loaderOptions: () => ({}), status: () => ({ comfyReachable: true }), scan: async () => ({}) },
    logger: null,
    platform: () => "win32",
  });
  await windowsManager.init();
  const plan = windowsManager.plan({ workflows: [NEW_WORKFLOW_ID] });
  const ids = plan.entries.map((entry) => entry.id);
  assert.ok(ids.includes(CUDA_ONLY_PIP.id), "Windows 上这条运行库必须照旧出现在清单里");
  assert.deepEqual(plan.platformGaps, [], "Windows 上不该有平台缺口");
});
