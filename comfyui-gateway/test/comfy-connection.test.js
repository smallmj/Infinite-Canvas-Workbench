import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createMockComfyServer } from "../mock/comfyui-mock.mjs";
import { remoteWriteRefusal, resolveCapabilities } from "../src/comfy-connection.js";
import { createGatewayApp, stopGateway } from "../src/server.js";

process.env.DISABLE_NODE_BOOTSTRAP = "1";

const root = path.resolve(import.meta.dirname, "..");

async function jsonFetch(url, options) {
  const response = await fetch(url, options);
  const data = await response.json();
  return { response, data };
}

async function copyWorkflows(target) {
  await fsp.mkdir(target, { recursive: true });
  for (const file of ["mock-image.json", "mock-image-edit.json", "mock-video.json", "registry.json"]) {
    await fsp.copyFile(path.join(root, "test", "fixtures", file), path.join(target, file));
  }
}

// 假的启动器控制口：只回答「我有没有持有这个执行端的子进程」这一件事。
function startFakeLauncher({ ownedProcess = false, adoptedUrl = "" } = {}) {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, "http://127.0.0.1").pathname;
    res.setHeader("content-type", "application/json");
    if (pathname === "/comfy-ownership") {
      res.end(JSON.stringify({ ok: true, ownedProcess, adoptedUrl, pid: ownedProcess ? 4242 : null }));
      return;
    }
    if (pathname === "/health") {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: "not found" }));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((done) => server.close(done)) });
    });
  });
}

// 一套最小现场：临时目录 + mock 执行端 + 可选假启动器 + 真网关。
async function withGateway({ connection = {}, launcher = null, comfyUrl = null, comfyDir = "", dataDir = "" } = {}, run) {
  const tempDir = dataDir || (await fsp.mkdtemp(path.join(os.tmpdir(), "comfy-connection-")));
  const ownTemp = !dataDir;
  const workflows = path.join(tempDir, "workflows");
  await copyWorkflows(workflows);
  const mock = comfyUrl ? null : createMockComfyServer({ port: 0, delayMs: 20, quiet: true });
  if (mock) await mock.start();
  const fakeLauncher = launcher === null ? null : await startFakeLauncher(launcher);
  let server;
  const created = await createGatewayApp({
    comfyUrl: comfyUrl || mock.url,
    comfyDir: comfyDir || tempDir,
    workflowDir: workflows,
    dataDir: path.join(tempDir, "data"),
    outputDir: path.join(tempDir, "data", "outputs"),
    publicBaseUrl: "http://127.0.0.1:18199",
    corsOrigins: ["http://localhost:3000"],
    requestTimeoutMs: 15000,
    videoTimeoutMs: 15000,
    pollIntervalMs: 50,
    scanOnStart: false,
    watchWorkflows: false,
    launcherControlUrl: fakeLauncher?.url || "",
    ...connection,
  });
  server = created.app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    return await run({ ...created, baseUrl, tempDir, mock, fakeLauncher });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await stopGateway({ ...created, server });
    await fakeLauncher?.close();
    await mock?.stop();
    if (ownTemp) await fsp.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test("capability matrix reports all three layers for a launcher-owned spawn", async () => {
  await withGateway({ connection: { comfyConnectionMode: "spawn" }, launcher: { ownedProcess: true } }, async ({ baseUrl }) => {
    const { response, data } = await jsonFetch(`${baseUrl}/api/comfy-connection`);
    assert.equal(response.status, 200);
    assert.equal(data.connection.mode, "spawn");
    assert.equal(data.capabilities.mode, "spawn");
    assert.equal(data.capabilities.requestedMode, "spawn");
    assert.equal(data.capabilities.ownership.ownedProcess, true);
    for (const layer of ["connection", "resource", "control"]) {
      assert.equal(data.capabilities.layers[layer].available, true, `${layer} should be available in spawn`);
      assert.equal(typeof data.capabilities.layers[layer].reason, "string");
      assert.ok(data.capabilities.layers[layer].reason.length > 0, `${layer} reason should be readable`);
    }
  });
});

test("remote mode keeps only the connection layer and explains the rest", async () => {
  await withGateway({ connection: { comfyConnectionMode: "remote" }, launcher: { ownedProcess: true } }, async ({ baseUrl }) => {
    const { data } = await jsonFetch(`${baseUrl}/api/comfy-connection`);
    assert.equal(data.connection.mode, "remote");
    assert.equal(data.capabilities.mode, "remote");
    assert.equal(data.capabilities.layers.connection.available, true);
    assert.equal(data.capabilities.layers.resource.available, false);
    assert.equal(data.capabilities.layers.control.available, false);
    assert.match(data.capabilities.layers.resource.reason, /文件系统/);
    assert.match(data.capabilities.layers.control.reason, /进程/);
  });
});

test("a loopback instance the launcher does not own is never treated as spawn", async () => {
  // 关键 AC：执行端监听 127.0.0.1，但启动器并不持有它的子进程（用户自己启动的）。
  const address = "http://127.0.0.1:8188";
  await withGateway(
    { connection: { comfyConnectionMode: "spawn", comfyUrl: address }, launcher: { ownedProcess: false } },
    async ({ baseUrl }) => {
      const { data } = await jsonFetch(`${baseUrl}/api/comfy-connection`);
      // 配置要的是 spawn，但所有权不成立 → 必须降级，不能按地址猜成 spawn。
      assert.notEqual(data.capabilities.mode, "spawn");
      assert.equal(data.capabilities.mode, "adopt");
      assert.equal(data.capabilities.requestedMode, "spawn");
      assert.equal(data.capabilities.degraded, true);
      assert.equal(data.capabilities.ownership.ownedProcess, false);
      assert.equal(data.capabilities.ownership.source, "launcher");
      assert.ok(data.capabilities.notes.length > 0);
      assert.match(data.capabilities.notes[0], /并未持有/);
    },
  );
});

test("without a launcher the connection layer still works but control is refused", async () => {
  await withGateway({ connection: { comfyConnectionMode: "spawn" } }, async ({ baseUrl }) => {
    const { data } = await jsonFetch(`${baseUrl}/api/comfy-connection`);
    // 没有启动器 = 没有任何进程所有权的证据，一律不能判成 spawn。
    assert.equal(data.capabilities.mode, "adopt");
    assert.equal(data.capabilities.ownership.source, "no-launcher");
    assert.equal(data.capabilities.layers.connection.available, true);
    assert.equal(data.capabilities.layers.control.available, false);
    assert.match(data.capabilities.layers.control.reason, /启动器不可达/);
  });
});

// 远端模式下这些写操作整块拒绝：不是 500、也不是静默成功。
const remoteWriteCalls = [
  ["POST", "/api/resources/install", { ids: ["sage_h3"] }],
  ["POST", "/api/resources/pick-replacement", { resourceId: "sage_h3" }],
  ["POST", "/api/resources/jobs/abc/cancel", {}],
  ["POST", "/api/system/restart-comfy", {}],
  ["POST", "/api/setup/pick-directory", { title: "选目录" }],
  ["POST", "/api/setup/model-alias", { classType: "UNETLoader", input: "unet_name", from: "a", to: "b" }],
];

for (const [method, pathname, body] of remoteWriteCalls) {
  test(`remote mode refuses ${method} ${pathname} with a readable reason`, async () => {
    await withGateway({ connection: { comfyConnectionMode: "remote" }, launcher: { ownedProcess: true } }, async ({ baseUrl }) => {
      const response = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({}));
      assert.ok([403, 409].includes(response.status), `${pathname} must be refused with 403/409, got ${response.status}`);
      const message = data?.error?.message || data?.error || "";
      assert.ok(String(message).length > 0, `${pathname} must explain why`);
      assert.match(String(message), /远端/);
    });
  });
}

test("an unresolvable local root does not close the install entry point", async () => {
  // 资源层不可用有第二个原因：本机实例目录解析不到。那是配置问题，不是所有权边界，
  // 不该把安装入口锁死（关掉它用户连修的机会都没有）。
  const capabilities = resolveCapabilities({
    connection: { mode: "adopt", url: "http://127.0.0.1:8188" },
    ownership: { ownedProcess: false, launcherReachable: true, source: "launcher" },
    localRoot: "",
  });
  assert.equal(capabilities.layers.resource.available, false);
  assert.equal(remoteWriteRefusal(capabilities, "resource"), null);
});

test("same writes still work when the mode is adopt", async () => {
  await withGateway({ connection: { comfyConnectionMode: "adopt" }, launcher: { ownedProcess: false } }, async ({ baseUrl }) => {
    // 资源层可用时不能用 409 挡住：这里只要它没被连接模式拦下即可。
    const response = await fetch(`${baseUrl}/api/resources/install`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [] }),
    });
    assert.notEqual(response.status, 409);
  });
});

test("saving the connection persists it and switches the live address without a restart", async () => {
  // 第二台执行端：改完配置必须真的切过去，而不是还在用启动时注入的那个地址。
  const other = createMockComfyServer({ port: 0, delayMs: 20, quiet: true });
  await other.start();
  try {
    await withGateway({ connection: { comfyConnectionMode: "adopt" }, launcher: { ownedProcess: false } }, async ({ baseUrl, tempDir }) => {
      const before = await jsonFetch(`${baseUrl}/api/comfy-connection`);
      assert.notEqual(before.data.connection.url, other.url);

      const saved = await jsonFetch(`${baseUrl}/api/comfy-connection`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "adopt", url: other.url }),
      });
      assert.equal(saved.response.status, 200);
      assert.equal(saved.data.connection.url, other.url);
      assert.equal(saved.data.reachable, true);

      // 不重启网关：/health 报的执行端地址与 /api/comfy-connection 立刻一致。
      const health = await jsonFetch(`${baseUrl}/health`);
      assert.equal(health.data.comfy.url, other.url);
      assert.equal(health.data.comfy.reachable, true);

      // 落盘：真的写进 data/comfy-connection.json，下次启动读得到。
      const raw = JSON.parse(await fsp.readFile(path.join(tempDir, "data", "comfy-connection.json"), "utf8"));
      assert.equal(raw.url, other.url);
      assert.equal(raw.mode, "adopt");
    });
  } finally {
    await other.stop();
  }
});

test("connection config rejects an unknown mode instead of silently accepting it", async () => {
  await withGateway({ connection: { comfyConnectionMode: "adopt" }, launcher: { ownedProcess: false } }, async ({ baseUrl }) => {
    const response = await fetch(`${baseUrl}/api/comfy-connection`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "telepathy" }),
    });
    assert.equal(response.status, 400);
    const data = await response.json();
    assert.match(data.error.message, /remote.*adopt.*spawn/);
  });
});

// 全新安装：从来没有选过模式。空模式是既有语义（交给能力矩阵按所有权推断），
// 不是非法值——把它当非法值就是把「第一次打开产品」这条路堵死。
test("a fresh install can save without ever picking a mode", async () => {
  await withGateway({}, async ({ baseUrl }) => {
    const fresh = await jsonFetch(`${baseUrl}/api/comfy-connection`);
    assert.equal(fresh.data.connection.mode, "");

    const saved = await jsonFetch(`${baseUrl}/api/comfy-connection`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "http://127.0.0.1:8188", allowOverseas: true }),
    });
    assert.equal(saved.response.status, 200);
    // 保存后 mode 仍然是空：用户没选过，就不该替他记下一个选过的值。
    assert.equal(saved.data.connection.mode, "");
    assert.equal(saved.data.connection.allowOverseas, true);
  });
});

test("an explicitly empty mode is saved as empty, not rejected", async () => {
  await withGateway({}, async ({ baseUrl }) => {
    // 前端 Radio 一项都没选中时，表单可能把 mode 报成 ""（而不是不带这个字段）。
    const saved = await jsonFetch(`${baseUrl}/api/comfy-connection`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "", url: "http://127.0.0.1:8188", allowOverseas: true }),
    });
    assert.equal(saved.response.status, 200);
    assert.equal(saved.data.connection.mode, "");
    assert.equal(saved.data.connection.allowOverseas, true);
  });
});

// 收紧语义，不是放松校验：空值放行，但任何非空且不认识的值都必须是 400，
// 而且要仍是同一个 code——前端与 CI 都靠这个 code 分辨「选错了」。
for (const bogus of ["bogus", "SPAWN2", "cuda"]) {
  test(`an unknown non-empty mode is still rejected: ${bogus}`, async () => {
    await withGateway({}, async ({ baseUrl }) => {
      const response = await fetch(`${baseUrl}/api/comfy-connection`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: bogus, url: "http://127.0.0.1:8188" }),
      });
      assert.equal(response.status, 400);
      const data = await response.json();
      assert.equal(data.error.code, "invalid_connection_mode");
      assert.match(data.error.message, /remote.*adopt.*spawn/);
    });
  });
}

test("changing only allowOverseas keeps a blank mode blank and takes effect", async () => {
  // 这正是用户踩的路径：只想打开国外源开关，mode 一个字都没动。
  await withGateway({}, async ({ baseUrl, tempDir }) => {
    const saved = await jsonFetch(`${baseUrl}/api/comfy-connection`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ allowOverseas: true }),
    });
    assert.equal(saved.response.status, 200);
    assert.equal(saved.data.connection.mode, "");
    assert.equal(saved.data.connection.allowOverseas, true);

    // 落盘：下次启动读回来的还是「没选过模式 + 国外源已开」。
    const raw = JSON.parse(await fsp.readFile(path.join(tempDir, "data", "comfy-connection.json"), "utf8"));
    assert.equal(raw.mode, "");
    assert.equal(raw.allowOverseas, true);
  });
});

test("switching to remote revokes resource access immediately", async () => {
  await withGateway({ connection: { comfyConnectionMode: "adopt" }, launcher: { ownedProcess: false } }, async ({ baseUrl }) => {
    const allowed = await jsonFetch(`${baseUrl}/api/comfy-connection`);
    assert.equal(allowed.data.capabilities.layers.resource.available, true);

    await jsonFetch(`${baseUrl}/api/comfy-connection`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "remote" }),
    });

    // 不重启网关，同一个进程里第二次请求就该被拒。
    const refused = await fetch(`${baseUrl}/api/resources/install`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: ["sage_h3"] }),
    });
    assert.equal(refused.status, 409);
    const data = await refused.json();
    assert.match(data.error.message, /远端模式/);
    assert.equal(data.error.details.layer, "resource");
    assert.equal(data.error.details.mode, "remote");
  });
});

test("ownership is scoped to the configured address, not just 'we hold some child'", async () => {
  // 启动器手里确有子进程（8188），但配置指向另一台执行端（9999）。
  // 「我们持有某个子进程」不等于「我们持有你正在连的这个」。
  const owned = resolveCapabilities({
    connection: { mode: "spawn", url: "http://127.0.0.1:9999" },
    ownership: { ownedProcess: true, launcherReachable: true, pid: 4242, source: "launcher", ownedUrl: "http://127.0.0.1:8188", url: "http://127.0.0.1:8188" },
    localRoot: "/tmp/comfy",
  });
  assert.equal(owned.ownership.ownedProcess, false);
  assert.equal(owned.ownership.ownsTarget, false);
  assert.equal(owned.mode, "adopt");

  // 同一个地址时才算我们拥有它。
  const same = resolveCapabilities({
    connection: { mode: "spawn", url: "http://127.0.0.1:8188" },
    ownership: { ownedProcess: true, launcherReachable: true, pid: 4242, source: "launcher", ownedUrl: "http://127.0.0.1:8188", url: "http://127.0.0.1:8188" },
    localRoot: "/tmp/comfy",
  });
  assert.equal(same.ownership.ownsTarget, true);
  assert.equal(same.mode, "spawn");
});

test("a loopback address is never evidence of ownership", () => {
  // 判据只看所有权来源；url 里明明是 127.0.0.1 也不能把 mode 抬成 spawn。
  const capabilities = resolveCapabilities({
    connection: { mode: "spawn", url: "http://127.0.0.1:8188" },
    ownership: { ownedProcess: false, launcherReachable: true, pid: null, source: "launcher" },
    localRoot: "/tmp/comfy",
  });
  assert.equal(capabilities.mode, "adopt");
  assert.equal(capabilities.ownership.source, "launcher");
  assert.equal(capabilities.ownership.ownedProcess, false);
  assert.equal(capabilities.layers.resource.available, true);
});

test("setup status reports the new address after a live switch", async () => {
  const other = createMockComfyServer({ port: 0, delayMs: 20, quiet: true });
  await other.start();
  try {
    await withGateway({ connection: { comfyConnectionMode: "adopt" }, launcher: { ownedProcess: false } }, async ({ baseUrl }) => {
      await jsonFetch(`${baseUrl}/api/comfy-connection`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: other.url }),
      });
      // 依赖地址的其它读接口也要跟着切，不能各自记着自己那份旧地址。
      const status = await jsonFetch(`${baseUrl}/api/setup/status`);
      assert.equal(status.data.comfyUrl, other.url);
      assert.equal(status.data.status.comfyUrl, other.url);
    });
  } finally {
    await other.stop();
  }
});
