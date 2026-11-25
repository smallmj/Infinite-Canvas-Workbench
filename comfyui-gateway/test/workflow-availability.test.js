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
