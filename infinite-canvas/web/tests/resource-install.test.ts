import { expect, test } from "bun:test";

import { formatShortfall, selectionFromGroups, summarizeDisk, summarizeSelection } from "../src/lib/resource-install";

// 这一层只做纯映射：#8 让网关多给了两组东西——
//   「这次要下多少 / 剩多少 / 差多少」（disk）
//   「required / optional 分组」（groups）
// 界面的职责是把它们变成一句用户能行动的话，判定本身一律留在网关。
// 与 comfy-connection 的分工一致：不 import react，不 import i18n。

const GB = 1024 ** 3;

test("a disk with room says nothing at all", () => {
    const summary = summarizeDisk({ checked: true, ok: true, requiredBytes: 10 * GB, freeBytes: 40 * GB, shortfallBytes: 0, message: "" });
    expect(summary.ok).toBe(true);
    expect(summary.blocked).toBe(false);
    expect(summary.tone).toBe("muted");
    // 够用时不该多出一行文字去占用界面注意力。
    expect(summary.text).toBe("");
});

test("a shortfall names all three numbers so the user can decide", () => {
    const summary = summarizeDisk({
        checked: true,
        ok: false,
        requiredBytes: 15 * GB,
        reserveBytes: Math.round(15 * GB * 1.05),
        freeBytes: 4 * GB,
        shortfallBytes: 11 * GB,
        message: "磁盘空间不足：…",
    });
    expect(summary.blocked).toBe(true);
    expect(summary.tone).toBe("danger");
    // 差多少是最重要的那一个数。
    expect(summary.text).toContain(formatShortfall(11 * GB));
    expect(summary.text).toContain("15");
    expect(summary.text).toContain("4");
});

test("an unmeasured disk is reported as unmeasured, never as ready", () => {
    const summary = summarizeDisk({ checked: false, ok: true, requiredBytes: 10 * GB, freeBytes: null, shortfallBytes: 0, message: "无法读取目标磁盘的剩余空间（statfs 失败），本次没有做余量预检。" });
    expect(summary.blocked).toBe(false);
    expect(summary.tone).toBe("warn");
    expect(summary.text).toContain("无法读取");
});

test("a missing disk block (older gateway) is not treated as a shortfall", () => {
    const summary = summarizeDisk(undefined);
    expect(summary.blocked).toBe(false);
    expect(summary.checked).toBe(false);
    // 老网关没有这个字段：不能因此拦死安装，也不能假装测过。
    expect(summary.text).toBe("");
});

test("formatShortfall keeps one decimal for GB and whole numbers below", () => {
    expect(formatShortfall(11.8 * GB)).toBe("11.8 GB");
    expect(formatShortfall(512 * 1024 ** 2)).toBe("512 MB");
    expect(formatShortfall(0)).toBe("0 B");
});

test("the selection is required-by-default plus whatever was ticked", () => {
    const plan = {
        requiredIds: ["base", "vae"],
        optionalIds: ["lora-extra", "upscaler"],
        groups: {
            required: [
                { id: "base", label: "Base", selected: true },
                { id: "vae", label: "VAE", selected: true },
            ],
            optional: [
                { id: "lora-extra", label: "LoRA", selected: false },
                { id: "upscaler", label: "Upscaler", selected: false },
            ],
        },
    };
    const picked = selectionFromGroups(plan, { toggleOptional: ["upscaler"] });
    expect(picked).toEqual({ requiredIds: ["base", "vae"], optionalIds: ["upscaler"], ids: ["base", "vae", "upscaler"] });
});

test("unticking is impossible for hard dependencies: they are the workflow's definition", () => {
    // 硬依赖没有「不装」这一态：工作流要它才能跑。所以无论怎么调，
    // required 永远全在——否则用户会装出一个跑不起来的东西还以为是产品的问题。
    const plan = {
        requiredIds: ["base"],
        optionalIds: [],
        groups: { required: [{ id: "base", label: "Base", selected: true }], optional: [] },
    };
    const picked = selectionFromGroups(plan, { toggleOptional: ["base"] });
    expect(picked.requiredIds).toEqual(["base"]);
    expect(picked.optionalIds).toEqual([]);
    expect(picked.ids).toEqual(["base"]);
});

test("the summary counts what will actually be downloaded, not what is listed", () => {
    const plan = {
        requiredIds: ["base"],
        optionalIds: ["extra"],
        groups: {
            required: [{ id: "base", label: "Base", size: 3 * GB, selected: true }],
            optional: [
                { id: "extra", label: "Extra", size: 7 * GB, selected: false },
                { id: "another", label: "Another", size: 1 * GB, selected: false },
            ],
        },
        totalBytes: 3 * GB,
        platformGaps: [{ id: "cuda-node", label: "CUDA node", reason: "需要 CUDA" }],
    };
    const summary = summarizeSelection(plan, { toggleOptional: [] });
    expect(summary.requiredCount).toBe(1);
    expect(summary.optionalCount).toBe(2);
    expect(summary.selectedCount).toBe(1);
    // 体积只算勾了的：可选项默认不选，不能虚高「要下多少」。
    expect(summary.selectedBytes).toBe(3 * GB);
    expect(summary.platformGapCount).toBe(1);
});

test("ticking an optional resource adds its size to the expected download", () => {
    const plan = {
        requiredIds: ["base"],
        optionalIds: ["extra"],
        groups: {
            required: [{ id: "base", label: "Base", size: 3 * GB, selected: true }],
            optional: [{ id: "extra", label: "Extra", size: 7 * GB, selected: false }],
        },
        totalBytes: 3 * GB,
        platformGaps: [],
    };
    expect(summarizeSelection(plan, { toggleOptional: ["extra"] }).selectedBytes).toBe(10 * GB);
});

test("an already-installed workflow plans nothing to download and says so", () => {
    const plan = {
        requiredIds: [],
        optionalIds: [],
        groups: { required: [], optional: [] },
        totalBytes: 0,
        platformGaps: [],
    };
    const summary = summarizeSelection(plan, {});
    expect(summary.selectedCount).toBe(0);
    expect(summary.empty).toBe(true);
});
