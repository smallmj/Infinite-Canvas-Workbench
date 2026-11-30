import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { createResourceManager } from "../src/resources.js";

// AC「CUDA 专属运行库在 mac 上不出现在可安装项里」—— 用**真实索引**验，
// 不用合成数据：合成数据只能证明「逻辑写了」，证明不了「上架的资源真的被判对了」。
//
// 这条 AC 的落点在工单 #7/#8（`pipPlatformGap` + 安装清单过滤），本来就成立。
// 本工单补的是它**对有平台声明的工作流同样成立**：一旦某个工作流的可用性结论
// 已经被 `requiresBackend` / `minMemoryGb` 影响，它的一键装齐清单要么照旧过滤掉
// CUDA 专属运行库，要么用户在「平台缺口」和「安装清单」两处看到互相矛盾的结论。
//
// Windows 一并钉住：平台过滤不许把既有基线改坏（那是唯一回归基线）。

const root = path.resolve(import.meta.dirname, "..");
const indexFile = path.join(root, "resources", "index.json");

// 真实索引里只发给 Windows 的预编译轮（win_amd64），以及真正的纯 Python 轮。
// 硬编码这两组 id 是刻意的：它们一旦从「仅 Windows」变成「有 mac 轮」，
// 这条用例会红，提醒把断言跟着更新，而不是悄悄失去约束力。
const WINDOWS_ONLY_RUNTIMES = ["sage_h3", "seedvr2_dep_opencv", "prompt_llama_python"];
const PURE_PYTHON_RUNTIMES = ["seedvr2_dep_diffusers", "seedvr2_dep_rotary", "seedvr2_dep_omegaconf", "seedvr2_dep_einops"];

// 有平台声明、且依赖运行库的工作流：H3 系列（sage_h3）与超分（seedvr2 依赖）。
const DECLARED_WORKFLOWS = ["video-h3-ref2va", "video-h3-ref2va-novdn", "image-seedvr2-upscale", "video-seedvr2-upscale"];

let tempDir;
let index;
let registry;

async function managerOn(platform, label) {
  const comfy = path.join(tempDir, `ComfyUI-${label}`);
  await fsp.mkdir(path.join(comfy, "models", "diffusion_models"), { recursive: true });
  const manager = createResourceManager({
    config: {
      rootDir: tempDir,
      dataDir: path.join(tempDir, `data-${label}`),
      comfyDir: comfy,
      comfyWorkflowsDir: "",
      resourcesIndexPath: indexFile,
      resourcesIndexUrl: "",
      resourcesFetchTimeoutMs: 500,
      resourceConcurrency: 1,
    },
    setup: { loaderOptions: () => ({}), status: () => ({ comfyReachable: true }), scan: async () => ({}) },
    logger: null,
    platform: () => platform,
  });
  await manager.init();
  return manager;
}

before(async () => {
  tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "declared-mac-install-"));
  index = JSON.parse(await fsp.readFile(indexFile, "utf8"));
  registry = JSON.parse(await fsp.readFile(path.join(root, "workflows", "registry.json"), "utf8"));
});

after(async () => {
  if (tempDir) await fsp.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("the runtime ids under test still exist in the shipped index", () => {
  const ids = new Set((index.resources || []).map((resource) => resource.id));
  for (const id of [...WINDOWS_ONLY_RUNTIMES, ...PURE_PYTHON_RUNTIMES]) {
    assert.ok(ids.has(id), `${id} 已不在索引里：这条用例要跟着改，不能让它静默失去约束力`);
  }
  // 这几条「仅 Windows」的判定依据：轮子文件名里带 win_amd64。
  for (const id of WINDOWS_ONLY_RUNTIMES) {
    const resource = index.resources.find((item) => item.id === id);
    const urls = [
      ...(resource.wheelMatrix || []).map((entry) => entry.url),
      ...Object.values(resource.wheels || {}),
    ].filter(Boolean);
    assert.ok(urls.length, `${id} 应该带预编译轮`);
    assert.ok(urls.every((url) => /win_amd64/.test(decodeURIComponent(url))), `${id} 的轮子应该全是 win_amd64：${urls.join(", ")}`);
  }
});

test("on mac a declared workflow's install list carries no CUDA-only runtime", async () => {
  const manager = await managerOn("darwin", "mac");
  for (const workflowId of DECLARED_WORKFLOWS) {
    const entry = registry.workflows.find((item) => item.id === workflowId);
    assert.ok(entry, `${workflowId} 应该在注册表里`);
    assert.ok(entry.requiresBackend || Number.isFinite(entry.minMemoryGb), `${workflowId} 应当带平台声明，否则这条用例没验到本工单的东西`);

    const plan = manager.plan({ workflows: [workflowId] });
    const listed = new Set(plan.entries.map((item) => item.id));
    const gapped = new Set((plan.platformGaps || []).map((gap) => gap.id));

    for (const id of WINDOWS_ONLY_RUNTIMES) {
      assert.equal(listed.has(id), false, `${workflowId} 的 mac 清单里不该有 CUDA/Windows 专属运行库 ${id}`);
    }
    // 反过来：真被这个工作流依赖的那些，必须在 platformGaps 里说明原因，不能凭空消失。
    const depended = (index.packs || [])
      .flatMap((pack) => pack?.workflowDependencies?.[workflowId] || [])
      .filter((id) => WINDOWS_ONLY_RUNTIMES.includes(id));
    for (const id of depended) {
      assert.ok(gapped.has(id), `${workflowId} 依赖的 ${id} 在 mac 上是平台缺口，必须在 platformGaps 里给出原因`);
    }
  }
});

test("on mac the pure-Python dependencies of the same workflows stay visible", async () => {
  const manager = await managerOn("darwin", "mac-pure");
  const plan = manager.plan({ workflows: ["image-seedvr2-upscale"] });
  const listed = new Set(plan.entries.map((item) => item.id));
  // 「CUDA 专属不要进清单」不等于「运行库都不要进清单」：纯 Python 轮 mac 上照常可装。
  for (const id of PURE_PYTHON_RUNTIMES) {
    assert.ok(listed.has(id), `纯 Python 依赖 ${id} 应该出现在 mac 的安装清单里`);
    assert.equal((plan.platformGaps || []).some((gap) => gap.id === id), false, `${id} 不是平台缺口`);
  }
});

test("on Windows every dependency is still listed and nothing is reclassified", async () => {
  const manager = await managerOn("win32", "win");
  for (const workflowId of DECLARED_WORKFLOWS) {
    const plan = manager.plan({ workflows: [workflowId] });
    const listed = new Set(plan.entries.map((item) => item.id));
    const depended = (index.packs || [])
      .flatMap((pack) => pack?.workflowDependencies?.[workflowId] || [])
      .filter((id) => WINDOWS_ONLY_RUNTIMES.includes(id) || PURE_PYTHON_RUNTIMES.includes(id));
    for (const id of depended) {
      assert.ok(listed.has(id), `Windows 是回归基线：${workflowId} 的清单里必须还有 ${id}`);
    }
    assert.deepEqual(plan.platformGaps || [], [], "Windows 上不该有任何平台缺口");
  }
});

test("the plan explains the mac gap instead of silently dropping the item", async () => {
  const manager = await managerOn("darwin", "mac-reason");
  const plan = manager.plan({ workflows: ["video-h3-ref2va"] });
  const gap = (plan.platformGaps || []).find((item) => item.id === "sage_h3");
  assert.ok(gap, "sage_h3 应该是 mac 上的平台缺口");
  assert.match(gap.reason, /win_amd64|Windows/, `缺口原因要能让用户对上号：${gap.reason}`);
  // 缺口不计入待下载体积：那一项根本不会被下载。
  const listed = plan.entries.map((item) => item.id);
  assert.equal(listed.includes("sage_h3"), false);
  assert.ok(plan.totalBytes >= 0);
});
