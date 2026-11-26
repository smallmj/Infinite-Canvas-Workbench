import { expect, test } from "bun:test";

import { availabilityBadge, resolveAvailabilityAction, resolveAvailabilityKind, workflowRowInstallable, workflowRowState } from "../src/lib/canvas/platform-availability";

test("the four states map to distinct labels and tones", () => {
    const kinds = ["available", "resource-gap", "platform-gap", "restart-needed"] as const;
    const badges = kinds.map((kind) => availabilityBadge({ available: kind === "available", kind, problems: [{ message: `${kind} detail` }] }));
    const labels = new Set(badges.map((badge) => badge.label));
    expect(labels.size).toBe(4);
    expect(badges.map((badge) => badge.tone)).toEqual(["green", "orange", "red", "gold"]);
});

test("a platform gap never offers the install action", () => {
    const badge = availabilityBadge({
        available: false,
        kind: "platform-gap",
        action: "switch-backend",
        requiresBackend: "cuda",
        problems: [{ type: "platform-gap", message: "该工作流需要 CUDA 执行端，当前执行端是 MPS" }],
    });
    expect(badge.action).toBe("switch-backend");
    expect(badge.actionLabel).toContain("换");
    expect(badge.actionLabel).not.toContain("安装");
    expect(badge.requirement).toBe("CUDA");
    expect(badge.detail).toContain("MPS");
});

test("a resource gap points at installing, and carries no backend requirement", () => {
    const badge = availabilityBadge({
        available: false,
        kind: "resource-gap",
        action: "install-resources",
        requiresBackend: "cuda",
        problems: [{ type: "model", message: "缺少模型 a.safetensors" }],
    });
    expect(badge.action).toBe("install-resources");
    expect(badge.actionLabel).toContain("安装");
    expect(badge.requirement).toBeNull();
});

test("a gateway that only sends available/problems is still read correctly", () => {
    expect(resolveAvailabilityKind({ available: false, problems: [{ type: "model", message: "缺少模型" }] })).toBe("resource-gap");
    expect(resolveAvailabilityKind({ available: false, problems: [{ type: "restart", message: "重启后生效" }] })).toBe("restart-needed");
    expect(resolveAvailabilityKind({ available: false, problems: [{ type: "platform-gap", message: "需要 CUDA" }] })).toBe("platform-gap");
    expect(resolveAvailabilityKind({ available: true, problems: [] })).toBe("available");
});

test("unknown states are never turned into a gap", () => {
    expect(resolveAvailabilityKind(null)).toBe("unknown");
    expect(resolveAvailabilityKind({ checking: true, available: false })).toBe("unknown");
    expect(resolveAvailabilityKind({ stale: true, available: false, problems: [{ type: "offline" }] })).toBe("unknown");
    expect(resolveAvailabilityKind({ available: false, problems: [{ type: "unknown", message: "不在扫描结果里" }] })).toBe("unknown");
    expect(availabilityBadge({ checking: true }).action).toBeNull();
});

test("the action is derived when the gateway predates the field", () => {
    expect(resolveAvailabilityAction("platform-gap", {})).toBe("switch-backend");
    expect(resolveAvailabilityAction("resource-gap", {})).toBe("install-resources");
    expect(resolveAvailabilityAction("restart-needed", {})).toBe("restart-comfy");
    expect(resolveAvailabilityAction("available", {})).toBeNull();
    // 网关显式给的动作优先。
    expect(resolveAvailabilityAction("platform-gap", { action: "switch-backend" })).toBe("switch-backend");
});

test("English locale gets English labels for the same state machine", () => {
    const badge = availabilityBadge({ available: false, kind: "platform-gap", requiresBackend: "cuda" }, "en-US");
    expect(badge.label).toContain("Not supported");
    expect(badge.actionLabel).toContain("Switch");
});

// 内部工具（3D 场景链的接缝修复这类）没有用户入口，缺的东西也没有可装项。
// 界面上绝不能把它渲染成「缺资源 → 去安装」的橙色卡片：那是一个点进去找不到东西的死路。
test("an internal tool never gets an install call to action", () => {
    const badge = availabilityBadge({
        available: false,
        kind: "internal",
        action: null,
        problems: [{ type: "node", message: "缺少节点 TESpeedQwenImage21（节点 12）" }],
    });
    expect(badge.kind).toBe("internal");
    expect(badge.action).toBeNull();
    expect(badge.actionLabel).toBeNull();
    expect(badge.label).not.toContain("缺资源");
    expect(badge.label).not.toContain("安装");
    // 缺什么仍然可读，方便排查的人一眼看到根因。
    expect(badge.detail).toContain("TESpeedQwenImage21");
});

test("an internal tool is not turned into a resource gap when the gateway predates the field", () => {
    expect(resolveAvailabilityKind({ available: false, internal: true, problems: [{ type: "node", message: "缺少节点" }] })).toBe("internal");
    // 没有 internal 字段的旧网关仍按 problems 推：不凭空造出 internal。
    expect(resolveAvailabilityKind({ available: false, problems: [{ type: "node", message: "缺少节点" }] })).toBe("resource-gap");
});

// 资源中心的工作流行：四种「说不清」的形态必须各自可辨，且内部工具优先于「缺失 N」。
// 顺序错了就会把内部工具渲染成橙色的「缺 N 项，去装」——那正是要消灭的死路。
test("a resource-center workflow row states the internal tool before any missing count", () => {
    expect(workflowRowState({ available: false, kind: "internal", internal: true, missing: 3, problems: [] })).toBe("internal");
    // 平台缺口优先于缺失数：后端不对时装完也跑不了。
    expect(workflowRowState({ available: false, kind: "platform-gap", missing: 4, problems: [] })).toBe("platform-gap");
    expect(workflowRowState({ available: false, kind: "resource-gap", missing: 2, problems: [] })).toBe("missing");
    expect(workflowRowState({ available: true, kind: "available", missing: 0, problems: [] })).toBe("available");
    expect(workflowRowState({ available: false, kind: "restart-needed", missing: 0, problems: [] })).toBe("restart-needed");
    expect(workflowRowState({ available: false, kind: "resource-gap", missing: 0, problems: [] })).toBe("resource-gap");
    expect(workflowRowState({ available: false, kind: null, missing: 0, problems: [] })).toBe("mismatch");
    // 兼容：网关只给 kind=internal、没给 internal 布尔时也要认。
    expect(workflowRowState({ available: false, kind: "internal", missing: 2, problems: [] })).toBe("internal");
});

test("an internal row never offers the install button", () => {
    expect(workflowRowInstallable({ kind: "internal", internal: true, installIds: [] })).toBe(false);
    expect(workflowRowInstallable({ kind: "platform-gap", installIds: ["a"] })).toBe(false);
    expect(workflowRowInstallable({ kind: "resource-gap", installIds: ["a"] })).toBe(true);
    expect(workflowRowInstallable({ kind: "resource-gap", installIds: [] })).toBe(false);
    expect(workflowRowInstallable({ kind: "internal", installIds: ["a"] })).toBe(false);
});
