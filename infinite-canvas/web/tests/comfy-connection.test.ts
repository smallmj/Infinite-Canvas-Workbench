import { expect, test } from "bun:test";

import {
    connectionModeLabels,
    describeCapability,
    describeConnectionChanged,
    isModeDisabledReason,
    summarizeCapabilities,
} from "../src/lib/comfy-connection";

// 这些用例只断言纯映射：网关给的能力矩阵对象 → 界面上该说什么话。
// 文案键由本文件给出，具体中英文在 locale 里；这里不 import react/i18n。

const spawnCapabilities = {
    mode: "spawn" as const,
    requestedMode: "spawn" as const,
    degraded: false,
    notes: [] as string[],
    ownership: { ownedProcess: true, launcherReachable: true, pid: 4242, source: "launcher" },
    localRoot: "/Users/someone/ComfyUI",
    layers: {
        connection: { available: true, reason: "…" },
        resource: { available: true, reason: "…" },
        control: { available: true, reason: "…" },
    },
};

// 远端：只有连接层可用。禁用理由也必须为空——用户想连远端时不该被拦住。
const remoteCapabilities = {
    mode: "remote" as const,
    requestedMode: "remote" as const,
    degraded: false,
    notes: [] as string[],
    ownership: { ownedProcess: false, launcherReachable: false, pid: null, source: "launcher" },
    localRoot: "",
    layers: {
        connection: { available: true, reason: "…" },
        resource: { available: false, reason: "远端模式不拥有执行端的文件系统" },
        control: { available: false, reason: "远端模式不拥有执行端进程" },
    },
};

test("spawn shows all three layers as available", () => {
    const summary = summarizeCapabilities(spawnCapabilities);
    expect(summary.availableCount).toBe(3);
    expect(summary.blockedCount).toBe(0);
    expect(summary.degraded).toBe(false);
    expect(summary.headlineKey).toBe("config.comfyConnection.headline.spawn");
});

test("remote blocks exactly the resource and control layers", () => {
    const remote = {
        ...spawnCapabilities,
        mode: "remote" as const,
        requestedMode: "remote" as const,
        ownership: { ownedProcess: false, launcherReachable: true, pid: null, source: "launcher" },
        layers: {
            connection: { available: true, reason: "连接层原因" },
            resource: { available: false, reason: "远端模式不拥有执行端的文件系统：无法扫描模型目录。" },
            control: { available: false, reason: "远端模式不拥有执行端进程：无法重启执行端。" },
        },
    };
    const summary = summarizeCapabilities(remote);
    expect(summary.availableCount).toBe(1);
    expect(summary.blockedCount).toBe(2);
    expect(summary.blockedLayers).toEqual(["resource", "control"]);
    expect(summary.headlineKey).toBe("config.comfyConnection.headline.remote");
});

test("every layer's reason is carried through so the UI can show why", () => {
    const row = describeCapability("resource", { available: false, reason: "远端模式不拥有执行端的文件系统" });
    expect(row.labelKey).toBe("config.comfyConnection.layers.resource");
    expect(row.available).toBe(false);
    expect(row.reason).toBe("远端模式不拥有执行端的文件系统");
    // 不可用却没有原因，是一条应该被拦下的界面缺陷。
    expect(row.reasonMissing).toBe(false);
    expect(describeCapability("resource", { available: false, reason: "" }).reasonMissing).toBe(true);
});

test("a degraded spawn (launcher does not own the process) is surfaced, not hidden", () => {
    const degraded = {
        ...spawnCapabilities,
        mode: "adopt" as const,
        requestedMode: "spawn" as const,
        degraded: true,
        notes: ["配置为「由工作台托管」，但启动器并未持有该执行端的子进程（实例已在运行或由用户自行启动），按接管处理"],
    };
    const summary = summarizeCapabilities(degraded);
    expect(summary.degraded).toBe(true);
    expect(summary.notes.length).toBe(1);
    expect(summary.notes[0]).toContain("并未持有");
});

test("mode labels cover the three modes and stay stable", () => {
    expect(connectionModeLabels()).toEqual(["remote", "adopt", "spawn"]);
});

test("all three modes remain selectable so a user is never trapped", () => {
    // 三种模式在任何能力矩阵下都可选：远端能连、本机能接管、托管能起，
    // 禁用任何一种都会让用户在没有那条路的时候被困住。
    // 断言直接对 connectionModeLabels()（设置页渲染的那份），不再经过一层转发函数。
    for (const mode of connectionModeLabels()) {
        expect(isModeDisabledReason(mode, spawnCapabilities)).toBe("");
        expect(isModeDisabledReason(mode, remoteCapabilities)).toBe("");
    }
});

test("saving a connection reports whether the address actually moved", () => {
    const changed = describeConnectionChanged({ url: "http://127.0.0.1:8188" }, { url: "http://192.168.1.9:8188" });
    expect(changed.addressChanged).toBe(true);
    expect(changed.modeChanged).toBe(false);
    expect(changed.messageKey).toBe("config.comfyConnection.savedAddressChanged");

    const same = describeConnectionChanged({ url: "http://127.0.0.1:8188", mode: "adopt" }, { url: "http://127.0.0.1:8188", mode: "adopt" });
    expect(same.addressChanged).toBe(false);
    expect(same.modeChanged).toBe(false);
    expect(same.messageKey).toBe("config.comfyConnection.savedNothingChanged");

    const modeOnly = describeConnectionChanged({ url: "http://a:1", mode: "adopt" }, { url: "http://a:1", mode: "remote" });
    expect(modeOnly.modeChanged).toBe(true);
    expect(modeOnly.messageKey).toBe("config.comfyConnection.savedModeChanged");
});

test("unreachable executor is reported separately from layer availability", () => {
    const summary = summarizeCapabilities(spawnCapabilities, { reachable: false });
    // 三层可用但连不上：这是「配置对、实例没起来」，与「远端模式不给用」不是同一件事。
    expect(summary.reachable).toBe(false);
    expect(summary.unreachableKey).toBe("config.comfyConnection.unreachable");
});
