import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
    checkVersionConsistency,
    frozenWindowsDiff,
    readReleaseState,
    release,
    releaseAssetBase,
    verifyArtifactDigest,
} from "./release.mjs";

// 这一单的产物只有四种：两个安装包 + 两个补丁，外加两份清单。
// 四件事必须钉住，任何一条写错都会让「发出去的版本」和「清单里写的版本」对不上：
//   1. 下载地址必须是 GitHub Release 的资产地址（不发魔搭）
//   2. 三处版本号 + CHANGELOG 顶栏必须是同一个版本
//   3. Windows 清单里那些不属于本次发版的字段一个字节都不能变
//   4. 清单里的 sha256/体积必须来自真实产物字节

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPOSITORY = "https://github.com/smallmj/Infinite-Canvas-Workbench";

test("release assets are addressed on the GitHub release page, never on the mirror", () => {
    const base = releaseAssetBase({ repository: REPOSITORY, version: "v0.26.0" });
    assert.equal(base, "https://github.com/smallmj/Infinite-Canvas-Workbench/releases/download/v0.26.0");
    // 只发 GitHub：清单里不该再出现魔搭的下载前缀。
    assert.equal(/modelscope/i.test(base), false);
    // 版本号决定资产落在哪个 tag 下，换版本必须跟着换目录。
    assert.match(releaseAssetBase({ repository: REPOSITORY, version: "v1.0.0" }), /\/download\/v1\.0\.0$/);
});

test("the three version files and the changelog top section agree", () => {
    const state = readReleaseState(repoRoot);
    // 自检：这份仓库此刻确实是 v0.26.0，且三处一致（AC 1）。
    assert.deepEqual(checkVersionConsistency(state), []);
    assert.equal(state.version, "v0.26.0");
    assert.equal(state.canvasVersion, "v0.26.0");
    assert.equal(state.windowsManifest.version, "v0.26.0");
    assert.equal(state.macManifest.version, "v0.26.0");
    assert.equal(state.changelogTop.version, "v0.26.0");
});

test("a stale version anywhere is reported, not silently accepted", () => {
    const state = {
        version: "v0.26.0",
        canvasVersion: "v0.25.3",
        windowsManifest: { version: "v0.25.3" },
        macManifest: { version: "v0.26.0" },
        // entries 给一个真值，把「条目缺失」那条检查隔离开：这里只测版本不一致。
        changelogTop: { version: "Unreleased", entries: 1 },
    };
    const problems = checkVersionConsistency(state);
    assert.equal(problems.length, 3);
    assert.ok(problems.some((line) => line.includes("infinite-canvas/VERSION")));
    assert.ok(problems.some((line) => line.includes("update.json")));
    assert.ok(problems.some((line) => line.includes("CHANGELOG")));
});

test("an empty changelog section is reported even when the version matches", () => {
    const state = {
        version: "v0.26.0",
        canvasVersion: "v0.26.0",
        windowsManifest: { version: "v0.26.0" },
        macManifest: { version: "v0.26.0" },
        changelogTop: { version: "v0.26.0", entries: 0 },
    };
    const problems = checkVersionConsistency(state);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /条目/);
});

// 铁律：Windows 老客户端的升级链路不能断。桥、assistant 运行时、魔搭兜底地址
// 都是线上客户端正在读的东西，改一个字节就可能断掉他们。
test("windows-only manifest fields are frozen across a release", () => {
    const baseline = {
        version: "v0.25.3",
        publishedAt: "2026-11-18",
        notes: "old",
        repository: REPOSITORY,
        downloadUrl: "https://modelscope.cn/datasets/x/bridge.zip",
        mirrors: { modelscope: "https://modelscope.cn/datasets/x" },
        patch: { url: "https://a/v0.25.3.zip", sha256: "a".repeat(64), size: 1 },
        bridge: { url: "https://modelscope.cn/datasets/x/bridge.zip", sha256: "b".repeat(64), size: 6063 },
        assistantRuntime: { url: "https://modelscope.cn/datasets/x/rt.zip", runtimeVersion: "v0.24.10" },
    };
    const released = {
        ...baseline,
        version: "v0.26.0",
        publishedAt: "2026-11-30",
        notes: "new",
        patch: { url: "https://b/v0.26.0.zip", sha256: "c".repeat(64), size: 2 },
    };
    assert.deepEqual(frozenWindowsDiff({ baseline, current: released }), []);

    // 阳性对照：动了 bridge 就必须报出来（证明上面那个 [] 不是「什么都没查」）。
    const broken = { ...released, bridge: { ...baseline.bridge, url: "https://elsewhere/bridge.zip" } };
    const problems = frozenWindowsDiff({ baseline, current: broken });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /bridge/);
});

// 铁律：清单里的 sha256/体积必须来自真实产物。sha256("abc") 是个已知常量，
// 不是拿被测代码自己算一遍再和自己比。
test("a manifest digest that disagrees with the artifact bytes is rejected", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "icw-release-digest-"));
    try {
        const file = path.join(base, "artifact.bin");
        fs.writeFileSync(file, "abc");
        const abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assert.deepEqual(verifyArtifactDigest({ label: "dmg", file, sha256: abc, size: 3 }), []);

        const wrongHash = verifyArtifactDigest({ label: "dmg", file, sha256: "d".repeat(64), size: 3 });
        assert.equal(wrongHash.length, 1);
        assert.match(wrongHash[0], /sha256/);
        const wrongSize = verifyArtifactDigest({ label: "dmg", file, sha256: abc, size: 999 });
        assert.equal(wrongSize.length, 1);
        assert.match(wrongSize[0], /体积|size/);
        assert.match(verifyArtifactDigest({ label: "dmg", file: path.join(base, "nope"), sha256: abc, size: 3 })[0], /不存在/);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

// --dry-run 的承诺是「一个字节都不写」。发版前用它先看一眼命令对不对，
// 比构建完 300MB 才发现路径写错要省事 —— 但只有它真的不构建，这个承诺才成立。
test("--dry-run plans the release without building or touching either manifest", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "icw-release-dry-"));
    try {
        const git = (args) => spawnSync("git", args, { cwd: base, encoding: "utf8" });
        git(["init", "-q"]);
        // 造一个够发版脚本读状态的仓库：版本文件、两份清单、CHANGELOG、画布产物。
        fs.writeFileSync(path.join(base, "VERSION"), "v0.26.0\n");
        fs.mkdirSync(path.join(base, "infinite-canvas"), { recursive: true });
        fs.writeFileSync(path.join(base, "infinite-canvas", "VERSION"), "v0.26.0\n");
        fs.writeFileSync(path.join(base, "CHANGELOG.md"), "# CHANGELOG\n\n## v0.26.0 - 2026-11-30\n\n+ [新增] x\n");
        const win = { version: "v0.26.0", repository: "https://github.com/smallmj/Infinite-Canvas-Workbench", patch: {} };
        const mac = { version: "v0.26.0", patch: {}, dmg: {} };
        fs.writeFileSync(path.join(base, "update.json"), JSON.stringify(win, null, 2) + "\n");
        fs.writeFileSync(path.join(base, "update-mac.json"), JSON.stringify(mac, null, 2) + "\n");
        fs.mkdirSync(path.join(base, "infinite-canvas", "web", "dist"), { recursive: true });
        fs.writeFileSync(path.join(base, "infinite-canvas", "web", "dist", "index.html"), "<html></html>\n");
        const before = {
            win: fs.readFileSync(path.join(base, "update.json"), "utf8"),
            mac: fs.readFileSync(path.join(base, "update-mac.json"), "utf8"),
        };

        const plan = await release({ root: base, dryRun: true, logger: () => {} });
        assert.equal(plan.dryRun, true);
        assert.equal(plan.version, "v0.26.0");
        // 命令里必须同时出现两个补丁与 dmg，且资产名与清单里的一致。
        assert.match(plan.commands, /v0\.26\.0\.zip#v0\.26\.0\.zip/);
        assert.match(plan.commands, /patch-mac-v0\.26\.0\.zip/);
        assert.match(plan.commands, /arm64\.dmg/);
        // 关键：两份清单一个字节都没动，也没产出任何补丁。
        assert.equal(fs.readFileSync(path.join(base, "update.json"), "utf8"), before.win);
        assert.equal(fs.readFileSync(path.join(base, "update-mac.json"), "utf8"), before.mac);
        assert.equal(fs.existsSync(path.join(base, "patches")), false);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});
