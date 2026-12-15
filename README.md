# 外设电量卡片 (`peripheral-battery`)

> **一句话看懂它是干啥用的**：这是一个专门给 **Google Antigravity** 做的轻量级独立插件，用来在 Antigravity 左侧边栏的「上下文 / 配额」卡片正上方，实时显示你电脑上连接的**无线鼠标、无线键盘、蓝牙耳机**等外设的剩余电量（例如罗技 G502、迈从 K99 V2 等）。

---

## 1. 它怎么工作的？（小白大白话版）

整个插件其实就靠一个核心脚本 [server.mjs](./server.mjs) 干了 3 件事，**零外部 npm 依赖**，也不修改 Antigravity 或 `agy-beautify` 的任何文件：

1. **读硬件电量**：
   - 复用本机已安装的 `dsh-peripheral-battery` 的底层守护程序（`peripheral-battery-daemon.exe`）以及它的设备适配器脚本；
   - 自动读取蓝牙（BLE / Windows 已知设备）和 2.4G 无线接收器（HID 协议）上报的实时电量百分比和充电状态。
2. **合并自定义设备设置**：
   - 自动读取 `%LOCALAPPDATA%\dsh-peripheral-battery\devices.json` 里的自定义设备名称、排序和显示设置；
   - 如果某个无线设备休眠或拔掉了，会贴心地显示「上次 xx%」而不是误报成 `0%`。
3. **把小卡片贴到 Antigravity 左侧栏**：
   - 通过浏览器调试协议（CDP）把一块**磨砂液态玻璃风格的「外设电量」卡片**注入到 Antigravity 左侧栏，与下方的监控卡片宽度对齐、风格统一；
   - 卡片自带**手动刷新按钮**，平时每隔 2 分钟自动刷新一次。

---

## 2. 目录结构说明（每个文件是干嘛的）

| 文件名 | 作用说明 |
| :--- | :--- |
| `plugin.json` | 插件的“身份证”，告诉 Antigravity 这个插件叫什么名字、版本号和功能简介 |
| `mcp_config.json` | 启动配置，告诉 Antigravity 启动时用 `node server.mjs` 运行本插件 |
| `server.mjs` | **核心主程序**（全部逻辑都在这里，内部按功能分成了路径探测、硬件通信、沙箱适配器、快照轮询、CDP 卡片注入、MCP 工具接口等清晰模块，并附有完整中文注释） |
| `pb-state.json` *(运行自动生成，已忽略)* | 本机运行状态记忆（刷新间隔、本地 HTTP 端口等），不会上传到 GitHub |

---

## 3. 安装与使用

### 环境要求
- Windows 10 / 11 + Google Antigravity
- Node.js 20+
- 本机已安装 `dsh-peripheral-battery`（插件会自动在 `~/.dsh/profiles/*/node_modules/dsh-peripheral-battery` 中寻找底层守护程序，也可通过环境变量 `PB_PACKAGE_DIR` 手动指定路径）

### 安装方法
将本仓库克隆到 Antigravity 的插件目录即可：

```bash
git clone https://github.com/tumimingxuan/peripheral-battery.git ~/.gemini/config/plugins/peripheral-battery
```

重启 Antigravity 后插件会自动生效，左侧栏即可看到外设电量卡片。

---

## 4. 内置 MCP 工具

除了左侧栏卡片自动展示，插件还向 Antigravity 暴露了两个 MCP 工具，你可以直接用自然语言让 AI 帮你查电量：
- `battery_snapshot`：立刻查看当前所有在线外设的电量快照
- `battery_refresh`：强制重新扫描蓝牙与 2.4G 外设并刷新卡片

---

## 5. 隐私与安全说明
- 本插件仅在本机运行，不向任何外部服务器上传设备信息；
- `.gitignore` 已默认排除本地状态文件 `pb-state.json` 和备份文件 `*.bak`。
