import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createResourceManager } from "../src/resources.js";

// 工单 #8 第 2 条：产品重启后未完成的安装要能接着跑，而且是从 .part 续，不是从零。
//
// 这条要测的是**跨进程生命周期**的行为：一个 manager 实例模拟「重启前的网关」，
// 下到一半被掐断；另一个全新实例模拟「重启后的网关」，只共享磁盘上的 data/。
// 关键断言有三个：
//   1. 重启后的实例知道有个未完成任务（不是"没有任务"）；
//   2. 它自己把它接着跑完（不需要用户再点一次安装）；
//   3. 续传请求带 Range 且落地字节正确（不是重新下了一遍）。

async function waitForJob(manager, id, timeoutMs = 20000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        const job = manager.getJob(id);
        if (job && ["done", "error", "canceled"].includes(job.status)) return job;
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("job timeout");
}

// 一个会先吐一半、然后卡住的下载源。卡住是为了让「重启」发生在一个确定的字节位置。
async function makeStallingServer(payload) {
    const requests = [];
    const servers = [];
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const server = http.createServer(async (req, res) => {
        const range = req.headers.range || "";
        const match = /^bytes=(\d+)-$/.exec(String(range));
        const start = match ? Number(match[1]) : 0;
        requests.push({ range: String(range), start });
        res.writeHead(match ? 206 : 200, {
            "Content-Type": "application/octet-stream",
            "Content-Length": payload.length - start,
        });
        const half = start + Math.ceil((payload.length - start) / 2);
        res.write(payload.subarray(start, half));
        // 卡在这里：客户端已经拿到半截，.part 有了确定内容，进程被杀时正好可续。
        if (start === 0) await gate;
        res.end(payload.subarray(half));
    });
    servers.push(server);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { server, port: server.address().port, requests, release: () => release(), close: async () => Promise.all(servers.map((s) => new Promise((r) => s.close(r)))) };
}

async function makeManager({ root, comfy, index, jobStorePath = null, allowOverseas = false }) {
    // 生产里 dataDir 由 config 在网关启动时建好；测试要对齐这一点，
    // 否则「不落盘」这条保护会让所有断言静默地测空气。
    await fsp.mkdir(path.join(root, "data"), { recursive: true });
    return createResourceManager({
        config: {
            rootDir: root,
            dataDir: path.join(root, "data"),
            comfyDir: comfy,
            comfyWorkflowsDir: "",
            resourcesIndexUrl: "",
            resourcesFetchTimeoutMs: 1000,
            resourceConcurrency: 1,
            resourceJobsPath: jobStorePath || undefined,
        },
        setup: { loaderOptions: () => ({}), status: () => ({ comfyReachable: true }), scan: async () => ({}) },
        logger: null,
        allowOverseas: () => allowOverseas,
    });
}

async function readJson(file) {
    return JSON.parse((await fsp.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
}

// 落盘是合并写的（50ms 一次），不是每一次进度变化都同步落一次。
// 「重启」必须发生在这份记录真的写到磁盘之后，否则测的是时序不是行为。
async function waitForStore(root, timeoutMs = 5000) {
    const file = path.join(root, "data", "resource-jobs.json");
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const data = await readJson(file).catch(() => null);
        if (data) return data;
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`job store never appeared: ${file}`);
}

test("an unfinished install is written to disk with enough to resume it", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "resource-jobs-store-"));
    const comfy = path.join(root, "ComfyUI");
    const payload = crypto.randomBytes(256 * 1024);
    const digest = crypto.createHash("sha256").update(payload).digest("hex");
    const server = await makeStallingServer(payload);
    try {
        await fsp.mkdir(path.join(comfy, "models", "vae"), { recursive: true });
        await fsp.mkdir(path.join(root, "resources"), { recursive: true });
        const index = {
            schema: 1,
            version: "jobs-store",
            packs: [],
            resources: [
                {
                    id: "big-file",
                    type: "model",
                    label: "Big",
                    target: "vae/big.bin",
                    size: payload.length,
                    sha256: digest,
                    sources: [{ url: `http://127.0.0.1:${server.port}/big.bin`, label: "本地" }],
                },
            ],
        };
        await fsp.writeFile(path.join(root, "resources", "index.json"), JSON.stringify(index), "utf8");

        const before = await makeManager({ root, comfy, index });
        await before.init();
        const job = before.install({ ids: ["big-file"] });
        // 等到 .part 上真的有字节，才让「重启」发生。
        const part = path.join(comfy, "models", "vae", "big.bin.part");
        const deadline = Date.now() + 10000;
        while (Date.now() < deadline) {
            const stat = await fsp.stat(part).catch(() => null);
            if (stat && stat.size > 0) break;
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        const partSize = (await fsp.stat(part)).size;
        assert.ok(partSize > 0, "partial download must exist before the simulated restart");

        // 落盘的任务记录必须能让一个**全新进程**接着跑：要有 id、要重装的资源清单、
        // 每项的状态与已下字节，不能只有一个进度百分比。
        const stored = await waitForStore(root);
        assert.equal(stored.version, 1);
        const entry = (stored.jobs || []).find((item) => item.id === job.id);
        assert.ok(entry, `job ${job.id} must be persisted: ${JSON.stringify(stored).slice(0, 400)}`);
        assert.equal(entry.status, "running");
        assert.deepEqual(entry.ids, ["big-file"]);
        assert.equal(entry.items.length, 1);
        assert.equal(entry.items[0].id, "big-file");
        assert.ok(["downloading", "queued", "verifying"].includes(entry.items[0].status), entry.items[0].status);
        assert.equal(entry.items[0].size, payload.length);
        assert.ok(entry.items[0].bytes > 0, "persisted bytes are what makes the resume visible");

        await before.cancelJob(job.id);
    } finally {
        server.release();
        await server.close();
        await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
});

test("a restarted gateway resumes the unfinished job from .part instead of starting over", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "resource-jobs-resume-"));
    const comfy = path.join(root, "ComfyUI");
    const payload = crypto.randomBytes(256 * 1024);
    const digest = crypto.createHash("sha256").update(payload).digest("hex");
    const server = await makeStallingServer(payload);
    try {
        await fsp.mkdir(path.join(comfy, "models", "vae"), { recursive: true });
        await fsp.mkdir(path.join(root, "resources"), { recursive: true });
        const index = {
            schema: 1,
            version: "jobs-resume",
            packs: [],
            resources: [
                {
                    id: "big-file",
                    type: "model",
                    label: "Big",
                    target: "vae/big.bin",
                    size: payload.length,
                    sha256: digest,
                    sources: [{ url: `http://127.0.0.1:${server.port}/big.bin`, label: "本地" }],
                },
            ],
        };
        await fsp.writeFile(path.join(root, "resources", "index.json"), JSON.stringify(index), "utf8");

        // 第一个「进程」：下到一半。
        const before = await makeManager({ root, comfy, index });
        await before.init();
        const job = before.install({ ids: ["big-file"] });
        const part = path.join(comfy, "models", "vae", "big.bin.part");
        const deadline = Date.now() + 10000;
        while (Date.now() < deadline) {
            const stat = await fsp.stat(part).catch(() => null);
            if (stat && stat.size > 0) break;
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        const partBefore = (await fsp.stat(part)).size;
        assert.ok(partBefore > 0);
        assert.equal(server.requests.length, 1);
        assert.equal(server.requests[0].start, 0);

        // 等记录真的落盘，才模拟「重启」——否则测的是时序，不是续传。
        const stored = await waitForStore(root);
        assert.equal((stored.jobs || []).find((item) => item.id === job.id)?.status, "running");

        // 第二个「进程」：完全新的 manager，只共享磁盘上的 data/ 与 .part。
        // 前一个实例不再被引用（真实重启里它的定时器早就没了）。
        const after = await makeManager({ root, comfy, index });
        await after.init();
        // 恢复是启动时自动发生的：不需要用户再点一次安装。
        const resumed = await waitForJob(after, job.id);
        assert.equal(resumed.status, "done", JSON.stringify(resumed));
        assert.equal(resumed.items[0].status, "done");

        // 关键证据：续传请求带 Range，起点正好是断点处的字节数——不是从 0 重下。
        assert.equal(server.requests.length, 2, JSON.stringify(server.requests));
        assert.equal(server.requests[1].start, partBefore);
        assert.match(server.requests[1].range, /^bytes=\d+-$/);

        const final = await fsp.readFile(path.join(comfy, "models", "vae", "big.bin"));
        assert.equal(final.length, payload.length);
        assert.equal(crypto.createHash("sha256").update(final).digest("hex"), digest);
        // 装完不该留 .part。
        assert.equal(await fsp.stat(part).then(() => true).catch(() => false), false);
    } finally {
        server.release();
        await server.close();
        await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
});

test("a completed job is not resurrected on the next start", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "resource-jobs-done-"));
    const comfy = path.join(root, "ComfyUI");
    const payload = crypto.randomBytes(4096);
    const digest = crypto.createHash("sha256").update(payload).digest("hex");
    const server = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Length": payload.length });
        res.end(payload);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
        await fsp.mkdir(path.join(comfy, "models", "vae"), { recursive: true });
        await fsp.mkdir(path.join(root, "resources"), { recursive: true });
        const index = {
            schema: 1,
            version: "jobs-done",
            packs: [],
            resources: [
                {
                    id: "small-file",
                    type: "model",
                    label: "Small",
                    target: "vae/small.bin",
                    size: payload.length,
                    sha256: digest,
                    sources: [{ url: `http://127.0.0.1:${server.address().port}/small.bin`, label: "本地" }],
                },
            ],
        };
        await fsp.writeFile(path.join(root, "resources", "index.json"), JSON.stringify(index), "utf8");
        const before = await makeManager({ root, comfy, index });
        await before.init();
        const job = before.install({ ids: ["small-file"] });
        const done = await waitForJob(before, job.id);
        assert.equal(done.status, "done");
        const stored = await waitForStore(root);
        assert.equal((stored.jobs || []).find((item) => item.id === job.id)?.status, "done");

        const after = await makeManager({ root, comfy, index });
        await after.init();
        // 不复活：已经做完的任务重启后仍是终态，行为与重启前一致。
        const view = after.getJob(job.id);
        assert.ok(view, "a finished job should still be readable after restart");
        assert.equal(view.status, "done");
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
});

test("a job that can no longer be selected is closed with a readable reason instead of hanging", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "resource-jobs-stale-"));
    const comfy = path.join(root, "ComfyUI");
    try {
        await fsp.mkdir(path.join(comfy, "models", "vae"), { recursive: true });
        await fsp.mkdir(path.join(root, "resources"), { recursive: true });
        await fsp.writeFile(path.join(root, "resources", "index.json"), JSON.stringify({ schema: 1, version: "stale", packs: [], resources: [] }), "utf8");
        // 一个指向早已不存在的资源的记录（索引换过版本之后就会这样）。
        await fsp.mkdir(path.join(root, "data"), { recursive: true });
        await fsp.writeFile(
            path.join(root, "data", "resource-jobs.json"),
            JSON.stringify({
                version: 1,
                jobs: [
                    {
                        id: "res_stale0001",
                        status: "running",
                        message: "安装中",
                        createdAt: "2026-01-01T00:00:00.000Z",
                        updatedAt: "2026-01-01T00:00:00.000Z",
                        ids: ["vanished-resource"],
                        items: [{ id: "vanished-resource", label: "Gone", type: "model", status: "downloading", bytes: 1024, size: 999999 }],
                    },
                ],
            }),
            "utf8",
        );
        const manager = await makeManager({ root, comfy, index: null });
        await manager.init();
        const view = manager.getJob("res_stale0001");
        assert.ok(view, "the stale record must still be readable, not silently dropped");
        // 不能永远 running：那会让界面一直转圈，也会占着单飞锁。
        assert.equal(view.status, "error");
        assert.match(view.message || view.error || "", /索引|不存在|无法/);
    } finally {
        await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
});

test("canceling a job clears its persisted slot so a restart does not resume it", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "resource-jobs-cancel-"));
    const comfy = path.join(root, "ComfyUI");
    const payload = crypto.randomBytes(128 * 1024);
    const digest = crypto.createHash("sha256").update(payload).digest("hex");
    const server = await makeStallingServer(payload);
    try {
        await fsp.mkdir(path.join(comfy, "models", "vae"), { recursive: true });
        await fsp.mkdir(path.join(root, "resources"), { recursive: true });
        const index = {
            schema: 1,
            version: "jobs-cancel",
            packs: [],
            resources: [
                {
                    id: "big-file",
                    type: "model",
                    label: "Big",
                    target: "vae/big.bin",
                    size: payload.length,
                    sha256: digest,
                    sources: [{ url: `http://127.0.0.1:${server.port}/big.bin`, label: "本地" }],
                },
            ],
        };
        await fsp.writeFile(path.join(root, "resources", "index.json"), JSON.stringify(index), "utf8");
        const before = await makeManager({ root, comfy, index });
        await before.init();
        const job = before.install({ ids: ["big-file"] });
        const part = path.join(comfy, "models", "vae", "big.bin.part");
        const deadline = Date.now() + 10000;
        while (Date.now() < deadline) {
            const stat = await fsp.stat(part).catch(() => null);
            if (stat && stat.size > 0) break;
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        await waitForStore(root);
        before.cancelJob(job.id);
        // 让异步的取消收尾跑完，再读落盘记录。
        await new Promise((resolve) => setTimeout(resolve, 300));
        const stored = await readJson(path.join(root, "data", "resource-jobs.json"));
        const entry = (stored.jobs || []).find((item) => item.id === job.id);
        assert.ok(!entry || entry.status === "canceled", JSON.stringify(entry));

        const after = await makeManager({ root, comfy, index });
        await after.init();
        const view = after.getJob(job.id);
        assert.notEqual(view?.status, "running", "a canceled job must not come back as running");
    } finally {
        server.release();
        await server.close();
        await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
});
