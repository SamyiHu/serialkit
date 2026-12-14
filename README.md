# SerialKit (`serialkit`)

Cross-harness Serial workbench and MCP server for AI agents — works as a DSH plugin, standalone Web console, or MCP server sharing one live serial session.

[中文说明](README.zh-CN.md)

## What it is

- **MCP server** — three grouped tools for any MCP client (Claude Code, Cline, Cursor, …)
- **DSH plugin** — a serial panel, floating orb and status strip inside DeepSeek Harness
- **HTTP hub** — the same session over HTTP/SSE, so the panel and the agent share one port

The runtime is a native Rust daemon (`uartd`) with zero Node runtime dependencies.

## Quick Start (Zero-Environment Friendly)

### Option 1 — Zero dependencies (no Node.js, Rust, or Python needed)

Download the standalone binary archive for your OS from [GitHub Releases](https://github.com/SamyiHu/serialkit/releases/latest):

- **Windows**: unzip `uartd-win32-x64.zip` and **double-click `uartd.exe`** — the Web Console opens automatically in your browser.
- **macOS / Linux**: unzip and run `./uartd` (or `./uartd hub --open`).
- **MCP without Node.js**: point your MCP client directly to `"command": "/path/to/uartd", "args": ["stdio"]`.

### Option 2 — With Node.js (`>= 18`, zero compile)

Try immediately without global install:

```bash
npx -y serialkit hub --open
```

Or install globally:

```bash
npm install -g serialkit
serialkit doctor            # verify binary, serial ports & OS permissions
serialkit hub --open        # launch Web Console in your browser
serialkit config            # print copy-paste MCP JSON for Claude / Cursor / VS Code
```

Inside DSH (DeepSeek Harness):

```bash
dsh plugin --profile desktop add serialkit
```

The daemon ships as one prebuilt package per platform (`optionalDependencies`), so nothing is compiled on install (Windows ARM64 automatically falls back to the x64 build via native emulation).

| Platform | Package |
|---|---|
| Windows x64 / arm64 | `serialkit-uartd-win32-x64` |
| Linux x64 / arm64 (static) | `serialkit-uartd-linux-*` |
| macOS Intel / Apple silicon | `serialkit-uartd-darwin-*` |

From source: `npm run build && npm run build:rust`.

### OS Serial Setup & Troubleshooting

- **Windows**: Use a data-capable USB cable (not charge-only). If Device Manager shows a warning icon, install the USB-UART driver (CH340 / CP2102 / FTDI). If opening a port says `Access is denied`, close other serial monitors holding that COM port.
- **Linux**: Grant serial port access with `sudo usermod -aG dialout $USER`, then log out and back in.
- **Diagnostics**: Run `serialkit doctor` (or `./uartd doctor`) to check detected ports and permissions.

## Use it from an MCP client (any Harness + Live Web Console)

Run `serialkit config` (or `serialkit config claude` / `cursor` / `vscode` / `windsurf`) to print ready-to-paste JSON, or use:

```json
{
  "mcpServers": {
    "serial": {
      "command": "npx",
      "args": ["-y", "serialkit"],
      "env": {
        "UART_ORCHESTRATOR_PROFILES": "/optional/path/to/your/private-profiles"
      }
    }
  }
}
```

- **Shared live Web Console automatically included**: when Claude Code, Cursor, Codex, Antigravity, Windsurf, or Cline starts `serialkit` MCP, `uartd stdio` automatically hosts the shared Web Console on `http://127.0.0.1:8787` (reported as `webConsole` in `uart_view` / `uart_serial status`). Open it in your browser anytime — or run `serialkit open` — to watch live frames, waveform curves, and smoke progress, or manually send/reset on the exact same serial port. Pass `--no-hub` (or `UART_NO_HUB=1`) for headless stdio-only mode.
- If installed globally with `npm i -g serialkit`, `"command": "serialkit", "args": []` starts even faster.

Web console without an MCP client:

```bash
serialkit open                # opens running MCP/Hub console, or starts one at http://127.0.0.1:8787
```

## Tools

Three tools, each taking an `action`:

| Tool | Actions | Covers |
|---|---|---|
| `uart_serial` | 18 | ports, open/close, write/read, **capture**, **timeline**, wait, extract, monitors, signals, encodings, protocols |
| `uart_orchestrator` | 7 | profile-driven testing: list, connect, run, `sequence`, smoke, status |
| `uart_view` | 6 | panel status, frames, history, ports, HTML reports |

### Capture: one call, timed result

Reads stop on a condition instead of polling:

```json
{
  "action": "capture",
  "send": { "data": "READ?\r\n" },
  "filter": { "direction": "rx" },
  "stop": { "untilHex": "0D0A", "timeoutMs": 2000 },
  "startHex": "AA"
}
```

Stop conditions: `bytes`, `frames`, `untilHex`, `untilText`, `silenceMs`,
`timeoutMs`. Every frame comes back with `tMs` relative to the send.

### Timeline: the agent declares a plan

Agent round trips are seconds; serial timing is milliseconds. A timeline runs on
the daemon's clock instead:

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

Returns per-step `plannedMs` → `actualMs` with `jitterMs`, plus the frames and
which step each followed.

## DSH plugin

One bundle, two rows on the plugin page: the panel and the agent tools. The
panel has three placements — sidebar, floating orb, or a strip under the
composer — and is switchable from the plugin settings.

While an MCP bridge row is active the tool row steps aside, so the model never
sees two copies of the same tools.

## HTTP API

`/api/health`, `/api/ports`, `/api/status`, `/api/frames`, `/api/history`,
`/api/connect`, `/api/write`, `/api/config`, `/api/signals`, `/api/capture`,
`/api/timeline`, `/api/monitor/*`, `/api/visualize`, `/api/orchestrator/*`.

## Development

```bash
npm run build      # copy static assets + build DSH client bundle
npm run build:rust # native daemon
npm test           # desensitisation guard, Rust Hub tests, UI suite, parity & i18n checks
npm run test:rust  # Rust unit tests
npm run pack:platform     # build this platform's npm package
```

Chip-specific test profiles stay on your machine: only `frame-demo.json` and
`text-console.json` are tracked, everything else under
`src/orchestrator/profiles/` is ignored. `npm run hooks:install` adds a
pre-commit check that refuses commits containing a chip model, a personal path
or a credential; `npm run check:desensitized` runs the same check by hand.

## License

MIT
