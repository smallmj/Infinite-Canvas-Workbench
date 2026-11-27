import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { loadConfig } from "../src/config.js";

// 两份清单：`update.json` 是 Windows 的（结构一个字段都不能动），
// `update-mac.json` 是 mac 的（同版本号，指向 mac 的 patch 与 dmg）。
//
// 这里测的是「网关会读哪一份」这条对外契约：mac 的 .app 读 mac 清单，
// Windows 与源码树照旧读 update.json —— 后者是唯一回归基线。

function bundleRoot(base, { version = "v0.25.3" } = {}) {
    const app = path.join(base, "Infinite Canvas Workbench.app");
    const payload = path.join(app, "Contents", "Resources", "app");
    fs.mkdirSync(path.join(payload, "comfyui-gateway", "src"), { recursive: true });
    fs.writeFileSync(path.join(payload, "VERSION"), `${version}\n`);
    fs.writeFileSync(path.join(payload, "update.json"), JSON.stringify({ version }));
    fs.writeFileSync(path.join(payload, "update-mac.json"), JSON.stringify({ version }));
    fs.writeFileSync(
        path.join(app, "Contents", "Info.plist"),
        '<plist version="1.0"><dict><key>CFBundleExecutable</key><string>launch</string></dict></plist>\n',
    );
    return { app, payload };
}

function checkout(base) {
    const root = path.join(base, "repo");
    fs.mkdirSync(path.join(root, "comfyui-gateway", "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "VERSION"), "v0.25.3\n");
    fs.writeFileSync(path.join(root, "update.json"), JSON.stringify({ version: "v0.25.3" }));
    fs.writeFileSync(path.join(root, "update-mac.json"), JSON.stringify({ version: "v0.25.3" }));
    return root;
}

test("a .app install reads update-mac.json, and its data paths stay outside the bundle", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "icw-mac-manifest-"));
    try {
        const { app, payload } = bundleRoot(base);
        const dataDir = path.join(base, "state", "gateway");
        const config = loadConfig({ appRoot: payload, dataDir, platform: "darwin" });
        assert.equal(path.resolve(config.updateManifestPath), path.resolve(path.join(payload, "update-mac.json")));
        assert.equal(config.macAppBundle, true);
        assert.equal(path.resolve(config.macAppBundlePath), path.resolve(app));
        // 数据目录由启动脚本给的 DATA_DIR 决定（在包外的 Application Support），不被清单影响。
        assert.equal(path.resolve(config.dataDir), path.resolve(dataDir));
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test("a source checkout and Windows keep reading update.json", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "icw-mac-manifest-dev-"));
    try {
        const root = checkout(base);
        const onDarwin = loadConfig({ appRoot: root, dataDir: path.join(base, "d1"), platform: "darwin" });
        assert.equal(path.basename(onDarwin.updateManifestPath), "update.json");
        assert.equal(onDarwin.macAppBundle, false);
        const onWindows = loadConfig({ appRoot: root, dataDir: path.join(base, "d2"), platform: "win32" });
        assert.equal(path.basename(onWindows.updateManifestPath), "update.json");
        assert.equal(onWindows.macAppBundle, false);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test("an explicit UPDATE_MANIFEST_PATH still wins over the platform default", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "icw-mac-manifest-explicit-"));
    try {
        const { payload } = bundleRoot(base);
        const custom = path.join(base, "custom.json");
        const config = loadConfig({
            appRoot: payload,
            dataDir: path.join(base, "d"),
            platform: "darwin",
            updateManifestPath: custom,
        });
        assert.equal(config.updateManifestPath, custom);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});
