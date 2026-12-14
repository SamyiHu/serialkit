/**
 * Hub lifecycle for the DSH Host plugin.
 *
 * The panel and the agent tools both talk to one local native Rust daemon
 * (`uartd hub`), started as a child process on activation and stopped with
 * the plugin. Running as a child isolates serial I/O and OS handles from the
 * host process.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildUartdEnv, ensureUartd } from '../scripts/ensure-uartd.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..')

/** Resolve (or auto-download if optional dep was skipped) the native Rust `uartd` daemon binary. */
async function hubExecutable() {
  return ensureUartd()
}

/** How long to wait for the child to print HUB_URL= before giving up. */
const READY_TIMEOUT_MS = 15000

/**
 * Start `uartd hub` and resolve once it reports its URL.
 *
 * @param {object} options
 * @param {number} [options.port]      preferred port (default 8787)
 * @param {number} [options.portSpan]  fallback span (default 30)
 * @returns {Promise<{ url: string, port: number, pid: number, dispose: () => Promise<void> }>}
 */
export async function startHub(options = {}) {
  const executable = await hubExecutable()
  if (!existsSync(executable)) {
    throw new Error(`uartd binary not found at ${executable}; run "npm run build:rust" first`)
  }

  const port = String(options.port ?? 8787)
  const span = String(options.portSpan ?? 30)
  const env = buildUartdEnv(process.env)
  // DSH owns ~/.mcp-uart/hub.json directly; tell uartd not to write a duplicate.
  if (!env.UART_HUB_FILE) env.UART_HUB_FILE = 'none'

  const child = spawn(
    executable,
    ['hub', '--host', '127.0.0.1', '--port', port, '--port-span', span],
    { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] },
  )

  // Keep draining stderr after startup: if nobody reads it the OS pipe buffer
  // fills at 64 KB and the child blocks on its next write.
  let tail = ''
  const keepDraining = (chunk) => {
    tail = (tail + String(chunk)).slice(-2000)
  }

  const url = await waitForUrl(child, READY_TIMEOUT_MS, port, span).catch(async (error) => {
    await stop(child)
    throw error
  })

  child.stderr?.on('data', keepDraining)
  child.stdout?.resume()

  let stopped = false
  let exitInfo = null
  child.once('exit', (code, signal) => { exitInfo = { code, signal } })

  const dispose = async () => {
    if (stopped) return
    stopped = true
    await stop(child)
  }

  return {
    url,
    port: Number(new URL(url).port || 0),
    pid: child.pid ?? 0,
    dispose,
    /** Why the child left, once it has (null while running). */
    exitInfo: () => exitInfo,
    /** Last 2 KB of the child's stderr, for diagnostics. */
    stderrTail: () => tail,
  }
}

/**
 * Wait for the Hub to become reachable.
 *
 * Primary signal is the HUB_URL= line on stderr. Some hosts (Electron's node
 * seam, locked-down environments) swallow the child's stderr pipes, so also
 * poll /api/health on the preferred port range as a fallback.
 */
function waitForUrl(child, timeoutMs, preferredPort, span) {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    let buffer = ''

    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearInterval(poll)
      child.stderr?.off('data', onData)
      child.off('exit', onExit)
      child.off('error', onError)
      if (error) rejectPromise(error)
      else resolvePromise(value)
    }

    const onData = (chunk) => {
      buffer += String(chunk)
      // Require newline terminator so chunk boundaries never truncate the port.
      const match = buffer.match(/HUB_URL=(\S+)\r?\n/)
      if (match) finish(null, match[1].trim())
      else if (/uartd: cannot bind/.test(buffer)) finish(new Error(buffer.trim().split('\n').pop() ?? 'Hub failed to start'))
    }
    const onExit = (code) => finish(new Error(`UART Hub exited early (code ${code}); stderr: ${buffer.trim().slice(-400)}`))
    const onError = (error) => finish(new Error(`UART Hub could not start: ${error?.message ?? error}`))

    // Poll the port range for a healthy Hub owned by THIS child PID so we never
    // accidentally latch onto an unrelated Hub already occupying an earlier port.
    const poll = setInterval(async () => {
      const first = Number(preferredPort ?? 8787)
      const last = first + Number(span ?? 30)
      for (let p = first; p <= last; p += 1) {
        try {
          const response = await fetch(`http://127.0.0.1:${p}/api/health`, { signal: AbortSignal.timeout(300) })
          if (!response.ok) continue
          const data = await response.json()
          if (data?.ok === true && (child.pid == null || data?.pid === child.pid)) {
            finish(null, `http://127.0.0.1:${p}`)
            return
          }
        } catch { /* not listening yet */ }
      }
    }, 250)

    const timer = setTimeout(
      () => finish(new Error(`UART Hub did not become ready within ${timeoutMs}ms; stderr: ${buffer.trim().slice(-400)}`)),
      timeoutMs,
    )
    timer.unref?.()

    child.stderr?.on('data', onData)
    child.once('exit', onExit)
    child.once('error', onError)
  })
}

/** SIGTERM, then SIGKILL if it refuses to leave. */
function stop(child) {
  return new Promise((resolvePromise) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolvePromise()
      return
    }
    const killTimer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      resolvePromise()
    }, 3000)
    killTimer.unref?.()
    child.once('exit', () => {
      clearTimeout(killTimer)
      resolvePromise()
    })
    try { child.kill('SIGTERM') } catch { clearTimeout(killTimer); resolvePromise() }
  })
}
