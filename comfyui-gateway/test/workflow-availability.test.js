import assert from "node:assert/strict";
import test from "node:test";

import { workflowAvailabilityProblem } from "../src/workflow-availability.js";

const entry = { id: "image-qwen21", name: "Qwen Image 2.1" };

test("blocks an unavailable workflow with its concrete problems", () => {
  const setup = {
    workflowStatus: () => ({ available: false, problems: [{ type: "model", message: "缺少 diffusion_models/qwen.safetensors" }] }),
  };
  const problem = workflowAvailabilityProblem(setup, entry);
  assert.equal(problem.code, "workflow_unavailable");
  assert.match(problem.message, /qwen\.safetensors/);
  assert.equal(problem.details.workflowId, entry.id);
});

test("blocks only the unavailable variant and keeps other modes usable", () => {
  const setup = {
    workflowStatus: () => ({
      available: true,
      problems: [],
      variants: { edit: { available: true, problems: [] }, outpaint: { available: false, problems: [{ message: "缺少 outpaint LoRA" }] } },
    }),
  };
  assert.equal(workflowAvailabilityProblem(setup, entry, { mode: "edit" }), null);
  const problem = workflowAvailabilityProblem(setup, entry, { mode: "outpaint" });
  assert.equal(problem.code, "workflow_mode_unavailable");
  assert.match(problem.message, /outpaint LoRA/);
  assert.equal(problem.details.mode, "outpaint");
});

test("allows hidden upscale tools and unknown modes without blocking", () => {
  const setup = { workflowStatus: () => ({ available: false, problems: [{ message: "missing" }] }) };
  assert.equal(workflowAvailabilityProblem(setup, entry, { allowUnavailable: true }), null);
  const available = { workflowStatus: () => ({ available: true, problems: [], variants: {} }) };
  assert.equal(workflowAvailabilityProblem(available, entry, { mode: "other" }), null);
});

test("is a no-op only when setup exposes no status provider", () => {
  assert.equal(workflowAvailabilityProblem({}, entry), null);
  const checking = workflowAvailabilityProblem({ workflowStatus: () => ({ available: false, checking: true, problems: [{ message: "正在扫描" }] }) }, entry);
  assert.equal(checking.code, "workflow_checking");
  assert.match(checking.message, /正在检查可用性/);
});

test("a platform gap tells the user to switch backend, not to install resources", () => {
  const setup = {
    workflowStatus: () => ({
      available: false,
      kind: "platform-gap",
      problems: [{ type: "platform-gap", code: "backend", message: "该工作流需要 CUDA 执行端，当前执行端是 MPS" }],
    }),
  };
  const problem = workflowAvailabilityProblem(setup, entry);
  assert.equal(problem.code, "workflow_platform_gap");
  assert.match(problem.message, /CUDA/);
  // 两类缺口的动作不同：平台缺口绝不引导去资源中心。
  assert.doesNotMatch(problem.message, /资源中心/);
  assert.match(problem.message, /权重变体|执行端/);
  assert.equal(problem.details.kind, "platform-gap");
  assert.equal(problem.details.action, "switch-backend");
});

test("a resource gap keeps pointing at the resource center", () => {
  const setup = {
    workflowStatus: () => ({
      available: false,
      kind: "resource-gap",
      problems: [{ type: "model", message: "缺少模型 UNETLoader.unet_name=x.safetensors" }],
    }),
  };
  const problem = workflowAvailabilityProblem(setup, entry);
  assert.equal(problem.code, "workflow_unavailable");
  assert.match(problem.message, /资源中心/);
  assert.equal(problem.details.kind, "resource-gap");
});

test("a restart-needed workflow says restart, and does not pretend a download helps", () => {
  const setup = {
    workflowStatus: () => ({
      available: false,
      kind: "restart-needed",
      problems: [{ type: "restart", message: "模型已在本机，但 ComfyUI 尚未加载" }],
    }),
  };
  const problem = workflowAvailabilityProblem(setup, entry);
  assert.equal(problem.code, "workflow_restart_needed");
  assert.match(problem.message, /重启/);
  assert.doesNotMatch(problem.message, /资源中心/);
});

// 内部工具的不完整不是「用户该去装」：它缺的东西没有任何可安装来源，
// 所以文案不能把用户指向资源中心，接口也要给出不同的 code，让调用方分辨。
test("an internal tool's gap does not send the user to the resource center", () => {
  const setup = {
    workflowStatus: () => ({
      available: false,
      kind: "internal",
      action: null,
      problems: [{ type: "node", message: "缺少节点 TESpeedQwenImage21（节点 12）" }],
    }),
  };
  const problem = workflowAvailabilityProblem(setup, { id: "image-scene3d-seam", name: "Qwen 接缝带修复（内部）" });
  assert.equal(problem.code, "workflow_internal");
  assert.doesNotMatch(problem.message, /资源中心/);
  assert.doesNotMatch(problem.message, /去装/);
  // 缺什么仍然要说清楚，方便排查的人一眼看到根因；也不能反过来指挥
  // 「请走公开功能」——调用方可能正是那个公开功能。
  assert.match(problem.message, /TESpeedQwenImage21/);
  assert.match(problem.message, /内部工具/);
  assert.doesNotMatch(problem.message, /请通过/);
  assert.equal(problem.details.kind, "internal");
  assert.equal(problem.details.action, null);
});

// 内部工具「齐了」的时候不能因为它的身份而被拦下：3D 场景链要真的能跑。
// internal 只改变「不齐时怎么解释」，不改变「齐了就能用」。
test("a complete internal tool is not blocked by its internal status", () => {
  const setup = { workflowStatus: () => ({ available: true, internal: true, kind: "internal", action: null, problems: [] }) };
  assert.equal(workflowAvailabilityProblem(setup, { id: "image-scene3d-seam", name: "seam" }), null);
});
