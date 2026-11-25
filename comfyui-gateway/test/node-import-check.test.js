import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { createResourceManager } from "../src/resources.js";

// PLAN §6.4：三来源 + 强制 sha + 解压后找 __init__.py 全部沿用；
// **mac 追加装后 import 复验**——用执行端自己的解释器真的把节点模块加载一遍。
// 失败则回滚并报平台缺口，不能只是「装上了」。这条是本工单四个未证实假设之一。

async function waitForJob(manager, id, timeoutMs = 20000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        const job = manager.getJob(id);
        if (job && ["done", "error", "canceled"].includes(job.status)) return job;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("job timeout");
}

function pythonForVerification() {
    for (const candidate of ["/usr/bin/python3", "/opt/homebrew/bin/python3", "python3"]) {
        const probe = spawnSync(candidate, ["-c", "print(1)"], { encoding: "utf8" });
        if (probe.status === 0) return candidate;
    }
    return "";
}

const PYTHON = pythonForVerification();

// 造一个 zip：目录名 + 若干文件。
async function makeNodeZip(root, { name, initSource, extraFiles = {} }) {
    const source = path.join(root, "src", name);
    await fsp.mkdir(source, { recursive: true });
    await fsp.writeFile(path.join(source, "__init__.py"), initSource, "utf8");
    for (const [rel, content] of Object.entries(extraFiles)) {
        const file = path.join(source, rel);
        await fsp.mkdir(path.dirname(file), { recursive: true });
        await fsp.writeFile(file, content, "utf8");
    }
    const archive = path.join(root, `${name}.zip`);
    const zipped = spawnSync("tar", ["-a", "-c", "-f", `${name}.zip`, "-C", "src", name], { cwd: root, encoding: "utf8" });
    assert.equal(zipped.status, 0, zipped.stderr);
    const payload = await fsp.readFile(archive);
    return { payload, digest: (await import("node:crypto")).createHash("sha256").update(payload).digest("hex") };
}

async function withNodeInstall({ nodeName, initSource, extraFiles = {}, platform, nodePython, comfyPythonFiles = {} }, run) {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "node-import-check-"));
    const comfy = path.join(root, "ComfyUI");
    await fsp.mkdir(path.join(comfy, "custom_nodes"), { recursive: true });
    await fsp.mkdir(path.join(root, "resources"), { recursive: true });
    let server = null;
    try {
        // 执行端根目录上的假包（比如 `comfy`），用来验证复验的工作目录对不对。
        for (const [rel, content] of Object.entries(comfyPythonFiles)) {
            const file = path.join(comfy, rel);
            await fsp.mkdir(path.dirname(file), { recursive: true });
            await fsp.writeFile(file, content, "utf8");
        }
        const { payload, digest } = await makeNodeZip(root, { name: nodeName, initSource, extraFiles });
        server = http.createServer((_req, res) => {
            res.writeHead(200, { "Content-Type": "application/zip", "Content-Length": payload.length });
            res.end(payload);
        });
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const port = server.address().port;
        const index = {
            schema: 1,
            version: "node-import-check",
            packs: [],
            resources: [
                {
                    id: "test-node",
                    type: "node",
                    label: "Test node",
                    target: `custom_nodes/${nodeName}`,
                    size: payload.length,
                    sha256: digest,
                    sources: [{ url: `http://127.0.0.1:${port}/node.zip`, label: "本地" }],
                },
            ],
        };
        await fsp.writeFile(path.join(root, "resources", "index.json"), JSON.stringify(index), "utf8");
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
            platform: () => platform || process.platform,
            nodePython: () => (nodePython === undefined ? PYTHON : nodePython),
        });
        await manager.init();
        const job = manager.install({ ids: ["test-node"] });
        const finished = await waitForJob(manager, job.id);
        return await run({ manager, finished, comfy, target: path.join(comfy, "custom_nodes", nodeName) });
    } finally {
        if (server) await new Promise((resolve) => server.close(resolve));
        await fsp.rm(root, { recursive: true, force: true });
    }
}

const GOOD_NODE = "NODE_CLASS_MAPPINGS = {}\nNODE_DISPLAY_NAME_MAPPINGS = {}\n";
const BROKEN_NODE = "import definitely_missing_module_t07\nNODE_CLASS_MAPPINGS = {}\n";

test("an installable node is verified by importing it with the executor's own interpreter", { skip: !PYTHON }, async () => {
    await withNodeInstall({ nodeName: "ComfyUI-good", initSource: GOOD_NODE }, async ({ finished, target }) => {
        assert.equal(finished.status, "done", JSON.stringify(finished));
        const item = finished.items[0];
        assert.equal(item.status, "done");
        // 复验的结论要能被上层看见，而不是「装完了」四个字。
        assert.equal(item.importChecked, true);
        assert.equal(fs.existsSync(path.join(target, "__init__.py")), true);
    });
});

test("a node that cannot be imported is rolled back and reported as a platform gap", { skip: !PYTHON }, async () => {
    await withNodeInstall({ nodeName: "ComfyUI-broken", initSource: BROKEN_NODE }, async ({ finished, target, comfy }) => {
        assert.equal(finished.status, "error", JSON.stringify(finished));
        const item = finished.items[0];
        assert.match(item.error, /加载不了|import|导入/);
        // 回滚：目标目录必须消失，不能留一个「装上了但加载不了」的插件在 custom_nodes 里。
        assert.equal(fs.existsSync(target), false, "the half-installed node dir must be removed");
        // 也不能留下临时目录。
        const leftovers = fs.existsSync(path.join(comfy, ".canvas-install")) ? fs.readdirSync(path.join(comfy, ".canvas-install")) : [];
        assert.deepEqual(leftovers, [], `install scratch must be cleaned: ${JSON.stringify(leftovers)}`);
        // 归类为平台缺口（节点能装但在这台机器加载不了）。
        assert.equal(item.platformGap?.kind, "platform");
    });
});

test("on Windows the import check is not performed: that path is the regression baseline", { skip: !PYTHON }, async () => {
    await withNodeInstall({ nodeName: "ComfyUI-broken-win", initSource: BROKEN_NODE, platform: "win32" }, async ({ finished }) => {
        // 不跑 import 复验时保持旧行为：装完就算完成（重启后由 ComfyUI 自己报加载失败）。
        assert.equal(finished.status, "done", JSON.stringify(finished));
        assert.equal(finished.items[0].importChecked, false);
    });
});

test("when no executor interpreter is resolvable, the node is not silently accepted", { skip: !PYTHON }, async () => {
    await withNodeInstall({ nodeName: "ComfyUI-no-python", initSource: GOOD_NODE, nodePython: "" }, async ({ finished, target }) => {
        // 没有解释器就无法复验；此时「装上了」这句话没有证据，必须如实说明而不是假装通过。
        assert.equal(finished.status, "done", JSON.stringify(finished));
        const item = finished.items[0];
        assert.equal(item.importChecked, false);
        assert.match(item.hint || "", /没有可用的解释器|无法复验/);
        assert.equal(fs.existsSync(path.join(target, "__init__.py")), true);
    });
});

// 真实的 ComfyUI 自定义节点几乎都会 `import comfy` / `import folder_paths`——
// 那是 ComfyUI 自己进程里的顶层模块。复验如果拿 custom_nodes 当工作目录，
// 这些导入必然失败，于是把完全正常的节点误判成「加载不了」并回滚。
// 复验必须以执行端根目录为工作目录（ComfyUI 自己就是这么跑的）。
test("the import check runs with the ComfyUI root as its working directory", { skip: !PYTHON }, async () => {
    const initSource = [
        "import folder_paths",       // ComfyUI 进程里的顶层模块
        "from comfy import model_management",
        "NODE_CLASS_MAPPINGS = {}",
        "NODE_DISPLAY_NAME_MAPPINGS = {}",
        "",
    ].join("\n");
    await withNodeInstall({
        nodeName: "ComfyUI-needs-comfy",
        initSource,
        comfyPythonFiles: {
            "folder_paths.py": "models_dir = 'models'\n",
            "comfy/__init__.py": "",
            "comfy/model_management.py": "VRAM_STATE = {}\n",
        },
    }, async ({ finished, target }) => {
        assert.equal(finished.status, "done", `a node importing comfy must not be rolled back: ${JSON.stringify(finished.items[0])}`);
        assert.equal(finished.items[0].importChecked, true);
        assert.equal(fs.existsSync(path.join(target, "__init__.py")), true);
    });
});

test("a node importing a module that truly is missing still fails and rolls back", { skip: !PYTHON }, async () => {
    // 反向验证：不是把 cwd 一改了事。真的缺依赖时仍要判失败。
    const initSource = "import comfy\nimport a_module_that_does_not_exist_t07\nNODE_CLASS_MAPPINGS = {}\n";
    await withNodeInstall({
        nodeName: "ComfyUI-really-broken",
        initSource,
        comfyPythonFiles: { "comfy/__init__.py": "" },
    }, async ({ finished, target }) => {
        assert.equal(finished.status, "error", JSON.stringify(finished.items[0]));
        assert.match(finished.items[0].error, /加载不了/);
        assert.equal(fs.existsSync(target), false);
    });
});
