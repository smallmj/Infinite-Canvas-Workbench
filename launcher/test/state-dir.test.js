import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { launcherStateDir } from "../start.mjs";

// mac 的 `.app` 有一个 Windows 上不存在的问题：从下载目录双击打开时，
// Gatekeeper 的 App Translocation 会把整个包挂在一个**只读**的随机路径下运行。
// 启动器把 config.json / launcher.log 写在 `launcher/` 里（Windows 一直是这么做的），
// 在那个路径下会直接写失败 —— 而 Windows 上这是对的行为，不能改。
//
// 所以只加一个环境变量出口：不设 = 完全维持 Windows 现状（文件还在 launcher/ 里），
// 设了 = 配置与日志都写到那个目录（`.app` 用它指到 ~/Library/...）。

test("state dir stays beside the launcher when nothing is set (Windows baseline)", () => {
    const baseDir = path.join(os.tmpdir(), "icw-launcher-base");
    const state = launcherStateDir({ env: {}, baseDir });
    assert.equal(state.dir, baseDir);
    assert.equal(state.configPath, path.join(baseDir, "config.json"));
    assert.equal(state.logPath, path.join(baseDir, "launcher.log"));
    assert.equal(state.overridden, false);
});

test("LAUNCHER_STATE_DIR moves config and log out of the bundle", () => {
    const baseDir = "/Applications/Infinite Canvas Workbench.app/Contents/Resources/app/launcher";
    const target = "/Users/someone/Library/Application Support/Infinite Canvas Workbench";
    const state = launcherStateDir({ env: { LAUNCHER_STATE_DIR: target }, baseDir });
    assert.equal(state.dir, target);
    assert.equal(state.configPath, path.join(target, "config.json"));
    assert.equal(state.logPath, path.join(target, "launcher.log"));
    assert.equal(state.overridden, true);
});

test("an empty or relative LAUNCHER_STATE_DIR is ignored instead of scattering files", () => {
    const baseDir = path.join(os.tmpdir(), "icw-launcher-base");
    for (const value of ["", "   ", "relative/dir"]) {
        const state = launcherStateDir({ env: { LAUNCHER_STATE_DIR: value }, baseDir });
        assert.equal(state.dir, baseDir, `LAUNCHER_STATE_DIR=${JSON.stringify(value)} 不该生效`);
        assert.equal(state.overridden, false);
    }
    // `~/x` 这种写法也不能靠 shell 展开（双击启动没有 shell），必须显式展开成绝对路径。
    const home = os.homedir();
    const tilde = launcherStateDir({ env: { LAUNCHER_STATE_DIR: "~/icw-state" }, baseDir });
    assert.equal(tilde.dir, path.join(home, "icw-state"));
});
