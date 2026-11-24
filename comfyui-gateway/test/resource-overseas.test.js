import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createResourceManager } from "../src/resources.js";

async function waitForJob(manager, id, timeoutMs = 10000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        const job = manager.getJob(id);
        if (job && ["done", "error", "canceled"].includes(job.status)) return job;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("job timeout");
}

// 一个真实存在的境内源 + 一个国外源。两个都指向同一份字节，
// 但只有当开关打开时才允许走到国外那个——测试靠「哪个被打过」判断。
async function withServers(run) {
    const payload = crypto.randomBytes(32 * 1024);
    const digest = crypto.createHash("sha256").update(payload).digest("hex");
    const hits = [];
    const make = (name) =>
        http.createServer((_req, res) => {
            hits.push(name);
            res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": payload.length });
            res.end(payload);
        });
    const domestic = make("domestic");
    const overseas = make("overseas");
    await new Promise((resolve) => domestic.listen(0, "127.0.0.1", resolve));
    await new Promise((resolve) => overseas.listen(0, "127.0.0.1", resolve));
    try {
        return await run({ payload, digest, hits, domesticPort: domestic.address().port, overseasPort: overseas.address().port });
    } finally {
        await new Promise((resolve) => domestic.close(resolve));
        await new Promise((resolve) => overseas.close(resolve));
    }
}

async function makeManager({ root, allowOverseas, index }) {
    const resourcesDir = path.join(root, "resources");
    await fsp.mkdir(resourcesDir, { recursive: true });
    await fsp.writeFile(path.join(resourcesDir, "index.json"), JSON.stringify(index), "utf8");
    const manager = createResourceManager({
        config: {
            rootDir: root,
            dataDir: path.join(root, "data"),
            comfyDir: path.join(root, "ComfyUI"),
            comfyWorkflowsDir: "",
            resourcesIndexUrl: "",
            resourcesFetchTimeoutMs: 1000,
            resourceConcurrency: 1,
        },
        setup: { loaderOptions: () => ({}), status: () => ({ comfyReachable: true }), scan: async () => ({}) },
        logger: null,
        allowOverseas: () => allowOverseas,
    });
    await manager.init();
    return manager;
}

test("overseas sources are excluded from the candidate list unless allowOverseas is on", async () => {
    await withServers(async ({ payload, digest, hits, domesticPort, overseasPort }) => {
        // 本地回环在这套判定里是「境内」，所以国外源只能用显式标记表达；
        // 这正是索引里 GitHub / huggingface 的写法。
        const index = {
            schema: 1,
            version: "overseas-gate",
            packs: [],
            resources: [
                {
                    id: "gated-file",
                    type: "model",
                    label: "Gated file",
                    target: "vae/gated.bin",
                    size: payload.length,
                    sha256: digest,
                    sources: [
                        { url: `http://127.0.0.1:${domesticPort}/a.bin`, label: "国内镜像" },
                        { url: `http://127.0.0.1:${overseasPort}/a.bin`, label: "境外源", overseas: true },
                    ],
                },
            ],
        };
        const root = await fsp.mkdtemp(path.join(os.tmpdir(), "resource-overseas-off-"));
        try {
            await fsp.mkdir(path.join(root, "ComfyUI", "models", "vae"), { recursive: true });
            const manager = await makeManager({ root, allowOverseas: false, index });
            const job = manager.install({ ids: ["gated-file"] });
            const finished = await waitForJob(manager, job.id);
            assert.equal(finished.status, "done", JSON.stringify(finished));
            assert.deepEqual(hits, ["domestic"], "默认不应请求境外源");
            const status = manager.status();
            const item = status.resources.find((entry) => entry.id === "gated-file");
            assert.equal(item.status, "present");
        } finally {
            await fsp.rm(root, { recursive: true, force: true });
        }
    });
});

test("with allowOverseas on, a failing domestic mirror still falls through to the overseas source", async () => {
    await withServers(async ({ payload, digest, hits, overseasPort }) => {
        // 境内源单独起一个永不返回 200 的服务，和上面的「正常境内源」互不干扰。
        const dead = http.createServer((_req, res) => {
            hits.push("domestic-dead");
            res.writeHead(404);
            res.end("nope");
        });
        await new Promise((resolve) => dead.listen(0, "127.0.0.1", resolve));
        const deadPort = dead.address().port;
        const index = {
            schema: 1,
            version: "overseas-on",
            packs: [],
            resources: [
                {
                    id: "gated-file",
                    type: "model",
                    label: "Gated file",
                    target: "vae/gated.bin",
                    size: payload.length,
                    sha256: digest,
                    sources: [
                        { url: `http://127.0.0.1:${deadPort}/missing.bin`, label: "国内镜像（404）" },
                        { url: `http://127.0.0.1:${overseasPort}/a.bin`, label: "境外源", overseas: true },
                    ],
                },
            ],
        };
        const root = await fsp.mkdtemp(path.join(os.tmpdir(), "resource-overseas-on-"));
        try {
            await fsp.mkdir(path.join(root, "ComfyUI", "models", "vae"), { recursive: true });
            const manager = await makeManager({ root, allowOverseas: true, index });
            const job = manager.install({ ids: ["gated-file"] });
            const finished = await waitForJob(manager, job.id);
            assert.equal(finished.status, "done", JSON.stringify(finished));
            assert.ok(hits.includes("overseas"), `境外源应当作为兜底被请求：${JSON.stringify(hits)}`);
            assert.deepEqual(await fsp.readFile(path.join(root, "ComfyUI", "models", "vae", "gated.bin")), payload);
        } finally {
            await new Promise((resolve) => dead.close(resolve));
            await fsp.rm(root, { recursive: true, force: true });
        }
    });
});

test("a resource with only overseas sources says so readably instead of reporting a bare network error", async () => {
    const index = {
        schema: 1,
        version: "overseas-only",
        packs: [],
        resources: [
            {
                id: "overseas-only",
                type: "model",
                label: "Overseas only",
                target: "vae/only.bin",
                size: 16,
                sources: [{ url: "https://huggingface.co/a/only.bin", label: "上游" }],
            },
        ],
    };
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "resource-overseas-only-"));
    try {
        await fsp.mkdir(path.join(root, "ComfyUI", "models", "vae"), { recursive: true });
        const manager = await makeManager({ root, allowOverseas: false, index });
        const job = manager.install({ ids: ["overseas-only"] });
        const finished = await waitForJob(manager, job.id);
        assert.equal(finished.status, "error");
        const item = finished.items[0];
        assert.match(item.error, /国外源|境外源/);
        // 半成品必须被清掉，不留一个空文件在模型目录里。
        const leftovers = await fsp.readdir(path.join(root, "ComfyUI", "models", "vae"));
        assert.deepEqual(leftovers, []);
    } finally {
        await fsp.rm(root, { recursive: true, force: true });
    }
});
