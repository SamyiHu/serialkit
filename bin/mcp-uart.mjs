#!/usr/bin/env node
/**
 * SerialKit CLI & MCP entry:
 *   serialkit                 Start MCP server over stdio + shared Web Console Hub
 *   serialkit open            Open the active Web Console (or start one if none is running)
 *   serialkit hub [--open]    Start a standalone Web Console (HTTP/SSE Hub)
 *   serialkit doctor          Check Node, daemon binary, serial ports, permissions
 *   serialkit config [client] Print ready-to-paste MCP client configuration
 *   serialkit --help          Show usage
 */
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildUartdEnv, ensureUartd, RELEASE_URL } from '../scripts/ensure-uartd.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

function readVersion() {
  try {
    return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
}

function printHelp() {
  const version = readVersion()
  console.log(`SerialKit v${version} — Serial console, Web Hub & MCP server for AI agents

Usage:
  serialkit [stdio options] Start MCP server over stdin/stdout (automatically hosts a shared Web Console on :8787)
  serialkit open            Open the currently running Web Console (e.g. from Claude/Cursor/Codex/DSH), or start one
  serialkit hub [options]   Start a standalone Web Console (e.g. serialkit hub --open --port 8787)
  serialkit doctor          Check Node.js, uartd binary, serial ports & OS permissions
  serialkit config [client] Print copy-paste MCP JSON config (claude|cursor|vscode|windsurf|dsh)
  serialkit --version       Show version
  serialkit --help          Show this help

Stdio / MCP options:
  --no-hub                  Disable the embedded Web Console Hub (or set UART_NO_HUB=1)
  --port <port>             Preferred Web Console port (default: 8787)
  --open                    Automatically open the Web Console in your default browser

Zero-install quick start:
  npx -y serialkit hub --open

No Node.js? Download a standalone single-file binary (double-click to open Web Console):
  ${RELEASE_URL}
`)
}

function openBrowserUrl(url) {
  if (!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i.test(url)) return
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', url], { stdio: 'ignore', detached: true }).unref()
  } else if (process.platform === 'darwin') {
    spawn('open', [url], { stdio: 'ignore', detached: true }).unref()
  } else {
    spawn('xdg-open', [url], { stdio: 'ignore', detached: true }).unref()
  }
}

async function probeHubHealth(url) {
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/api/health`, { signal: AbortSignal.timeout(400) })
    if (!res.ok) return null
    const data = await res.json()
    return data?.ok === true ? { url: url.replace(/\/+$/, ''), startedAt: data.startedAt ?? '', pid: data.pid ?? 0 } : null
  } catch {
    return null
  }
}

async function discoverActiveHub() {
  const hubFile = process.env.UART_HUB_FILE || join(homedir(), '.mcp-uart', 'hub.json')
  try {
    const parsed = JSON.parse(readFileSync(hubFile, 'utf8'))
    if (typeof parsed?.url === 'string') {
      const hit = await probeHubHealth(parsed.url)
      if (hit) return hit.url
    }
  } catch { /* fall through to port scan */ }

  const checks = await Promise.all(
    Array.from({ length: 31 }, (_, i) => probeHubHealth(`http://127.0.0.1:${8787 + i}`)),
  )
  const live = checks.filter(Boolean)
  if (live.length === 0) return null
  live.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)) || b.pid - a.pid)
  return live[0].url
}

async function runOpen(extraArgs) {
  const activeUrl = await discoverActiveHub()
  if (activeUrl) {
    console.log(`SerialKit Web Console is already running: ${activeUrl}`)
    openBrowserUrl(activeUrl)
    return
  }
  await spawnDaemon(['hub', '--open', ...extraArgs])
}

async function runDoctor() {
  const version = readVersion()
  console.log(`=== SerialKit Doctor (v${version}) ===`)
  const nodeMajor = Number(process.versions.node.split('.')[0] || 0)
  const nodeOk = nodeMajor >= 18
  console.log(`[${nodeOk ? 'OK' : 'WARN'}] Node.js: v${process.versions.node} (requires >=18)`)

  const env = buildUartdEnv()
  console.log(
    `[OK] Web UI assets: ${env.UART_PUBLIC_DIR ? env.UART_PUBLIC_DIR : 'embedded in uartd binary'}`,
  )

  let bin
  try {
    bin = await ensureUartd()
    console.log(`[OK] Native daemon (uartd): ${bin}`)
  } catch (error) {
    console.error(`[FAIL] Native daemon (uartd) missing:\n${String(error?.message ?? error)}`)
    process.exit(1)
  }

  console.log('')
  const res = spawnSync(bin, ['doctor'], { stdio: 'inherit', env })
  if (res.error) {
    console.error(`[FAIL] Could not execute uartd (${bin}): ${res.error.message}`)
    process.exit(1)
  }
  if (res.status !== 0) {
    process.exit(res.status ?? 1)
  }

  console.log('')
  console.log('Next steps:')
  console.log('  Web Console: serialkit hub --open')
  console.log('  MCP Setup:   serialkit config')
}

function printConfig(clientArg) {
  const client = String(clientArg ?? 'mcp').toLowerCase()
  const mcpSnippet = {
    mcpServers: {
      serial: {
        command: 'npx',
        args: ['-y', 'serialkit'],
      },
    },
  }
  const vscodeSnippet = {
    servers: {
      serial: {
        type: 'stdio',
        command: 'npx',
        args: ['-y', 'serialkit'],
      },
    },
  }

  if (client === 'dsh') {
    console.log('Install SerialKit as a DeepSeek Harness (DSH) plugin:')
    console.log('  dsh plugin --profile desktop add serialkit')
    return
  }

  if (client === 'vscode' || client === 'vs-code') {
    console.log('Add to .vscode/mcp.json (or VS Code User mcp.json):')
    console.log(JSON.stringify(vscodeSnippet, null, 2))
    return
  }

  const hintByClient = {
    claude:
      process.platform === 'win32'
        ? 'Claude Desktop config path: %APPDATA%\\Claude\\claude_desktop_config.json'
        : process.platform === 'darwin'
          ? 'Claude Desktop config path: ~/Library/Application Support/Claude/claude_desktop_config.json'
          : 'Claude Desktop config path: ~/.config/Claude/claude_desktop_config.json',
    cursor: 'Cursor MCP config path: ~/.cursor/mcp.json (or <project>/.cursor/mcp.json)',
    windsurf: 'Windsurf MCP config path: ~/.codeium/windsurf/mcp_config.json',
  }

  if (hintByClient[client]) {
    console.log(hintByClient[client])
  } else {
    console.log('Paste into your MCP client configuration (Claude Desktop / Cursor / Cline / Windsurf):')
  }
  console.log(JSON.stringify(mcpSnippet, null, 2))
  console.log('')
  console.log('Tip: MCP automatically hosts a shared Web Console at http://127.0.0.1:8787 — open it anytime with `serialkit open` (or pass `--no-hub` for headless MCP).')
  console.log('Tip: Mount your private workflows/profiles directory via env `UART_ORCHESTRATOR_PROFILES=/path/to/profiles`.')
  console.log('Tip: If you already ran `npm install -g serialkit`, you can replace command/args with:')
  console.log('  "command": "serialkit", "args": []')
  console.log('Tip: No Node.js? Download standalone uartd from GitHub Releases and use:')
  console.log('  "command": "/path/to/uartd", "args": ["stdio"]')
}

async function spawnDaemon(daemonArgs) {
  let bin
  try {
    bin = await ensureUartd()
  } catch (error) {
    console.error(String(error?.message ?? error))
    process.exit(1)
  }

  const child = spawn(bin, daemonArgs, { stdio: 'inherit', env: buildUartdEnv() })
  const forward = (signal) => {
    try { child.kill(signal) } catch { /* already gone */ }
  }
  process.on('SIGINT', () => forward('SIGINT'))
  process.on('SIGTERM', () => forward('SIGTERM'))

  child.on('error', (error) => {
    console.error(`failed to start uartd (${bin}): ${error?.message ?? error}`)
    process.exit(1)
  })
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal)
    else process.exit(code ?? 0)
  })
}

const args = process.argv.slice(2)
const cmd = args[0]

if (cmd === '-h' || cmd === '--help' || cmd === 'help') {
  printHelp()
  process.exit(0)
}
if (cmd === '-v' || cmd === '--version' || cmd === 'version') {
  console.log(`serialkit v${readVersion()}`)
  process.exit(0)
}
if (cmd === 'doctor') {
  await runDoctor()
  process.exit(0)
}
if (cmd === 'config' || cmd === 'setup' || cmd === 'init') {
  printConfig(args[1])
  process.exit(0)
}
if (cmd === 'hub') {
  await spawnDaemon(['hub', ...args.slice(1)])
} else if (cmd === 'open' || cmd === 'ui') {
  await runOpen(args.slice(1))
} else if (!cmd || cmd === 'stdio' || cmd.startsWith('-')) {
  const stdioArgs = cmd === 'stdio' ? args.slice(1) : args
  if (!cmd && process.stdin.isTTY) {
    console.error(
      'SerialKit MCP server (stdio) is waiting for JSON-RPC messages from an AI client.\n'
      + 'Tip: To open the browser Web Console instead, press Ctrl+C and run: serialkit open\n'
      + '     Run "serialkit --help" for all commands or "serialkit doctor" to check ports.',
    )
  }
  await spawnDaemon(['stdio', ...stdioArgs])
} else {
  console.error(`Unknown command: ${cmd}\nRun "serialkit --help" for usage.`)
  process.exit(2)
}
