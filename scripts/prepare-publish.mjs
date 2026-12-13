#!/usr/bin/env node
/**
 * Stage the host package for `npm publish`.
 *
 * npm can only install one binary per package, so the host declares the
 * per-platform daemons as optionalDependencies; npm then installs exactly the
 * one whose `os`/`cpu` match the machine.
 *
 *   node scripts/prepare-publish.mjs            # writes dist-publish/
 *   npm publish dist-publish
 *
 * The staged manifest is generated rather than committed, so a local
 * `npm install` does not try to fetch platform packages that are not published
 * yet.
 */
import { cpSync, chmodSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const OUT = join(ROOT, 'dist-publish')
const PLATFORMS = ['win32-x64', 'linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64']

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const version = pkg.version

const REQUIRED_BUILT = [
  'dist/hub/public/index.html',
  'dist/hub/public/uart-ui.js',
  'dsh-plugin/client.js',
]
for (const rel of REQUIRED_BUILT) {
  if (!existsSync(join(ROOT, rel))) {
    console.error(`missing built asset "${rel}" — run "npm run build" before prepare:publish`)
    process.exit(1)
  }
}

if (existsSync(OUT)) rmSync(OUT, { recursive: true, force: true })
mkdirSync(OUT, { recursive: true })

// Stage only the JS bin wrappers — never vendor local native binaries under
// bin/<os>-<arch>/ into the platform-independent host package.
const BIN_WRAPPERS = [
  'bin/mcp-uart.mjs',
  'bin/mcp-uart-hub.mjs',
]

const STAGE_ENTRIES = [
  'dist',
  ...BIN_WRAPPERS,
  'scripts/ensure-uartd.mjs',
  'README.md',
  'README.zh-CN.md',
  'LICENSE',
  'locale',
  'dsh-plugin/index.js',
  'dsh-plugin/hub-host.js',
  'dsh-plugin/client.js',
  'dsh-plugin/cordis.patch.yml',
  'dsh-plugin/icon.svg',
  'dsh-plugin/locale',
  'dsh-plugin/tools',
  'dsh-plugin/docs/DETAIL.md',
]

for (const entry of STAGE_ENTRIES) {
  const from = join(ROOT, entry)
  if (!existsSync(from)) continue
  const to = join(OUT, entry)
  mkdirSync(dirname(to), { recursive: true })
  cpSync(from, to, { recursive: true })
}

// Enforce LF line endings on CLI entrypoints so packing on Windows never ships
// a `#!/usr/bin/env node\r` shebang that fails on Linux/macOS.
for (const wrapper of BIN_WRAPPERS) {
  const file = join(OUT, wrapper)
  if (!existsSync(file)) continue
  const content = readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  writeFileSync(file, content)
  if (process.platform !== 'win32') chmodSync(file, 0o755)
}

const optionalDependencies = {}
// Allow compatible 0.3.x platform packages (>=0.3.2 <0.4.0) so mirror sync lag
// on a brand-new patch release falls back to the previous 0.3.x daemon binary
// instead of silently skipping the optional dependency.
const [maj, min] = String(version).split('.').map((n) => Number.parseInt(n, 10) || 0)
const platformRange = maj === 0 && min === 3 ? '>=0.3.2 <0.4.0' : `^${version}`
for (const platform of PLATFORMS) optionalDependencies[`serialkit-uartd-${platform}`] = platformRange

const manifest = {
  ...pkg,
  optionalDependencies,
  // The host package itself is platform independent.
  os: undefined,
  cpu: undefined,
}
// All assets and dsh-plugin/client.js are already built and copied into
// dist-publish/; drop `prepare` so `npm pack ./dist-publish` does not try
// to re-run `npm run build` inside the staged directory (which has no src/).
if (manifest.scripts) {
  manifest.scripts = { ...manifest.scripts }
  delete manifest.scripts.prepare
}
delete manifest.os
delete manifest.cpu
delete manifest.devDependencies

writeFileSync(join(OUT, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')

console.log(`staged ${OUT}`)
console.log(`  version: ${version}`)
console.log(`  optionalDependencies:`)
for (const name of Object.keys(optionalDependencies)) {
  const built = existsSync(join(ROOT, 'packages', name.replace('serialkit-uartd-', ''), 'package.json'))
  console.log(`    ${name}@${version}${built ? ' (built)' : ' (missing: run npm run pack:platform on that OS)'}`)
}
