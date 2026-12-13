/**
 * Offline checks for the DSH-native agent tools and the bundle patch.
 *
 * These run without DSH: they only assert the shape of what we ship — three
 * grouped tools with the documented actions, a patch that no longer mounts an
 * MCP row, and a hub-host that owns its child process.
 */
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createAgentTools } from '../dsh-plugin/tools/agent-tools.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
let failures = 0

function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => console.log(`ok: ${name}`))
    .catch((error) => {
      failures += 1
      console.error(`FAIL: ${name}`)
      console.error(`  ${error?.message ?? error}`)
    })
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

const tools = createAgentTools(() => 'http://127.0.0.1:9/')
const byName = new Map(tools.map((tool) => [tool.name, tool]))

await check('exposes exactly three grouped tools', () => {
  assert(tools.length === 3, `expected 3 tools, got ${tools.length}`)
  for (const name of ['uart_serial', 'uart_orchestrator', 'uart_view']) {
    assert(byName.has(name), `missing tool ${name}`)
  }
})

await check('every tool declares an action enum and an output schema', () => {
  for (const tool of tools) {
    const action = tool.parameters?.properties?.action
    assert(action?.type === 'string', `${tool.name}: action must be a string`)
    assert(Array.isArray(action.enum) && action.enum.length > 0, `${tool.name}: action enum missing`)
    assert(tool.output?.schema?.required?.includes('text'), `${tool.name}: output text required`)
    assert(typeof tool.execute === 'function', `${tool.name}: execute missing`)
  }
})

await check('serial tool covers the operational actions', () => {
  const actions = byName.get('uart_serial').parameters.properties.action.enum
  for (const action of ['list_ports', 'open', 'close', 'write', 'read', 'status', 'set_signals', 'configure']) {
    assert(actions.includes(action), `uart_serial is missing action ${action}`)
  }
})

await check('orchestrator tool covers the profile actions', () => {
  const actions = byName.get('uart_orchestrator').parameters.properties.action.enum
  for (const action of ['list', 'connect', 'disconnect', 'run', 'smoke', 'status']) {
    assert(actions.includes(action), `uart_orchestrator is missing action ${action}`)
  }
})

await check('view tool exposes the read-only surface', () => {
  const actions = byName.get('uart_view').parameters.properties.action.enum
  for (const action of ['panel', 'frames', 'history', 'ports']) {
    assert(actions.includes(action), `uart_view is missing action ${action}`)
  }
})

await check('an unknown action is rejected instead of silently succeeding', async () => {
  let threw = false
  try {
    await byName.get('uart_serial').execute({ action: 'nope' })
  } catch {
    threw = true
  }
  assert(threw, 'unknown action must throw')
})

await check('a dead hub surfaces as an error, not a fake success', async () => {
  let threw = false
  try {
    await byName.get('uart_view').execute({ action: 'panel' })
  } catch {
    threw = true
  }
  assert(threw, 'unreachable hub must throw')
})

await check('the hub address may be a plain string, not only an accessor', async () => {
  // Regression: passing a string used to make every tool call fail with
  // "hubUrl is not a function" while registration looked healthy.
  const { createServer } = await import('node:http')
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, seq: 0, frames: [] }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`

  const stringTools = createAgentTools(url)
  const result = await stringTools.find((t) => t.name === 'uart_view').execute({ action: 'frames', limit: 5 })
  assert(result?.text === 'No frames buffered.', `string hub address must work (got ${JSON.stringify(result)})`)

  await new Promise((resolve) => server.close(resolve))
})

await check('orchestrator smoke unwraps the Hub result envelope', async () => {
  const { createServer } = await import('node:http')
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      ok: true,
      result: {
        profile: 'frame-demo',
        passed: 2,
        failed: 1,
        report: 0,
        elapsedMs: 320,
        steps: [
          { command: 'self_test', title: 'Self test', verdict: 'PASS', elapsedMs: 100 },
          { command: 'device_id', title: 'Device ID', verdict: 'PASS', elapsedMs: 90 },
          { command: 'read_value', title: 'Read value', verdict: 'FAIL', elapsedMs: 130, failedChecks: ['status=0x01'] },
        ],
      },
    }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  const result = await createAgentTools(url).find((t) => t.name === 'uart_orchestrator').execute({ action: 'smoke' })
  assert(result.text.includes('PASS 2 · FAIL 1 · REPORT 0 (320ms)'), `unexpected smoke summary: ${result.text}`)
  assert(result.text.includes('[FAIL] read_value'), `missing step line: ${result.text}`)
  assert(result.text.includes('status=0x01'), `missing failedChecks detail: ${result.text}`)
  await new Promise((resolve) => server.close(resolve))
})

await check('bundle mounts one row, embeds the tools, and has no MCP row', async () => {
  const patch = await readFile(join(root, 'dsh-plugin', 'cordis.patch.yml'), 'utf8')
  const host = await readFile(join(root, 'dsh-plugin', 'index.js'), 'utf8')
  assert(!/dsh-mcp-client/.test(patch), 'patch must not mount an MCP client row')
  assert(/name: 'serialkit'/.test(patch), 'bundle must mount the panel plugin')
  // A second row inside the same bundle has no display title in the plugin page
  // (it renders as a file URL), so the tools are mounted as a child instead.
  assert(/name: 'serialkit\/tools'/.test(patch), 'tools must be its own subpath row')
  assert(!/applyAgentTools/.test(host), 'panel plugin must not mount the tools itself (they are a separate row)')
})

await check('host half owns the hub child process and the agent switch', async () => {
  const host = await readFile(join(root, 'dsh-plugin', 'index.js'), 'utf8')
  assert(/from '\.\/hub-host\.js'/.test(host), 'index.js must import hub-host')
  assert(host.includes('/agent'), 'host must expose the /uart/agent switch route')
  assert(!/createAgentTools/.test(host), 'tool registration belongs to the tools row, not the panel row')
})

await check('tools row yields to MCP when both are present', async () => {
  const source = await readFile(join(root, 'dsh-plugin', 'tools', 'index.js'), 'utf8')
  assert(source.includes("mcp__uart__"), 'tools row must detect the MCP tool prefix')
  assert(/unregister\(\)/.test(source), 'tools row must be able to withdraw its tools')
  assert(source.includes('readHubUrl'), 'tools row must read the published hub address')
  assert(/state\.mode = 'mcp'/.test(source), 'tools row must record the MCP-wins mode')
})

await check('hub-host spawns uartd hub and drains stderr', async () => {
  const source = await readFile(join(root, 'dsh-plugin', 'hub-host.js'), 'utf8')
  assert((source.includes('ensureUartd') || source.includes('resolveUartd')) && source.includes("'hub'"), 'hub-host must resolve and spawn uartd hub')
  assert(source.includes('HUB_URL='), 'hub-host must parse the HUB_URL marker')
  assert(source.includes('keepDraining'), 'hub-host must keep draining stderr')
})

await check('DSH /uart proxy blocks SSRF double-slash and backslash paths', async () => {
  const { internals } = await import('../dsh-plugin/index.js')
  const hub = 'http://127.0.0.1:8787'
  const ok = internals.resolveProxyTarget(hub, '/uart/api/health?x=1')
  assert(ok && ok.origin === hub && ok.pathname === '/api/health' && ok.search === '?x=1', `valid path failed: ${ok}`)
  const doubleSlash = internals.resolveProxyTarget(hub, '/uart//169.254.169.254/latest/meta-data/')
  assert(doubleSlash && doubleSlash.origin === hub, `double-slash must stay on hub origin (got ${doubleSlash})`)
  const backslash = internals.resolveProxyTarget(hub, '/uart/\\evil.com/path')
  assert(backslash === null, `backslash authority injection must be rejected (got ${backslash})`)
})

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`)
  process.exit(1)
}
console.log('\n=== DSH agent tool tests done ===')
