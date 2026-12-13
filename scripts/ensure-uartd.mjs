#!/usr/bin/env node
/**
 * Resolve the native `uartd` binary for this platform.
 *
 *   1. The optional platform package (`serialkit-uartd-<os>-<arch>`) — the way a
 *      normal `npm install` delivers a working binary.
 *   2. A vendored binary in this repo under `bin/<os>-<arch>/`.
 *   3. Build from `rust/` with cargo (developer fallback).
 *
 * Prints the absolute path to stdout; nothing else. Used by the npm bin
 * wrappers and by `npm install` (prebuild step).
 */
import { existsSync, mkdirSync, chmodSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const key = `${process.platform}-${process.arch}`
const CANDIDATE_KEYS = key === 'win32-arm64' ? ['win32-arm64', 'win32-x64'] : [key]
const PLATFORM_PACKAGE = `serialkit-uartd-${key}`
export const RELEASE_URL = 'https://github.com/SamyiHu/serialkit/releases/latest'
const VENDORED = {
  'win32-x64': 'bin/win32-x64/uartd.exe',
  'linux-x64': 'bin/linux-x64/uartd',
  'linux-arm64': 'bin/linux-arm64/uartd',
  'darwin-x64': 'bin/darwin-x64/uartd',
  'darwin-arm64': 'bin/darwin-arm64/uartd',
}
const suffix = process.platform === 'win32' ? '.exe' : ''

const require = createRequire(import.meta.url)

/**
 * Build child-process env with package-local asset paths so global `npm i -g`,
 * `npx`, `pnpm`, and `bun` installs always locate the shipped Web UI and
 * orchestrator profiles regardless of current working directory.
 */
export function buildUartdEnv(baseEnv = process.env) {
  const env = { ...baseEnv }
  if (!env.UART_PUBLIC_DIR) {
    const distPublic = join(ROOT, 'dist', 'hub', 'public')
    const srcPublic = join(ROOT, 'src', 'hub', 'public')
    if (existsSync(join(distPublic, 'index.html'))) env.UART_PUBLIC_DIR = distPublic
    else if (existsSync(join(srcPublic, 'index.html'))) env.UART_PUBLIC_DIR = srcPublic
  }
  if (!env.UART_ORCHESTRATOR_PROFILES && !env.UART_Orchestrator_PROFILES) {
    const distProfiles = join(ROOT, 'dist', 'orchestrator', 'profiles')
    const srcProfiles = join(ROOT, 'src', 'orchestrator', 'profiles')
    if (existsSync(distProfiles)) env.UART_ORCHESTRATOR_PROFILES = distProfiles
    else if (existsSync(srcProfiles)) env.UART_ORCHESTRATOR_PROFILES = srcProfiles
  }
  return env
}

/** The per-platform package, when npm installed one for this machine. */
function fromPlatformPackage() {
  for (const candidate of CANDIDATE_KEYS) {
    const pkgName = `serialkit-uartd-${candidate}`
    try {
      // The manifest sits next to the binary inside the platform package.
      const manifest = require.resolve(`${pkgName}/package.json`, { paths: [ROOT, process.cwd()] })
      const binary = join(dirname(manifest), `uartd${suffix}`)
      if (existsSync(binary)) return binary
    } catch {
      /* not installed: fall through */
    }
  }
  return null
}

function missingBinaryGuide(extra = '') {
  const lines = [
    `No prebuilt uartd binary found for ${key} (expected optional package: ${PLATFORM_PACKAGE}).`,
    '',
    'How to fix:',
    '  1. Reinstall with optional dependencies enabled:',
    '       npm install -g serialkit --include=optional',
    `  2. Or skip Node/npm completely — download the standalone binary from:`,
    `       ${RELEASE_URL}`,
    '     (On Windows, double-click uartd.exe to launch the Web Console, or set UARTD_BIN=/path/to/uartd)',
    '  3. Supported platforms: win32-x64, win32-arm64 (via x64 emulation), linux-x64, linux-arm64, darwin-x64, darwin-arm64.',
  ]
  if (extra) lines.push(`  4. ${extra}`)
  return lines.join('\n')
}

export function resolveUartd() {
  if (process.env.UARTD_BIN && existsSync(process.env.UARTD_BIN)) {
    return resolve(process.env.UARTD_BIN)
  }
  const packaged = fromPlatformPackage()
  if (packaged) {
    if (process.platform !== 'win32') chmodSync(packaged, 0o755)
    return packaged
  }
  for (const candidate of CANDIDATE_KEYS) {
    const vendored = VENDORED[candidate]
    if (vendored) {
      const p = join(ROOT, vendored)
      if (existsSync(p)) {
        if (process.platform !== 'win32') chmodSync(p, 0o755)
        return p
      }
    }
  }
  // Fall back: prebuilt local cargo artifacts or build from source.
  const target = join(ROOT, 'rust', 'target')
  const built = join(target, 'release', `uartd${suffix}`)
  if (existsSync(built)) return built
  const dotBuilt = join(ROOT, 'rust', '.target', 'release', `uartd${suffix}`)
  if (existsSync(dotBuilt)) return dotBuilt

  const manifestPath = join(ROOT, 'rust', 'Cargo.toml')
  if (!existsSync(manifestPath)) {
    throw new Error(missingBinaryGuide())
  }

  const cargo = process.platform === 'win32' ? 'cargo.exe' : 'cargo'
  mkdirSync(target, { recursive: true })
  const result = spawnSync(cargo, ['build', '--release', '--manifest-path', manifestPath], {
    cwd: ROOT,
    env: { ...process.env, CARGO_TARGET_DIR: target },
    stdio: 'inherit',
  })
  if (result.status !== 0 || !existsSync(built)) {
    throw new Error(missingBinaryGuide('Or install a Rust toolchain (https://rustup.rs) to compile from source.'))
  }
  return built
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    process.stdout.write(resolveUartd() + '\n')
  } catch (error) {
    console.error(String(error?.message ?? error))
    process.exit(1)
  }
}
