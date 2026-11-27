import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { extractPatch, isProtectedPath, listFiles, readPatchDeleteList, resolvePayloadRoot } from "../src/patch-archive.js";

// 补丁落地是两端共用的一段：Windows 的 archive 更新与 mac 的 .app 原地更新都走它。
// 这里测的是它对外承诺的三件事：受保护路径的判断、payload 根的识别、以及
// **失败信息要说人话**（在 mac 上报一个 C:\Windows 路径只会让人以为自己装错了东西）。

const darwinOnly = process.platform === "darwin" ? false : "这两个用例依赖系统 tar";

test("protected paths cover user data, config, bundled runtime and both manifests", () => {
    for (const rel of [
        "data/sessions.json",
        "models/foo.safetensors",
        "launcher/config.json",
        "comfyui-gateway/data/x.json",
        "comfyui-gateway/node_modules/express/index.js",
        "update.json",
        "update-mac.json",
        "node/bin/node",
        "assistant/workspace/x",
    ]) {
        assert.equal(isProtectedPath(rel), true, `${rel} 必须受保护`);
    }
    for (const rel of ["comfyui-gateway/src/server.js", "launcher/start.mjs", "VERSION", "dataviz/x.js"]) {
        assert.equal(isProtectedPath(rel), false, `${rel} 是程序文件，应该允许更新`);
    }
});

test("a corrupt archive fails with a message that belongs to this platform", { skip: darwinOnly }, async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "icw-pa-corrupt-"));
    try {
        const archive = path.join(base, "patch.zip");
        fs.writeFileSync(archive, "definitely not a zip\n".repeat(20));
        let error = null;
        try {
            await extractPatch(archive, path.join(base, "out"));
        } catch (caught) {
            error = caught;
        }
        assert.ok(error, "坏包必须抛错");
        assert.match(error.message, /解压失败/);
        // mac 上不该出现 Windows 的兜底手段：用户没有 PowerShell，看到只会更困惑。
        assert.equal(/powershell|C:\\\\Windows/i.test(error.message), false, `错误里漏出了 Windows 路径：${error.message}`);
        // 也不能把一整段 JSON / HTML 之类的脏东西塞进提示。
        assert.ok(error.message.length < 300, `错误消息太长，用户不会读：${error.message.length} 字`);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test("resolvePayloadRoot digs through a single wrapper directory but not a multi-root payload", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "icw-pa-root-"));
    try {
        const wrapped = path.join(base, "wrapped");
        fs.mkdirSync(path.join(wrapped, "v1", "comfyui-gateway", "src"), { recursive: true });
        fs.writeFileSync(path.join(wrapped, "v1", "VERSION"), "v1\n");
        fs.writeFileSync(path.join(wrapped, "v1", "comfyui-gateway", "src", "a.js"), "//\n");
        const resolved = await resolvePayloadRoot(wrapped);
        assert.equal(path.basename(resolved.payloadRoot), "v1");
        assert.ok(resolved.files.some((file) => file.rel === "VERSION"));

        // 顶层就有 VERSION：不猜，按原样用。
        const flat = path.join(base, "flat");
        fs.mkdirSync(flat, { recursive: true });
        fs.writeFileSync(path.join(flat, "VERSION"), "v1\n");
        const flatResolved = await resolvePayloadRoot(flat);
        assert.equal(path.resolve(flatResolved.payloadRoot), path.resolve(flat));

        // 两个并列目录，里面没 VERSION：也不猜（猜错等于把补丁铺到错误层级）。
        const ambiguous = path.join(base, "ambiguous");
        fs.mkdirSync(path.join(ambiguous, "a"), { recursive: true });
        fs.mkdirSync(path.join(ambiguous, "b"), { recursive: true });
        fs.writeFileSync(path.join(ambiguous, "a", "x.js"), "//\n");
        const ambiguousResolved = await resolvePayloadRoot(ambiguous);
        assert.equal(path.resolve(ambiguousResolved.payloadRoot), path.resolve(ambiguous));
        assert.ok(ambiguousResolved.files.some((file) => file.rel === "a/x.js"));
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test("PATCH-DELETE.txt entries are normalized and comments are ignored", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "icw-pa-delete-"));
    try {
        fs.writeFileSync(
            path.join(base, "PATCH-DELETE.txt"),
            ["# retired files", "comfyui-gateway/src/gone.js", "\\windows\\style\\path.js", ""].join("\n"),
        );
        const list = await readPatchDeleteList(base);
        assert.deepEqual(list, ["comfyui-gateway/src/gone.js", "windows/style/path.js"]);
        assert.deepEqual(await readPatchDeleteList(path.join(base, "nope")), []);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test("listFiles skips symlinks so a patch cannot point outside the bundle", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "icw-pa-links-"));
    try {
        fs.mkdirSync(path.join(base, "nested"), { recursive: true });
        fs.writeFileSync(path.join(base, "nested", "real.js"), "//\n");
        fs.writeFileSync(path.join(base, "outside-target.js"), "//\n");
        fs.symlinkSync(path.join(base, "outside-target.js"), path.join(base, "link.js"));
        const files = (await listFiles(base)).map((file) => file.rel).sort();
        assert.deepEqual(files, ["nested/real.js", "outside-target.js"]);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});
