#!/usr/bin/env node
/** Web Hub entry: native Rust daemon (was Node dist/hub.js). */
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildUartdEnv, ensureUartd } from '../scripts/ensure-uartd.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const args = process.argv.slice(2)

if (args.includes('-h') || args.includes('--help')) {
  console.log(`SerialKit Web Console (serialkit-hub)

Usage:
  serialkit-hub [--port 8787] [--host 127.0.0.1] [--port-span 30] [--open]

Options:
  --open              Automatically open the Web Console in your default browser
  --port <port>       Preferred TCP port (default: 8787)
  --host <host>       Bind address (default: 127.0.0.1; non-loopback requires UART_HUB_TOKEN)
  --port-span <n>     Fallback port range when preferred port is busy (default: 30)
  -v, --version       Show version
  -h, --help          Show this help
`)
  process.exit(0)
}

if (args.includes('-v') || args.includes('--version')) {
  const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version ?? '0.0.0'
  console.log(`serialkit-hub v${version}`)
  process.exit(0)
}

let bin
try {
  bin = await ensureUartd()
} catch (error) {
  console.error(String(error?.message ?? error))
  process.exit(1)
}

// Forward user args (e.g. --port 8787 --open) to `uartd hub`, with package asset paths injected.
const child = spawn(bin, ['hub', ...args], { stdio: 'inherit', env: buildUartdEnv() })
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
