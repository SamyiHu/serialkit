/**
 * Platform packaging checks.
 *
 * The native daemon ships as one npm package per OS/arch; a normal install must
 * never fall back to compiling. These checks cover the resolver order and the
 * generated platform package manifest without needing the other platforms.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { extractFileFromTar, resolveUartd } from '../scripts/ensure-uartd.mjs'

let failures = 0
function check(name, fn) {
  try { fn(); console.log(`ok: ${name}`) } catch (error) { failures++; console.error(`FAIL: ${name}\n  ${error?.message ?? error}`) }
}
function assert(cond, msg) { if (!cond) throw new Error(msg) }

check('the resolver returns an existing binary for this machine', () => {
  const binary = resolveUartd()
  assert(existsSync(binary), `missing binary: ${binary}`)
})

check('the platform package manifest declares os and cpu', () => {
  const out = mkdtempSync(join(tmpdir(), 'platform-pkg-'))
  try {
    execFileSync(process.execPath, ['scripts/build-platform-package.mjs', '--out', out], { stdio: 'pipe' })
    const key = `${process.platform}-${process.arch}`
    const manifestPath = join(out, key, 'package.json')
    assert(existsSync(manifestPath), `no manifest at ${manifestPath}`)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    assert(manifest.name === `serialkit-uartd-${key}`, `unexpected name: ${manifest.name}`)
    assert(Array.isArray(manifest.os) && manifest.os[0] === process.platform, 'os field missing')
    assert(Array.isArray(manifest.cpu) && manifest.cpu[0] === process.arch, 'cpu field missing')
    const suffix = process.platform === 'win32' ? '.exe' : ''
    assert(existsSync(join(out, key, `uartd${suffix}`)), 'binary not copied into the package')
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})

check('the platform package supports explicit --platform for cross-compiled targets', () => {
  const out = mkdtempSync(join(tmpdir(), 'platform-xcompile-'))
  const fakeBin = join(out, 'fake-uartd')
  try {
    writeFileSync(fakeBin, 'fake-elf')
    for (const [platform, os, cpu, binName] of [
      ['linux-arm64', 'linux', 'arm64', 'uartd'],
      ['darwin-x64', 'darwin', 'x64', 'uartd'],
      ['win32-x64', 'win32', 'x64', 'uartd.exe'],
    ]) {
      execFileSync(
        process.execPath,
        ['scripts/build-platform-package.mjs', '--platform', platform, '--binary', fakeBin, '--out', out],
        { stdio: 'pipe' },
      )
      const manifestPath = join(out, platform, 'package.json')
      assert(existsSync(manifestPath), `missing manifest for ${platform}`)
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      assert(manifest.name === `serialkit-uartd-${platform}`, `unexpected name for ${platform}: ${manifest.name}`)
      assert(manifest.os?.[0] === os, `unexpected os for ${platform}: ${manifest.os}`)
      assert(manifest.cpu?.[0] === cpu, `unexpected cpu for ${platform}: ${manifest.cpu}`)
      assert(manifest.files?.[0] === binName, `unexpected files for ${platform}: ${manifest.files}`)
      assert(existsSync(join(out, platform, binName)), `missing binary ${binName} for ${platform}`)
    }
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})

check('the publish staging injects optional dependencies, strips native binaries, and enforces LF bins', () => {
  execFileSync(process.execPath, ['scripts/prepare-publish.mjs'], { stdio: 'pipe' })
  try {
    const manifest = JSON.parse(readFileSync('dist-publish/package.json', 'utf8'))
    const names = Object.keys(manifest.optionalDependencies ?? {})
    const expected = ['win32-x64', 'linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64']
      .map((key) => `serialkit-uartd-${key}`)
    for (const name of expected) assert(names.includes(name), `missing optional dependency: ${name}`)
    for (const name of names) {
      const range = manifest.optionalDependencies[name]
      assert(typeof range === 'string' && range.includes('0.3.'), `${name} unexpected range: ${range}`)
    }
    assert(!existsSync('dist-publish/bin/win32-x64'), 'vendored win32-x64 binary must not be staged into host package')
    for (const wrapper of ['dist-publish/bin/mcp-uart.mjs', 'dist-publish/bin/mcp-uart-hub.mjs']) {
      assert(existsSync(wrapper), `missing staged wrapper: ${wrapper}`)
      const raw = readFileSync(wrapper, 'utf8')
      assert(!raw.includes('\r\n'), `${wrapper} must use LF line endings`)
    }
  } finally {
    rmSync('dist-publish', { recursive: true, force: true })
  }
})

check('CLI wrappers support --help, --version, doctor, and config', () => {
  const help = execFileSync(process.execPath, ['bin/mcp-uart.mjs', '--help'], { encoding: 'utf8' })
  assert(help.includes('serialkit hub'), 'help must mention hub subcommand')
  assert(help.includes('serialkit doctor'), 'help must mention doctor subcommand')
  assert(help.includes('serialkit config'), 'help must mention config subcommand')

  const ver = execFileSync(process.execPath, ['bin/mcp-uart.mjs', '--version'], { encoding: 'utf8' })
  assert(/^serialkit v\d+\.\d+\.\d+/.test(ver.trim()), `unexpected version output: ${ver}`)

  const hubHelp = execFileSync(process.execPath, ['bin/mcp-uart-hub.mjs', '--help'], { encoding: 'utf8' })
  assert(hubHelp.includes('--open'), 'hub help must mention --open')

  const doctor = execFileSync(process.execPath, ['bin/mcp-uart.mjs', 'doctor'], { encoding: 'utf8' })
  assert(doctor.includes('SerialKit Doctor'), `unexpected doctor output: ${doctor}`)
  assert(doctor.includes('Serial ports detected:'), `missing port diagnostics: ${doctor}`)

  const cfg = execFileSync(process.execPath, ['bin/mcp-uart.mjs', 'config', 'claude'], { encoding: 'utf8' })
  assert(cfg.includes('mcpServers') && cfg.includes('serialkit'), `unexpected config output: ${cfg}`)
})

async function waitForHubUrl(child, timeoutMs = 8000) {
  return await new Promise((resolvePromise, rejectPromise) => {
    let buf = ''
    const timer = setTimeout(() => rejectPromise(new Error(`hub timed out; stderr=${buf}`)), timeoutMs)
    child.stderr.on('data', (chunk) => {
      buf += String(chunk)
      const m = buf.match(/HUB_URL=(\S+)\r?\n/)
      if (m) { clearTimeout(timer); resolvePromise(m[1].trim()) }
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      rejectPromise(new Error(`hub exited early (${code}); stderr=${buf}`))
    })
  })
}

async function runAsyncCheck(name, fn) {
  try { await fn(); console.log(`ok: ${name}`) } catch (error) { failures++; console.error(`FAIL: ${name}\n  ${error?.message ?? error}`) }
}

await runAsyncCheck('standalone uartd serves embedded Web UI & profiles from any cwd without Node or dist/', async () => {
  const bin = resolveUartd()
  const isolatedDir = mkdtempSync(join(tmpdir(), 'uartd-standalone-'))
  const env = { ...process.env }
  delete env.UART_PUBLIC_DIR
  delete env.UART_ORCHESTRATOR_PROFILES
  delete env.UART_Orchestrator_PROFILES
  const child = spawn(bin, ['hub', '--host', '127.0.0.1', '--port', '19787', '--port-span', '20'], {
    cwd: isolatedDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  try {
    const url = await waitForHubUrl(child)
    const indexRes = await fetch(`${url}/`)
    assert(indexRes.status === 200, `expected 200 for embedded index.html, got ${indexRes.status}`)
    const html = await indexRes.text()
    assert(html.includes('SerialKit'), 'embedded index.html must contain SerialKit')

    const jsRes = await fetch(`${url}/static/uart-ui.js`)
    assert(jsRes.status === 200, `expected 200 for embedded uart-ui.js, got ${jsRes.status}`)

    const orchRes = await fetch(`${url}/api/orchestrator`)
    const orch = await orchRes.json()
    assert(orch.ok === true && Array.isArray(orch.profiles) && orch.profiles.length >= 2, 'embedded profiles must load')
  } finally {
    child.kill('SIGTERM')
    await new Promise((r) => child.once('exit', r))
    rmSync(isolatedDir, { recursive: true, force: true })
  }
})

await runAsyncCheck('bin/mcp-uart-hub.mjs works when launched from outside the package directory', async () => {
  const hubBin = resolve('bin/mcp-uart-hub.mjs')
  const isolatedDir = mkdtempSync(join(tmpdir(), 'serialkit-global-'))
  const env = { ...process.env }
  delete env.UART_PUBLIC_DIR
  delete env.UART_ORCHESTRATOR_PROFILES
  const child = spawn(process.execPath, [hubBin, '--port', '19887', '--port-span', '20'], {
    cwd: isolatedDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  try {
    const url = await waitForHubUrl(child)
    const indexRes = await fetch(`${url}/`)
    assert(indexRes.status === 200, `expected 200 from serialkit-hub outside repo, got ${indexRes.status}`)
    const html = await indexRes.text()
    assert(html.includes('SerialKit'), 'global serialkit-hub index.html must contain SerialKit')
  } finally {
    child.kill('SIGTERM')
    await new Promise((r) => child.once('exit', r))
    rmSync(isolatedDir, { recursive: true, force: true })
  }
})

await runAsyncCheck('uartd stdio automatically hosts a shared embedded Web Console Hub and shuts down cleanly on EOF', async () => {
  const bin = resolveUartd()
  const env = { ...process.env, UART_HUB_FILE: 'none' }
  const child = spawn(bin, ['stdio', '--port', '19950', '--port-span', '10'], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const lines = []
  let buf = ''
  child.stdout.on('data', (chunk) => {
    buf += String(chunk)
    let nl
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (line) lines.push(JSON.parse(line))
    }
  })
  const waitMsg = async (id, timeoutMs = 5000) => {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      const hit = lines.find((m) => m.id === id)
      if (hit) return hit
      await new Promise((r) => setTimeout(r, 25))
    }
    throw new Error(`timed out waiting for MCP id=${id}`)
  }
  try {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n')
    const initRes = await waitMsg(1)
    assert(initRes.result?.serverInfo?.name === 'uartd', `unexpected init: ${JSON.stringify(initRes)}`)

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'uart_view', arguments: { action: 'panel' } } }) + '\n')
    const panelRes = await waitMsg(2)
    const text = panelRes.result?.content?.[0]?.text ?? ''
    const match = text.match(/webConsole:\s*(http:\/\/127\.0\.0\.1:\d+)/)
    assert(match, `MCP panel must report embedded webConsole URL; got: ${text}`)
    const url = match[1]

    const htmlRes = await fetch(`${url}/`)
    assert(htmlRes.status === 200 && (await htmlRes.text()).includes('SerialKit'), 'shared MCP Web Console must serve SerialKit UI')
    const healthRes = await (await fetch(`${url}/api/health`)).json()
    assert(healthRes.ok === true && healthRes.pid === child.pid, `shared Hub health PID mismatch: ${JSON.stringify(healthRes)} vs ${child.pid}`)

    // Closing stdin must gracefully unblock the embedded Hub and exit with code 0.
    child.stdin.end()
    const code = await new Promise((resolveExit, rejectExit) => {
      const t = setTimeout(() => rejectExit(new Error('uartd stdio did not exit after stdin EOF')), 5000)
      child.once('exit', (c) => { clearTimeout(t); resolveExit(c) })
    })
    assert(code === 0, `expected clean exit 0 on stdin EOF, got ${code}`)
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM')
  }
})

await runAsyncCheck('uartd stdio --no-hub runs pure headless MCP without binding a Web Console port', async () => {
  const bin = resolveUartd()
  const child = spawn(bin, ['stdio', '--no-hub'], {
    env: { ...process.env, UART_HUB_FILE: 'none' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const lines = []
  let buf = ''
  child.stdout.on('data', (chunk) => {
    buf += String(chunk)
    let nl
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (line) lines.push(JSON.parse(line))
    }
  })
  try {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'uart_view', arguments: { action: 'panel' } } }) + '\n')
    const start = Date.now()
    while (lines.length === 0 && Date.now() - start < 4000) await new Promise((r) => setTimeout(r, 25))
    const text = lines[0]?.result?.content?.[0]?.text ?? ''
    assert(text.includes('connections:'), `unexpected headless panel output: ${text}`)
    assert(!text.includes('webConsole:'), `--no-hub must not report webConsole: ${text}`)
    child.stdin.end()
    await new Promise((r) => child.once('exit', r))
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM')
  }
})

check('pure-Node POSIX tar extractor extracts package/uartd cleanly', () => {
  const payload = Buffer.from('FAKE-UARTD-BINARY-DATA')
  const header = Buffer.alloc(512, 0)
  header.write('package/uartd.exe', 0, 'utf8')
  header.write(payload.length.toString(8).padStart(11, '0') + '\0', 124, 'ascii')
  const padded = Buffer.alloc(Math.ceil(payload.length / 512) * 512, 0)
  payload.copy(padded)
  const tar = Buffer.concat([header, padded, Buffer.alloc(1024, 0)])
  const out = extractFileFromTar(tar, 'uartd.exe')
  assert(out && out.equals(payload), 'tar extractor failed to extract package/uartd.exe')
})

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`)
  process.exit(1)
}
console.log('\n=== platform packaging OK ===')
