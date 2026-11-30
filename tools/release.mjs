#!/usr/bin/env node
// 一条命令发版：产出全部产物 → 填好两份清单 → 打出需要人手工执行的命令。
//
// 用法：
//   node tools/release.mjs                       # 全套（Windows 补丁 + mac 补丁 + .app + .dmg）
//   node tools/release.mjs --no-mac-app          # 只出补丁（在非 mac 上，或 mac 产物已单独构建过）
//   node tools/release.mjs --no-patch            # 只出 mac 安装包与 mac 清单
//   node tools/release.mjs --dry-run             # 只算命令，不构建
//
// 为什么要有这个脚本：发版要动五个地方（VERSION、画布 VERSION、两份清单、CHANGELOG），
// 并且清单里的 sha256/体积必须来自真实产物字节。手工抄一定会错，而且错得很隐蔽 ——
// 客户端下到哈希不符的包，报的是一句「补丁 SHA256 校验失败」，没人看得出是发版时抄错了。
//
// 这个脚本**不 push、不发 release、不上传**。它只把产物和清单准备好，最后把该执行的
// 命令打印出来，由人确认后跑。

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const DEFAULT_REPOSITORY = "https://github.com/smallmj/Infinite-Canvas-Workbench";

/* ------------------------------------------------------------ 清单地址 */

/**
 * GitHub Release 资产目录：`<repo>/releases/download/<tag>`。
 *
 * 这是唯一一处决定「下载地址指向哪里」的地方，两端的 patch/dmg 都从这里推导。
 * 之所以不再有魔搭：v0.26.0 起只发 GitHub。写死的 modelscope 前缀会让清单里的
 * 下载地址指向一个不再更新的目录 —— 客户端拿到 404，而报错只会说「补丁下载失败」。
 */
export function releaseAssetBase({ repository = DEFAULT_REPOSITORY, version }) {
    const repo = String(repository || "").replace(/\/+$/, "");
    const tag = String(version || "").trim();
    if (!repo) throw new Error("releaseAssetBase 需要 repository");
    if (!tag) throw new Error("releaseAssetBase 需要 version");
    return `${repo}/releases/download/${tag}`;
}

/* --------------------------------------------------------- 版本一致性 */

/** 从 CHANGELOG 里读最上面那一节（`## <title>`）。 */
export function changelogTopSection(text) {
    const blocks = String(text || "").split(/^## /m).slice(1);
    const block = blocks[0] || "";
    const [title = "", ...lines] = block.trim().split(/\r?\n/);
    const match = title.trim().match(/^(.+?)(?:\s+-\s+(.+))?$/);
    const version = (match?.[1] || title).trim();
    const date = (match?.[2] || "").trim();
    const entries = lines.filter((line) => /^\+\s+\[/.test(line.trim())).length;
    return { version, date, entries };
}

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** 把发版相关的五处状态一次读齐，便于一致性检查与后面的构建。 */
export function readReleaseState(root) {
    const base = path.resolve(root);
    const version = fs.readFileSync(path.join(base, "VERSION"), "utf8").trim();
    const canvasVersion = fs.readFileSync(path.join(base, "infinite-canvas", "VERSION"), "utf8").trim();
    const windowsManifest = readJson(path.join(base, "update.json"));
    const macManifest = readJson(path.join(base, "update-mac.json"));
    const changelog = fs.readFileSync(path.join(base, "CHANGELOG.md"), "utf8");
    return {
        root: base,
        version,
        canvasVersion,
        windowsManifest,
        macManifest,
        changelogTop: changelogTopSection(changelog),
    };
}

/**
 * 三处版本号 + CHANGELOG 顶栏必须一致，且 CHANGELOG 顶栏不能还挂着 `Unreleased`。
 * 返回人话问题清单（空数组 = 一致）。发版脚本在动手前先跑它。
 */
export function checkVersionConsistency(state) {
    const problems = [];
    const want = String(state.version || "").trim();
    if (!want) problems.push("VERSION 是空的");
    const pairs = [
        ["VERSION", want],
        ["infinite-canvas/VERSION", state.canvasVersion],
        ["update.json 的 version", state.windowsManifest?.version],
        // mac 清单单独一段文案：它是本次首发才有的，读到旧值通常意味着忘了重打包。
        ["update-mac.json 的 version", state.macManifest?.version],
    ];
    for (const [label, actual] of pairs) {
        const value = String(actual ?? "").trim();
        if (value !== want) problems.push(`${label} 是 ${value || "（空）"}，应改为 ${want}`);
    }
    // CHANGELOG 只报一条：还挂着 Unreleased 时给的是「怎么改」，否则才是普通的版本不符。
    const top = String(state.changelogTop?.version || "").trim();
    if (top === "Unreleased") {
        problems.push(`CHANGELOG 顶栏还是 Unreleased；请收成「## ${want} - <发布日期>」`);
    } else if (top !== want) {
        problems.push(`CHANGELOG 顶栏是 ${top || "（空）"}，应改为 ${want}`);
    }
    if (!state.changelogTop?.entries) {
        problems.push("CHANGELOG 顶栏那一节没有 `+ [类型] …` 条目");
    }
    return problems;
}

/* --------------------------------------------------- Windows 字段冻结 */

// 这些字段是 Windows 老客户端正在读的东西，与本次发版的产物无关：
//   桥（update-bridge.zip）、assistant 运行时、完整包入口、魔搭兜底目录。
// 它们指向的文件仍然存在、仍然可用，改地址只会让存量客户端升不动。
export const FROZEN_WINDOWS_FIELDS = ["repository", "downloadUrl", "mirrors", "bridge", "assistantRuntime"];

function stable(value) {
    return JSON.stringify(value ?? null);
}

/**
 * 比对发版前后 update.json 的「冻结字段」。
 * 返回问题清单；空数组 = 这些字段一个字节都没动（AC 5）。
 */
export function frozenWindowsDiff({ baseline, current }) {
    const problems = [];
    for (const field of FROZEN_WINDOWS_FIELDS) {
        if (stable(baseline?.[field]) !== stable(current?.[field])) {
            problems.push(`update.json 的 ${field} 被改动了；它是 Windows 存量客户端在用的，发版时不能碰`);
        }
    }
    return problems;
}

/* --------------------------------------------------------- 产物校验 */

/** 清单里的 sha256/体积必须与磁盘上的真实字节一致（AC 4）。 */
export function verifyArtifactDigest({ label, file, sha256, size }) {
    if (!fs.existsSync(file)) return [`${label} 不存在：${file}`];
    const bytes = fs.readFileSync(file);
    const problems = [];
    const actual = crypto.createHash("sha256").update(bytes).digest("hex");
    if (String(sha256 || "").toLowerCase() !== actual) {
        problems.push(`${label} 的 sha256 与真实产物不一致：清单 ${sha256}，实测 ${actual}`);
    }
    if (Number(size) !== bytes.length) {
        problems.push(`${label} 的体积与真实产物不一致：清单 ${size} 字节，实测 ${bytes.length} 字节`);
    }
    return problems;
}

/* ------------------------------------------------------------ 运行时 */

/**
 * 从 `.cache/node/node-v<版本>-darwin-arm64/` 反推版本号。
 *
 * 为什么需要它：`tools/build-mac-app.mjs` 的 cache 目录名默认按**宿主** node 版本推，
 * 于是「cache 里躺着 v26.12.1、宿主是 v22」时会悄悄退回宿主 node（#9 踩过）。
 * 这里直接从目录名读出版本再显式传 `--node-version`，杜绝那个静默降级。
 */
export function detectCachedNodeVersion(cacheRoot) {
    let entries = [];
    try {
        entries = fs.readdirSync(cacheRoot, { withFileTypes: true });
    } catch {
        return "";
    }
    const candidates = entries
        .filter((entry) => entry.isDirectory() && /^node-v\d+\.\d+\.\d+-darwin-arm64$/.test(entry.name))
        .map((entry) => entry.name.replace(/^node-(v\d+\.\d+\.\d+)-darwin-arm64$/, "$1"))
        .filter((version) => fs.existsSync(path.join(cacheRoot, `node-${version}-darwin-arm64`, "bin", "node")));
    return candidates.sort().pop() || "";
}

/* -------------------------------------------------------------- 构建 */

function run(label, command, args, { cwd, echo = true } = {}) {
    if (echo) console.error(`\n▸ ${label}\n  ${command} ${args.join(" ")}`);
    const result = spawnSync(command, args, { cwd, encoding: "utf8", timeout: 30 * 60 * 1000 });
    if (result.error) throw new Error(`${label} 启动失败：${result.error.message}`);
    if (result.status !== 0) {
        throw new Error([`${label} 失败（退出码 ${result.status}）`, String(result.stdout || "").trim(), String(result.stderr || "").trim()].filter(Boolean).join("\n"));
    }
    return String(result.stdout || "");
}

/** 从 build-patch 的 stdout 里取出它打的 JSON 结果（前面可能有其它日志）。 */
function lastJsonObject(stdout) {
    const lines = String(stdout || "").trim().split(/\r?\n/);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index].trim();
        if (!line.startsWith("{")) continue;
        try {
            return JSON.parse(line);
        } catch {
            // 继续往前找。
        }
    }
    return null;
}

function fmtBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(2)} GiB`;
    if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MiB`;
    if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
    return `${n} B`;
}

/* ---------------------------------------------------------------- CLI */

function argValue(argv, name, fallback = "") {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 ? argv[index + 1] || fallback : fallback;
}

/**
 * 发版主流程。返回结构化结果（构建了什么、两份清单的终值、要人跑的命令），
 * 便于测试直接断言，也便于人读。
 */
export async function release({
    root,
    withMacApp = true,
    withPatch = true,
    dryRun = false,
    nodeCache = "",
    nodeVersion = "",
    logger = (message) => console.error(message),
} = {}) {
    const state = readReleaseState(root);
    const problems = checkVersionConsistency(state);
    if (problems.length) {
        throw new Error(["版本号不一致，先改齐再发版：", ...problems.map((line) => `  - ${line}`)].join("\n"));
    }
    const version = state.version;
    const repository = state.windowsManifest.repository || DEFAULT_REPOSITORY;
    const assetBase = releaseAssetBase({ repository, version });

    // 画布 dist 必须已经是这一版的构建：build-patch 会拒绝旧 dist，这里提前说清楚。
    const distIndex = path.join(state.root, "infinite-canvas", "web", "dist", "index.html");
    if (!fs.existsSync(distIndex)) {
        throw new Error("画布产物缺失：infinite-canvas/web/dist/index.html；请先在 infinite-canvas/web 里跑 npm run build");
    }

    const windowsPatch = path.join(state.root, "patches", `${version}.zip`);
    const macPatch = path.join(state.root, "patches", "mac", `${version}.zip`);
    const macOut = path.join(state.root, "dist", "mac");
    const buildPatch = path.join(state.root, "tools", "build-patch.mjs");
    const buildMac = path.join(state.root, "tools", "build-mac-app.mjs");

    // --dry-run：只算「会产出什么、要跑哪些命令」，一个字节都不写。
    // 发版前先看一眼命令对不对，比构建完 300MB 再发现路径写错要省事。
    if (dryRun) {
        logger("dry-run：只列出会产出的产物与待执行命令，不构建、不改清单");
        return {
            ok: true,
            dryRun: true,
            version,
            repository,
            assetBase,
            windowsManifest: state.windowsManifest,
            macManifest: state.macManifest,
            artifacts: {
                windowsPatch: withPatch ? { path: windowsPatch, size: 0 } : null,
                macPatch: withPatch ? { path: macPatch, size: 0 } : null,
                macApp: withMacApp ? { path: path.join(macOut, "Infinite Canvas Workbench.app"), size: 0 } : null,
                macDmg: withMacApp
                    ? { path: path.join(macOut, `Infinite Canvas Workbench-${version}-arm64.dmg`), size: 0 }
                    : null,
            },
            node: null,
            commands: releaseCommands({
                root: state.root,
                version,
                windowsPatch,
                macPatch,
                macResult: withMacApp ? { dmgPath: path.join(macOut, `Infinite Canvas Workbench-${version}-arm64.dmg`) } : null,
                withPatch,
                withMacApp,
            }),
            windowsPatchResult: null,
            macManifestResult: null,
        };
    }

    // Windows 补丁的清单写在 update.json：只改 version / publishedAt / patch，
    // 其余字段原样（跑完立刻复核，见下面的 frozenWindowsDiff）。
    const windowsBaseline = JSON.parse(JSON.stringify(state.windowsManifest));
    let windowsResult = null;
    if (withPatch) {
        const stdout = run("打 Windows 代码补丁", process.execPath, [buildPatch, "--root", state.root, "--out", windowsPatch, "--write-manifest", "--base", assetBase], {
            cwd: state.root,
        });
        windowsResult = lastJsonObject(stdout);
        logger(`Windows 补丁：${windowsPatch}（${fmtBytes(fs.statSync(windowsPatch).size)}）`);
    }

    // mac 补丁要在**打包之前**做：`.app` 的 payload 里带着一份 update-mac.json，
    // 打包时拷的是磁盘上那一份。先填清单再打包，包内那份才带着真实的 patch
    // sha256/体积；反过来（先打包再填清单）包里会留下一串 0 —— 那种值对客户端
    // 毫无用处，还会让人误以为「清单没填」。
    //
    // dmg 的 sha256 必然是占位：dmg 装着 .app，它自己的哈希没法写进自己的内容里。
    // 那条补丁路径本来也走不到：`update/apply` 一定先 `checkForUpdate({fetchRemote:true})`，
    // 用的是线上清单，不会读包内这份快照。
    let macManifestResult = null;
    if (withPatch) {
        const macArgs = [
            buildPatch,
            "--root", state.root,
            "--out", macPatch,
            "--write-mac-manifest",
            "--patch-base", assetBase,
            "--patch-name", `patch-mac-${version}.zip`,
        ];
        const stdout = run("打 mac 代码补丁并填 update-mac.json", process.execPath, macArgs, { cwd: state.root });
        macManifestResult = lastJsonObject(stdout);
        logger(`mac 补丁：${macPatch}（${fmtBytes(fs.statSync(macPatch).size)}）`);
    }

    let macResult = { appPath: "", appSizeBytes: 0, dmgPath: "", dmgSizeBytes: 0, node: null };
    if (withMacApp) {
        if (process.platform !== "darwin") {
            logger("跳过 mac 安装包：这个脚本只在 mac 上产出 .app / .dmg");
        } else {
            const cache = path.resolve(nodeCache || path.join(state.root, ".cache", "node"));
            const detected = nodeVersion || detectCachedNodeVersion(cache);
            if (!detected) {
                throw new Error(
                    [
                        `没有在 ${cache} 里找到已解压的 arm64 运行时。`,
                        "发布构建必须自带 node（退回宿主 node 的包换台机器就打不开，build-mac-app 会硬失败）。",
                        "怎么修：把官方 arm64 tarball 解压到那里，或显式给 --node-version vX.Y.Z --node-cache <dir>。",
                    ].join("\n"),
                );
            }
            const stdout = run(
                `打 mac 安装包（node ${detected}）`,
                process.execPath,
                [buildMac, "--root", state.root, "--out", macOut, "--node-cache", cache, "--node-version", detected],
                { cwd: state.root },
            );
            macResult = lastJsonObject(stdout) || macResult;
            if (macResult.distributable !== true) {
                throw new Error("mac 产物不可分发（bundled !== true）；发布包必须自带运行时");
            }
            logger(`mac 安装包：${macResult.appPath}（${fmtBytes(macResult.appSizeBytes)}）`);
            logger(`mac 磁盘镜像：${macResult.dmgPath}（${fmtBytes(macResult.dmgSizeBytes)}）`);
        }
    }

    // dmg 只能打包完才知道自己的哈希，所以清单里补这一条必须放在最后，
    // 而且只改 dmg 一块（patch 那块已经在打包前写好了）。
    if (macResult.dmgPath) {
        const macPath = path.join(state.root, "update-mac.json");
        const current = readJson(macPath);
        const dmgBytes = fs.readFileSync(macResult.dmgPath);
        current.dmg = {
            url: `${assetBase}/${encodeURIComponent(path.basename(macResult.dmgPath))}`,
            sha256: crypto.createHash("sha256").update(dmgBytes).digest("hex"),
            size: dmgBytes.length,
        };
        await fsp.writeFile(macPath, `${JSON.stringify(current, null, 2)}\n`, "utf8");
    }

    // 到这一步为止，清单里的 sha256 描述的是**磁盘上这一份**产物。发版脚本之后
    // 不许再有任何构建：四个产物里三个的哈希不可复现（补丁的 zip 扩展字段带
    // ctime、dmg 的压缩本身不确定），重跑一次就换一套哈希，而刚传上去的资产还是
    // 上一套 —— 客户端下到的是一个和清单对不上的包，报的是「SHA256 校验失败」。
    //
    // 所以重跑发版之后，必须把清单和产物一起重新提交、重新上传，不能只传产物。
    logger("产物与清单已对齐；此后再构建会换掉哈希 —— 重跑请连同清单一起重新提交与上传");

    // 复核：Windows 冻结字段没动、清单里的哈希与真实字节一致。
    const after = readJson(path.join(state.root, "update.json"));
    const frozen = frozenWindowsDiff({ baseline: windowsBaseline, current: after });
    if (frozen.length) throw new Error(["update.json 的冻结字段被改动了：", ...frozen.map((line) => `  - ${line}`)].join("\n"));

    const macManifest = readJson(path.join(state.root, "update-mac.json"));
    const digests = [];
    if (withPatch) {
        digests.push(...verifyArtifactDigest({ label: "Windows 补丁", file: windowsPatch, sha256: after.patch?.sha256, size: after.patch?.size }));
        digests.push(...verifyArtifactDigest({ label: "mac 补丁", file: macPatch, sha256: macManifest.patch?.sha256, size: macManifest.patch?.size }));
    }
    if (macResult.dmgPath) {
        digests.push(...verifyArtifactDigest({ label: "mac dmg", file: macResult.dmgPath, sha256: macManifest.dmg?.sha256, size: macManifest.dmg?.size }));
    }
    if (digests.length) throw new Error(["清单与产物对不上：", ...digests.map((line) => `  - ${line}`)].join("\n"));

    const commands = releaseCommands({ root: state.root, version, windowsPatch, macPatch, macResult, withPatch, withMacApp });

    return {
        ok: true,
        version,
        repository,
        assetBase,
        dryRun,
        windowsManifest: after,
        macManifest,
        artifacts: {
            windowsPatch: withPatch ? { path: windowsPatch, size: fs.statSync(windowsPatch).size } : null,
            macPatch: withPatch ? { path: macPatch, size: fs.statSync(macPatch).size } : null,
            macApp: macResult.appPath ? { path: macResult.appPath, size: macResult.appSizeBytes } : null,
            macDmg: macResult.dmgPath ? { path: macResult.dmgPath, size: macResult.dmgSizeBytes } : null,
        },
        node: macResult.node || null,
        commands,
        windowsPatchResult: windowsResult,
        macManifestResult,
    };
}

/**
 * 需要人手工执行的命令。顺序有讲究：
 *   1. 先 push 分支 —— 两份清单在 main 上，客户端从 raw.githubusercontent 读；
 *   2. 再建 release —— tag 指向刚 push 的那个 commit，资产才和清单对得上。
 * 反过来做会有一段时间「清单说 v0.26.0，release 上还没有资产」。
 */
export function releaseCommands({ root, version, windowsPatch, macPatch, macResult, withPatch = true, withMacApp = true }) {
    const rel = path.relative(root, windowsPatch) || windowsPatch;
    const macRel = path.relative(root, macPatch) || macPatch;
    const lines = [];
    lines.push("# 1. 提交（产物与清单都在这一个 commit 里）");
    lines.push("git add -A && git commit -m 'release: " + version + "'");
    lines.push("");
    lines.push("# 2. 推分支：两份清单要先生效，客户端才读得到新版本");
    lines.push("git push origin HEAD:main");
    lines.push("");
    const assets = [];
    if (withPatch) {
        // `file#name` 让资产名与本地路径解耦：两个补丁同名会在 Release 上撞。
        assets.push(`${rel}#${version}.zip`);
        assets.push(`${macRel}#patch-mac-${version}.zip`);
    }
    if (withMacApp && macResult?.dmgPath) {
        const dmgRel = path.relative(root, macResult.dmgPath) || macResult.dmgPath;
        assets.push(`"${dmgRel}"`);
    }
    lines.push(`# 3. 建 release 并上传资产（tag 由 gh 建，指向第 2 步推上去的 commit）`);
    if (assets.length) {
        lines.push(["gh release create", version, ...assets, `--title "${version}"`, `--notes-file docs/release/${version}.md`].join(" \\\n  "));
    } else {
        lines.push(`gh release create ${version} --title "${version}" --notes-file docs/release/${version}.md`);
    }
    lines.push("");
    lines.push("# 4. 核对：资产名与清单里的 URL 必须一一对上");
    lines.push(`gh release view ${version} --json assets --jq '.assets[].name'`);
    return lines.join("\n");
}

async function main() {
    const argv = process.argv.slice(2);
    const root = path.resolve(argValue(argv, "root", path.join(path.dirname(fileURLToPath(import.meta.url)), "..")));
    const result = await release({
        root,
        withMacApp: !argv.includes("--no-mac-app"),
        withPatch: !argv.includes("--no-patch"),
        dryRun: argv.includes("--dry-run"),
        nodeCache: argValue(argv, "node-cache", ""),
        nodeVersion: argValue(argv, "node-version", ""),
    });
    const summary = {
        ok: result.ok,
        version: result.version,
        assetBase: result.assetBase,
        artifacts: result.artifacts,
        node: result.node,
        commands: result.commands,
    };
    // 最后一段给人看：产物一览 + 待执行命令。
    console.log(JSON.stringify(summary, null, 2));
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
    main().catch((error) => {
        console.error(`发版失败：${error?.message || error}`);
        process.exit(1);
    });
}
