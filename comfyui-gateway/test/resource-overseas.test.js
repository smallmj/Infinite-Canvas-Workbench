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

// 验收 #8 第 3 条落到**真实的随包索引**上。
//
// 上面几条用的是合成索引（host 无所谓，靠显式标记）。这条用的是会随包发布的
// 那份 resources/index.json——里面既有 modelscope / hf-mirror，也有 huggingface
// 与 github。开关关掉时如果还有任何一个境外主机会成为候选，用户的第一反应
// 「怎么又连不上了」就会回来。所以这里直接对整个索引做全量断言。
test("the shipped index offers no overseas candidate at all while the switch is off", async () => {
    const indexPath = path.resolve(import.meta.dirname, "..", "resources", "index.json");
    const shipped = JSON.parse(await fsp.readFile(indexPath, "utf8"));
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "resource-overseas-shipped-"));
    try {
        await fsp.mkdir(path.join(root, "ComfyUI", "models"), { recursive: true });
        const resourcesDir = path.join(root, "resources");
        await fsp.mkdir(resourcesDir, { recursive: true });
        await fsp.writeFile(path.join(resourcesDir, "index.json"), JSON.stringify(shipped), "utf8");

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
            allowOverseas: () => false,
        });
        await manager.init();
        const ids = manager.status().resources.filter((item) => item.type === "model").map((item) => item.id);
        assert.ok(ids.length > 20, `shipped index should have plenty of models: ${ids.length}`);
        const plan = manager.plan({ ids });
        const hosts = new Set();
        for (const entry of plan.entries) for (const source of entry.sources) if (source.host) hosts.add(source.host);
        assert.ok(hosts.size > 0, "the plan must expose the candidate hosts it would use");
        const overseas = [...hosts].filter((host) => /(^|\.)(huggingface\.co|github\.com|githubusercontent\.com|civitai\.com)$/.test(host));
        assert.deepEqual(overseas, [], `no overseas host may be a candidate while the switch is off: ${JSON.stringify([...hosts])}`);
        // 而且国内源确实在（否则这条断言会因为「一个源都没有」而假通过）。
        assert.ok([...hosts].some((host) => /modelscope\.cn$|hf-mirror\.com$|aifasthub\.com$/.test(host)), JSON.stringify([...hosts]));
        assert.equal(plan.allowOverseas, false);
    } finally {
        await fsp.rm(root, { recursive: true, force: true });
    }
});

test("turning the switch on appends overseas hosts without dropping the domestic ones", async () => {
    const indexPath = path.resolve(import.meta.dirname, "..", "resources", "index.json");
    const shipped = JSON.parse(await fsp.readFile(indexPath, "utf8"));
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "resource-overseas-shipped-on-"));
    const hostsFor = async (allowOverseas) => {
        const resourcesDir = path.join(root, "resources");
        await fsp.mkdir(resourcesDir, { recursive: true });
        await fsp.writeFile(path.join(resourcesDir, "index.json"), JSON.stringify(shipped), "utf8");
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
        const ids = manager.status().resources.filter((item) => item.type === "model").map((item) => item.id);
        const plan = manager.plan({ ids });
        const hosts = new Set();
        for (const entry of plan.entries) for (const source of entry.sources) if (source.host) hosts.add(source.host);
        return hosts;
    };
    try {
        await fsp.mkdir(path.join(root, "ComfyUI", "models"), { recursive: true });
        const off = await hostsFor(false);
        const on = await hostsFor(true);
        // 打开是「追加」：关闭时的每一个候选源在打开后仍然在。
        for (const host of off) assert.ok(on.has(host), `turning the switch on must not drop ${host}`);
        assert.ok([...on].some((host) => /huggingface\.co$|github\.com$/.test(host)), JSON.stringify([...on]));
    } finally {
        await fsp.rm(root, { recursive: true, force: true });
    }
});
