// 平台层入口。启动器只 import 这一个模块，按 process.platform 选实现。
//
// 加新平台 = 在 platform/ 里加一个同接口的实现文件，这里多一个分支；
// 上层业务代码不用动。

import * as posix from "./posix.mjs";
import * as win32 from "./win32.mjs";

const implementation = process.platform === "win32" ? win32 : posix;

export const platform = process.platform === "win32" ? "win32" : "posix";

export const {
  listenerPids,
  terminateTree,
  processTree,
  reap,
  spawnOptions,
  openBrowser,
  extractArchive,
  totalMemoryBytes,
  memoryUsage,
  machineInfo,
  mainPyCandidates,
  pythonCandidates,
  electronCandidates,
  scriptCandidates,
  fallbackElectronExe,
} = implementation;

export default implementation;

export { posix, win32 };
