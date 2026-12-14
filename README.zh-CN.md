# SerialKit (`serialkit`)

跨端串口工作台与 AI MCP 服务——支持 DSH 插件、独立 Web 控制台与任意 MCP 客户端，Agent 操作串口的同时实时查看帧带、波形与协议解码。

[English](README.md)

## 它是什么

- **MCP 服务**：三个分组工具，任何 MCP 客户端（Claude Code、Cline、Cursor 等）都能接
- **DSH 插件**：在 DeepSeek Harness 里有串口面板、悬浮球和底栏状态条
- **HTTP Hub**：同一串口会话走 HTTP/SSE，面板和 Agent 共用一条连接

运行时是原生 Rust 守护进程 `uartd`，无任何 Node 第三方运行依赖。

## 快速上手（小白零环境友好）

### 方式 1：零环境开箱即用（无需安装 Node.js / Rust / Python）

直接前往 [GitHub Releases](https://github.com/SamyiHu/serialkit/releases/latest) 下载对应系统的单文件压缩包：

- **Windows**：解压 `uartd-win32-x64.zip`，**直接双击 `uartd.exe`** 即可自动启动并在浏览器打开串口控制台。
- **macOS / Linux**：解压后在终端运行 `./uartd`（或 `./uartd hub --open`）。
- **免 Node 接入 MCP**：在 AI 客户端配置里直接填 `"command": "/path/to/uartd", "args": ["stdio"]`。

### 方式 2：已有 Node.js（`>= 18`，免编译）

免全局安装，一条命令直接打开网页控制台：

```bash
npx -y serialkit hub --open
```

或全局安装：

```bash
npm install -g serialkit
serialkit doctor            # 一键体检：检查二进制、串口列表与系统权限
serialkit hub --open        # 启动并自动打开浏览器串口控制台
serialkit config            # 一键生成 Claude / Cursor / VS Code 可粘贴的 MCP 配置
```

DSH（DeepSeek Harness）内安装：

```bash
dsh plugin --profile desktop add serialkit
```

守护进程按平台拆成预编译小包（`optionalDependencies`），**安装时不编译**（Windows ARM64 会自动回退到 x64 转译运行）。

| 平台 | 包 |
|---|---|
| Windows x64 / arm64 | `serialkit-uartd-win32-x64` |
| Linux x64 / arm64（静态） | `serialkit-uartd-linux-*` |
| macOS Intel / Apple Silicon | `serialkit-uartd-darwin-*` |

从源码安装：`npm run build && npm run build:rust`。

### 常见环境兜底排查

- **Windows**：请使用支持数据传输的 USB 线（非纯充电线）；若设备管理器出现黄色感叹号，请安装对应 USB 转串口驱动（CH340 / CP2102 / FTDI）；若提示 `Access is denied`，说明该 COM 口被其它串口助手占用，先关闭再连。
- **Linux**：普通用户需加入串口组：`sudo usermod -aG dialout $USER`，然后**重新登录**生效。
- **一键自检**：运行 `serialkit doctor`（或独立版 `./uartd doctor`）可立即查看检测到的串口和权限状态。

## 在任意 MCP 客户端里用（全 Harness 通用 + 实时同屏 Web 工作台）

运行 `serialkit config`（或 `serialkit config claude` / `cursor` / `vscode` / `windsurf`）直接复制配置，或手动写入：

```json
{
  "mcpServers": {
    "serial": {
      "command": "npx",
      "args": ["-y", "serialkit"],
      "env": {
        "UART_ORCHESTRATOR_PROFILES": "/可选/你的私有串口配置目录"
      }
    }
  }
}
```

- **自动共享实时 Web 控制台**：Claude Code、Cursor、Codex、Antigravity、Windsurf、Cline 等任意客户端拉起 `serialkit` MCP 时，`uartd stdio` 会自动在 `http://127.0.0.1:8787` 启动同一个串口会话的 Web 控制台（`uart_view` / `uart_serial status` 也会直接返回 `webConsole` 地址）。随时打开浏览器或运行 `serialkit open`，即可与 AI 同屏实时看帧带、波形图和冒烟进度，也能随时手动收发或复位；如只需纯无头模式，传 `--no-hub` 或设 `UART_NO_HUB=1`。
- 若已全局安装 `npm i -g serialkit`，可改用 `"command": "serialkit", "args": []`，启动更快。

只要浏览器控制台、不用 MCP 客户端：

```bash
serialkit open                # 已有运行中的 MCP/Hub 则直接打开，否则自动启动 http://127.0.0.1:8787
```

## 工具

三个工具，每个用 `action` 选操作：

| 工具 | action 数 | 覆盖 |
|---|---|---|
| `uart_serial` | 18 | 端口、打开/关闭、收发、**采集 capture**、**时序 timeline**、等待、取值、日志、信号、编码、协议 |
| `uart_orchestrator` | 7 | profile 测试：list、connect、run、`sequence`、smoke、status |
| `uart_view` | 6 | 面板状态、帧、历史、端口、HTML 报告 |

### 采集：一次调用拿到带时序的结果

停止条件满足就返回，不用轮询：

```json
{
  "action": "capture",
  "send": { "data": "READ?\r\n" },
  "filter": { "direction": "rx" },
  "stop": { "untilHex": "0D0A", "timeoutMs": 2000 },
  "startHex": "AA"
}
```

停止条件：`bytes`、`frames`、`untilHex`、`untilText`、`silenceMs`、`timeoutMs`。
每帧都带相对发送时刻的 `tMs`。

### 时序：由 Agent 声明计划

Agent 一次工具往返是秒级，串口时序是毫秒级。时序计划交给守护进程按自己的时钟执行：

```json
{
  "action": "timeline",
  "steps": [
    { "atMs": 0,   "send": { "data": "AT+RST\r\n" } },
    { "atMs": 200, "mark": "boot" },
    { "atMs": 250, "send": { "hex": "AA55" } },
    { "atMs": 300, "wait": { "untilText": "OK", "timeoutMs": 500 } }
  ],
  "tailMs": 200
}
```

返回每步的计划时间 → 实际时间与抖动，以及帧和它跟在哪个步骤之后。

## DSH 插件

一个 bundle，插件页两行：面板和 Agent 工具。面板有三种放置方式——侧边栏、
悬浮球、输入框下方状态条，可在设置里切换。

接入 MCP 桥接行时工具行会自动让位，模型不会看到两份同样的工具。

## HTTP 接口

`/api/health`、`/api/ports`、`/api/status`、`/api/frames`、`/api/history`、
`/api/connect`、`/api/write`、`/api/config`、`/api/signals`、`/api/capture`、
`/api/timeline`、`/api/monitor/*`、`/api/visualize`、`/api/orchestrator/*`。

## 开发

```bash
npm run build      # 拷贝静态资源 + 打包 DSH 客户端
npm run build:rust # 原生守护进程
npm test           # 脱敏检查、Rust Hub 契约测试、UI 测试、工具对齐与双语检查
npm run test:rust  # Rust 单元测试
npm run pack:platform     # 打当前平台的 npm 包
```

芯片相关的测试 profile 留在本机：仓库只跟踪 `frame-demo.json` 和
`text-console.json`，`src/orchestrator/profiles/` 下的其它文件默认忽略。
`npm run hooks:install` 会装一个提交前检查，发现芯片型号、个人绝对路径或密钥
就拒绝提交；`npm run check:desensitized` 可手动跑同一项检查。

## 许可证

MIT
