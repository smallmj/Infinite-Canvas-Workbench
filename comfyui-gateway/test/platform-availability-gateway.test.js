import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { createMockComfyServer } from "../mock/comfyui-mock.mjs";
import { createGatewayApp } from "../src/server.js";

process.env.DISABLE_NODE_BOOTSTRAP = "1";

const root = path.resolve(import.meta.dirname, "..");
const GiB = 1024 ** 3;

// 只用来对账的合成工作流：依赖 mock 的 @object_info 里确实存在的 loader，
// 用「不存在的权重」制造资源缺口，好让「资源」与「平台」两条路在同一张表里分辨得开。
const missingWeights = {
  "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "not-installed.safetensors" } },
  "2": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
  "3": { class_type: "KSampler", inputs: { seed: 0, steps: 4, cfg: 1, sampler_name: "euler", scheduler: "normal", denoise: 1 } },
  "4": { class_type: "SaveImage", inputs: { filename_prefix: "mock" } },
};

const REGISTRY = {
  version: 1,
  workflows: [
    { id: "video-relayvsr-probe", name: "video-relayvsr-probe", type: "video", file: "probe-cuda-only.json", requiresBackend: "cuda" },
    // 只声明 cuda 但声明了比任何执行端都大的内存：用来验内存缺口与后端缺口分开报。
    { id: "video-big-memory-probe", name: "video-big-memory-probe", type: "video", file: "probe-any.json", requiresBackend: "cuda", minMemoryGb: 999 },
    { id: "image-any-probe", name: "image-any-probe", type: "image", file: "probe-any.json" },
    // 放大工具走的是另一条出口（/api/upscale/workflows），必须表达同一套四态。
    { id: "image-seedvr2-probe", name: "image-seedvr2-probe", type: "image", category: "upscale", file: "probe-any.json", requiresBackend: "cuda" },
    // 内部工具：用户没有直接入口，靠公开工作流间接触达；它缺的节点没有任何可安装来源。
    { id: "image-internal-probe", name: "image-internal-probe", type: "image", file: "probe-internal.json", hidden: true, internal: true },
  ],
};

let tempDir;
let mock;
let gatewayServer;
let baseUrl;

async function mount(platform) {
  if (mock) await mock.stop();
  if (gatewayServer) await new Promise((resolve) => gatewayServer.close(resolve));
  mock = createMockComfyServer({ port: 0, delayMs: 20, quiet: true, platform });
  await mock.start();
  const { app, setup } = await createGatewayApp({
    comfyUrl: mock.url,
    workflowDir: path.join(tempDir, "workflows"),
    dataDir: path.join(tempDir, "data"),
    outputDir: path.join(tempDir, "data", "outputs"),
    publicBaseUrl: "http://127.0.0.1:18199",
    corsOrigins: ["http://localhost:3000"],
    requestTimeoutMs: 15000,
    videoTimeoutMs: 15000,
    pollIntervalMs: 50,
  });
  gatewayServer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => gatewayServer.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${gatewayServer.address().port}`;
  await setup.scan();
}

async function workflows() {
  const response = await fetch(`${baseUrl}/api/workflows`);
  assert.equal(response.status, 200);
  return (await response.json()).workflows;
}

async function statusOf(id) {
  const list = await workflows();
  const entry = list.find((item) => item.id === id);
  assert.ok(entry, `workflow ${id} should be listed`);
  return entry.availability;
}

before(async () => {
  tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gateway-platform-"));
  const workflows = path.join(tempDir, "workflows");
  await fsp.mkdir(workflows, { recursive: true });
  await fsp.writeFile(path.join(workflows, "registry.json"), JSON.stringify(REGISTRY, null, 2));
  await fsp.writeFile(path.join(workflows, "probe-cuda-only.json"), JSON.stringify(missingWeights, null, 2));
  await fsp.writeFile(path.join(workflows, "probe-any.json"), JSON.stringify(missingWeights, null, 2));
  // 内部工具缺的是一个「随包也不存在」的节点：装无可装，这正是死路的形状。
  const internalOnly = {
    "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "internal_only_weights.safetensors" } },
    "2": { class_type: "InternalOnlyNode", inputs: { model: ["1", 0] } },
    "3": { class_type: "SaveImage", inputs: { images: ["2", 0], filename_prefix: "mock" } },
  };
  await fsp.writeFile(path.join(workflows, "probe-internal.json"), JSON.stringify(internalOnly, null, 2));
});

after(async () => {
  if (gatewayServer) await new Promise((resolve) => gatewayServer.close(resolve));
  if (mock) await mock.stop();
  if (tempDir) await fsp.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("an MPS executor reports a platform gap on a CUDA-only workflow, and the reason names both sides", async () => {
  await mount({ system: { os: "posix" }, devices: [{ type: "mps", name: "mps (mock)", vram_total: 64 * GiB }] });
  const status = await statusOf("video-relayvsr-probe");
  assert.equal(status.available, false);
  assert.equal(status.kind, "platform-gap");
  const gap = status.problems.find((problem) => problem.type === "platform-gap");
  assert.ok(gap, "platform-gap problem expected");
  assert.equal(gap.code, "backend");
  assert.equal(gap.requiresBackend, "cuda");
  assert.equal(gap.actualBackend, "mps");
  assert.match(gap.message, /CUDA/);
  assert.match(gap.message, /MPS/);
  // 平台缺口不是「去资源中心装」，接口要给出可机读的下一步。
  assert.equal(status.action, "switch-backend");
});

test("the same CUDA-only workflow reports no platform gap against a CUDA executor", async () => {
  await mount({ system: { os: "nt" }, devices: [{ type: "cuda", name: "cuda:0 RTX 4090 (mock)", vram_total: 24 * GiB }] });
  const status = await statusOf("video-relayvsr-probe");
  assert.equal(status.problems.some((problem) => problem.type === "platform-gap"), false);
  // 权重还是缺的：这时应是资源缺口，不是平台缺口。
  assert.equal(status.kind, "resource-gap");
  assert.equal(status.action, "install-resources");
  assert.ok(status.problems.some((problem) => problem.type === "model"));
});

test("a resource gap and a platform gap are distinguishable on the same executor", async () => {
  await mount({ system: { os: "posix" }, devices: [{ type: "mps", name: "mps (mock)", vram_total: 64 * GiB }] });
  const list = await workflows();
  const byId = new Map(list.map((item) => [item.id, item]));
  // 缺权重不声明后端：只能是资源缺口。
  const resource = byId.get("image-any-probe").availability;
  assert.equal(resource.kind, "resource-gap");
  assert.ok(resource.problems.some((problem) => problem.type === "model"));
  // 声明 cuda：平台缺口，且不再把「装了能修」当成结论。
  const platform = byId.get("video-relayvsr-probe").availability;
  assert.equal(platform.kind, "platform-gap");
  assert.notEqual(platform.action, resource.action);
});

test("declared memory below the executor's own reading is a memory platform gap", async () => {
  await mount({ system: { os: "nt" }, devices: [{ type: "cuda", name: "cuda:0 RTX 4090 (mock)", vram_total: 24 * GiB }] });
  const status = await statusOf("video-big-memory-probe");
  const gap = status.problems.find((problem) => problem.type === "platform-gap");
  assert.ok(gap);
  assert.equal(gap.code, "memory");
  assert.equal(gap.minMemoryGb, 999);
});

test("the diagnostic endpoint carries the four states and the two gap subtypes", async () => {
  await mount({ system: { os: "posix" }, devices: [{ type: "mps", name: "mps (mock)", vram_total: 64 * GiB }] });
  const response = await fetch(`${baseUrl}/api/setup/diagnostics?workflowId=video-relayvsr-probe`);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.workflow.kind, "platform-gap");
  assert.equal(data.workflow.action, "switch-backend");
  const gap = data.workflow.problems.find((problem) => problem.type === "platform-gap");
  assert.ok(gap);
  assert.equal(gap.code, "backend");
  assert.equal(gap.requiresBackend, "cuda");
  assert.equal(gap.actualBackend, "mps");
  // 原字段一个不丢：新增字段只能加，不能替换既有白名单。
  assert.ok("message" in gap);
});

test("the upscale listing exposes the same state machine", async () => {
  await mount({ system: { os: "posix" }, devices: [{ type: "mps", name: "mps (mock)", vram_total: 64 * GiB }] });
  const response = await fetch(`${baseUrl}/api/upscale/workflows`);
  assert.equal(response.status, 200);
  const data = await response.json();
  const entry = data.workflows.find((item) => item.id === "image-seedvr2-probe");
  assert.ok(entry, "upscale workflow should be listed");
  assert.equal(entry.available, false);
  assert.equal(entry.kind, "platform-gap");
  assert.equal(entry.action, "switch-backend");
  assert.equal(entry.requiresBackend, "cuda");
});

// 内部工具走的是「公开工作流间接触达」的路：它必须仍在注册表里、仍能被 resolve，
// 但用户面的入口不该把它摆成一张「缺资源、去装」的卡片。
test("an internal workflow stays resolvable but is never presented as an installable gap", async () => {
  await mount({ system: { os: "posix" }, devices: [{ type: "mps", name: "mps (mock)", vram_total: 64 * GiB }] });
  const list = await workflows();
  const internal = list.find((item) => item.id === "image-internal-probe");
  assert.ok(internal, "内部工作流仍要出现在列表里，内部链路按 id resolve 它");
  assert.equal(internal.hidden, true);
  assert.equal(internal.enabled, false, "内部工作流不是用户可勾选的模型项");
  assert.equal(internal.availability.kind, "internal");
  assert.equal(internal.availability.action, null, "内部工具不给「去装」或「换后端」的下一步");

  // 对照：普通工作流缺同样的权重时仍是资源缺口，动作仍是安装。
  const publicEntry = list.find((item) => item.id === "image-any-probe");
  assert.equal(publicEntry.availability.kind, "resource-gap");
  assert.equal(publicEntry.availability.action, "install-resources");
});

test("the missing-node statistics never count an internal tool's unshippable nodes", async () => {
  await mount({ system: { os: "posix" }, devices: [{ type: "mps", name: "mps (mock)", vram_total: 64 * GiB }] });
  const response = await fetch(`${baseUrl}/api/setup/status`);
  assert.equal(response.status, 200);
  const status = (await response.json()).status;
  const all = JSON.stringify(status.missing || {});
  assert.equal(all.includes("InternalOnlyNode"), false, `内部工具缺的节点不该进缺失统计：${all}`);
  assert.equal(all.includes("internal_only_weights"), false);
});
