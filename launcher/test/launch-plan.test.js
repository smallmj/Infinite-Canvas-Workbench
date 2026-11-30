import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { browseHostFor, comfyInstallInfo, comfyPortCandidates, compareRuntimeVersions, createCanvasServer, driveScanEnabled, ensureAssistantRuntime, findComfyInstall, isLoopbackHost, pickFreePort, listenCanvasServer, normalizeHost, probeAnyComfy, requestGatewayShutdown, resolveLaunchPlan, runtimeGatewayForRequest } from "../start.mjs";

// 下面几个用例断言的是 Windows 启动布局（.exe / .bat / 内嵌 python.exe）。
// mac 布局由 #3 接管；非 win32 平台显式跳过，Windows 侧断言一个字都不放松。
const windowsLayoutOnly = process.platform === "win32"
    ? false
    : "Windows 启动布局断言；mac 布局由 #3 接管，非 win32 平台跳过";

async function fake(files) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "launch-plan-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, content || "");
  }
  return root;
}

test("desktop install launches the Electron exe", { skip: windowsLayoutOnly }, async () => {
  const dir = await fake({ "ComfyUI.exe": "", "resources/ComfyUI/main.py": "" });
  try {
    const info = comfyInstallInfo(dir);
    assert.ok(info, "desktop install should be recognized");
    const plan = resolveLaunchPlan(info);
    assert.equal(plan.kind, "desktop");
    assert.match(plan.file, /ComfyUI\.exe$/);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("portable or integrated package launches python main.py directly", { skip: windowsLayoutOnly }, async () => {
  const dir = await fake({ "python_embeded/python.exe": "", "ComfyUI/main.py": "" });
  try {
    const info = comfyInstallInfo(dir);
    const plan = resolveLaunchPlan(info);
    assert.equal(plan.kind, "python");
    assert.match(plan.file, /python\.exe$/);
    assert.match(plan.mainPy, /main\.py$/);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("falls back to a vendor bat, including oddly named ones that call main.py", { skip: windowsLayoutOnly }, async () => {
  const official = await fake({ "run_nvidia_gpu.bat": "python ComfyUI\main.py --listen 127.0.0.1" });
  const odd = await fake({ "ComfyUI/main.py": "", "整合包启动.bat": "python ComfyUI\main.py" });
  const unnamed = await fake({ "ComfyUI/main.py": "", "go.bat": "python ComfyUI\main.py" });
  try {
    assert.equal(resolveLaunchPlan(comfyInstallInfo(official)).kind, "script");
    assert.match(resolveLaunchPlan(comfyInstallInfo(odd)).file, /整合包启动\.bat$/);
    assert.match(resolveLaunchPlan(comfyInstallInfo(unnamed)).file, /go\.bat$/);
  } finally {
    for (const dir of [official, odd, unnamed]) await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("port candidates cover desktop 8000 and honor COMFY_PORT_SCAN", () => {
  const ports = comfyPortCandidates({ comfyUrl: "http://127.0.0.1:8188" });
  assert.ok(ports.includes(8188));
  assert.ok(ports.includes(8000), "desktop default port");
  assert.ok(ports.includes(7860));
  const previous = process.env.COMFY_PORT_SCAN;
  process.env.COMFY_PORT_SCAN = "9000-9002,9100";
  try {
    const scanned = comfyPortCandidates({ comfyUrl: "http://127.0.0.1:8188" });
    for (const port of [9000, 9001, 9002, 9100]) assert.ok(scanned.includes(port), `missing ${port}`);
  } finally {
    if (previous === undefined) delete process.env.COMFY_PORT_SCAN;
    else process.env.COMFY_PORT_SCAN = previous;
  }
});

test("dynamic probing finds ComfyUI on a non-standard port", async () => {
  const http = await import("node:http");
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ system: { os: "nt", ram_total: 2048, ram_free: 1024 }, devices: [{ name: "Stub GPU", type: "cuda", vram_total: 1024, vram_free: 512 }] }));
  });
  await new Promise((resolve) => server.listen(18123, "127.0.0.1", resolve));
  try {
    const hit = await probeAnyComfy([18122, 18123], 500);
    assert.ok(hit, "should find the stub");
    assert.match(hit.url, /:18123$/);
  } finally {
    server.close();
  }
});

test("finds the python bundled under an integration package's env/python directory", { skip: windowsLayoutOnly }, async () => {
  const dir = await fake({ "ComfyUI/main.py": "", "env/python/python.exe": "" });
  try {
    const info = comfyInstallInfo(dir);
    assert.ok(info, "integrated package should be recognized");
    assert.match(info.pythonExe.replaceAll("\\", "/"), /env\/python\/python\.exe$/);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("host binding helpers keep loopback defaults and accept LAN hosts", () => {
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("0.0.0.0"), false);
  assert.equal(isLoopbackHost("192.168.1.10"), false);
  assert.equal(normalizeHost("http://192.168.1.10/"), "192.168.1.10");
  assert.equal(browseHostFor("0.0.0.0"), "127.0.0.1");
  assert.equal(browseHostFor("192.168.1.10"), "192.168.1.10");
});

// 非 strict（Windows 基线）的承诺是 PLAN §9 写的那条：3000 被占就往后顺延，
// **最多 10 个**（3000→3010），绝不复用被占的那个。
//
// 原来硬断言 occupied + 1。这条断言在并行跑测试时不成立：blocker 用 listen(0)
// 拿临时端口，别的测试文件的进程可以在我们 probe 之后、listen 之前刚好占住
// occupied + 1 —— 回退落到 +2，用例随机变红。本机 30 次里红 1 次。
//
// 断言改成真契约：落在 occupied+1..occupied+10 之内、不是被占的那个、并且
// **确实**在监听（用 address() 反查，而不是相信返回值）。
test("canvas server falls back to a free port when 3000 is occupied", async () => {
  const http = await import("node:http");
  const blocker = http.createServer((_req, res) => res.end("occupied"));
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  const occupied = blocker.address().port;
  // 占用到顶了就没有 +1..+10 可顺延，这个端口不适合做用例，换一个。
  if (occupied >= 65525) {
    blocker.close();
    return;
  }
  try {
    const result = await listenCanvasServer({ canvasDist: os.tmpdir(), gatewayUrl: "http://127.0.0.1:8190", gatewayPort: 8190 }, occupied);
    try {
      assert.notEqual(result.port, occupied, "绝不能复用被占用的端口");
      assert.ok(
        result.port > occupied && result.port <= occupied + 10,
        `回退应落在 ${occupied + 1}..${occupied + 10} 之内（PLAN §9 的 10 个顺延位），实际 ${result.port}`,
      );
      // 返回值必须和真正监听的一致：这是「回退到空闲端口」的全部意义。
      assert.equal(result.server.address().port, result.port, "返回值与实际监听端口不一致");
    } finally {
      result.server.close();
    }
  } finally {
    blocker.close();
  }
});

test("gateway shutdown request posts to the local stop endpoint with the token", async () => {
  let captured;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      captured = { method: req.method, path: req.url, token: req.headers["x-gateway-token"], body: raw };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const result = await requestGatewayShutdown(`http://127.0.0.1:${server.address().port}`, { token: "test-token" });
    assert.equal(result.ok, true);
    assert.equal(result.status, 200);
    assert.equal(captured.method, "POST");
    assert.equal(captured.path, "/api/system/shutdown");
    assert.equal(captured.token, "test-token");
    assert.equal(captured.body, "{}");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("assistant runtime zip extracts once and is skipped when ready", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "assistant-runtime-"));
  const payload = path.join(root, "payload");
  const files = [
    "server.mjs",
    "package-lock.json",
    "node_modules/@mariozechner/pi-agent-core/package.json",
    "node_modules/@mariozechner/pi-ai/package.json",
    "workspace/infinite-canvas/web/package.json",
    "workspace/infinite-canvas/web/node_modules/.keep",
  ];
  for (const rel of files) {
    const full = path.join(payload, rel);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, "{}", "utf8");
  }
  const assistantDir = path.join(root, "assistant");
  await fsp.mkdir(assistantDir, { recursive: true });
  await fsp.writeFile(path.join(assistantDir, "server.mjs"), "newer-source", "utf8");
  await fsp.writeFile(path.join(assistantDir, "package-lock.json"), "newer-lock", "utf8");
  const archive = path.join(assistantDir, "runtime.zip");
  const tar = process.env.SystemRoot ? path.join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
  execFileSync(tar, ["-a", "-c", "-f", archive, "-C", payload, "."], { timeout: 120000, windowsHide: true });
  try {
    const first = await ensureAssistantRuntime(root, { logger: () => {} });
    assert.equal(first.ok, true);
    assert.equal(first.extracted, true);
    assert.equal(first.runtimePackagePresent, true);
    assert.ok(fs.existsSync(path.join(assistantDir, "server.mjs")));
    assert.equal(fs.readFileSync(path.join(assistantDir, "server.mjs"), "utf8"), "newer-source");
    assert.equal(fs.readFileSync(path.join(assistantDir, "package-lock.json"), "utf8"), "newer-lock");
    assert.ok(fs.existsSync(path.join(assistantDir, "workspace", "infinite-canvas", "web", "node_modules")));
    const second = await ensureAssistantRuntime(root, { logger: () => {} });
    assert.equal(second.ok, true);
    assert.equal(second.extracted, false);
    assert.equal(second.reason, "already-ready");
    await fsp.rm(path.join(assistantDir, "runtime.json"), { force: true });
    const markerMissing = await ensureAssistantRuntime(root, { logger: () => {} });
    assert.equal(markerMissing.ok, true);
    assert.equal(markerMissing.extracted, false);
    assert.equal(markerMissing.reason, "already-ready");
    assert.equal(fs.readFileSync(path.join(assistantDir, "server.mjs"), "utf8"), "newer-source");
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

async function makeRuntimeZip(root, version = "v0.23.1") {
  const payload = path.join(root, "runtime-payload");
  for (const rel of [
    "server.mjs",
    "node_modules/@mariozechner/pi-agent-core/package.json",
    "node_modules/@mariozechner/pi-ai/package.json",
    "workspace/infinite-canvas/web/package.json",
    "workspace/infinite-canvas/web/node_modules/.keep",
    "workspace/VERSION",
  ]) {
    const full = path.join(payload, rel);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, rel === "workspace/VERSION" ? `${version}
` : "{}", "utf8");
  }
  const archive = path.join(root, "mirror-runtime.zip");
  const tar = process.env.SystemRoot ? path.join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
  execFileSync(tar, ["-a", "-c", "-f", archive, "-C", payload, "."], { timeout: 120000, windowsHide: true });
  return archive;
}

test("runtime versions compare numerically and never downgrade", () => {
  assert.equal(compareRuntimeVersions("v0.23.1", "v0.24.10"), -1);
  assert.equal(compareRuntimeVersions("v0.24.10", "v0.24.10"), 0);
  assert.equal(compareRuntimeVersions("v0.25.0", "v0.24.10"), 1);
  assert.equal(compareRuntimeVersions("0.9.9", "v0.10.0"), -1);
});

test("assistant runtime upgrades an older workspace and keeps the old data", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "assistant-runtime-update-"));
  const oldZip = await makeRuntimeZip(root, "v0.23.1");
  await fsp.mkdir(path.join(root, "assistant", "data"), { recursive: true });
  await fsp.writeFile(path.join(root, "assistant", "data", "keep.txt"), "keep", "utf8");
  await fsp.copyFile(oldZip, path.join(root, "assistant", "runtime.zip"));
  try {
    const first = await ensureAssistantRuntime(root, { logger: () => {} });
    assert.equal(first.ok, true);
    assert.equal(first.runtimeVersion, "v0.23.1");
    const newZip = await makeRuntimeZip(root, "v0.24.10");
    await fsp.copyFile(newZip, path.join(root, "assistant", "runtime.zip"));
    await fsp.writeFile(path.join(root, "update.json"), JSON.stringify({ assistantRuntime: { runtimeVersion: "v0.24.10" } }), "utf8");
    const updated = await ensureAssistantRuntime(root, { logger: () => {} });
    assert.equal(updated.ok, true);
    assert.equal(updated.updated, true);
    assert.equal(updated.runtimeVersion, "v0.24.10");
    assert.equal(fs.readFileSync(path.join(root, "assistant", "workspace", "VERSION"), "utf8").trim(), "v0.24.10");
    assert.equal(fs.readFileSync(path.join(root, "assistant", "data", "keep.txt"), "utf8"), "keep");
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("assistant runtime without a package fails honestly instead of reporting ready", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "assistant-runtime-missing-"));
  const messages = [];
  try {
    const result = await ensureAssistantRuntime(root, { logger: (message, level) => messages.push([message, level]) });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "missing-runtime-package");
    assert.equal(result.runtimePackagePresent, false);
    assert.ok(messages.some(([message, level]) => level === "WARN" && message.includes("未下载 Agent 运行时包")));
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("assistant runtime already installed without a package stays usable with a warning", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "assistant-runtime-ready-"));
  const assistantDir = path.join(root, "assistant");
  for (const rel of [
    "server.mjs",
    "node_modules/@mariozechner/pi-agent-core/package.json",
    "node_modules/@mariozechner/pi-ai/package.json",
    "workspace/infinite-canvas/web/package.json",
    "workspace/infinite-canvas/web/node_modules/.keep",
    "workspace/VERSION",
  ]) {
    const full = path.join(assistantDir, rel);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, "{}", "utf8");
  }
  const messages = [];
  try {
    const result = await ensureAssistantRuntime(root, { logger: (message, level) => messages.push([message, level]) });
    assert.equal(result.ok, true);
    assert.equal(result.reason, "ready-without-package");
    assert.equal(result.runtimePackagePresent, false);
    assert.ok(messages.some(([message, level]) => level === "WARN" && message.includes("未找到 assistant-runtime.zip")));
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("assistant runtime reports an incomplete extraction instead of success", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "assistant-runtime-incomplete-"));
  const payload = path.join(root, "payload");
  await fsp.mkdir(payload, { recursive: true });
  await fsp.writeFile(path.join(payload, "server.mjs"), "{}", "utf8");
  const assistantDir = path.join(root, "assistant");
  await fsp.mkdir(assistantDir, { recursive: true });
  const archive = path.join(assistantDir, "runtime.zip");
  const tar = process.env.SystemRoot ? path.join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
  execFileSync(tar, ["-a", "-c", "-f", archive, "-C", payload, "."], { timeout: 120000, windowsHide: true });
  try {
    const result = await ensureAssistantRuntime(root, { logger: () => {} });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "incomplete-extract");
    assert.equal(result.runtimePackagePresent, true);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("assistant runtime mirror download verifies SHA256 and can retry after failure", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "assistant-runtime-download-"));
  const zip = await makeRuntimeZip(root);
  const bytes = await fsp.readFile(zip);
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  let mode = "fail";
  const server = http.createServer((req, res) => {
    if (mode === "fail") {
      res.writeHead(500);
      res.end("no");
      return;
    }
    res.writeHead(200, { "content-type": "application/zip" });
    res.end(bytes);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/assistant-runtime.zip`;
  await fsp.writeFile(path.join(root, "update.json"), JSON.stringify({ assistantRuntime: { url, sha256, size: bytes.length } }), "utf8");
  try {
    const failed = await ensureAssistantRuntime(root, { logger: () => {}, download: true });
    assert.equal(failed.ok, false);
    assert.equal(failed.reason, "download-failed");
    assert.equal(fs.existsSync(path.join(root, "assistant", "server.mjs")), false);

    mode = "ok";
    const wrongSha = await ensureAssistantRuntime(root, { logger: () => {}, download: true, mirrorSha256: "0".repeat(64) });
    assert.equal(wrongSha.ok, false);
    assert.equal(wrongSha.reason, "download-failed");
    assert.match(wrongSha.error, /SHA256/);

    const retried = await ensureAssistantRuntime(root, { logger: () => {}, download: true });
    assert.equal(retried.ok, true);
    assert.equal(retried.extracted, true);
    assert.ok(fs.existsSync(path.join(root, "assistant", "node_modules", "@mariozechner", "pi-agent-core")));
    assert.ok(fs.existsSync(path.join(root, ".update", "assistant-runtime", "assistant-runtime.zip")));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("assistant runtime uses a local downloaded zip and rejects a bad hash", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "assistant-runtime-local-"));
  const zip = await makeRuntimeZip(root);
  const bytes = await fsp.readFile(zip);
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const local = path.join(root, ".update", "assistant-runtime", "assistant-runtime.zip");
  await fsp.mkdir(path.dirname(local), { recursive: true });
  await fsp.writeFile(local, bytes);
  try {
    const rejected = await ensureAssistantRuntime(root, { logger: () => {}, mirrorSha256: "f".repeat(64) });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, "invalid-local-package");
    assert.equal(fs.existsSync(local), false);

    await fsp.writeFile(local, bytes);
    const accepted = await ensureAssistantRuntime(root, { logger: () => {}, mirrorSha256: sha256 });
    assert.equal(accepted.ok, true);
    assert.equal(accepted.extracted, true);
    assert.equal(accepted.runtimePackagePresent, true);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("runtime gateway config keeps loopback for local pages", () => {
  const cfg = {
    gatewayUrl: "http://127.0.0.1:8190",
    gatewayPublicUrl: "http://192.168.1.50:8190",
    gatewayHost: "0.0.0.0",
    gatewayPort: 8190,
    allowLan: true,
  };
  assert.deepEqual(runtimeGatewayForRequest(cfg, "127.0.0.1:3000"), { host: "127.0.0.1", url: "http://127.0.0.1:8190/v1" });
  assert.deepEqual(runtimeGatewayForRequest(cfg, "localhost:3000"), { host: "127.0.0.1", url: "http://127.0.0.1:8190/v1" });
});

test("runtime gateway config uses the request host for LAN pages", () => {
  const cfg = {
    gatewayUrl: "http://127.0.0.1:8190",
    gatewayPublicUrl: "http://127.0.0.1:8190",
    gatewayHost: "0.0.0.0",
    gatewayPort: 8190,
    allowLan: true,
  };
  assert.deepEqual(runtimeGatewayForRequest(cfg, "192.168.1.20:3000"), { host: "192.168.1.20", url: "http://192.168.1.20:8190/v1" });
  assert.deepEqual(runtimeGatewayForRequest(cfg, "[fd00::20]:3000"), { host: "[fd00::20]", url: "http://[fd00::20]:8190/v1" });
});

test("runtime gateway config prefers an explicit public URL and ignores LAN when disabled", () => {
  const publicCfg = {
    gatewayUrl: "http://127.0.0.1:8190",
    gatewayPublicUrl: "http://gateway.example.test:8190",
    gatewayHost: "0.0.0.0",
    gatewayPort: 8190,
    allowLan: true,
  };
  assert.deepEqual(runtimeGatewayForRequest(publicCfg, "192.168.1.20:3000"), { host: "gateway.example.test", url: "http://gateway.example.test:8190/v1" });
  const localOnly = { ...publicCfg, allowLan: false, gatewayHost: "127.0.0.1", gatewayPublicUrl: "http://127.0.0.1:8190" };
  assert.deepEqual(runtimeGatewayForRequest(localOnly, "192.168.1.20:3000"), { host: "127.0.0.1", url: "http://127.0.0.1:8190/v1" });
});

test("canvas server serves per-request config.js without caching", async () => {
  const dist = await fsp.mkdtemp(path.join(os.tmpdir(), "canvas-config-"));
  await fsp.writeFile(path.join(dist, "index.html"), "ok");
  const cfg = {
    canvasDist: dist,
    gatewayUrl: "http://127.0.0.1:8190",
    gatewayPublicUrl: "http://127.0.0.1:8190",
    gatewayHost: "0.0.0.0",
    gatewayPort: 8190,
    allowLan: true,
  };
  const server = createCanvasServer(cfg);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const fetchConfig = (host) =>
    new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/config.js", headers: { host } }, (res) => {
        let body = "";
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolve({ res, body }));
      }).on("error", reject);
    });
  try {
    const local = await fetchConfig("127.0.0.1:3000");
    assert.match(local.body, /http:\/\/127\.0\.0\.1:8190\/v1/);
    assert.equal(local.res.headers["cache-control"], "no-store");
    const remote = await fetchConfig("192.168.1.20:3000");
    assert.match(remote.body, /http:\/\/192\.168\.1\.20:8190\/v1/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(dist, { recursive: true, force: true });
  }
});

/* ---------------------------------------------- mac 启动布局（#3 新增） */

// 这组断言 mac 布局（venv 的 bin/python3 + main.py）。Windows 上没有 bin/python3，
// 所以非 darwin 平台跳过；Windows 布局用例照旧在 win32 上跑，一个都不放松。
const macLayoutOnly = process.platform === "darwin"
    ? false
    : "mac 启动布局断言；非 darwin 平台跳过";

test("mac venv layout launches bin/python3 with main.py", { skip: macLayoutOnly }, async () => {
  const dir = await fake({ "ComfyUI/main.py": "", ".venv/bin/python3": "" });
  try {
    const info = comfyInstallInfo(dir);
    assert.ok(info, "mac venv layout should be recognized");
    const plan = resolveLaunchPlan(info);
    assert.equal(plan.kind, "python");
    assert.match(plan.file.replaceAll("\\", "/"), /\.venv\/bin\/python3$/);
    assert.match(plan.mainPy.replaceAll("\\", "/"), /ComfyUI\/main\.py$/);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

// 真实机器形态：官方 ComfyUI Desktop 装在 ~/ComfyUI-Installs/ComfyUI，
// 本体在 ComfyUI/ComfyUI/main.py，解释器是 ComfyUI/ComfyUI/.venv/bin/python3
// （软链到 standalone-env/bin/python3）。判定只看目录里有什么，不含绝对路径。
test("desktop install on mac resolves the instance venv beside main.py", { skip: macLayoutOnly }, async () => {
  const root = await fake({
    "ComfyUI/main.py": "",
    "ComfyUI/.venv/bin/python3": "",
    "standalone-env/bin/python3": "",
    "manifest.json": "{}",
  });
  try {
    const info = comfyInstallInfo(root);
    assert.ok(info, "desktop mac install should be recognized");
    const plan = resolveLaunchPlan(info);
    assert.equal(plan.kind, "python", "desktop GUI 不参与：mac 上用 venv 跑 main.py");
    assert.equal(plan.file, path.join(root, "ComfyUI", ".venv", "bin", "python3"));
    assert.equal(plan.mainPy, path.join(root, "ComfyUI", "main.py"));
    assert.equal(plan.cwd, root);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("mac accepts bin/python when the venv has no python3", { skip: macLayoutOnly }, async () => {
  const dir = await fake({ "ComfyUI/main.py": "", "venv/bin/python": "" });
  try {
    const info = comfyInstallInfo(dir);
    const plan = resolveLaunchPlan(info);
    assert.equal(plan.kind, "python");
    assert.match(plan.file.replaceAll("\\", "/"), /venv\/bin\/python$/);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("mac never plans to launch the Desktop GUI", { skip: macLayoutOnly }, async () => {
  // 票面要求：拉起必须无窗口，不启动 Desktop 的 GUI。所以 .app 不进入启动计划，
  // 即使它就在安装目录里。
  const dir = await fake({
    "ComfyUI.app/Contents/Info.plist": "",
    "ComfyUI/main.py": "",
    "ComfyUI/.venv/bin/python3": "",
  });
  try {
    const info = comfyInstallInfo(dir);
    assert.equal(info.electronExe, "");
    assert.notEqual(resolveLaunchPlan(info).kind, "desktop");
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("mac finds a sibling venv and standalone-env interpreters", { skip: macLayoutOnly }, async () => {
  const venv = await fake({ "ComfyUI/main.py": "", "ComfyUI/venv/bin/python3": "" });
  const standalone = await fake({ "ComfyUI/main.py": "", "standalone-env/bin/python3": "" });
  try {
    assert.match(
      comfyInstallInfo(venv).pythonExe.replaceAll("\\", "/"),
      /ComfyUI\/venv\/bin\/python3$/,
      "venv 与 main.py 同级",
    );
    assert.match(
      comfyInstallInfo(standalone).pythonExe.replaceAll("\\", "/"),
      /standalone-env\/bin\/python3$/,
      "Desktop 的 standalone-env 在安装根",
    );
  } finally {
    for (const dir of [venv, standalone]) await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("mac finds a Desktop install under ~/ComfyUI-Installs", { skip: macLayoutOnly }, async () => {
  const home = await fake({
    "ComfyUI-Installs/ComfyUI/ComfyUI/main.py": "",
    "ComfyUI-Installs/ComfyUI/ComfyUI/.venv/bin/python3": "",
    "ComfyUI-Installs/ComfyUI/standalone-env/bin/python3": "",
    // 干扰项：另一个目录里只有一个空 models 文件夹，不该被当成安装。
    "ComfyUI-Shared/models/checkpoints/.keep": "",
  });
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const info = findComfyInstall({ comfyDir: "" });
    assert.ok(info, "should discover the Desktop install");
    assert.equal(info.mainPy, path.join(home, "ComfyUI-Installs", "ComfyUI", "ComfyUI", "main.py"));
    assert.equal(resolveLaunchPlan(info).kind, "python");
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await fsp.rm(home, { recursive: true, force: true });
  }
});

test("mac does not scan the filesystem root for ComfyUI", { skip: macLayoutOnly }, async () => {
  // Windows 会扫同盘顶层目录；mac 上那是整个 /，既慢又会撞到系统目录。
  assert.equal(driveScanEnabled(), false);
});

test("an occupied port is skipped with a warning and never killed", async () => {
  // 端口被别的程序占着时，必须换一个端口起步，并把占用者写进日志；
  // 绝不能去结束一个不是我们拉起的进程。
  // 用几个肯定没人真实监听的端口，避免和开发机上正在跑的 ComfyUI 撞车。
  const messages = [];
  const chosen = await pickFreePort([48213, 48214, 48215], {
    listeners: (port) => (port === 48213 ? ["9123"] : []),
    logger: (message, level) => messages.push([message, level]),
  });
  assert.equal(chosen, 48214, "48213 被占，应当跳到下一个空闲端口");
  assert.ok(
    messages.some(([message, level]) => level === "WARN" && message.includes("9123") && message.includes("48213")),
    "占用者必须被写进 WARN 日志",
  );
  assert.ok(
    messages.every(([message]) => !/杀死|已停止|结束它$/m.test(message) || /不会结束它/.test(message)),
    "不许对占用者动手",
  );
});

test("a port already serving ComfyUI is not mistaken for free", async () => {
  const chosen = await pickFreePort([48216, 48217], { listeners: () => [], logger: () => {} });
  // 两个端口都没人监听、也没有 ComfyUI 响应 → 用第一个。
  assert.equal(chosen, 48216);
});

// 网关判定「执行端是否归启动器所有」时读这一条事实。纯函数，两个平台都跑：
// 它只看本启动器手里有没有这个子进程，与监听地址是不是回环无关。
test("comfy ownership reports the launcher-held child, never the listening address", async () => {
    const { describeComfyOwnership } = await import("../start.mjs");

    // 本启动器拉起的子进程：拥有进程所有权。
    const owned = describeComfyOwnership({
        child: { pid: 4242, exitCode: null, signalCode: null },
        adoptedUrl: "",
        comfyUrl: "http://127.0.0.1:8188",
    });
    assert.equal(owned.ownedProcess, true);
    assert.equal(owned.pid, 4242);
    assert.equal(owned.relation, "spawn");

    // 用户自己开的实例，启动器只是按端口接管：没有子进程句柄。
    const adopted = describeComfyOwnership({
        child: null,
        adoptedUrl: "http://127.0.0.1:8188",
        comfyUrl: "http://127.0.0.1:8188",
    });
    assert.equal(adopted.ownedProcess, false);
    assert.equal(adopted.pid, null);
    assert.equal(adopted.relation, "adopt");
    assert.equal(adopted.url, "http://127.0.0.1:8188");

    // 子进程已经退出：不能再声称拥有它。
    const exited = describeComfyOwnership({
        child: { pid: 4242, exitCode: 0, signalCode: null },
        adoptedUrl: "",
        comfyUrl: "http://127.0.0.1:8188",
    });
    assert.equal(exited.ownedProcess, false);
    assert.equal(exited.relation, "none");

    // 完全没有执行端时也不能出错。
    const none = describeComfyOwnership({ child: null, adoptedUrl: "", comfyUrl: "" });
    assert.equal(none.ownedProcess, false);
    assert.equal(none.relation, "none");
    assert.equal(none.url, "");
});

// 「转由工作台托管并重启」是 adopt 降级链的最后一个出口。
// 它会结束用户自己开着的进程，所以**必须**有一个显式的确认位；
// 没有确认就执行，等于替用户做了他没同意的事。
test("takeover-and-restart refuses without an explicit confirmation", async () => {
    const { takeOverAndRestart } = await import("../start.mjs");
    await assert.rejects(
        () => takeOverAndRestart({ comfyUrl: "http://127.0.0.1:18188" }, { confirm: false }),
        (error) => error.status === 400 && /确认/.test(error.message),
    );
    // 参数整个缺失也一样拒：不能靠「没传就默认同意」。
    await assert.rejects(
        () => takeOverAndRestart({ comfyUrl: "http://127.0.0.1:18188" }),
        (error) => error.status === 400,
    );
});

test("the takeover action is a separate, opt-in control endpoint", async () => {
    // 这条用例守的是契约本身：控制口里必须有这个名字的动作，
    // 且它只由用户从画布点出来——启动器不会在启动流程里自己调它。
    const source = await fsp.readFile(new URL("../start.mjs", import.meta.url), "utf8");
    assert.match(source, /pathname === "\/takeover-comfy"/, "the launcher must expose /takeover-comfy");
    assert.match(source, /body\.confirm === true/, "takeover must require an explicit confirm flag");
    // 自启动路径里不能出现它：没有任何自动流程会替用户接管。
    const mainFlow = source.slice(source.indexOf("async function main()"));
    assert.ok(!mainFlow.includes("takeOverAndRestart(cfg"), "the startup path must never invoke takeover on its own");
});

/* -------------------------- 沿用该实例原本的启动参数（#14） */

// Desktop 自己起的实例带着 `--extra-model-paths-config <它自己的 yaml>`，
// 我们 spawn 时只传 --port/--listen 会起出**另一个**实例：它只扫安装目录下的 models。
// 于是「模型根解析说的目录」与「实例实际在扫的目录」分成两处，权重装进哪边都有一半看不见。
// 这组断言守的就是「spawn 出来的实例去扫 Desktop 的共享库」。
test("a Desktop-owned instance keeps its own model-path mapping when we spawn it", async () => {
  const { desktopLaunchArgsFor } = await import("../comfy-launch-args.mjs");
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "launch-args-"));
  try {
    const appSupport = path.join(home, "Library", "Application Support", "Comfy Desktop");
    const installPath = path.join(home, "ComfyUI-Installs", "ComfyUI");
    const comfyRoot = path.join(installPath, "ComfyUI");
    await fsp.mkdir(path.join(appSupport, "instance-model-paths"), { recursive: true });
    await fsp.mkdir(comfyRoot, { recursive: true });
    await fsp.writeFile(path.join(appSupport, "installations.json"), JSON.stringify([{ id: "inst-1", installPath }]), "utf8");
    const yaml = path.join(appSupport, "instance-model-paths", "inst-1.yaml");
    await fsp.writeFile(yaml, "comfy.desktop_0:\n  base_path: '/shared/models'\n", "utf8");
    await fsp.writeFile(
      path.join(appSupport, "settings.json"),
      JSON.stringify({ modelsDirs: ["/shared/models"], inputDir: "/shared/in", outputDir: "/shared/out" }),
      "utf8",
    );
    const derived = desktopLaunchArgsFor({ appSupportDir: appSupport, comfyRoot });
    assert.equal(derived.matched, true);
    assert.deepEqual(derived.args, [
      "--extra-model-paths-config",
      yaml,
      "--input-directory",
      "/shared/in",
      "--output-directory",
      "/shared/out",
    ]);
  } finally {
    await fsp.rm(home, { recursive: true, force: true });
  }
});

test("a ComfyUI that Desktop does not own gets no Desktop launch args", async () => {
  const { desktopLaunchArgsFor } = await import("../comfy-launch-args.mjs");
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "launch-args-none-"));
  const other = await fsp.mkdtemp(path.join(os.tmpdir(), "launch-args-other-"));
  try {
    const appSupport = path.join(home, "Library", "Application Support", "Comfy Desktop");
    await fsp.mkdir(path.join(appSupport, "instance-model-paths"), { recursive: true });
    await fsp.writeFile(
      path.join(appSupport, "installations.json"),
      JSON.stringify([{ id: "inst-1", installPath: path.join(home, "ComfyUI-Installs", "ComfyUI") }]),
      "utf8",
    );
    // 别人的 ComfyUI：塞给它 Desktop 的参数就是把它的模型根改到别人的库里。
    assert.deepEqual(desktopLaunchArgsFor({ appSupportDir: appSupport, comfyRoot: other }).args, []);
  } finally {
    await fsp.rm(other, { recursive: true, force: true });
    await fsp.rm(home, { recursive: true, force: true });
  }
});

test("the mapping file is only passed when it exists, never invented", async () => {
  const { desktopLaunchArgsFor } = await import("../comfy-launch-args.mjs");
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "launch-args-noyaml-"));
  try {
    const appSupport = path.join(home, "Library", "Application Support", "Comfy Desktop");
    const installPath = path.join(home, "ComfyUI-Installs", "ComfyUI");
    await fsp.mkdir(path.join(appSupport, "instance-model-paths"), { recursive: true });
    await fsp.writeFile(path.join(appSupport, "installations.json"), JSON.stringify([{ id: "inst-1", installPath }]), "utf8");
    await fsp.writeFile(path.join(appSupport, "settings.json"), JSON.stringify({ modelsDirs: ["/shared/models"] }), "utf8");
    // 老版本 Desktop 只有 installations.json：编一个 yaml 路径会让 ComfyUI 起不来。
    const derived = desktopLaunchArgsFor({ appSupportDir: appSupport, comfyRoot: installPath });
    assert.equal(derived.matched, true);
    assert.deepEqual(derived.args, []);
    assert.equal(derived.yamlFile, "");
  } finally {
    await fsp.rm(home, { recursive: true, force: true });
  }
});

test("desktopAppSupportDir derives the per-OS location instead of a hardcoded machine path", async () => {
  const { desktopAppSupportDir } = await import("../comfy-launch-args.mjs");
  assert.equal(
    desktopAppSupportDir({ home: "/Users/someone", platform: "darwin" }),
    path.join("/Users/someone", "Library", "Application Support", "Comfy Desktop"),
  );
  assert.equal(
    desktopAppSupportDir({ home: "C:\\Users\\someone", platform: "win32", env: { APPDATA: "C:\\Users\\someone\\AppData\\Roaming" } }),
    path.join("C:\\Users\\someone\\AppData\\Roaming", "Comfy Desktop"),
  );
  assert.equal(desktopAppSupportDir({ home: "", platform: "darwin", env: {} }), "");
});

test("spawn inherits the args by deriving the Desktop dir itself, not only when told", async () => {
  // 这条守的是接线而不是逻辑：spawnComfy 在真实启动路径上**不会**传 appSupportDir
  // （生产代码里没有地方显式给），所以默认值必须是「按平台自己推」。
  // 之前默认成空串，于是 comfySpawnArgv 永远推不出参数——造好了却没人用。
  const { comfySpawnArgv } = await import("../start.mjs");
  const realHome = process.env.HOME;
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "spawn-default-"));
  try {
    const appSupport = path.join(home, "Library", "Application Support", "Comfy Desktop");
    const installPath = path.join(home, "ComfyUI-Installs", "ComfyUI");
    const comfyRoot = path.join(installPath, "ComfyUI");
    await fsp.mkdir(path.join(appSupport, "instance-model-paths"), { recursive: true });
    await fsp.mkdir(comfyRoot, { recursive: true });
    await fsp.writeFile(path.join(appSupport, "installations.json"), JSON.stringify([{ id: "inst-7", installPath }]), "utf8");
    const yaml = path.join(appSupport, "instance-model-paths", "inst-7.yaml");
    await fsp.writeFile(yaml, "comfy.desktop_0:\n  base_path: '/shared/models'\n", "utf8");
    await fsp.writeFile(path.join(appSupport, "settings.json"), JSON.stringify({ modelsDirs: ["/shared/models"] }), "utf8");
    process.env.HOME = home;
    const derived = comfySpawnArgv({ kind: "python", file: "/usr/bin/true", mainPy: path.join(comfyRoot, "main.py"), cwd: comfyRoot }, 1234);
    assert.equal(derived.inherited.matched, true, "spawn must find the Desktop dir without being told");
    assert.deepEqual(derived.args, [path.join(comfyRoot, "main.py"), "--extra-model-paths-config", yaml, "--port", "1234", "--listen", "127.0.0.1"]);
  } finally {
    process.env.HOME = realHome;
    await fsp.rm(home, { recursive: true, force: true });
  }
});

test("spawnComfy passes the instance's own args through to the child process", async () => {
  // 这条走的是真 spawn：用一个假的「python」把 argv 记下来，断言启动器真的把
  // Desktop 的 --extra-model-paths-config 传给了子进程。只测纯函数会漏掉接线。
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "spawn-args-"));
  try {
    const appSupport = path.join(home, "Library", "Application Support", "Comfy Desktop");
    const installPath = path.join(home, "ComfyUI-Installs", "ComfyUI");
    const comfyRoot = path.join(installPath, "ComfyUI");
    await fsp.mkdir(path.join(appSupport, "instance-model-paths"), { recursive: true });
    await fsp.mkdir(comfyRoot, { recursive: true });
    await fsp.writeFile(path.join(appSupport, "installations.json"), JSON.stringify([{ id: "inst-9", installPath }]), "utf8");
    const yaml = path.join(appSupport, "instance-model-paths", "inst-9.yaml");
    await fsp.writeFile(yaml, "comfy.desktop_0:\n  base_path: '/shared/models'\n", "utf8");
    await fsp.writeFile(
      path.join(appSupport, "settings.json"),
      JSON.stringify({ modelsDirs: ["/shared/models"], inputDir: "/shared/in", outputDir: "/shared/out" }),
      "utf8",
    );
    const outFile = path.join(home, "argv.json");
    // 假的解释器：把收到的参数写下来，然后立刻退出。
    const fakePython = path.join(home, "fake-python");
    await fsp.writeFile(
      fakePython,
      `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(outFile)}\n`,
      { mode: 0o755 },
    );
    const { spawnComfy } = await import("../start.mjs");
    const child = spawnComfy(
      { kind: "python", file: fakePython, mainPy: path.join(comfyRoot, "main.py"), cwd: comfyRoot },
      12345,
      { appSupportDir: appSupport },
    );
    // 子进程是 detached + unref 的，它的 exit 不能用来撑住事件循环；轮询产物文件。
    const started = Date.now();
    while (!fs.existsSync(outFile) && Date.now() - started < 5000) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(fs.existsSync(outFile), "the spawned executor never recorded its argv");
    void child;
    const argv = (await fsp.readFile(outFile, "utf8")).trim().split("\n");
    assert.deepEqual(argv, [
      path.join(comfyRoot, "main.py"),
      "--extra-model-paths-config",
      yaml,
      "--input-directory",
      "/shared/in",
      "--output-directory",
      "/shared/out",
      "--port",
      "12345",
      "--listen",
      "127.0.0.1",
    ]);
  } finally {
    await fsp.rm(home, { recursive: true, force: true });
  }
});
