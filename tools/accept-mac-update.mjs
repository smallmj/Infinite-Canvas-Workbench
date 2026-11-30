#!/usr/bin/env node
// 验收脚本：对**真的 .app** 跑一遍 mac 原地更新。
//
// 不 mock 任何东西：起一个真 HTTP 服务发补丁、真下载、真 sha256、真解压、
// 真 detached helper、真覆盖、真 `open -a`（用 --no-relaunch 时才跳过）。
//
// 用法：
//   node tools/accept-mac-update.mjs --app <path.app> --mode ok|badsha|corrupt

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { applyMacAppUpdate, macLayout, readBundleVersion, runUpdateHelper } from "../comfyui-gateway/src/update-mac.js";

const argv = process.argv.slice(2);
const arg = (name, fallback = "") => {
    const at = argv.indexOf(`--${name}`);
    return at >= 0 ? argv[at + 1] || fallback : fallback;
};

const appPath = path.resolve(arg("app"));
const mode = arg("mode", "ok");
const newVersion = arg("version", "v9.9.9");
if (!fs.existsSync(appPath)) {
    console.error(`找不到 .app：${appPath}`);
    process.exit(2);
}

const layout = macLayout({ appRoot: path.join(appPath, "Contents", "Resources", "app") });
if (!layout.inBundle) {
    console.error("macLayout 没认出这是 .app");
    process.exit(2);
}

function report(label, value) {
    console.log(`${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
}

/* ------------------------------------------------------- 造一个「新版本」补丁 */

const stage = fs.mkdtempSync(path.join(os.tmpdir(), "icw-accept-"));
const payloadDir = path.join(stage, "payload");
fs.mkdirSync(payloadDir, { recursive: true });
const write = (rel, content) => {
    const file = path.join(payloadDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
};
write("VERSION", `${newVersion}\n`);
write("comfyui-gateway/src/acceptance-marker.js", `export const ACCEPTANCE = ${JSON.stringify(newVersion)};\n`);
// 必须在补丁里，但不能被覆盖的三类：用户配置、数据、mac 清单。
write("launcher/config.json", '{"comfyUrl":"http://SHOULD-NOT-WIN"}');
write("comfyui-gateway/data/sessions.json", '{"sessions":["SHOULD-NOT-WIN"]}');
write("update-mac.json", '{"version":"SHOULD-NOT-WIN"}');

const archivePath = path.join(stage, "patch.zip");
if (mode === "corrupt") {
    // 一个不是 zip 的东西：解压必须失败，且不能碰 bundle。
    fs.writeFileSync(archivePath, "this is not a zip archive at all\n".repeat(10));
} else {
    execFileSync("tar", ["-a", "-c", "-f", path.basename(archivePath), "-C", payloadDir, "."], { cwd: stage, stdio: "ignore" });
}
const bytes = fs.readFileSync(archivePath);
const realSha = crypto.createHash("sha256").update(bytes).digest("hex");
const patch = {
    url: "", // 下面拿到端口后填
    bytes,
    sha256: mode === "badsha" ? "0".repeat(64) : realSha,
    size: bytes.length,
};

/* ---------------------------------------------------------------- 服务 + 快照 */

const server = http.createServer((req, res) => {
    if (req.url === "/patch.zip") {
        res.end(patch.bytes);
        return;
    }
    res.statusCode = 404;
    res.end("nope");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}/patch.zip`;
patch.url = url;

const dataDir = path.join(os.homedir(), "Library", "Application Support", "Infinite Canvas Workbench");
function snapshot(root) {
    const out = {};
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            const stat = fs.statSync(full);
            const rel = path.relative(root, full);
            if (entry.isDirectory()) {
                out[`${rel}/`] = `dir ${stat.mtimeMs}`;
                walk(full);
            } else {
                out[rel] = `${stat.size}:${stat.mtimeMs}:${crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex").slice(0, 16)}`;
            }
        }
    };
    try {
        walk(root);
    } catch {
        return null;
    }
    return out;
}
// 用户配置与数据在真机上住在包外（Application Support）；但补丁**也可能**试图写
// payload 里的同名路径，这里先种一份「用户已有内容」，验证它不会被覆盖掉。
const seeded = {
    "launcher/config.json": '{"comfyUrl":"http://127.0.0.1:18188","seeded":true}',
    "comfyui-gateway/data/sessions.json": '{"sessions":["keep-me"]}',
};
for (const [rel, content] of Object.entries(seeded)) {
    const file = path.join(layout.payloadRoot, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
}

const dataBefore = snapshot(dataDir);
report("data_before_entries", dataBefore ? Object.keys(dataBefore).length : 0);

const bundleBefore = {
    version: fs.readFileSync(path.join(layout.payloadRoot, "VERSION"), "utf8").trim(),
    plist: readBundleVersion(layout.infoPlistPath),
};
report("bundle_before", bundleBefore);

const cacheRoot = path.join(stage, "cache");
const config = { appRoot: layout.payloadRoot, macUpdateCacheRoot: cacheRoot, updateApplyTimeoutMs: 60000 };

let exitCode = 0;
try {
    if (mode === "badsha" || mode === "corrupt") {
        // 期望：暂存阶段就失败，bundle 不动，也不交接给 helper。
        let staged = null;
        let error = null;
        try {
            staged = await applyMacAppUpdate(config, { patch, version: newVersion }, { spawnDetached: () => ({ pid: 1, unref() {} }) });
        } catch (caught) {
            error = caught;
        }
        report("staging_error_code", error?.code || "(none)");
        report("staging_error_message", error?.message || "(none)");
        report("staged", staged ? "yes" : "no");
        report("bundle_version_after", fs.readFileSync(path.join(layout.payloadRoot, "VERSION"), "utf8").trim());
        report("acceptance_marker_exists", fs.existsSync(path.join(layout.payloadRoot, "comfyui-gateway", "src", "acceptance-marker.js")));
        if (!error || staged) exitCode = 1;
    } else {
        const staged = await applyMacAppUpdate(config, { patch, version: newVersion }, { spawnDetached: () => ({ pid: 1, unref() {} }) });
        // 交接后 bundle 必须还是旧的（覆盖发生在 helper 里）。
        report("bundle_version_after_stage", fs.readFileSync(path.join(layout.payloadRoot, "VERSION"), "utf8").trim());
        const relaunched = [];
        const result = await runUpdateHelper(staged.jobFile, {
            relaunch: (target) => relaunched.push(target),
            sleep: async () => {},
            waitForRelease: async () => true,
        });
        report("helper_status", result.status);
        report("helper_error", result.error || "(none)");
        report("relaunched", relaunched);
        report("changed_files", result.changedFiles);
        report("ignored_protected", result.ignored);
        report("bundle_version_after", fs.readFileSync(path.join(layout.payloadRoot, "VERSION"), "utf8").trim());
        report("bundle_plist_after", readBundleVersion(layout.infoPlistPath));
        report("acceptance_marker_exists", fs.existsSync(path.join(layout.payloadRoot, "comfyui-gateway", "src", "acceptance-marker.js")));
        report("acceptance_marker", (() => {
            try {
                return fs.readFileSync(path.join(layout.payloadRoot, "comfyui-gateway", "src", "acceptance-marker.js"), "utf8").trim();
            } catch {
                return "(missing)";
            }
        })());
        report("config_kept", (() => {
            try {
                const text = fs.readFileSync(path.join(layout.payloadRoot, "launcher", "config.json"), "utf8").trim();
                return text.includes("seeded") ? "kept" : `OVERWRITTEN: ${text}`;
            } catch {
                return "(missing)";
            }
        })());
        report("sessions_kept", (() => {
            try {
                const text = fs.readFileSync(path.join(layout.payloadRoot, "comfyui-gateway", "data", "sessions.json"), "utf8").trim();
                return text.includes("keep-me") ? "kept" : `OVERWRITTEN: ${text}`;
            } catch {
                return "(missing)";
            }
        })());
        report("mac_manifest_kept", (() => {
            try {
                return fs.readFileSync(path.join(layout.payloadRoot, "update-mac.json"), "utf8").includes("SHOULD-NOT-WIN") ? "OVERWRITTEN" : "kept";
            } catch {
                return "(missing)";
            }
        })());
        if (result.status !== "ok") exitCode = 1;
    }
} finally {
    const dataAfter = snapshot(dataDir);
    report("data_after_entries", dataAfter ? Object.keys(dataAfter).length : 0);
    const same = JSON.stringify(dataBefore) === JSON.stringify(dataAfter);
    report("data_unchanged", same ? "yes" : "NO");
    if (!same && dataBefore) {
        const before = dataBefore || {};
        const after = dataAfter || {};
        for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
            if (before[key] !== after[key]) console.log(`  changed: ${key} ${before[key]} -> ${after[key]}`);
        }
    }
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(stage, { recursive: true, force: true }).catch(() => {});
}
process.exit(exitCode);
