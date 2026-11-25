import { expect, test } from "bun:test";

import { availabilityBadge, resolveAvailabilityAction, resolveAvailabilityKind } from "../src/lib/canvas/platform-availability";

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
