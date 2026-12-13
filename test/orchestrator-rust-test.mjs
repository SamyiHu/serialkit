/**
 * End-to-end checks for the Rust daemon's Orchestrator HTTP surface.
 * Starts `uartd hub` on an ephemeral port and probes /api/orchestrator* exactly as the
 * panel does. No serial hardware needed for these routes.
 */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveUartd } from '../scripts/ensure-uartd.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const PROFILES = join(ROOT, 'src', 'orchestrator', 'profiles')

// Resolve the daemon the same way the product does; skip when this machine has
// no binary at all (a source checkout without Rust and without a prebuilt).
let EXE = process.env.UARTD_BIN
if (!EXE) {
  try { EXE = resolveUartd() } catch { EXE = null }
}
if (!EXE || !existsSync(EXE)) {
  console.log('skipped: no uartd binary available (set UARTD_BIN or run npm run build:rust)')
  process.exit(0)
}

let failures = 0
function check(name, fn) {
  return Promise.resolve().then(fn)
    .then(() => console.log(`ok: ${name}`))
    .catch((error) => {
      failures++
      console.error(`FAIL: ${name}`)
      console.error(`  ${error?.message ?? error}`)
    })
}
function assert(cond, msg) { if (!cond) throw new Error(msg) }

async function waitForHealth(base, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(500) })
      if (r.ok) return
    } catch { /* not ready */ }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error('uartd did not become healthy')
}

async function req(base, method, path, body) {
  const init = { method, signal: AbortSignal.timeout(3000) }
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' }
    init.body = JSON.stringify(body)
  }
  const r = await fetch(`${base}${path}`, init)
  const text = await r.text()
  let payload
  try { payload = JSON.parse(text) } catch { payload = { text } }
  return { status: r.status, payload }
}

// Pick a free port by binding 0 then closing.
const net = await import('node:net')
const probe = net.createServer()
probe.listen(0, '127.0.0.1')
await once(probe, 'listening')
const port = probe.address().port
probe.close()
await once(probe, 'close')

const child = spawn(EXE, ['hub', '--host', '127.0.0.1', '--port', String(port), '--port-span', '0'], {
  env: { ...process.env, UART_Orchestrator_PROFILES: PROFILES },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let stderr = ''
child.stderr.on('data', (c) => { stderr += c.toString() })

const base = `http://127.0.0.1:${port}`

try {
  await waitForHealth(base)

  await check('health reports orchestrator:true and features.orchestrator:true', async () => {
    const { payload } = await req(base, 'GET', '/api/health')
    assert(payload.orchestrator === true, 'health.orchestrator must be true')
    assert(payload.features?.orchestrator === true, 'features.orchestrator must be true')
    assert(payload.features?.history === true, 'features.history must stay true')
  })

  await check('/api/orchestrator lists the shipped profiles', async () => {
    const { payload } = await req(base, 'GET', '/api/orchestrator')
    assert(payload.ok === true && payload.available === true, 'orchestrator must be available')
    const names = payload.profiles.map((p) => p.name)
    assert(names.includes('frame-demo'), `frame-demo missing: ${names}`)
    assert(names.includes('text-console'), `text-console missing: ${names}`)
    const fd = payload.profiles.find((p) => p.name === 'frame-demo')
    assert(fd.commands.length >= 3, `frame-demo commands too few: ${fd.commands.length}`)
    assert(fd.smoke.includes('read_value'), 'frame-demo smoke must include read_value')
  })

  await check('/api/orchestrator/status describes a disconnected session', async () => {
    const { status, payload } = await req(base, 'GET', '/api/orchestrator/status')
    assert(status === 200, `status ${status}`)
    assert(payload.status.connected === false, 'must report disconnected')
    assert(payload.status.busy === false, 'must report not busy')
  })

  await check('orchestrator/connect requires profile', async () => {
    const { status, payload } = await req(base, 'POST', '/api/orchestrator/connect', {})
    assert(status === 400, `expected 400, got ${status}`)
    assert(String(payload.error).includes('profile'), `error text: ${payload.error}`)
  })

  await check('orchestrator/connect with unknown profile is rejected', async () => {
    const { status, payload } = await req(base, 'POST', '/api/orchestrator/connect', { profile: 'does-not-exist', path: 'COMX' })
    assert(status >= 400, `expected error status, got ${status}`)
    assert(String(payload.error).includes('Unknown Orchestrator profile'), `error text: ${payload.error}`)
  })

  await check('orchestrator/run and orchestrator/smoke require an attached session', async () => {
    for (const path of ['/api/orchestrator/run', '/api/orchestrator/smoke']) {
      const { status, payload } = await req(base, 'POST', path, { name: 'read_value' })
      assert(status === 409, `${path} expected 409, got ${status}`)
      assert(String(payload.error).includes('No Orchestrator session'), `${path} error: ${payload.error}`)
    }
  })

  await check('/api/capture requires a connection (409)', async () => {
    const { status, payload } = await req(base, 'POST', '/api/capture', {
      timeoutMs: 100, stop: { frames: 1 }
    })
    assert(status === 409, `expected 409, got ${status}`)
    assert(String(payload.error).includes('Not connected'), `error text: ${payload.error}`)
  })

  await check('unknown orchestrator subpath returns 404', async () => {
    const { status } = await req(base, 'GET', '/api/orchestrator/nonexistent')
    assert(status === 404, `expected 404, got ${status}`)
  })

  await check('serves index.html and static uart-ui.js', async () => {
    const htmlRes = await fetch(`${base}/`)
    const html = await htmlRes.text()
    assert(htmlRes.status === 200 && (html.includes('SerialKit') || html.includes('UART Hub')), `unexpected index.html: ${htmlRes.status}`)
    const jsRes = await fetch(`${base}/static/uart-ui.js`)
    const js = await jsRes.text()
    assert(jsRes.status === 200 && js.includes('createUartUi'), `unexpected uart-ui.js: ${jsRes.status}`)
  })

  await check('blocks path traversal outside publicDir (403/404)', async () => {
    const res = await fetch(`${base}/static/../../../package.json`)
    assert(res.status === 403 || res.status === 404, `expected 403/404 on traversal, got ${res.status}`)
    const text = await res.text()
    assert(!text.includes('"serialkit"'), 'traversal must never leak package.json')
  })

  await check('serial operational routes enforce 400/409 when idle', async () => {
    const noPath = await req(base, 'POST', '/api/connect', {})
    assert(noPath.status === 400, `connect without path expected 400, got ${noPath.status}`)
    for (const [p, body] of [
      ['/api/write', { data: 'AT\r\n' }],
      ['/api/config', { encoding: 'gbk' }],
      ['/api/signals', { dtr: true }],
      ['/api/timeline', { steps: [{ atMs: 0, mark: 'a' }] }],
      ['/api/monitor/start', {}],
      ['/api/monitor/stop', {}],
    ]) {
      const r = await req(base, 'POST', p, body)
      assert(r.status === 409, `${p} expected 409 when disconnected, got ${r.status}`)
    }
    const disc = await req(base, 'POST', '/api/disconnect', {})
    assert(disc.status === 200 && disc.payload.ok === true, 'idle disconnect ok')
    const det = await req(base, 'POST', '/api/detach', {})
    assert(det.status === 200 && det.payload.ok === true, 'idle detach ok')
  })

  await check('/api/ports, /api/status, /api/frames, and UTF-8 /api/history succeed when idle', async () => {
    const ports = await req(base, 'GET', '/api/ports')
    assert(ports.status === 200 && Array.isArray(ports.payload.ports), 'ports list ok')
    const st = await req(base, 'GET', '/api/status')
    assert(st.status === 200 && st.payload.ok === true && st.payload.activeConnectionId === null, 'status ok')
    const fr = await req(base, 'GET', '/api/frames?limit=10')
    assert(fr.status === 200 && Array.isArray(fr.payload.frames), 'frames ok')
    const hist = await req(base, 'GET', `/api/history?limit=10&text=${encodeURIComponent('测试中文')}`)
    assert(hist.status === 200 && hist.payload.ok === true && Array.isArray(hist.payload.frames), 'UTF-8 history query ok')
  })

  await check('/api/visualize writes a smoke HTML report', async () => {
    const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const dir = mkdtempSync(join(tmpdir(), 'uartd-viz-'))
    try {
      const outPath = join(dir, 'smoke.html')
      const r = await req(base, 'POST', '/api/visualize', {
        kind: 'smoke',
        title: 'Test Report',
        outputPath: outPath,
        result: { profile: 'frame-demo', passed: 1, failed: 0, report: 0, steps: [{ command: 'self_test', verdict: 'PASS', elapsedMs: 12 }] },
      })
      assert(r.status === 200 && r.payload.ok === true, `visualize failed: ${JSON.stringify(r)}`)
      const html = readFileSync(outPath, 'utf8')
      assert(html.includes('Test Report') && html.includes('PASS'), 'smoke html contains title and verdict')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  await check('security: blocks cross-origin CSRF, non-JSON POST, DNS rebinding, and path escape writes', async () => {
    const badOrigin = await fetch(`${base}/api/health`, { headers: { Origin: 'https://evil.example' } })
    assert(badOrigin.status === 403, `expected 403 for external Origin, got ${badOrigin.status}`)

    const crossSite = await fetch(`${base}/api/health`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })
    assert(crossSite.status === 403, `expected 403 for Sec-Fetch-Site: cross-site, got ${crossSite.status}`)

    const plainPost = await fetch(`${base}/api/write`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '{"data":"AT"}',
    })
    assert(plainPost.status === 415, `expected 415 for text/plain POST, got ${plainPost.status}`)

    const badTraversal = await req(base, 'POST', '/api/visualize', {
      kind: 'timeline',
      outputPath: '../../escape.html',
    })
    assert(badTraversal.status === 400, `expected 400 for '..' outputPath, got ${badTraversal.status}`)

    const badExt = await req(base, 'POST', '/api/visualize', {
      kind: 'timeline',
      outputPath: 'pwned.sh',
    })
    assert(badExt.status === 400, `expected 400 for non-html outputPath, got ${badExt.status}`)
  })
} finally {
  child.kill('SIGKILL')
  await new Promise((r) => setTimeout(r, 300))
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`)
  if (stderr) console.error(`uartd stderr:\n${stderr.slice(-600)}`)
  process.exit(1)
}
console.log('\n=== Orchestrator Rust HTTP tests done ===')
