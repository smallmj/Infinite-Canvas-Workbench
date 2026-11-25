// 沿用该 Desktop 实例原本的启动参数（#14）。
//
// 背景（#7 实测、#14 要修的）：Desktop 自己起实例时会带
//   --extra-model-paths-config <它自己的 instance-model-paths/<id>.yaml>
//   --input-directory  <settings.json.inputDir>
//   --output-directory <settings.json.outputDir>
// 而我们以无窗口方式 spawn 时只传了 --port / --listen。少了那条映射，同一个安装目录会起出
// 两个行为不同的实例：Desktop 那个扫共享库，我们起的那个只扫安装目录下的 models。
// 于是「模型根解析说的目录」与「这个实例实际在扫的目录」分成两处，权重装进哪边都有一半
// 场景看不见。这里把那份参数按同一来源重新推出来，让 spawn 的实例和 Desktop 起的一样。
//
// 硬约束：**绝不写** Desktop 的配置文件。settings.json、installations.json、
// instance-model-paths/*.yaml 全部只读——那份 yaml 首行就写着「不要手改」。
// 这个模块因此是纯读的：没有任何 write/rename/mkdir 调用。
//
// 为什么不复用网关的 model-paths.js：启动器是零第三方依赖、独立发布的，
// 它只带 launcher/ 目录（见 tools/build-patch.mjs 的 INCLUDE），跨目录 import 网关源码
// 会把启动器绑死在网关的目录布局上。这几十行只依赖 node 内置模块。

import fs from "node:fs";
import path from "node:path";

const SUPPORT_DIR_NAME = "Comfy Desktop";

/** Desktop 放设置与映射文件的标准位置；推不出就返回空串（不写死本机路径）。 */
export function desktopAppSupportDir({ home = "", platform = process.platform, env = process.env } = {}) {
  const resolvedHome = home || env.HOME || env.USERPROFILE || "";
  if (!resolvedHome) return "";
  if (platform === "darwin") return path.join(resolvedHome, "Library", "Application Support", SUPPORT_DIR_NAME);
  if (platform === "win32") {
    const base = env.APPDATA || path.join(resolvedHome, "AppData", "Roaming");
    return path.join(base, SUPPORT_DIR_NAME);
  }
  const base = env.XDG_CONFIG_HOME || path.join(resolvedHome, ".config");
  return path.join(base, SUPPORT_DIR_NAME);
}

function readJson(file) {
  try {
    const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    const data = JSON.parse(text);
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

function isFileAt(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function isInsideOrEqual(parent, child) {
  if (!parent || !child) return false;
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}

/**
 * 这个 comfyRoot 归 Desktop 的哪个实例管？不归它管就返回 null。
 *
 * 这层判断不能省：Desktop 的共享模型库是**用户在那个实例里的**既定事实。
 * 对一台临时目录、测试夹具、或用户手填的别的 ComfyUI 实例塞 Desktop 的参数，
 * 等于把它的模型根悄悄改到别人的库里——那是越权，比装错目录更难解释。
 */
export function desktopInstanceFor({ appSupportDir = "", comfyRoot = "" } = {}) {
  if (!appSupportDir || !comfyRoot) return null;
  const data = readJson(path.join(appSupportDir, "installations.json"));
  if (!Array.isArray(data)) return null;
  const target = path.resolve(comfyRoot);
  for (const entry of data) {
    if (!entry || typeof entry !== "object") continue;
    const installPath = typeof entry.installPath === "string" ? entry.installPath.trim() : "";
    if (!installPath) continue;
    const root = path.resolve(installPath);
    // 登记的是安装根（<home>/ComfyUI-Installs/<name>），comfyRoot 通常是它下面的 ComfyUI/；
    // 两个方向都试，避免因为少一层目录就判成「不相干」。
    if (!isInsideOrEqual(root, target) && !isInsideOrEqual(target, root)) continue;
    return { id: String(entry.id || ""), installPath: root };
  }
  return null;
}

/**
 * 算出「用该实例原本的参数」需要追加的那些 argv。
 *
 * `matched: false` 表示这个目录不归 Desktop 管 —— 一个参数都不能塞。
 * `backend: "available"` 只是说明 Desktop 在场；调用方仍然只在 matched 时采用 args。
 */
export function desktopLaunchArgsFor({ appSupportDir = "", comfyRoot = "", comfyDir = "" } = {}) {
  const root = comfyRoot || comfyDir;
  const base = { matched: false, reason: "", args: [], yamlFile: "", inputDir: "", outputDir: "" };
  if (!appSupportDir || !root) return { ...base, reason: "没有 Desktop 应用目录或实例目录" };
  const owner = desktopInstanceFor({ appSupportDir, comfyRoot: root });
  if (!owner) return { ...base, reason: "该实例不归 Comfy Desktop 管" };
  const settings = readJson(path.join(appSupportDir, "settings.json"));
  // yaml 只在它确实是这个实例的那份、并且文件存在时才带上。
  // 编一个不存在的路径会让 ComfyUI 启动时直接失败——那是把「装错目录」换成「起不来」。
  const candidate = owner.id ? path.join(appSupportDir, "instance-model-paths", `${owner.id}.yaml`) : "";
  const yamlFile = candidate && isFileAt(candidate) ? candidate : "";
  const inputDir = settings && typeof settings.inputDir === "string" ? settings.inputDir.trim() : "";
  const outputDir = settings && typeof settings.outputDir === "string" ? settings.outputDir.trim() : "";
  const args = [];
  if (yamlFile) args.push("--extra-model-paths-config", yamlFile);
  if (inputDir) args.push("--input-directory", inputDir);
  if (outputDir) args.push("--output-directory", outputDir);
  return { matched: true, reason: "", args, yamlFile, inputDir, outputDir };
}
