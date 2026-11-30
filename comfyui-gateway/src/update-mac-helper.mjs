#!/usr/bin/env node
// mac 原地更新的 helper：在被替换的 .app 之外运行。
//
// 为什么必须是一个独立进程：网关进程自己就住在要被覆盖的 payload 里，
// 边跑边覆盖会 ETXTBSY / 读到半截文件；而且更新完还要有人把 .app 重新拉起来。
//
// 用法（由 applyMacAppUpdate 用 detached 方式拉起，不给人手敲）：
//   node update-mac-helper.mjs <job.json>
//
// job.json 由网关写好，字段见 applyMacAppUpdate。helper 只信这份文件，
// 不读环境变量里的额外指示。

import { runUpdateHelper } from "./update-mac.js";

const jobFile = process.argv[2] || process.env.ICW_UPDATE_JOB || "";
if (!jobFile) {
    console.error("update-mac-helper: 缺少 job.json 路径");
    process.exit(2);
}

try {
    const result = await runUpdateHelper(jobFile);
    // stdout 会进 detached 的 ignore，所以只作诊断；真实结果写在 result.json。
    console.log(JSON.stringify({ ok: result.status === "ok", status: result.status, version: result.version }));
    process.exit(0);
} catch (error) {
    console.error(`update-mac-helper 失败：${error?.message || error}`);
    process.exit(1);
}
