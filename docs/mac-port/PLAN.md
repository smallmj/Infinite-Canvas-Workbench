# mac 移植施工计划（mac-port）

> 分支 `mac-port`。Windows 的运行时行为是唯一回归基线，本分支不改动它。
> 决策来源：2026-11-24 的 Q1–Q28 决议。领域词汇见 [GLOSSARY.md](../../GLOSSARY.md)。

## 1. 目标

1. 外壳三件套（launcher / comfyui-gateway / 画布前端）在 macOS 上可运行、可打包（`.app` + `.dmg`）、可更新。
2. 执行端支持三种连接模式：`remote` / `adopt` / `spawn`（[ADR 0001](../adr/0001-shell-executor-decoupling.md)）。
3. 工作流可用性分两层：资源缺口（缺节点/权重，装得上就修得好）与平台缺口（CUDA-only 算子、量化格式、内存不足，装了也跑不了）（[ADR 0002](../adr/0002-platform-availability-by-declaration.md)）。
4. 资源中心在画布上完成「下载 → 校验 → 落盘 → 生效 → 重启」，默认只走国内源。
5. 完成后发 `v0.26.0` 双端 release。

## 2. 事实基础（调研结论）

| 事实 | 证据 | 对方案的影响 |
|---|---|---|
| launcher 2134 行、零第三方依赖，承担发现/拉起/杀进程/托管画布 | `launcher/start.mjs` | 平台差异可收口成少数几个函数 |
| 进程管理四处硬点：`netstat -ano` 找 PID、`taskkill /T /F` 杀树、`cmd /c start` 开浏览器、`cmd /c` 跑启动脚本 | `start.mjs`（`listenerPids`、`killOurChild`、`openBrowser`、`launchScript`） | 需要 mac 版 `listenerPids`（`lsof`）与按进程组杀灭 |
| ComfyUI 发现只认 `python.exe` 候选与 `.bat/.cmd`/`.exe` | `start.mjs`（`comfyInstallInfo`） | mac 的 venv 是 `bin/python3`、启动是 `main.py`，需新增 mac 分支 |
| 系统面板与重启判据依赖 `nvidia-smi` | `start.mjs`、`gateway/src/system-stats.js`、`gateway/src/resources.js` | mac 改用 `sysctl hw.memsize` / `system_profiler`，显存判据删除或改口径 |
| 本机执行端是官方 ComfyUI Desktop 实例（`inst-…`），自带 `standalone-env`（Python 3.13 / torch 2.12 MPS），模型在 `~/ComfyUI-Shared/models` | Desktop `settings.json`、安装目录、Desktop 日志里的启动 argv | `adopt` 需读 Desktop 配置；`spawn` 可复刻其 argv 起 headless |
| Desktop 的模型映射文件 `instance-model-paths/*.yaml` 由它自己生成，标注 do not edit | 该 yaml 首行注释 | 模型根解析必须支持它，且**不得改写**；网关现有的 `extra_model_paths.yaml` 托管块在 Desktop 模式下无效 |
| `/system_stats` 返回 `system.os`、`devices[].type`、`devices[].vram_total`、`system.argv` | ComfyUI `server.py` | 平台判定与实例身份校验都可自动完成，无需人工标注 |
| 网关的模型目录来源 `/internal/folder_paths` 在本机 0.46.2 构建里不存在 | 该安装目录源码中仅有 `/internal/files/output` | 模型根必须由连接模式推导，不能依赖该接口 |
| 本机 ComfyUI 自带 ComfyUI-Manager 4.2.2（`--enable-manager`），有 `install_model` / `customnode/install/git_url` / `queue` / `reboot` 等 v2 接口，写操作过安全校验，`reboot` 是写 `.reboot` 标记等启动方处理 | 站点包与 `manager_security.py` | Manager 只用于触发重启；安装走自研流水线（与 Windows 同构） |
| 资源安装流水线：多源顺序重试、换源删 `.part`、Range 续传、sha 逐条可选、目标路径由模型根解析、job 只在内存 | `gateway/src/resources.js` | mac 移植保留语义，补「任务落盘 + 平台过滤 + import 复验」 |
| 节点安装不 git clone、不 pip，只有 `bundleDir` / 随包 zip / 自托管 http zip 三来源 | `resources.js`（`installNode`） | mac 走同一条，补装后 import 复验 |
| 资源条目 46/107 无 sha256，仅验大小 | `resources/index.json` | 续传与校验策略按「有 sha 才验 sha」 |
| 资源推荐档依赖 `nvidia-smi` 显存，无 GPU 时「全不推荐」 | `resources.js`（tierRank）、`resource-center-panel.tsx` | mac 用统一内存折算（默认 0.6），仍只影响推荐勾选 |
| 画布「替换模型」走网关原生文件框，Windows 分支无平台判断 | `web/src/services/api/resources.ts`、`gateway/src/setup.js` | mac 必须换 `osascript`，否则该功能硬阻断 |
| 画布设置里的「ComfyUI 目录 / 资源扫描」页在发布物里没有入口（组件无 import） | `web/src/components/layout/config-directories.tsx`、`dist` | 连接设置页是新建，不是复用；死代码接上或删除 |
| 画布端口回退 3000→3001–3010，而工程数据在绑定 origin 的 IndexedDB | `docs/ARCHITECTURE.md`、`web/src/services/*-storage.ts` | `.app` 固定端口，不做静默回退 |
| 前端测试依赖 bun（10 个用例全 `bun:test`） | `web/package.json`、`web/tests` | CI 需装 bun，双平台运行 |
| 更新清单 `update.json` 是单平台 schema，产物托管魔搭，但主源在 GitHub raw | `update.json`、`gateway/src/update.js` | 保留 schema 不动，新增 mac 清单，并把主源改回魔搭 |

## 3. 架构决定

- [ADR 0001：外壳与执行端解耦，三连接模式与能力分级](../adr/0001-shell-executor-decoupling.md)
- [ADR 0002：平台可用性用「声明 + 对账」](../adr/0002-platform-availability-by-declaration.md)

## 4. 阶段

| 阶段 | 内容 | 验收门 | 人日 |
|---|---|---|---|
| **P0 原型** | 资源链最小闭环：清单 → 下载（魔搭）→ 校验 → 落 Desktop 模型目录 → 随包节点解压 → 装后重扫 → 重启生效 | 四件事全绿：ComfyUI 真识别新模型 / 节点真被 import / reboot 或转托管生效 / 状态从「待重启」变「可用」 | 1–2 |
| **P1 平台层** | launcher 的 `platform/`：端口反查、按进程组杀灭、mac 启动计划、开浏览器、mac 硬件探测 | mac 上 adopt / spawn / 重启可用；Windows 单测仍绿 | 1.5–2.5 |
| **P2 连接与设置** | 三连接模式、网关持有连接配置、能力矩阵、重启降级链、设置页 | 三模式互切；远端模式下资源层与控制层整块不可点且写明原因 | 3–4 |
| **P3 可用性两层** | registry 声明字段、`/system_stats` 对账、第四态与文案 | 同一工作流分别报资源缺口与平台缺口，且文案不同 | 2–3 |
| **P4 资源链移植** | 模型根解析（含 Desktop yaml）、国内源策略、wheel 平台过滤、节点 import 复验、job 落盘、护栏 | 端到端装一个真实小工作流并能出图；磁盘不足被拦；断点续跑 | 4–6 |
| **P5 打包与更新** | `.app` 壳 + 自带 arm64 Node、`update-mac.json`、helper 重启、CI 双平台 | dmg 双击能起；更新器换一个文件成功；CI 两个平台都绿 | 3–4 |
| **P6 发版** | `v0.26.0`：Windows patch、mac dmg、两份清单、CHANGELOG 汇总未发布 commit | 老 Windows 客户端能消费新清单；附件齐全 | 1–2 |

合计 15.5–23.5 个工作日。不确定性排序：**P4 > P0 > P5 > P2**。

## 5. 改动清单（文件级）

1. 新增 `launcher/platform/`：`listenerPids`、`terminateTree`、`openBrowser`、`resolveLaunchPlan`、`hardware`，win32/posix 双实现；`start.mjs` 只留调用点。
2. `start.mjs`：`comfyInstallInfo` 增加 mac 布局（`bin/python3`、Desktop 安装、`main.py`）；`resolveLaunchPlan` 支持 `main.py` + venv。
3. 新增 `start.command` 与 `.app` 壳（shell 启动脚本，无 Xcode 依赖），自带 arm64 Node。
4. 网关 `folder-picker` 与 `pick-replacement` 合并为「原生选择器」平台模块，mac 走 `osascript`。
5. 网关 `system-stats` / `resources`：mac 硬件探测；删除显存释放判据。
6. 网关 `model-paths`：解析 Desktop 的 `instance-model-paths/*.yaml`（只读）。
7. 网关 `config` + `server`：连接配置（mode / url / token / allowOverseas / mpsMemoryRatio）与 `/api/comfy-connection`，能力矩阵，远端禁用资源层与控制层。
8. 网关 `comfy-client`：`/system_stats` 平台判定与实例身份校验；`/internal/folder_paths` 缺失时的降级。
9. `workflows/registry.json`：`requiresBackend`、`minVramGb`、`variants` 增量字段。
10. 网关 `resources`：`sourcesOverseas`、wheel 平台过滤、节点 import 复验、job 落盘与恢复。
11. 画布：新建连接设置页；可用性徽章区分两因；`config-directories` 死代码处置。
12. 新增 `update-mac.json`、`tools/build-mac-dmg.mjs`、`.github/workflows/ci.yml`、mac 安装与风险说明。

## 6. 资源链移植规格

**6.1 模型根解析顺序**（从具体到抽象，后者不覆盖前者的显式配置）

1. 用户在设置里显式指定的模型根（最高优先）。
2. `adopt` / `spawn` 的 Desktop 实例：Desktop `settings.json` 的 `modelsDirs`；失败则解析只读的 `instance-model-paths/*.yaml` 的 `base_path`。
3. 其他本机实例：`<comfyDir>/models`。
4. `remote`：不可解析 → 资源层不可用。

**6.2 源策略**：`sources` 保持数组顺序重试；国外 URL 移入 `sourcesOverseas`，默认不参与；设置开关控制是否并入候选。更新清单主源改为魔搭，GitHub 仅在开关打开时兜底。

**6.3 运行库安装**：保留 `python -m pip install --no-deps` 语义（可换 `uv pip install --python <env>`），保留备份/回滚/装后 deep import 复验；`wheelMatrix` 按 python / torch / cuda 先到先匹配的逻辑保留，但 `win_amd64` / CUDA 专属轮在 mac 上直接判**平台缺口**，不进入安装清单；`py3-none-any` 可用。

**6.4 节点安装**：三来源 + 强制 sha（自托管 zip）+ 解压后找 `__init__.py`；mac 追加**装后 import 复验**，失败则回滚并报平台缺口，避免「装上了却加载不了」。

**6.5 任务与断点**：job 落 `data/resource-jobs.json`；网关启动恢复未完成任务并从 `.part` 续下；保留 `activeJob` 单飞与磁盘 1.05× 预检；写入前做可写性预检（mac 的 TCC / 只读挂载在 rename 阶段才报错）。

**6.6 重启链**：`spawn` 模式自杀自启 → `adopt` 先试 Manager `reboot` → 不成则提示并提供「转由工作台托管并重启」按钮（**不自动关掉用户的 Desktop 窗口**）→ `remote` 不提供重启。

## 7. 平台层规格

- 端口反查：`lsof -nP -iTCP:<port> -sTCP:LISTEN -t`，配合 ComfyUI 身份复核（沿用现有的「探测 → 复核 PID 未变 → 才允许杀」护栏）。
- 杀灭：detached 子进程按进程组 `kill -TERM -<pgid>`，避免孙进程（ComfyUI 的 python）变孤儿。
- 开浏览器：`open <url>`。
- 硬件：`sysctl -n hw.memsize`；可用档位 = 内存 × `mpsMemoryRatio`（默认 0.6），仅参与推荐勾选。

## 8. 连接与设置

- 配置归网关（`data/`），画布设置页与 `/admin` 共用；launcher 只提供首次探测默认值。
- 能力矩阵三层：连接层（`remote` 可用）、资源层（需本机文件系统）、控制层（需本机进程所有权）。
- 设置页字段：模式、地址、令牌（可选）、Desktop 实例路径、端口、允许国外源、内存折算比例。

## 9. 打包与发版

- `.app`：`Contents/MacOS/` 内 shell 启动脚本 → 自带 arm64 Node → 起 launcher → `open` 默认浏览器；固定 3000 端口，被占则明确报错。
- 端口严格性按平台给默认值（`strictCanvasPort`）：**Windows 保持 `false`**（即既有的 3000→3010 顺延，唯一回归基线不能动），mac 的 `.app` 显式 `true`。画布工程在绑定 origin 的 IndexedDB 里，换端口等于换库。实现见 `launcher/start.mjs` 的 `resolveStrictCanvasPort` 与 `launcher/platform/common.mjs` 的 `canvasPortConflictMessage`。
- 打包脚本 `tools/build-mac-app.mjs`：`.app` 用系统 plutil/hdiutil/ditto，自带运行时取 `--node` / `ICW_NODE_BIN` / `--node-cache` 里已解压的官方 tarball（`--fetch-node` 才联网并校验 SHASUMS256）；**一个都没有时直接失败**，不再静默退回宿主 node —— 那种包换台机器就打不开，只有结构验证时用 `--allow-host-node` 显式放行（产物带 `distributable: false`）。打包时预解压 `gateway-deps.zip`，首次启动不往包里写字节。
- 更新（#10 已落地）：三段式，因为正在运行的代码就在被替换的目录里。
  1. 网关只做安全的部分：`downloadPatch` → sha256 → `extractPatch` 到 `~/Library/Caches/<App>/update`，然后 detached 拉起 helper 并返回；此刻 `.app` 一个字节没变。
  2. helper 等旧进程松开 `.app`（启动器收到 `POST /quit-for-update` 后整体退出）再用 `patch-archive` 的 `applyPatchFiles` 覆盖 payload（逐文件备份 → 覆盖 → 失败全量回滚），并把 `Info.plist` 的版本号改成新的。
  3. 成功或回滚都用 `open -a` 重新拉起。
  回滚语义只有一份实现（`patch-archive.js`），Windows 的 archive/git 更新与 mac 的原地更新共用它。`appRoot` 在 `.app` 里恰好是 `Contents/Resources/app`（payload 根），所以 `.app` 是它往上三层 —— 这条有专门用例（`macLayout`）。不签名不公证，首次右键打开，写进说明。
- 清单（#10 已落地）：`update.json` schema 一个字段不动（Windows 唯一基线）；新增 `update-mac.json`（同版本号，`patch` + `dmg`，指向 `patches/mac/`）。清单选择收在 `config.js`：`.app` 里读 `update-mac.json`，源码树与 Windows 读 `update.json`，`UPDATE_MANIFEST_PATH` 仍可显式覆盖。发版用 `tools/build-patch.mjs --write-mac-manifest --dmg <file>` 填 sha256/体积，并自检 `update.json` 未被改动。
- CI：`windows-latest` + `macos-latest`，跑 launcher 与网关的 `node --test`，并安装 bun 跑画布用例。
- 发版 `v0.26.0`：一个 tag + Windows patch zip + mac dmg + 两份清单；CHANGELOG 覆盖 v0.25.3 之后的未发布 commit。

## 10. 风险与未验证项

| 假设 | 验证方式 | 失败时的退路 |
|---|---|---|
| Manager `reboot` 能重启 Desktop 管理的进程 | P0 真发一次请求 | 退化为「提示 + 转托管重启」 |
| Desktop 的 `instance-model-paths` 能解析出模型根 | P0 读一次真实 yaml | 退化为读 `settings.json` 的 `modelsDirs` |
| 节点装后 import 复验可判定平台缺口 | P0 装一个随包节点 | 退化为「只报装上了，失败留给 ComfyUI 日志」并明说 |
| mac 写入 `~/ComfyUI-Shared/models` 不被 TCC 拦 | P0 写一个 70MB 文件 | 退化为引导用户授权目录 |
| 大文件（118GiB 级）下载在断网后可续 | P4 | 退化为「必须整包重下」并在 UI 明示 |
| 原生文件框（`osascript choose file`）在无窗口会话可用 | P4 | 退化为手填路径 |

## 11. 不做（v1.1+）

画布修复助手、与 origin 无关的工程持久化、前端测试迁 `node:test`、签名与公证、Windows 完整包重建、远程安装代理。
