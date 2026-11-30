import assert from "node:assert/strict";
import test from "node:test";

import {
  availabilityAction,
  availabilityKind,
  describeRuntime,
  normalizeBackend,
  platformProblems,
} from "../src/platform-availability.js";

// 执行端自报事实的两种身份：Apple Silicon 的 MPS 与 NVIDIA 的 CUDA。
// 字段名沿用 ComfyUI /system_stats：system.os、devices[].type、devices[].vram_total（字节）。
const mps = {
  system: { os: "posix", ram_total: 68719476736 },
  devices: [{ name: "mps (mock)", type: "mps", index: 0, vram_total: 68719476736 }],
};
const cuda = {
  system: { os: "nt", ram_total: 68719476736 },
  devices: [{ name: "cuda:0 RTX 4090", type: "cuda", index: 0, vram_total: 25769803776 }],
};
const cudaSmall = {
  system: { os: "nt", ram_total: 34359738368 },
  devices: [{ name: "cuda:0 RTX 3060", type: "cuda", index: 0, vram_total: 8589934592 }],
};
const cpuOnly = {
  system: { os: "posix", ram_total: 17179869184 },
  devices: [{ name: "cpu", type: "cpu", index: 0, vram_total: 0 }],
};

test("a CUDA-only workflow on an MPS executor is a backend platform gap with both sides spelled out", () => {
  const problems = platformProblems({ requiresBackend: "cuda" }, mps);
  assert.equal(problems.length, 1);
  const [problem] = problems;
  assert.equal(problem.type, "platform-gap");
  assert.equal(problem.code, "backend");
  assert.equal(problem.requiresBackend, "cuda");
  assert.equal(problem.actualBackend, "mps");
  assert.match(problem.message, /CUDA/);
  assert.match(problem.message, /MPS/);
  // 平台缺口不能引导用户去装资源：装了也跑不了。
  assert.match(problem.message, /换一台执行端|权重变体/);
  assert.doesNotMatch(problem.message, /资源中心/);
});

test("the same declaration is satisfied by a CUDA executor", () => {
  assert.deepEqual(platformProblems({ requiresBackend: "cuda" }, cuda), []);
});

test("an unspecified backend never produces a platform gap", () => {
  for (const entry of [{}, { requiresBackend: "" }, { requiresBackend: "any" }, { requiresBackend: "unknown-value" }]) {
    assert.deepEqual(platformProblems(entry, mps), [], JSON.stringify(entry));
    assert.deepEqual(platformProblems(entry, cuda), [], JSON.stringify(entry));
    assert.deepEqual(platformProblems(entry, cpuOnly), [], JSON.stringify(entry));
  }
});

test("an MPS-only workflow on a CUDA executor is also a gap", () => {
  const [problem] = platformProblems({ requiresBackend: "mps" }, cuda);
  assert.equal(problem.type, "platform-gap");
  assert.equal(problem.requiresBackend, "mps");
  assert.equal(problem.actualBackend, "cuda");
  assert.match(problem.message, /MPS/);
});

test("a declaration that matches one of several devices is satisfied", () => {
  const mixed = { system: { os: "nt" }, devices: [{ type: "cpu", vram_total: 0 }, { type: "cuda", vram_total: 25769803776 }] };
  assert.deepEqual(platformProblems({ requiresBackend: "cuda" }, mixed), []);
  const runtime = describeRuntime(mixed);
  assert.deepEqual(runtime.backends, ["cpu", "cuda"]);
  assert.equal(runtime.primaryBackend, "cpu");
});

test("declared memory is compared against the executor's reported total", () => {
  const [problem] = platformProblems({ requiresBackend: "cuda", minMemoryGb: 24 }, cudaSmall);
  assert.equal(problem.code, "memory");
  assert.equal(problem.minMemoryGb, 24);
  assert.ok(problem.actualMemoryGb > 7.9 && problem.actualMemoryGb < 8.01);
  assert.match(problem.message, /24 GB/);
  assert.match(problem.message, /8\.0 GB/);
  assert.deepEqual(platformProblems({ requiresBackend: "cuda", minMemoryGb: 24 }, cuda), []);
});

test("an executor that reports no memory total is not turned into a gap", () => {
  const unknownVram = { system: { os: "posix" }, devices: [{ type: "mps", vram_total: 0 }] };
  assert.deepEqual(platformProblems({ requiresBackend: "mps", minMemoryGb: 64 }, unknownVram), []);
});

test("no executor facts means no conclusions", () => {
  for (const stats of [null, undefined, {}, { system: {} }, { devices: [] }]) {
    assert.deepEqual(platformProblems({ requiresBackend: "cuda", minMemoryGb: 24 }, stats), [], JSON.stringify(stats));
    assert.equal(describeRuntime(stats).known === false || describeRuntime(stats).backends.length === 0, true);
  }
});

test("the operating system is part of the explanation when it is known", () => {
  const linux = { system: { os: "linux" }, devices: [{ type: "cuda", vram_total: 25769803776 }] };
  const problems = platformProblems({ requiresBackend: "mps" }, linux);
  assert.match(problems[0].message, /linux/);
});

test("normalizeBackend keeps only the declared vocabulary and defaults to any", () => {
  assert.equal(normalizeBackend("CUDA"), "cuda");
  assert.equal(normalizeBackend(" mps "), "mps");
  assert.equal(normalizeBackend("cpu"), "cpu");
  assert.equal(normalizeBackend("any"), "any");
  assert.equal(normalizeBackend(""), "any");
  assert.equal(normalizeBackend(undefined), "any");
  assert.equal(normalizeBackend("nvidia"), "any");
});

test("the four availability states are derived from the problem list, platform gap first", () => {
  assert.equal(availabilityKind({ available: true }, []), "available");
  assert.equal(availabilityKind({ available: false }, [{ type: "model", message: "缺少模型" }]), "resource-gap");
  assert.equal(availabilityKind({ available: false }, [{ type: "node", message: "缺少节点" }]), "resource-gap");
  assert.equal(availabilityKind({ available: false }, [{ type: "restart", message: "重启后生效" }]), "restart-needed");
  // 后端不对时缺不缺权重都不重要：平台缺口优先。
  assert.equal(
    availabilityKind({ available: false }, [{ type: "model", message: "缺少模型" }, { type: "platform-gap", message: "需要 CUDA" }]),
    "platform-gap",
  );
  assert.equal(availabilityKind({ available: false, checking: true }, [{ type: "checking", message: "正在扫描" }]), "unknown");
  assert.equal(availabilityKind({ available: false, stale: true }, [{ type: "offline", message: "离线" }]), "unknown");
  assert.equal(availabilityKind({ available: false }, [{ type: "unknown", message: "不在扫描结果里" }]), "unknown");
});

test("each state carries its own next action, and a platform gap never points at installing", () => {
  assert.equal(availabilityAction("available"), null);
  assert.equal(availabilityAction("resource-gap"), "install-resources");
  assert.equal(availabilityAction("platform-gap"), "switch-backend");
  assert.equal(availabilityAction("restart-needed"), "restart-comfy");
  assert.equal(availabilityAction("unknown"), null);
});

// 内部工具（如 3D 场景链里的接缝修复）：用户没有直接入口，靠公开工作流间接触达，
// 也永远不会有「装一下就好」的安装项。把它报成资源缺口就是在指一条死路。
test("an internal tool never reads as an installable resource gap", () => {
  const problems = [{ type: "node", message: "缺少节点 TESpeedQwenImage21（节点 12）" }];
  const kind = availabilityKind({ available: false, internal: true }, problems);
  assert.equal(kind, "internal");
  // 内部工具没有「下一步」可给：既不能去装，也不能换后端。
  assert.equal(availabilityAction(kind), null);
  // 同一份 problems 换掉内部身份就仍是资源缺口：内部身份是唯一差异。
  assert.equal(availabilityKind({ available: false }, problems), "resource-gap");
  assert.equal(availabilityAction("resource-gap"), "install-resources");
});

test("an internal tool that happens to be complete is not reported as available to users", () => {
  // 内部工具即便自身齐全，也不该被当成一张「可用模型卡」：它没有用户入口。
  assert.equal(availabilityKind({ available: true, internal: true }, []), "internal");
  assert.equal(availabilityAction("internal"), null);
});
