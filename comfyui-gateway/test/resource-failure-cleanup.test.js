import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createResourceManager } from "../src/resources.js";

// 本工单第 6、7 条：任一阶段失败都要有可读错误 + 清掉半成品；
// 写入前先测目标目录可写，不要等到 rename 阶段才炸（mac 的 TCC/只读挂载就是这样暴露的）。

async function waitForJob(manager, id, timeoutMs = 15000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        const job = manager.getJob(id);
        if (job && ["done", "error", "canceled"].includes(job.status)) return job;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("job timeout");
}

async function makeManager({ index, comfyDir, root, extraConfig = {} }) {
    const resourcesDir = path.join(root, "resources");
    await fsp.mkdir(resourcesDir, { recursive: true });
    await fsp.writeFile(path.join(resourcesDir, "index.json"), JSON.stringify(index), "utf8");
    const manager = createResourceManager({
        config: {
            rootDir: root,
            dataDir: path.join(root, "data"),
            comfyDir,
            comfyWorkflowsDir: "",
            resourcesIndexUrl: "",
            resourcesFetchTimeoutMs: 1000,
            resourceConcurrency: 1,
            ...extraConfig,
        },
        setup: { loaderOptions: () => ({}), status: () => ({ comfyReachable: true }), scan: async () => ({}) },
        logger: null,
    });
    await manager.init();
    return manager;
}

async function listAll(dir) {
    const out = [];
    const walk = async (current) => {
        let entries = [];
        try {
            entries = await fsp.readdir(current, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const full = path.join(current, entry.name);
            out.push(path.relative(dir, full));
            if (entry.isDirectory()) await walk(full);
        }
    };
    await walk(dir);
    return out;
}

test("a sha256 mismatch leaves no .part and no target file behind", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "clean-badsha-"));
    const payload = crypto.randomBytes(16 * 1024);
    const server = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Length": payload.length });
        res.end(payload);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    try {
        const comfy = path.join(root, "ComfyUI");
        await fsp.mkdir(path.join(comfy, "models", "vae"), { recursive: true });
        const index = {
            schema: 1,
            version: "bad-sha",
            packs: [],
            resources: [
                {
                    id: "bad-sha",
                    type: "model",
                    label: "Bad sha",
                    target: "vae/bad.bin",
                    size: payload.length,
                    // 故意给一个错的 sha：这是「造一次失败」的最短路径。
                    sha256: "0".repeat(64),
                    sources: [{ url: `http://127.0.0.1:${port}/bad.bin` }],
                },
            ],
        };
        const manager = await makeManager({ index, comfyDir: comfy, root });
        const job = manager.install({ ids: ["bad-sha"] });
        const finished = await waitForJob(manager, job.id);
        assert.equal(finished.status, "error");
        assert.match(finished.items[0].error, /SHA256|校验/);
        const leftovers = await listAll(path.join(comfy, "models", "vae"));
        assert.deepEqual(leftovers, [], `download scratch must be removed: ${JSON.stringify(leftovers)}`);
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await fsp.rm(root, { recursive: true, force: true });
    }
});

test("a read-only model root is refused before any download starts", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "clean-readonly-"));
    let hits = 0;
    const payload = crypto.randomBytes(8 * 1024);
    const server = http.createServer((_req, res) => {
        hits += 1;
        res.writeHead(200, { "Content-Length": payload.length });
        res.end(payload);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const comfy = path.join(root, "ComfyUI");
    const vae = path.join(comfy, "models", "vae");
    try {
        await fsp.mkdir(vae, { recursive: true });
        await fsp.chmod(vae, 0o500); // 只读：写入一定失败
        const index = {
            schema: 1,
            version: "readonly",
            packs: [],
            resources: [
                {
                    id: "readonly-file",
                    type: "model",
                    label: "Readonly",
                    target: "vae/ro.bin",
                    size: payload.length,
                    sources: [{ url: `http://127.0.0.1:${port}/ro.bin` }],
                },
            ],
        };
        const manager = await makeManager({ index, comfyDir: comfy, root });
        const job = manager.install({ ids: ["readonly-file"] });
        const finished = await waitForJob(manager, job.id);
        assert.equal(finished.status, "error");
        // 关键点：报的是「目录不可写」，而且**没有**发生下载。
        assert.match(finished.items[0].error, /不可写|只读|无法写入/);
        // 光说「不可写」不够：必须告诉用户能怎么改。
        assert.match(finished.items[0].hint, /权限|可写/);
        assert.equal(hits, 0, `download must not start when the target is read-only (hits=${hits})`);
        const leftovers = await listAll(vae);
        assert.deepEqual(leftovers, []);
    } finally {
        await fsp.chmod(vae, 0o700).catch(() => {});
        await new Promise((resolve) => server.close(resolve));
        await fsp.rm(root, { recursive: true, force: true });
    }
});

test("a partially-downloaded .part from an aborted run is resumed, not restarted or left behind", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "clean-resume-"));
    const payload = crypto.randomBytes(32 * 1024);
    const digest = crypto.createHash("sha256").update(payload).digest("hex");
    const ranges = [];
    const server = http.createServer((req, res) => {
        const range = req.headers.range || "";
        ranges.push(range);
        const start = Number(/bytes=(\d+)-/.exec(range)?.[1] || 0);
        const body = payload.subarray(start);
        if (range) {
            res.writeHead(206, {
                "Content-Length": body.length,
                "Content-Range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
            });
        } else {
            res.writeHead(200, { "Content-Length": body.length });
        }
        res.end(body);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    try {
        const comfy = path.join(root, "ComfyUI");
        await fsp.mkdir(path.join(comfy, "models", "vae"), { recursive: true });
        // 预先放一个只下了一半的 .part。
        const half = Math.floor(payload.length / 2);
        await fsp.writeFile(path.join(comfy, "models", "vae", "resume.bin.part"), payload.subarray(0, half));
        const index = {
            schema: 1,
            version: "resume",
            packs: [],
            resources: [
                {
                    id: "resume-file",
                    type: "model",
                    label: "Resume",
                    target: "vae/resume.bin",
                    size: payload.length,
                    sha256: digest,
                    sources: [{ url: `http://127.0.0.1:${port}/resume.bin` }],
                },
            ],
        };
        const manager = await makeManager({ index, comfyDir: comfy, root });
        const job = manager.install({ ids: ["resume-file"] });
        const finished = await waitForJob(manager, job.id);
        assert.equal(finished.status, "done", JSON.stringify(finished));
        assert.deepEqual(await fsp.readFile(path.join(comfy, "models", "vae", "resume.bin")), payload);
        // 续传确实用了 Range，而不是从头再下一遍。
        assert.ok(ranges.some((range) => range === `bytes=${half}-`), `expected a Range resume: ${JSON.stringify(ranges)}`);
        assert.deepEqual(await listAll(path.join(comfy, "models", "vae")), ["resume.bin"]);
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await fsp.rm(root, { recursive: true, force: true });
    }
});

test("a failed node install removes the extraction scratch directory", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "clean-node-"));
    const server = http.createServer((_req, res) => {
        // 一个坏 zip：解压必然失败。
        const junk = Buffer.from("this is not a zip file at all");
        res.writeHead(200, { "Content-Type": "application/zip", "Content-Length": junk.length });
        res.end(junk);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    try {
        const comfy = path.join(root, "ComfyUI");
        await fsp.mkdir(path.join(comfy, "custom_nodes"), { recursive: true });
        const junk = Buffer.from("this is not a zip file at all");
        const index = {
            schema: 1,
            version: "bad-node",
            packs: [],
            resources: [
                {
                    id: "bad-node",
                    type: "node",
                    label: "Bad node",
                    target: "custom_nodes/ComfyUI-bad",
                    size: junk.length,
                    sha256: crypto.createHash("sha256").update(junk).digest("hex"),
                    sources: [{ url: `http://127.0.0.1:${port}/node.zip` }],
                },
            ],
        };
        const manager = await makeManager({ index, comfyDir: comfy, root });
        const job = manager.install({ ids: ["bad-node"] });
        const finished = await waitForJob(manager, job.id);
        assert.equal(finished.status, "error");
        assert.equal(fs.existsSync(path.join(comfy, "custom_nodes", "ComfyUI-bad")), false);
        const scratch = fs.existsSync(path.join(comfy, ".canvas-install")) ? fs.readdirSync(path.join(comfy, ".canvas-install")) : [];
        assert.deepEqual(scratch, [], `install scratch must be cleaned: ${JSON.stringify(scratch)}`);
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await fsp.rm(root, { recursive: true, force: true });
    }
});

// #8 把这条预检从「下载时逐个文件」提前到「开任务之前」：用户点的是一次装齐，
// 装到第四个才发现装不下等于白等。断言因此从「job 里的 item 报错」变成「install 直接拒绝」，
// 但拦住的时机更强——一个 job 都不该被创建出来。
test("an out-of-space preflight is refused with the size, before writing or creating a job", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "clean-space-"));
    const comfy = path.join(root, "ComfyUI");
    try {
        await fsp.mkdir(path.join(comfy, "models", "vae"), { recursive: true });
        const index = {
            schema: 1,
            version: "space",
            packs: [],
            resources: [
                {
                    id: "huge-file",
                    type: "model",
                    label: "Huge",
                    target: "vae/huge.bin",
                    // 一个不可能放得下的体积，触发 1.05× 预检。
                    size: Number.MAX_SAFE_INTEGER,
                    sources: [{ url: "http://127.0.0.1:1/never.bin" }],
                },
            ],
        };
        const manager = await makeManager({ index, comfyDir: comfy, root });
        assert.throws(
            () => manager.install({ ids: ["huge-file"] }),
            (error) => {
                assert.match(error.message, /磁盘空间/);
                // 说明差多少，而不是只说「空间不足」。
                assert.match(error.message, /还差/);
                assert.ok(error.disk?.shortfallBytes > 0);
                return true;
            },
        );
        // 连 .part 都不该创建。
        assert.deepEqual(await listAll(path.join(comfy, "models", "vae")), []);
    } finally {
        await fsp.rm(root, { recursive: true, force: true });
    }
});
