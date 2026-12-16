# 更新日志（Changelog）

本文件记录 `peripheral-battery` 插件的每次版本更新与修复细节。

---

## [v1.1.2] - 2026-12-16

### 修复与视觉优化（Fixed / Improved）
- **彻底修复流光充电动画不显示的问题**：
  - 修复 Shadow DOM 样式缓存键（`host.__pbTheme`）未带版本号导致旧 `<style id="pbStyle">` 长期不更新的问题（新增 `:v112` 样式版本标记）；
  - 修复 `.pb-fill` 内联 `background:` 简写属性覆盖 `background-size: 200% 100%` 导致渐变静止的问题，改为 `background-image` 并为 `.pb-charging .pb-fill::after` 与控制面板 `.bar-fill.charging::after` 增加高对比度**白色流光扫过动画**（GPU 加速 `translateX`），充电状态一眼可见。
- **新增卡片悬停即时浮层提示（修复悬停不显示「充电中」）**：
  - 将原仅挂在设备名上的 `title` 扩展到整行 `.pb-item`，并新增 Shadow DOM 内置磨砂浮层 `.pb-tip`（无需等待系统原生 tooltip 延迟），鼠标移到任意设备行、电量百分比或进度条上即可即时弹出 **`⚡ 充电中 · 传输方式 · 读取时间`** 详情，同时避免重复拼接「充电中」文案。

---

## [v1.1.1] - 2026-12-16

### 新增功能（Added）
- **蓝牙硬件充电标志读取（Windows PnP `IsCharging`）**：
  - `readWindowsBluetoothBatteryFallback()` 新增解析 `{104ea319-6ee2-4701-bd47-8ddbf425bbe5}[3]` 充电状态属性，支持直接上报充电标志的蓝牙设备实时显示充电状态。
- **电量上升趋势自动充电检测（兼容无 `IsCharging` 的 BLE 设备）**：
  - 针对标准 BLE Battery Service（`0x180F`）仅上报电量百分比、不提供充电标志的键盘/鼠标（如 AOC GK300 等），新增跨重启持久化的电量趋势检测（`.pb-battery-trend.json`）；
  - 当设备在线且电量上升时自动识别为「充电中」（悬停提示「充电中（电量上升检测）」），并在步进上报窗口（25 分钟）内保持充电态，一旦掉电或充满稳定后自动清除。
- **左侧栏卡片与控制面板充电视觉动效**：
  - 充电中设备统一显示 **`⚡ XX%`**（高亮青蓝色）并在进度条上呈现**流光充电动画**，一眼可辨当前正在充电的外设。

### 修复（Fixed）
- 修复注册表中设备 `kind` 为通用 `bluetooth` / `device` 时覆盖硬件自动推断图标（如 `Input.Keyboard` → ⌨️）的问题。

---

## [v1.1.0] - 2026-12-16

### 新增功能（Added）
- **可视化控制面板（Sidecar：`sidecars/battery_panel/`）**：
  - 新增零外部依赖的 Antigravity 右侧辅助栏 Web 控制面板（`sidecar.json`、`main.mjs`、`index.html`）；
  - 支持对 `devices.json` 进行可视化管理：显示/隐藏勾选、自定义设备名称、切换图标类型（🖱️ 鼠标 / ⌨️ 键盘 / 🎧 耳机 / 🎮 手柄 / 🎧 蓝牙 / 🔋 设备）、上下排序、删除多余设备；
  - 支持 **手动新增设备**（`+ 新增设备` 表单）、**未管理在线设备一键加入**（`+ 加入管理`），以及 **历史删除/备份设备一键恢复**（自动记录到 `deleted-devices.json`）；
  - 支持实时调节左侧栏卡片参数（自动刷新间隔、最多显示行数、蓝牙扫描缓存时长、隐藏但在线设备强制显示），保存后自动调用 `POST /reload` 毫秒级热同步到左侧栏；
  - 内置 **「⟳ 强制扫描」** 按钮，跳过所有缓存立即触发硬件与蓝牙重扫。
- **Windows 原生 `pnputil.exe` 蓝牙电量快速通道**：
  - 新增 `readWindowsBluetoothBatteryFallback()`，通过 `C:\Windows\System32\pnputil.exe /enum-devices /class Bluetooth /connected /properties` 在约 0.4–0.5 秒内读取 Windows 已知的 BLE 与经典蓝牙（HFP）电量；
  - 采用语言无关的 `DEVPKEY_Device_InstanceId`、`{104ea319-6ee2-4701-bd47-8ddbf425bbe5}[2]`、`{83da6326-97a6-4088-9453-a1923f573b29}[15]` 与 `DEVPKEY_Bluetooth_LastConnectedTime` 属性解析，兼容中英文系统，并内置 `UTF-8 / GB18030` 自动解码；
  - 支持解析 `DEVPKEY_DeviceContainer_Category`（如 `Input.Keyboard` / `Input.Mouse`）自动推断蓝牙设备图标类型。
- **配置热重载与诊断接口**：
  - 新增 `POST /reload` 接口与 `devices.json` / `pb-state.json` 文件修改时间（mtime）监听，修改配置后无需重扫硬件即可毫秒级刷新左侧栏卡片；
  - `GET /health` 新增 `bleReadings`、`bleError`、`winFallbackCount`、`winFallbackError` 诊断字段，便于快速排查蓝牙扫描状态。

### 稳定性与架构优化（Improved / Fixed）
- **彻底修复左侧栏卡片反复闪烁（多实例乒乓重绘）**：
  - 新增跨进程 CDP 主控租约（`.pb-cdp-leader.lock`），同一时刻仅允许 1 个 `server.mjs` 执行定时保活注入；
  - 新增 `syncSnapshotFromShared()` 跨进程快照同步与页面侧单调时间戳保护（`host.__pbGeneratedAt`），禁止旧快照覆盖新渲染；
  - 卡片渲染改为持久化 `<style id="pbStyle">` + 局部更新 `<div id="pbRoot">`，避免每次刷新整块重建 Shadow DOM 造成闪烁。
- **隔离独立 `bleDaemon` 子进程，修复 BLE 超时连带卡死主 daemon 的 Bug**：
  - 原先 `peripheral-battery-daemon.exe` 为单线程串行 RPC，当 Windows BLE GATT 扫描在离线配对设备上卡住超时后，会堵死后续 `ping` 与 2.4G 适配器查询，导致卡片掉成 `0/N 在线 · 降级：devices.json`；
  - 现将蓝牙 RPC 拆分至独立 `bleDaemon` 子进程（4.5 秒超时后自动 `reset()` 清理），并与 `pnputil.exe` 并行执行；主 `daemon` 专职 `ping` / `xinput` / 2.4G 适配器读取，互不阻塞，单次强制扫描耗时由 25 秒+ 缩短至 ~5 秒；
  - 蓝牙扫描流程与主 `daemon` 解耦，即使 `daemon` 降级仍可通过 `pnputil` 正常显示蓝牙设备电量。
- **跨通道蓝牙 MAC 地址精准匹配与去重**：
  - 新增 `extractBtMac()`，自动对齐同一设备在 `BLE · GATT` 与 `Windows PnP` 下的不同 Key 格式，避免同一把蓝牙键盘/耳机在卡片和控制面板里重复出现两条；
  - 修复注册表设备的自定义图标类型（如 `keyboard`）被实时读数默认 `kind` 覆盖的问题（改为 `entry.kind || reading.kind`）。
- **强制刷新彻底跳过缓存**：
  - 为 `POST /refresh`、卡片手动刷新（CDP binding / pending 兜底）以及 MCP `battery_refresh` 工具统一传入 `bypassCache: true`，确保刚切换蓝牙通道的设备强扫后立刻生效。
- **修复 `--once` 单次验证模式未提前返回的问题**：
  - 在 `ONCE_MODE` 收尾补全 `return;` 与 `bleDaemon.dispose()`，避免退出前短暂落入常驻启动逻辑。

---

## [v1.0.0] - 2026-12-15

### 初始发布（Initial Release）
- 发布独立 Antigravity 外设电量卡片插件，零外部 npm 依赖；
- 复用本机 `dsh-peripheral-battery` 的 Rust daemon 与出厂/用户 JS 适配器，支持读取 2.4G / 有线 HID 与蓝牙外设电量；
- 合并 `%LOCALAPPDATA%\dsh-peripheral-battery\devices.json` 自定义设备名称与排序；
- 通过原生 CDP 将磨砂液态玻璃风格卡片注入 Antigravity 左侧栏「上下文/配额」卡片正上方，支持手动刷新三层链路（CDP binding → 本机 HTTP → pending 兜底）；
- 提供 `battery_snapshot` 与 `battery_refresh` 两个 MCP 工具。
