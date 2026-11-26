#!/usr/bin/env node
// 一次性验收脚本：用 Chrome DevTools Protocol 在画布 origin 下写/读 IndexedDB。
// 用法：
//   node tools/idb-probe.mjs write <url> <profileDir>
//   node tools/idb-probe.mjs read  <url> <profileDir>
// 输出一行 JSON。仅用于本机验收，不随包发布。

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const [mode, url, profileDir] = process.argv.slice(2);
if (!mode || !url) {
  console.error("用法: node tools/idb-probe.mjs write|read <url> <profileDir>");
  process.exit(2);
}

const profile = profileDir || fs.mkdtempSync(path.join(os.tmpdir(), "idb-probe-"));
fs.mkdirSync(profile, { recursive: true });

const chrome = spawn(
  CHROME,
  [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    `--user-data-dir=${profile}`,
    "--remote-debugging-port=0",
    "about:blank",
  ],
  { stdio: ["ignore", "pipe", "pipe"] },
);

let wsUrl = "";
const deadline = Date.now() + 20000;
await new Promise((resolve, reject) => {
  let buffer = "";
  chrome.stderr.on("data", (chunk) => {
    buffer += String(chunk);
    const match = buffer.match(/DevTools listening on (ws:\/\/\S+)/);
    if (match) {
      wsUrl = match[1];
      resolve();
    }
  });
  chrome.on("exit", (code) => reject(new Error(`chrome 提前退出 code=${code}`)));
  const timer = setInterval(() => {
    if (Date.now() > deadline) {
      clearInterval(timer);
      reject(new Error("等待 DevTools 地址超时"));
    }
  }, 200);
});

const httpBase = wsUrl.replace(/^ws:\/\//, "http://").replace(/\/devtools\/browser\/.*$/, "");
const targets = await (await fetch(`${httpBase}/json/list`)).json();
const page = targets.find((item) => item.type === "page");
if (!page) throw new Error("找不到可用的 page target");

const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", reject, { once: true });
});

let nextId = 1;
const pending = new Map();
socket.addEventListener("message", (event) => {
  const message = JSON.parse(String(event.data));
  const waiter = pending.get(message.id);
  if (!waiter) return;
  pending.delete(message.id);
  if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
  else waiter.resolve(message.result);
});
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });

const evaluate = async (expression) => {
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
};

await send("Page.enable");
await send("Page.navigate", { url });
// 等 load + 画布自己的 IDB 初始化（画布一进来就会建库）。
await new Promise((resolve) => setTimeout(resolve, 4000));

const script = `(async () => {
  const dbName = "infinite-canvas";
  const store = "icw_probe";
  const open = (version) => new Promise((resolve, reject) => {
    const request = version ? indexedDB.open(dbName, version) : indexedDB.open(dbName);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(store)) db.createObjectStore(store);
    };
    request.onsuccess = () => resolve(request.result);
  });
  const db = await open();
  const hasStore = db.objectStoreNames.contains(store);
  let written = null;
  if (${JSON.stringify(mode)} === "write") {
    const version = hasStore ? db.version : db.version + 1;
    if (!hasStore) { db.close(); const upgraded = await open(version); const tx = upgraded.transaction(store, "readwrite"); tx.objectStore(store).put("kept-across-restart", "probe"); await new Promise((r) => { tx.oncomplete = r; tx.onerror = () => r(); }); upgraded.close(); }
    else { const tx = db.transaction(store, "readwrite"); tx.objectStore(store).put("kept-across-restart", "probe"); await new Promise((r) => { tx.oncomplete = r; tx.onerror = () => r(); }); db.close(); }
  }
  const finalDb = await open();
  const stores = Array.from(finalDb.objectStoreNames);
  let value = null;
  if (stores.includes(store)) {
    const tx = finalDb.transaction(store, "readonly");
    value = await new Promise((resolve) => { const req = tx.objectStore(store).get("probe"); req.onsuccess = () => resolve(req.result ?? null); req.onerror = () => resolve(null); });
  }
  const estimate = navigator.storage?.estimate ? await navigator.storage.estimate() : null;
  finalDb.close();
  return { origin: location.origin, dbName: finalDb.name, version: finalDb.version, stores, value, usage: estimate?.usage ?? null };
})()`;

const payload = await evaluate(script);
socket.close();
chrome.kill("SIGTERM");
console.log(JSON.stringify({ ...payload, profile }));
