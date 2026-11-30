import { expect, test } from "bun:test";

import { updateCopyKeys } from "../src/lib/update-copy";

// 更新提示里最容易出错的不是功能，是文案：Windows 的「请重启 start-local.bat」
// 出现在 mac 的 .app 里，用户会去找一个不存在的文件。所以按 installMode 分叉，
// 并且这条分叉要能被单测钉住。

test("a mac .app update says it relaunches itself, not start-local.bat", () => {
    const keys = updateCopyKeys({ installMode: "app-bundle" });
    expect(keys.confirm).toBe("version.applyConfirmContentMac");
    expect(keys.success).toBe("version.applySuccessMac");
    // 绝不能把 Windows 的指引给 mac 用户。
    expect(JSON.stringify(keys)).not.toContain("start-local");
});

test("a source checkout keeps the existing Windows-agnostic wording", () => {
    const keys = updateCopyKeys({ installMode: "source" });
    expect(keys.confirm).toBe("version.applyConfirmContent");
    expect(keys.success).toBe("version.applySuccess");
});

test("a gateway that predates installMode falls back to the old wording", () => {
    expect(updateCopyKeys({}).confirm).toBe("version.applyConfirmContent");
    expect(updateCopyKeys(null).success).toBe("version.applySuccess");
    expect(updateCopyKeys({ installMode: "something-else" }).confirm).toBe("version.applyConfirmContent");
});
