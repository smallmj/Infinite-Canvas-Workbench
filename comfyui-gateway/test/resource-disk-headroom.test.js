import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createResourceManager } from "../src/resources.js";

// 工单 #8 第 1 条：磁盘余量不足时要**在安装前**拒绝，并且说清「差多少」。
//
// 「空间不足」四个字对用户没有用：他要判断的是「换个盘」还是「先删点东西」，
// 而这两件事取决于差 200MB 还是差 120GB。所以断言必须落到三个数字上：
// 需要多少、剩多少、差多少。

// `freeBytes` 省略 = 问真实文件系统；数字 = 假装这么多；"unreadable" = 假装 statfs 失败。
const NO_INJECTION = Symbol("no-injection");

async function withManager({ resources, packs = [], freeBytes = NO_INJECTION }, run) {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "resource-disk-"));
    try {
        const resourcesDir = path.join(root, "resources");
        await fsp.mkdir(resourcesDir, { recursive: true });
        const comfy = path.join(root, "ComfyUI");
        await fsp.mkdir(path.join(comfy, "models", "vae"), { recursive: true });
        await fsp.writeFile(path.join(resourcesDir, "index.json"), JSON.stringify({ schema: 1, version: "disk", packs, resources }), "utf8");
        const manager = createResourceManager({
            config: {
                rootDir: root,
                dataDir: path.join(root, "data"),
                comfyDir: comfy,
                comfyWorkflowsDir: "",
                resourcesIndexUrl: "",
                resourcesFetchTimeoutMs: 1000,
                resourceConcurrency: 1,
            },
            setup: { loaderOptions: () => ({}), status: () => ({ comfyReachable: true }), scan: async () => ({}) },
            logger: null,
            // 注入一个假的磁盘：真机上造不出「刚好差 1GB」的文件系统。
            freeBytes: freeBytes === NO_INJECTION ? null : () => (freeBytes === "unreadable" ? null : freeBytes),
        });
        await manager.init();
        return await run({ manager, comfy, root });
    } finally {
        await fsp.rm(root, { recursive: true, force: true });
    }
}

const GB = 1024 ** 3;

function model(id, sizeGb) {
    return {
        id,
        type: "model",
        label: id,
        target: `vae/${id}.bin`,
        size: Math.round(sizeGb * GB),
        sources: [{ url: "http://127.0.0.1:1/never.bin", label: "本地" }],
    };
}

test("plan reports needed/available/shortfall so the user can decide before downloading", async () => {
    await withManager({ resources: [model("a", 10), model("b", 5)], freeBytes: 4 * GB }, async ({ manager }) => {
        const plan = manager.plan({ ids: ["a", "b"] });
        assert.equal(plan.disk.checked, true);
        assert.equal(plan.disk.requiredBytes, 15 * GB);
        assert.equal(plan.disk.freeBytes, 4 * GB);
        // 差多少是核心：不是「不足」，而是一个可判断的数。
        // 15GB × 1.05 = 16,911,433,728 字节，盘上 4GB，差 12,616,466,432 字节（约 11.8GB）。
        assert.equal(plan.disk.reserveBytes, 16911433728);
        assert.equal(plan.disk.shortfallBytes, 12616466432);
        assert.equal(plan.disk.ok, false);
        assert.match(plan.disk.message, /15.*GB/);
        assert.match(plan.disk.message, /4.*GB/);
        assert.match(plan.disk.message, /11.*GB/);
    });
});

test("plan calls the same numbers ready when the disk has room", async () => {
    await withManager({ resources: [model("a", 10)], freeBytes: 40 * GB }, async ({ manager }) => {
        const plan = manager.plan({ ids: ["a"] });
        assert.equal(plan.disk.ok, true);
        assert.equal(plan.disk.shortfallBytes, 0);
        assert.equal(plan.disk.message, "");
    });
});

// 预检不能只在下载那一步做：那时用户已经点了安装、甚至已经等了几分钟。
// 拒绝必须发生在**开任务之前**，而且错误里带着同一组数字。
test("install refuses before creating a job when the disk cannot hold the batch", async () => {
    await withManager({ resources: [model("a", 10), model("b", 5)], freeBytes: 4 * GB }, async ({ manager, comfy }) => {
        assert.throws(
            () => manager.install({ ids: ["a", "b"] }),
            (error) => {
                assert.match(error.message, /磁盘/);
                assert.match(error.message, /15.*GB/);
                assert.match(error.message, /4.*GB/);
                assert.match(error.message, /11.*GB/);
                // 结构化数字也要给：界面要拿它排版，不能去正则里抠。
                assert.equal(error.disk?.requiredBytes, 15 * GB);
                assert.equal(error.disk?.freeBytes, 4 * GB);
                assert.equal(error.disk?.shortfallBytes, 12616466432);
                return true;
            },
        );
        // 一个字节都不该写。
        assert.deepEqual(await fsp.readdir(path.join(comfy, "models", "vae")), []);
        assert.equal(manager.getJob("res_anything"), null);
    });
});

// 25% 之外的余量不应当被算成「够」：1.05 倍是既有的保守系数（解压/临时文件），
// 保留它，但差额要按同一系数算出来给用户看，否则「说够却装到 99% 失败」。
test("the shortfall is computed with the same safety factor the downloader enforces", async () => {
    await withManager({ resources: [model("a", 10)], freeBytes: 10 * GB + 1 }, async ({ manager }) => {
        const plan = manager.plan({ ids: ["a"] });
        assert.equal(plan.disk.ok, false);
        // 10GB × 1.05 = 10.5GB，比剩下的 10.000000001GB 多。
        assert.equal(plan.disk.requiredBytes, 10 * GB);
        assert.equal(plan.disk.reserveBytes, Math.round(10 * GB * 1.05));
        assert.ok(plan.disk.shortfallBytes > 0);
    });
});

// 装不下的时候如果连差多少都算不出来（statfs 失败），不能假装够。
test("an unreadable disk is reported as unknown, never as enough room", async () => {
    await withManager({ resources: [model("a", 10)], freeBytes: "unreadable" }, async ({ manager }) => {
        const plan = manager.plan({ ids: ["a"] });
        assert.equal(plan.disk.checked, false);
        assert.equal(plan.disk.ok, true, "不清楚就不拦，但必须标明没测");
        assert.match(plan.disk.message, /无法|未知|未测/);
    });
});
