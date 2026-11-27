// 更新提示的文案键。
//
// 两个平台「更新」这件事的后果不一样：
//   mac 的 .app 是原地更新 + 自动重新拉起 —— 用户什么都不用做；
//   源码树是 git pull / 代码补丁 —— 得自己重启。
// 把这段分叉收成纯函数，界面只负责 t(keys.confirm)，文案测试钉住「mac 不出现
// start-local.bat」这条硬要求。

export type UpdateInstallMode = "app-bundle" | "source";

export type UpdateCopyKeys = {
    confirm: string;
    success: string;
};

export function updateCopyKeys(info: { installMode?: string } | null | undefined): UpdateCopyKeys {
    if (info?.installMode === "app-bundle") {
        return {
            confirm: "version.applyConfirmContentMac",
            success: "version.applySuccessMac",
        };
    }
    return {
        confirm: "version.applyConfirmContent",
        success: "version.applySuccess",
    };
}
