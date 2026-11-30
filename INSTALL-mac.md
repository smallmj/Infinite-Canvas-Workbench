# 安装与首次打开（macOS）

本页随包提供：`.app` 里是 `Contents/Resources/INSTALL-mac.md`，`.dmg` 里还有一份同名文件。

## 这个包是什么

`Infinite Canvas Workbench.app` 是「外壳」：启动器 + 本地网关 + 画布前端，自带 Node 运行时，
不需要你另外装 Node。它**不包含** ComfyUI —— 执行端（ComfyUI）需要你自己装好。

## 需要什么

- 一台 Apple Silicon（arm64）的 mac，macOS 11 或更新。
- **一台已经装好 ComfyUI 的机器**：
  - 同一台机器上装了官方 ComfyUI Desktop（默认位置 `~/ComfyUI-Installs/<实例名>`），或者
  - 另一台机器上跑着 ComfyUI，你打算用「远端」方式连过去（见下文「连到另一台机器」）。
- 画布用系统默认浏览器打开。第一次打开会同时起三个本地服务：画布 `:3000`、网关 `:8190`、启动器控制 `:8290`。

## 第一次打开：右键 → 打开

这个包**没有签名、也没有公证**（首版明确不做）。macOS 因此会拦下它：

> 「Infinite Canvas Workbench」无法打开，因为 Apple 无法检查它是否包含恶意软件。

正确的打开方式：

1. 把 `Infinite Canvas Workbench.app` 拖进「应用程序」文件夹（**不要**留在「下载」里，见下一节）。
2. 在 Finder 里**右键点它 → 打开**。
3. 弹窗里再点一次「打开」。

只需要做一次。之后直接双击即可。

如果右键打开也被拦：`系统设置 → 隐私与安全性`，在页面下方找到被拦下的那一行，点「仍要打开」。

**为什么不做签名**：签名与公证需要 Apple 开发者账号与一套发版流程，首版范围里明确排除。
代价就是上面这一次右键，换来的是这个包不含任何联网校验、离线可用。

## 为什么不要留在「下载」文件夹里

macOS 有个机制叫 App Translocation：从「下载」里直接双击一个未签名的 app，
系统会把它挂在一个**只读**的随机路径下运行。本产品的配置、日志与网关数据会因此写不进去。

启动脚本已经把可写状态挪到了 `~/Library/Application Support/Infinite Canvas Workbench/`，
所以你留在「下载」里也能跑；但拖进「应用程序」是最省事的做法，也避免每次打开都重新解挂。

## 端口是固定的：3000

画布**固定**跑在 `http://127.0.0.1:3000/`，**不会**因为端口被占就换到 3001。

原因：画布把工程数据存在浏览器的 IndexedDB 里，而 IndexedDB 是按 origin（协议 + 主机 + 端口）
隔离的。端口一变 origin 就变，等于换了一个空数据库 —— 你看到的是「我的工程不见了」。

所以如果 3000 被别的程序占着，产品会**明确报错并退出**，弹窗和日志里会写清：

- 是哪个端口被占（`3000`）；
- 占用者的 PID 与进程名；
- 怎么处理（`kill <PID>`，或者让那个程序换个端口）；
- 想换画布端口该怎么改（改 `~/Library/Application Support/Infinite Canvas Workbench/launcher/config.json`
  里的 `canvasPort`，或设环境变量 `CANVAS_PORT`）。**换了端口就是换了一份工程库**，请确认你接受这一点。

想让老行为（自动跳到下一个空闲端口）回来：同一个配置文件里设 `strictCanvasPort: false`，
或设环境变量 `CANVAS_PORT_STRICT=0`。默认是「严格」。

## 连到另一台机器上的 ComfyUI

打开画布后进「设置 → ComfyUI 连接」，把模式选成「远端」，填对方的地址（例如 `http://192.168.1.20:8188`）。
远端模式下，安装资源、重启执行端这类需要本机文件系统与进程所有权的操作会置灰并写明原因 —— 这是有意的。

## 更新：在应用里点一下

有新版本时画布会弹出更新提示，点「更新」即可。mac 走的是**原地更新**：

1. 只下载并校验一个代码补丁（几十 MB），不重下整个 300 MB 的包；
2. 工作台自动退出，随后把 `.app` 里的程序文件换成新版；
3. 换完自动重新打开，画布还是原来那个地址、原来那份工程。

**你的数据不会被碰**：工程在浏览器里，配置与网关数据在
`~/Library/Application Support/Infinite Canvas Workbench/`，两者都在 `.app` 之外；
补丁也写不进 `launcher/config.json`、`data/`、`models/`、`node/` 这些路径。

更新失败（下载不完整、哈希不对、磁盘满）会自动退回旧版，并且**仍然会重新打开**——
不会出现「更新挂了就打不开」的情况。真要手动重开，双击 `.app` 即可。

更新完想确认版本：Finder 里选中 `.app` 按 `⌘I`，「版本」那一栏就是当前版本。

## 数据放在哪

| 内容 | 位置 |
|---|---|
| 画布工程（IndexedDB） | 浏览器里，绑定 `http://127.0.0.1:3000` |
| 启动器配置与日志 | `~/Library/Application Support/Infinite Canvas Workbench/launcher/` |
| 网关连接配置与会话 | `~/Library/Application Support/Infinite Canvas Workbench/gateway/` |

**不要**直接双击 `.app` 里的东西去「清理」数据；要重置就把上面两个目录里的文件删掉。
删掉画布工程则是在浏览器里清站点数据 —— 那会真的丢工程。

## 卸载

把 `.app` 拖到废纸篓，再删掉 `~/Library/Application Support/Infinite Canvas Workbench/`。
ComfyUI 与它的模型目录不受影响。

## 出问题时

- 启动器日志：`~/Library/Application Support/Infinite Canvas Workbench/launcher/launcher.log`
- 启动脚本自己的输出：`~/Library/Application Support/Infinite Canvas Workbench/launcher.out`
- 双击没反应：多半是启动失败但没弹窗，先看上面两个日志。

## 排查：启动失败时看到的那段提示

弹窗与终端里会直接给出这一次失败的原因（端口被占、日志位置等）。如果还看不出，
按提示里的「完整日志」路径打开 `launcher.log`。

同一份日志是**追加**写的，里面会有历史的失败记录；弹窗只摘「这一次运行」新增
的那一段，所以不要把历史条目当成刚刚发生的原因。
