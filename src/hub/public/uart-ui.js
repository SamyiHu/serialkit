/**
 * UART console UI — the one front end.
 *
 * Loaded unchanged by both carriers:
 *   • the standalone Hub page  (src/hub/public/index.html → app.js → this file)
 *   • the DSH panel            (scripts/build-dsh-client.mjs inlines this file
 *                               into dsh-plugin/client.js, which mounts it)
 *
 * No framework, no build step, no bundler: one ESM module that builds its own
 * DOM. Colours come from DSH theme tokens when they exist and fall back to a
 * light/dark palette of the same shape when they do not, so the two carriers
 * differ only by the palette their host provides.
 *
 *   import { createUartUi } from './uart-ui.js'
 *   const ui = createUartUi({ root: element, apiBase: './', locale: 'zh' })
 *   ui.destroy()
 */
export function createUartUi({ root, apiBase = './', locale = 'zh', externalUrl = null, actions = [], dense = false } = {}) {
  if (!root) throw new Error('createUartUi needs a root element')

  const uid = `u${Math.random().toString(36).slice(2, 8)}`
  const domId = (suffix) => `${uid}-${suffix}`
  let destroyed = false
  let streamRetryTimer = 0
  let streamRetries = 0
  let breakTimer = 0
  let replayGen = 0
  let macroGen = 0
  let plotLegendAt = 0
  let plotThemeCache = null
  const activeCleanups = new Set()

  const safeHref = (url) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url.trim())) return url.trim()
    return apiUrl('')
  }

  const MAX_REGEX_PATTERN = 200
  const MAX_REGEX_INPUT = 2048
  const regexCache = new Map()
  const UNSAFE_QUANTIFIER = /(\([^)]*[+*][^)]*\)|\[[^\]]+\][+*])\s*[+*{]/
  function compileSafeRegex(pattern, flags = 'i') {
    const raw = String(pattern ?? '').trim()
    if (!raw || raw.length > MAX_REGEX_PATTERN || UNSAFE_QUANTIFIER.test(raw)) return null
    const key = `${flags}\0${raw}`
    if (regexCache.has(key)) return regexCache.get(key)
    let compiled = null
    try { compiled = new RegExp(raw, flags) } catch { compiled = null }
    if (regexCache.size > 128) regexCache.clear()
    regexCache.set(key, compiled)
    return compiled
  }
  function safeRegexTest(pattern, flags, text) {
    const re = compileSafeRegex(pattern, flags)
    if (!re) return false
    const sample = text.length > MAX_REGEX_INPUT ? text.slice(0, MAX_REGEX_INPUT) : text
    re.lastIndex = 0
    return re.test(sample)
  }

  const dict = String(locale).toLowerCase().startsWith('zh') ? ZH : EN
  const t = (key, params) => {
    const template = dict[key] ?? key
    if (!params) return template
    return template.replace(/\{(\w+)\}/g, (_, name) => (params[name] === undefined ? '' : String(params[name])))
  }

  // Keep the query string: the SSE replay uses ?sinceSeq= to bound the backlog.
  const apiUrl = (path) => {
    const url = new URL(`${apiBase}${String(path).replace(/^\/+/, '')}`, document.baseURI)
    return url.pathname + url.search
  }

  // ── state ────────────────────────────────────────────────────────────────
  const state = {
    ports: [],
    connected: false,
    connectionId: null,
    ownsPort: false,
    hub: 'unknown',
    frames: [],
    filter: { dir: 'all', hex: '', text: '' },
    showAscii: true,
    showHex: true,
    follow: true,
    /** Mirror whatever connection the Hub is running, whoever opened it (the
     *  Agent included). Cleared when the operator explicitly stops monitoring. */
    autoAttach: true,
    railWidth: 236,
    asciiWidth: 220,
    sendText: '',
    sendMode: 'text',
    lineEnding: '\r\n',
    showDelta: false,
    selectedSeq: null,
    activePort: '',
    activeBaud: 0,
    recording: false,
    recordPath: '',
    unseenWhilePaused: 0,
    /** Open tool drawer inside Monitor: null | 'rules' | 'responder' */
    drawer: null,
    /** Bookmarks keyed by frame seq: { [seq]: note }. */
    bookmarks: {},
    /** Highlight / mute rules for live frames. */
    rules: [
      { id: 'r-err', enabled: true, pattern: 'ERR|FAIL|FAULT|ASSERT', mode: 'regex', action: 'red' },
      { id: 'r-warn', enabled: true, pattern: 'WARN|TIMEOUT', mode: 'regex', action: 'amber' },
    ],
    /** Binary frame field dissectors shown in the Frame Inspector. */
    fields: [],
    /** Auto-responder rules: trigger delayed TX when RX matches. */
    responder: { enabled: false, rules: [], timers: new Set(), watermarkSeq: 0 },
    replaying: false,
    cmdDraftMode: 'text',
    rulesVersion: 0,
    /** Real-time Serial Plotter state. */
    plotter: {
      paused: false,
      window: 200,
      regex: '',
      channels: new Map(), // name -> { color, hidden, points: [{ t, v }] }
      samples: 0,
      hoverX: null,
      raf: 0,
    },
    /** Running state for DTR/RTS reset/bootloader macros. */
    macroRunning: false,
    /** Sent command history for Up/Down recall in the composer. */
    cmdHistory: [],
    cmdHistIdx: -1,
    cmdDraft: '',
    /** Saved one-click commands: [{ label, text, mode }]. Persisted with the prefs. */
    quick: [],
    /** Repeat-send state: interval timer handle plus its counters. */
    auto: { on: false, timer: 0, intervalMs: 500, count: 0, sent: 0 },
    /** In-tape search: query, matched frames (newest render order) and cursor. */
    search: { query: '', hits: [], index: -1, hitSeqs: new Set(), currentSeq: null },
    signals: { dtr: true, rts: true },
    busy: false,
    stream: null,
    lastSeq: 0,
    visibleCount: 0,
    /** Frames per second for the last 60 s, oldest first (telemetry strip). */
    rate: new Array(60).fill(0),
    rxTotal: 0,
    txTotal: 0,
    timer: null,
    tab: 'monitor',
    history: { frames: [], total: 0, text: '', hex: '', loaded: false, timer: 0 },
    orchestrator: {
      available: false,
      profiles: [],
      profile: '',
      status: null,
      active: null,
      includeLowPower: false,
      running: false,
      connecting: false,
      steps: [],
      summary: null,
      total: 0,
      expanded: new Set(),
      query: '',
      timer: null,
    },
  }

  const refs = {}

  // ── helpers ──────────────────────────────────────────────────────────────
  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag)
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue
      if (key === 'class') node.className = value
      else if (key === 'text') node.textContent = value
      else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value)
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value)
      else if (key === 'value') node.value = value
      else if (key === 'checked' || key === 'disabled' || key === 'selected') node[key] = Boolean(value)
      else node.setAttribute(key, String(value))
    }
    for (const child of children.flat()) {
      if (child === undefined || child === null || child === false) continue
      node.append(child instanceof Node ? child : document.createTextNode(String(child)))
    }
    return node
  }

  const fmtTime = (iso) => {
    const date = new Date(iso)
    if (Number.isNaN(date.getTime())) return String(iso ?? '')
    const pad = (value, width = 2) => String(value).padStart(width, '0')
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
  }
  const prettyHex = (raw) => String(raw ?? '').toUpperCase().replace(/(.{2})/g, '$1 ').trim()
  const hexBytesOf = (raw) => {
    const clean = String(raw ?? '').replace(/\s+/g, '')
    if (clean.length === 0 || clean.length % 2 !== 0 || !/^[0-9A-Fa-f]+$/.test(clean)) return null
    const out = new Uint8Array(clean.length / 2)
    for (let i = 0; i < out.length; i += 1) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
    return out
  }
  /** Live protocol checksums for the Frame Inspector (Sum8, XOR8, Modbus CRC-16). */
  const checksumsOf = (raw) => {
    const bytes = hexBytesOf(raw)
    if (!bytes || bytes.length === 0) return null
    let sum = 0
    let xor = 0
    let crc = 0xffff
    for (const b of bytes) {
      sum = (sum + b) & 0xff
      xor ^= b
      crc ^= b
      for (let bit = 0; bit < 8; bit += 1) {
        crc = (crc & 1) ? ((crc >>> 1) ^ 0xa001) : (crc >>> 1)
      }
    }
    const h2 = (v) => v.toString(16).toUpperCase().padStart(2, '0')
    const crcLo = h2(crc & 0xff)
    const crcHi = h2((crc >>> 8) & 0xff)
    return { sum8: h2(sum), xor8: h2(xor), crc16: `${crcLo} ${crcHi}` }
  }
  const fmtDelta = (deltaMs) => {
    if (!Number.isFinite(deltaMs) || deltaMs < 0) return '—'
    if (deltaMs < 1000) return `+${Math.round(deltaMs)}ms`
    if (deltaMs < 60000) return `+${(deltaMs / 1000).toFixed(2)}s`
    return `+${Math.round(deltaMs / 1000)}s`
  }

  // ── plotter / rules / dissector / responder / macros pure helpers ─────────
  const PLOT_PALETTE = ['#2563eb', '#059669', '#d97706', '#dc2626', '#7c3aed', '#0891b2', '#db2777', '#4f46e5']

  /** Extract named numeric channels from a decoded line (KEY=VAL, KEY:VAL, CSV, or custom regex). */
  function parsePlotValues(text, customRegex) {
    const clean = String(text ?? '').trim()
    if (!clean) return null
    const sample = clean.length > MAX_REGEX_INPUT ? clean.slice(0, MAX_REGEX_INPUT) : clean
    const pairs = []
    if (customRegex && customRegex.trim().length > 0) {
      const re = compileSafeRegex(customRegex.trim(), 'g')
      if (!re) return null
      re.lastIndex = 0
      let m
      let idx = 0
      while ((m = re.exec(sample)) !== null && idx < 16) {
        const rawVal = m[2] ?? m[1] ?? m[0]
        const num = Number(rawVal)
        if (Number.isFinite(num)) {
          const name = m[2] !== undefined ? String(m[1]) : `ch${idx}`
          pairs.push([name, num])
          idx += 1
        }
        if (m.index === re.lastIndex) re.lastIndex += 1
      }
      return pairs.length > 0 ? pairs : null
    }
    // 1. Named key=value / key:value (e.g. TEMP=27.4C VDD=3.30V or ch0:12.5); skip semver/IP like 2.0.1
    const kvRe = /\b([A-Za-z_][A-Za-z0-9_.-]{0,19})\s*[:=]\s*([-+]?\d+(?:\.\d+)?)(?![.\d])/g
    let match
    while ((match = kvRe.exec(sample)) !== null) {
      const num = Number(match[2])
      if (Number.isFinite(num)) pairs.push([match[1], num])
    }
    if (pairs.length > 0) return pairs
    // 2. Pure CSV / whitespace numeric rows (e.g. "27.4, 3.30, 1024")
    if (/^[-+]?\d+(?:\.\d+)?(?:[\s,;]+[-+]?\d+(?:\.\d+)?)*$/.test(sample)) {
      const nums = sample.split(/[\s,;]+/).map(Number).filter(Number.isFinite)
      if (nums.length > 0 && nums.length <= 8) return nums.map((v, i) => [`ch${i}`, v])
    }
    return null
  }

  /** Match first enabled rule against a frame; cached per rulesVersion to avoid double evaluation. */
  function matchFrameRule(frame) {
    if (frame._mark) return null
    if (frame._ruleVer === state.rulesVersion) return frame._ruleTone
    const txt = frameText(frame)
    const raw = String(frame.raw ?? '').toUpperCase()
    let matched = null
    for (const rule of state.rules) {
      if (!rule.enabled || !rule.pattern) continue
      if (rule.mode === 'hex') {
        const needle = rule.pattern.replace(/\s+/g, '').toUpperCase()
        if (needle && raw.includes(needle)) { matched = rule.action; break }
      } else if (rule.mode === 'text') {
        if (txt.includes(rule.pattern)) { matched = rule.action; break }
      } else if (safeRegexTest(rule.pattern, 'i', txt)) {
        matched = rule.action
        break
      }
    }
    frame._ruleVer = state.rulesVersion
    frame._ruleTone = matched
    return matched
  }

  /** Decode user-defined binary fields for a frame in the Frame Inspector. */
  function decodeFrameFields(frame) {
    if (!Array.isArray(state.fields) || state.fields.length === 0) return []
    const bytes = hexBytesOf(frame.raw)
    if (!bytes || bytes.length === 0) return []
    const rawUpper = String(frame.raw ?? '').toUpperCase()
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const out = []
    for (const f of state.fields) {
      if (!f.name) continue
      const hdr = String(f.headerHex ?? '').replace(/\s+/g, '').toUpperCase()
      if (hdr && !rawUpper.startsWith(hdr)) continue
      const off = Number(f.offset)
      if (!Number.isInteger(off) || off < 0) continue
      let val = null
      try {
        switch (f.type) {
          case 'u8': if (off + 1 <= bytes.length) val = view.getUint8(off); break
          case 'i8': if (off + 1 <= bytes.length) val = view.getInt8(off); break
          case 'u16le': if (off + 2 <= bytes.length) val = view.getUint16(off, true); break
          case 'u16be': if (off + 2 <= bytes.length) val = view.getUint16(off, false); break
          case 'i16le': if (off + 2 <= bytes.length) val = view.getInt16(off, true); break
          case 'i16be': if (off + 2 <= bytes.length) val = view.getInt16(off, false); break
          case 'u32le': if (off + 4 <= bytes.length) val = view.getUint32(off, true); break
          case 'u32be': if (off + 4 <= bytes.length) val = view.getUint32(off, false); break
          case 'f32le': if (off + 4 <= bytes.length) val = view.getFloat32(off, true); break
          case 'hex': if (off + 1 <= bytes.length) val = '0x' + bytes[off].toString(16).toUpperCase().padStart(2, '0'); break
          default: break
        }
      } catch { val = null }
      if (val === null) continue
      if (typeof val === 'number') {
        const scale = Number(f.scale)
        const scaled = Number.isFinite(scale) && scale !== 0 ? val * scale : val
        const pretty = Number.isInteger(scaled) ? String(scaled) : Number(scaled.toFixed(4)).toString()
        out.push({ name: f.name, value: f.unit ? `${pretty} ${f.unit}` : pretty })
      } else {
        out.push({ name: f.name, value: String(val) })
      }
    }
    return out
  }

  /** Expand {CRC16} / {SUM8} / {XOR8} placeholders in a HEX auto-reply template. */
  function expandResponderHex(template) {
    const trimmed = String(template ?? '').trim()
    const tokenMatch = trimmed.match(/\{(CRC16|SUM8|XOR8)\}\s*$/i)
    if (!tokenMatch) {
      const clean = trimmed.replace(/\s+/g, '').toUpperCase()
      return hexBytesOf(clean) ? clean : ''
    }
    const prefix = trimmed.slice(0, tokenMatch.index).replace(/\s+/g, '').toUpperCase()
    if (!hexBytesOf(prefix)) return ''
    const cks = checksumsOf(prefix)
    if (!cks) return ''
    const kind = tokenMatch[1].toUpperCase()
    const suffix = kind === 'CRC16' ? cks.crc16.replace(/\s+/g, '') : kind === 'SUM8' ? cks.sum8 : cks.xor8
    return prefix + suffix
  }

  /** Built-in hardware reset / bootloader DTR+RTS sequences. */
  const RESET_MACROS = [
    {
      id: 'rts-reset',
      labelKey: 'macroRtsReset',
      hintKey: 'macroRtsResetHint',
      steps: [{ rts: true, waitMs: 100 }, { rts: false, waitMs: 0 }],
    },
    {
      id: 'esp32-boot',
      labelKey: 'macroEsp32',
      hintKey: 'macroEsp32Hint',
      steps: [
        { dtr: false, rts: true, waitMs: 100 },
        { dtr: true, rts: false, waitMs: 60 },
        { dtr: false, waitMs: 0 },
      ],
    },
    {
      id: 'stm32-isp',
      labelKey: 'macroStm32',
      hintKey: 'macroStm32Hint',
      steps: [
        { dtr: true, rts: true, waitMs: 100 },
        { rts: false, waitMs: 0 },
      ],
    },
    {
      id: 'break-wake',
      labelKey: 'macroBreakWake',
      hintKey: 'macroBreakWakeHint',
      steps: [{ break: true, waitMs: 60 }, { break: false, waitMs: 0 }],
    },
  ]

  /** Format a frame (with surrounding context) or bookmarked frames as clean Markdown for an AI Agent. */
  function formatAgentMarkdown(targetFrame) {
    const lines = []
    const portLabel = state.activePort || state.port || 'unknown'
    const baudLabel = state.activeBaud || state.baud || ''
    lines.push(`### UART Diagnostic Snapshot`)
    lines.push(`- **Link**: \`${portLabel}\` @ \`${baudLabel}\` · encoding=\`${state.encoding}\` · protocol=\`${state.protocol}\``)
    if (targetFrame) {
      const cks = checksumsOf(targetFrame.raw)
      const note = state.bookmarks[targetFrame.seq]
      const decoded = decodeFrameFields(targetFrame)
      lines.push(`- **Target Frame**: \`#${targetFrame.seq}\` \`${String(targetFrame.direction ?? '').toUpperCase()}\` \`${targetFrame._time ?? fmtTime(targetFrame.timestamp)}\` (${fmtDelta(targetFrame._deltaMs)}, ${targetFrame.length}B)`)
      if (note) lines.push(`- **Bookmark Note**: ${note}`)
      if (cks) lines.push(`- **Checksums**: Sum8=\`0x${cks.sum8}\`, XOR=\`0x${cks.xor8}\`, Modbus CRC16=\`${cks.crc16}\``)
      if (decoded.length > 0) lines.push(`- **Decoded Fields**: ${decoded.map((d) => `${d.name}=\`${d.value}\``).join(', ')}`)
      lines.push(`- **HEX**: \`${frameHex(targetFrame)}\``)
      lines.push(`- **Text**: \`${frameText(targetFrame)}\``)
      const idx = state.frames.findIndex((f) => f.seq === targetFrame.seq)
      if (idx >= 0) {
        const slice = state.frames.slice(Math.max(0, idx - 3), Math.min(state.frames.length, idx + 4))
        lines.push('', '#### Surrounding Context', '```text')
        for (const f of slice) {
          if (f._mark) {
            lines.push(`--- MARK ${f._time}: ${f.data} ---`)
            continue
          }
          const marker = f.seq === targetFrame.seq ? '>>>' : '   '
          lines.push(`${marker} #${String(f.seq).padEnd(4)} ${f._time} ${String(f.direction).toUpperCase()} (${f.length}B) ${frameHex(f)}  | ${frameText(f)}`)
        }
        lines.push('```')
      }
    } else {
      const marked = state.frames.filter((f) => f._mark || state.bookmarks[f.seq] !== undefined)
      const list = marked.length > 0 ? marked : currentFrames().slice(-20)
      lines.push(`- **Scope**: ${marked.length > 0 ? `${marked.length} bookmarked frame(s)` : `last ${list.length} visible frame(s)`}`)
      lines.push('', '```text')
      for (const f of list) {
        if (f._mark) {
          lines.push(`--- MARK ${f._time}: ${f.data} ---`)
          continue
        }
        const note = state.bookmarks[f.seq] ? `  // ${state.bookmarks[f.seq]}` : ''
        lines.push(`#${String(f.seq).padEnd(4)} ${f._time} ${String(f.direction).toUpperCase()} (${f.length}B) ${frameHex(f)}  | ${frameText(f)}${note}`)
      }
      lines.push('```')
    }
    return lines.join('\n')
  }
  /**
   * Printable form of the DECODED text.
   *
   * This used to keep only 0x20-0x7E and dot everything else, which silently
   * destroyed every non-ASCII payload: a GBK/UTF-8 frame decoded to 中文 was
   * shown as "..". Keep any character the terminal can render (CJK, accented
   * letters, symbols) and only substitute real control characters.
   */
  const asciiOf = (text) => {
    let out = ''
    for (const character of String(text ?? '')) {
      const code = character.codePointAt(0)
      // C0/C1 controls, DEL, and the replacement char become dots.
      const control = code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0xfffd
      out += control ? '.' : character
    }
    return out
  }
  const errorText = (error) => (error instanceof Error ? error.message : String(error))

  /** Clipboard write with a fallback for non-secure contexts / denied API. */
  async function copyText(text) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      } else {
        const area = document.createElement('textarea')
        area.value = text
        area.style.cssText = 'position:fixed;left:-9999px;top:0'
        document.body.append(area)
        area.select()
        document.execCommand('copy')
        area.remove()
      }
      notify({ tone: 'ok', text: t('copied', { count: text.length }) })
    } catch (error) {
      notify({ tone: 'error', text: t('copyFailed', { reason: errorText(error) }) })
    }
  }

  /**
   * Bytes → displayable text for the ASCII column.
   *
   * `frame.data` is already decoded by the backend using the connection's
   * encoding — but a connection opened with `encoding: "hex"` (the Orchestrator profile
   * path does exactly that) hands back a HEX STRING, not text. Rendering that
   * verbatim printed hex twice and hid the actual message.
   *
   * So: when `data` is the same hex string as `raw`, decode `raw` to UTF-8 for
   * display. The HEX column keeps showing the true bytes.
   */
  const textOf = (frame) => {
    const data = String(frame?.data ?? '')
    const raw = String(frame?.raw ?? '')
    const looksHex = data.length > 0 && /^[0-9A-Fa-f]+$/.test(data) && data.length === raw.length
    if (!looksHex || raw.length % 2 !== 0) return asciiOf(data)
    try {
      const bytes = new Uint8Array(raw.length / 2)
      for (let i = 0; i < bytes.length; i += 1) bytes[i] = parseInt(raw.slice(i * 2, i * 2 + 2), 16)
      return asciiOf(new TextDecoder('utf-8', { fatal: false }).decode(bytes))
    } catch {
      return asciiOf(data)
    }
  }

  async function readJson(path) {
    const response = await fetch(apiUrl(path), { headers: { accept: 'application/json' }, credentials: 'same-origin' })
    const payload = await response.json().catch(() => null)
    if (!response.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`)
    return payload
  }

  async function postJson(path, body) {
    const response = await fetch(apiUrl(path), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body ?? {}),
      credentials: 'same-origin',
    })
    const payload = await response.json().catch(() => null)
    if (!response.ok || payload?.ok === false) throw new Error(payload?.error ?? `HTTP ${response.status}`)
    return payload
  }

  // ── styles ───────────────────────────────────────────────────────────────
  const STYLE_ID = 'uart-ui-style'
  function ensureStyle() {
    const existing = document.getElementById(STYLE_ID)
    if (existing) return existing
    const style = document.createElement('style')
    style.id = STYLE_ID
    style.textContent = CSS
    document.head.append(style)
    return style
  }

  // ── skeleton ─────────────────────────────────────────────────────────────
  ensureStyle()
  root.classList.add('uart-root')
  if (dense) root.classList.add('is-embedded')
  root.textContent = ''

  refs.chip = el('span', { class: 'uart-chip' }, el('span', { class: 'uart-dot' }), el('span', { text: '…' }))
  refs.session = el('span', { class: 'uart-chip', style: { display: 'none' } })

  // tabs -------------------------------------------------------------------
  refs.tabMonitor = el('button', { class: 'uart-tab is-active', role: 'tab', 'aria-selected': 'true', 'data-tab': 'monitor', type: 'button', text: t('tabMonitor'), onclick: () => setTab('monitor') })
  refs.tabPlotter = el('button', { class: 'uart-tab', role: 'tab', 'aria-selected': 'false', 'data-tab': 'plotter', type: 'button', text: t('tabPlotter'), onclick: () => setTab('plotter') })
  refs.tabOrchestrator = el('button', { class: 'uart-tab', role: 'tab', 'aria-selected': 'false', 'data-tab': 'orchestrator', type: 'button', text: t('tabOrchestrator'), onclick: () => setTab('orchestrator') })
  refs.tabHistory = el('button', { class: 'uart-tab', role: 'tab', 'aria-selected': 'false', 'data-tab': 'history', type: 'button', text: t('tabHistory'), onclick: () => setTab('history') })
  refs.tabCapture = el('button', { class: 'uart-tab', role: 'tab', 'aria-selected': 'false', 'data-tab': 'capture', type: 'button', text: t('tabCapture'), onclick: () => setTab('capture') })
  refs.tabs = el('div', { class: 'uart-tabs', role: 'tablist' }, refs.tabMonitor, refs.tabPlotter, refs.tabOrchestrator, refs.tabHistory, refs.tabCapture)

  refs.externalLink = el('a', {
    class: 'uart-link',
    href: safeHref(externalUrl),
    target: '_blank',
    rel: 'noreferrer',
    text: t('openInBrowser'),
  })

  const header = el(
    'div',
    { class: 'uart-header' },
    el(
      'div',
      { class: 'uart-heading' },
      el('h1', { class: 'uart-title', text: t('title') }),
    ),
    refs.tabs,
    el('span', { class: 'uart-spacer' }),
    el(
      'div',
      { class: 'uart-head-actions' },
      refs.chip,
      refs.session,
      el('span', { class: 'uart-vsep' }),
      refs.externalLink,
      el('button', { class: 'uart-link', type: 'button', text: t('refresh'), onclick: () => { loadPorts(); attachIfNeeded(true) } }),
      ...(Array.isArray(actions) ? actions : []),
    ),
  )

  refs.banner = el('div', { class: 'uart-banner', role: 'alert', style: { display: 'none' } })
  refs.toast = el('div', { class: 'uart-toast', role: 'status', 'aria-live': 'polite', style: { display: 'none' } })
  /** Persistent ownership strip: the Agent holds the port, so inputs are locked. */
  refs.owner = el('div', { class: 'uart-banner is-agent', role: 'status', style: { display: 'none' } })

  // rail --------------------------------------------------------------------
  refs.port = el('input', {
    class: 'uart-input',
    id: domId('path'),
    list: domId('port-list'),
    placeholder: t('portPlaceholder'),
    'aria-label': t('sectionPort'),
    oninput: (event) => { state.port = event.target.value; sync() },
  })
  refs.portList = el('datalist', { id: domId('port-list') })
  refs.baud = el('select', { class: 'uart-select', id: domId('baud'), onchange: (event) => { state.baud = event.target.value } })
  for (const rate of [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600]) {
    refs.baud.append(el('option', { value: String(rate), text: String(rate) }))
  }
  refs.encoding = el('select', {
    class: 'uart-select',
    id: domId('encoding'),
    onchange: (event) => {
      state.encoding = event.target.value
      applyEncoding()
    },
  })
  for (const encoding of ['utf8', 'ascii', 'latin1', 'gbk', 'hex', 'base64']) {
    refs.encoding.append(el('option', { value: encoding, text: encoding }))
  }
  refs.dataBits = el('select', { class: 'uart-select', id: domId('data-bits'), onchange: (event) => { state.dataBits = event.target.value } })
  for (const bits of [8, 7, 6, 5]) refs.dataBits.append(el('option', { value: String(bits), text: String(bits) }))
  refs.parity = el('select', { class: 'uart-select', id: domId('parity'), onchange: (event) => { state.parity = event.target.value } })
  for (const parity of ['none', 'even', 'odd']) refs.parity.append(el('option', { value: parity, text: parity }))
  refs.stopBits = el('select', { class: 'uart-select', id: domId('stop-bits'), onchange: (event) => { state.stopBits = event.target.value } })
  for (const bits of [1, 2]) refs.stopBits.append(el('option', { value: String(bits), text: String(bits) }))
  refs.protocol = el('select', {
    class: 'uart-select',
    id: domId('protocol'),
    title: t('protocolHint'),
    onchange: (event) => {
      state.protocol = event.target.value
      applyProtocol()
    },
  })
  for (const protocol of ['line', 'raw', 'delimiter', 'modbus-rtu', 'hex-frame', 'slip']) {
    refs.protocol.append(el('option', { value: protocol, text: protocol }))
  }

  refs.connect = el('button', { class: 'uart-button is-primary is-block', type: 'button', 'data-action': 'connect', text: t('connect'), onclick: connect })
  refs.stop = el('button', { class: 'uart-button is-block', type: 'button', text: t('stopMonitor'), onclick: stopMonitoring, style: { display: 'none' } })
  refs.close = el('button', { class: 'uart-button is-danger is-block', type: 'button', text: t('closePort'), style: { display: 'none' }, onclick: closePort })

  refs.dtr = el('div', { class: 'uart-seg' })
  refs.dtrBtns = [false, true].map((value) =>
    el('button', {
      class: 'uart-seg-button',
      type: 'button',
      text: value ? '1' : '0',
      onclick: () => setSignal({ dtr: value }),
    }),
  )
  refs.dtr.append(...refs.dtrBtns)
  refs.rts = el('div', { class: 'uart-seg' })
  refs.rtsBtns = [false, true].map((value) =>
    el('button', {
      class: 'uart-seg-button',
      type: 'button',
      text: value ? '1' : '0',
      onclick: () => setSignal({ rts: value }),
    }),
  )
  refs.rts.append(...refs.rtsBtns)
  refs.break = el('button', {
    class: 'uart-button is-block',
    type: 'button',
    text: t('breakPulse'),
    onclick: async () => {
      await setSignal({ break: true })
      clearTimeout(breakTimer)
      breakTimer = setTimeout(() => {
        breakTimer = 0
        if (!destroyed && state.connected) setSignal({ break: false })
      }, 60)
    },
  })

  refs.macroBtns = RESET_MACROS.map((macro) =>
    el('button', {
      class: 'uart-button is-compact uart-macro-btn',
      type: 'button',
      'data-macro': macro.id,
      text: t(macro.labelKey),
      title: t(macro.hintKey),
      onclick: () => runResetMacro(macro),
    }),
  )
  refs.macroGrid = el('div', { class: 'uart-macro-grid' }, ...refs.macroBtns)

  refs.portRefresh = el('button', {
    class: 'uart-button is-quiet uart-port-refresh',
    type: 'button',
    text: '↻',
    title: t('refreshPorts'),
    'aria-label': t('refreshPorts'),
    onclick: () => loadPorts(true),
  })
  refs.liveEncodingTag = el('span', { class: 'uart-live-tag', text: t('liveTag'), style: { display: 'none' } })
  refs.portHelp = el(
    'details',
    { class: 'uart-port-help', style: { display: 'none' } },
    el('summary', { class: 'uart-summary uart-port-help-title', text: t('noPortsHelpTitle') }),
    el(
      'ul',
      { class: 'uart-port-help-list' },
      el('li', { text: t('noPortsTipCable') }),
      el('li', { text: t('noPortsTipDriver') }),
      el('li', { text: t('noPortsTipPerm') }),
    ),
  )
  refs.rail = el(
    'div',
    { class: 'uart-card uart-rail' },
    el(
      'div',
      { class: 'uart-group uart-port-group' },
      el('p', { class: 'uart-group-title', text: t('sectionPort') }),
      el('div', { class: 'uart-field uart-port-field' }, el('div', { class: 'uart-port-input-row' }, refs.port, refs.portRefresh), refs.portList),
      refs.portHelp,
      el(
        'div',
        { class: 'uart-row2' },
        el('div', { class: 'uart-field' }, el('label', { class: 'uart-label', for: domId('baud'), text: t('baud') }), refs.baud),
        el('div', { class: 'uart-field' }, el('label', { class: 'uart-label uart-label-row', for: domId('encoding') }, t('encoding'), refs.liveEncodingTag), refs.encoding),
      ),
      el(
        'details',
        { class: 'uart-advanced' },
        el('summary', { class: 'uart-summary', text: t('advanced') }),
        el(
          'div',
          { class: 'uart-row2', style: { marginTop: '8px' } },
          el('div', { class: 'uart-field' }, el('label', { class: 'uart-label', for: domId('data-bits'), text: t('dataBits') }), refs.dataBits),
          el('div', { class: 'uart-field' }, el('label', { class: 'uart-label', for: domId('parity'), text: t('parity') }), refs.parity),
          el('div', { class: 'uart-field' }, el('label', { class: 'uart-label', for: domId('stop-bits'), text: t('stopBits') }), refs.stopBits),
          el('div', { class: 'uart-field' }, el('label', { class: 'uart-label', for: domId('protocol'), text: t('protocol') }), refs.protocol),
        ),
      ),
      refs.connect,
      refs.stop,
      refs.close,
    ),
    el(
      'details',
      { class: 'uart-group uart-signal-group', open: true },
      el('summary', { class: 'uart-summary uart-group-title', text: t('sectionSignal') }),
      el('div', { class: 'uart-signal-body' },
        el('div', { class: 'uart-signal-row' }, el('span', { class: 'uart-signal-name', text: t('dtr') }), refs.dtr),
        el('div', { class: 'uart-signal-row' }, el('span', { class: 'uart-signal-name', text: t('rts') }), refs.rts),
        refs.break,
        el('p', { class: 'uart-group-title uart-sub-title', text: t('sectionMacros') }),
        refs.macroGrid,
      ),
    ),
  )
  const rail = refs.rail

  // tape --------------------------------------------------------------------
  refs.dir = el('select', { class: 'uart-select', 'aria-label': t('filterAll'), onchange: (event) => { state.filter.dir = event.target.value; renderTape() } })
  refs.dir.append(
    el('option', { value: 'all', text: t('filterAll') }),
    el('option', { value: 'rx', text: t('filterRx') }),
    el('option', { value: 'tx', text: t('filterTx') }),
  )
  refs.filterHex = el('input', {
    class: 'uart-input',
    placeholder: t('filterHex'),
    oninput: (event) => { state.filter.hex = event.target.value; renderTape() },
  })
  refs.filterText = el('input', {
    class: 'uart-input',
    placeholder: t('filterText'),
    oninput: (event) => { state.filter.text = event.target.value; renderTape() },
  })
  refs.ascii = el('input', {
    type: 'checkbox',
    checked: true,
    onchange: (event) => { state.showAscii = event.target.checked; renderTape(); savePrefs() },
  })
  refs.hexToggle = el('button', {
    class: 'uart-hex-toggle',
    type: 'button',
    text: t('hex'),
    title: t('toggleHex'),
    onclick: () => { state.showHex = !state.showHex; syncHexToggle(); renderTape(); savePrefs() },
  })
  refs.deltaToggle = el('button', {
    class: 'uart-hex-toggle is-off',
    type: 'button',
    text: 'Δt',
    title: t('toggleDelta'),
    onclick: () => { state.showDelta = !state.showDelta; syncDeltaToggle(); renderTape(); savePrefs() },
  })
  refs.follow = el('input', {
    type: 'checkbox',
    checked: true,
    onchange: (event) => {
      state.follow = event.target.checked
      if (state.follow) {
        state.unseenWhilePaused = 0
        syncJumpBottom()
        refs.tape.scrollTop = refs.tape.scrollHeight
      }
    },
  })
  refs.record = el('button', {
    class: 'uart-button is-quiet is-compact uart-tool-btn uart-record-btn',
    type: 'button',
    'data-action': 'record-log',
    text: t('recordStart'),
    title: t('recordHint'),
    onclick: () => toggleRecord(),
  })
  refs.exportHtml = el('button', {
    class: 'uart-button is-quiet is-compact',
    type: 'button',
    'data-action': 'export-html',
    text: t('exportHtml'),
    title: t('exportHtmlHint'),
    onclick: () => exportHtmlReport(),
  })
  refs.count = el('span', { class: 'uart-count', text: t('frameCount', { count: 0 }) })
  refs.copyAll = el('button', {
    class: 'uart-button is-quiet is-compact',
    type: 'button',
    text: t('copyAll'),
    title: t('copyAllHint'),
    onclick: () => {
      const visible = currentFrames()
      if (visible.length === 0) return
      copyText(visible.map(frameText).join('\n'))
    },
  })
  refs.clear = el('button', {
    class: 'uart-button is-quiet is-compact is-danger-hover',
    type: 'button',
    text: t('clear'),
    onclick: () => {
      state.frames = []
      // Keep state.lastSeq intact so SSE reconnects do not replay cleared frames.
      state.bookmarks = {}
      state.selectedSeq = null
      state.unseenWhilePaused = 0
      state.rate.fill(0)
      state.rxTotal = 0
      state.txTotal = 0
      clearSearch()
      renderTelemetry()
    },
  })
  refs.exportCsv = el('button', {
    class: 'uart-button is-quiet is-compact',
    type: 'button',
    text: t('exportCsv'),
    'data-action': 'export-csv',
    title: t('exportHint'),
    onclick: () => exportFrames('csv'),
  })
  refs.exportJson = el('button', {
    class: 'uart-button is-quiet is-compact',
    type: 'button',
    text: t('exportJson'),
    'data-action': 'export-json',
    title: t('exportHint'),
    onclick: () => exportFrames('json'),
  })
  refs.replay = el('button', {
    class: 'uart-button is-quiet is-compact',
    type: 'button',
    text: t('replay'),
    'data-action': 'replay',
    title: t('replayHint'),
    onclick: () => pickReplayFile(),
  })
  refs.replayInput = el('input', {
    type: 'file',
    accept: '.json',
    style: { display: 'none' },
    onchange: (event) => { replayFile(event.target.files?.[0] ?? null); event.target.value = '' },
  })

  refs.rateLabel = el('span', { class: 'uart-rate', text: '0/s' })
  // Direction totals, as text. A full-width RX bar used to sit here and read
  // like a progress bar ("is it 100% done?"), when it only meant "no TX yet".
  refs.rxCount = el('span', { class: 'uart-tally is-rx', text: t('tallyRx', { count: 0 }) })
  refs.txCount = el('span', { class: 'uart-tally is-tx', text: t('tallyTx', { count: 0 }) })
  refs.tally = el('span', { class: 'uart-tally-group' }, refs.rxCount, refs.txCount)

  // In-tape search: highlight matches, jump between them with Enter/Shift+Enter.
  refs.searchInput = el('input', {
    class: 'uart-input uart-search-input',
    type: 'search',
    placeholder: t('searchPlaceholder'),
    oninput: (event) => { state.search.query = event.target.value; runSearch() },
    onkeydown: (event) => {
      if (event.key === 'Enter') {
        event.preventDefault()
        jumpSearch(event.shiftKey ? -1 : 1)
      } else if (event.key === 'Escape') {
        event.preventDefault()
        clearSearch()
      }
    },
  })
  refs.searchPrev = el('button', {
    class: 'uart-button is-quiet', type: 'button', text: '↑', title: t('searchPrev'),
    onclick: () => jumpSearch(-1),
  })
  refs.searchNext = el('button', {
    class: 'uart-button is-quiet', type: 'button', text: '↓', title: t('searchNext'),
    onclick: () => jumpSearch(1),
  })
  refs.searchCount = el('span', { class: 'uart-search-count', text: '' })

  refs.rulesToggle = el('button', {
    class: 'uart-button is-quiet is-compact uart-tool-btn',
    type: 'button',
    'data-action': 'toggle-rules',
    text: t('rulesBtn'),
    title: t('rulesHint'),
    onclick: () => toggleDrawer('rules'),
  })
  refs.responderToggle = el('button', {
    class: 'uart-button is-quiet is-compact uart-tool-btn',
    type: 'button',
    'data-action': 'toggle-responder',
    text: t('responderBtn'),
    title: t('responderHint'),
    onclick: () => toggleDrawer('responder'),
  })
  refs.addMark = el('button', {
    class: 'uart-button is-quiet is-compact',
    type: 'button',
    'data-action': 'add-mark',
    text: t('addMark'),
    title: t('addMarkHint'),
    onclick: () => insertMark(),
  })
  refs.copyAgent = el('button', {
    class: 'uart-button is-quiet is-compact',
    type: 'button',
    'data-action': 'copy-agent',
    text: t('copyAgent'),
    title: t('copyAgentHint'),
    onclick: () => copyText(formatAgentMarkdown(null)),
  })

  const tapeHead = el(
    'div',
    { class: 'uart-tape-head' },
    el(
      'div',
      { class: 'uart-tape-row' },
      refs.dir,
      refs.filterHex,
      refs.filterText,
      el('span', { class: 'uart-vsep' }),
      el('div', { class: 'uart-search-group' }, refs.searchInput, refs.searchCount, refs.searchPrev, refs.searchNext),
      el('span', { class: 'uart-spacer' }),
      refs.rulesToggle,
      refs.responderToggle,
      refs.record,
      el('span', { class: 'uart-vsep' }),
      el(
        'details',
        { class: 'uart-menu' },
        el('summary', { class: 'uart-button is-quiet is-compact uart-menu-btn', text: t('moreMenu') }),
        el(
          'div',
          { class: 'uart-menu-pop' },
          refs.copyAll,
          refs.copyAgent,
          refs.exportCsv,
          refs.exportJson,
          refs.exportHtml,
          refs.replay,
        ),
      ),
      refs.clear,
    ),
    el(
      'div',
      { class: 'uart-tape-row uart-tape-meta' },
      el('span', { class: 'uart-telemetry' }, refs.rateLabel, refs.tally),
      el('span', { class: 'uart-vsep' }),
      refs.count,
      el('span', { class: 'uart-spacer' }),
      refs.addMark,
      el('span', { class: 'uart-vsep' }),
      refs.deltaToggle,
      refs.hexToggle,
      el('label', { class: 'uart-toggle' }, refs.ascii, t('ascii')),
      el('label', { class: 'uart-toggle' }, refs.follow, t('follow')),
    ),
  )

  refs.drawer = el('div', { class: 'uart-drawer', style: { display: 'none' } })
  refs.tapeCols = el('div', { class: 'uart-tape-cols' })
  refs.tape = el('div', {
    class: 'uart-tape',
    onscroll: () => {
      const gap = refs.tape.scrollHeight - refs.tape.scrollTop - refs.tape.clientHeight
      if (gap > 40 && state.follow) {
        state.follow = false
        refs.follow.checked = false
        syncJumpBottom()
      } else if (gap <= 12 && !state.follow) {
        state.follow = true
        refs.follow.checked = true
        state.unseenWhilePaused = 0
        syncJumpBottom()
      }
    },
  })
  refs.jumpBottom = el('button', {
    class: 'uart-jump-bottom',
    type: 'button',
    style: { display: 'none' },
    onclick: () => {
      state.follow = true
      refs.follow.checked = true
      state.unseenWhilePaused = 0
      refs.tape.scrollTop = refs.tape.scrollHeight
      syncJumpBottom()
    },
  })
  refs.inspector = el('div', { class: 'uart-inspector', style: { display: 'none' } })
  const tapeWrap = el('div', { class: 'uart-tape-wrap' }, refs.tape, refs.jumpBottom)
  const tapeCard = el('div', { class: 'uart-card uart-tape-card' }, tapeHead, refs.drawer, refs.tapeCols, tapeWrap, refs.inspector)
  // composer ----------------------------------------------------------------
  refs.sendText = el('textarea', {
    class: 'uart-textarea',
    placeholder: t('sendPlaceholder'),
    oninput: (event) => {
      state.sendText = event.target.value
      state.cmdHistIdx = -1
      syncSend()
    },
    onkeydown: (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault()
        send()
        return
      }
      if (event.key === 'ArrowUp' && state.cmdHistory.length > 0 && !event.shiftKey) {
        const atStart = refs.sendText.selectionStart === 0 && refs.sendText.selectionEnd === 0
        if (atStart || state.sendText.length === 0) {
          event.preventDefault()
          if (state.cmdHistIdx === -1) {
            state.cmdDraft = state.sendText
            state.cmdDraftMode = state.sendMode
          }
          state.cmdHistIdx = Math.min(state.cmdHistory.length - 1, state.cmdHistIdx + 1)
          const item = state.cmdHistory[state.cmdHistIdx]
          state.sendText = item.text
          if (item.mode === 'hex' || item.mode === 'text') setSendMode(item.mode)
          refs.sendText.value = state.sendText
          syncSend()
        }
      } else if (event.key === 'ArrowDown' && state.cmdHistIdx >= 0 && !event.shiftKey) {
        const atEnd = refs.sendText.selectionStart === refs.sendText.value.length
        if (atEnd) {
          event.preventDefault()
          state.cmdHistIdx -= 1
          if (state.cmdHistIdx < 0) {
            state.sendText = state.cmdDraft
            setSendMode(state.cmdDraftMode)
          } else {
            const item = state.cmdHistory[state.cmdHistIdx]
            state.sendText = item.text
            if (item.mode === 'hex' || item.mode === 'text') setSendMode(item.mode)
          }
          refs.sendText.value = state.sendText
          syncSend()
        }
      }
    },
  })
  refs.sendModeSeg = el('div', { class: 'uart-seg uart-send-mode' })
  refs.sendModeBtns = ['text', 'hex'].map((mode) =>
    el('button', {
      class: `uart-seg-button${mode === 'text' ? ' is-active' : ''}`,
      type: 'button',
      'data-send-mode': mode,
      text: mode === 'text' ? t('sendModeText') : 'HEX',
      onclick: () => setSendMode(mode),
    }),
  )
  refs.sendModeSeg.append(...refs.sendModeBtns)
  refs.sendError = el('span', { class: 'uart-send-error', role: 'alert', style: { display: 'none' } })
  refs.lineEnding = el('select', { class: 'uart-select', id: domId('line-ending'), style: { width: '76px' }, onchange: (event) => { state.lineEnding = event.target.value; syncSend() } })
  refs.lineEnding.append(el('option', { value: '\r\n', text: 'CRLF' }), el('option', { value: '\n', text: 'LF' }), el('option', { value: '', text: t('none') }))
  refs.send = el('button', { class: 'uart-button is-primary uart-send-btn', type: 'button', text: t('send'), onclick: send })

  /** Non-blocking inline prompt modal (works in Electron / DSH Desktop where window.prompt is unavailable). */
  function promptModal({ title, defaultValue = '', placeholder = '' }) {
    return new Promise((resolve) => {
      const existing = root.querySelector('.uart-modal-backdrop')
      if (existing) existing.remove()
      const input = el('input', {
        class: 'uart-input uart-modal-input',
        type: 'text',
        value: defaultValue,
        placeholder,
      })
      const finish = (value) => {
        backdrop.remove()
        resolve(value)
      }
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') { event.preventDefault(); finish(input.value) }
        else if (event.key === 'Escape') { event.preventDefault(); finish(null) }
      })
      const backdrop = el(
        'div',
        {
          class: 'uart-modal-backdrop',
          onclick: (event) => { if (event.target === backdrop) finish(null) },
        },
        el(
          'div',
          { class: 'uart-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
          el('div', { class: 'uart-modal-title', text: title }),
          input,
          el(
            'div',
            { class: 'uart-modal-actions' },
            el('button', { class: 'uart-button is-quiet', type: 'button', text: t('modalCancel'), onclick: () => finish(null) }),
            el('button', { class: 'uart-button is-primary', type: 'button', text: t('modalConfirm'), onclick: () => finish(input.value) }),
          ),
        ),
      )
      root.append(backdrop)
      input.focus()
      input.select()
    })
  }

  // Quick commands: one-click presets, saved with the other prefs.
  refs.quickBar = el('div', { class: 'uart-quick' })
  refs.quickAdd = el('button', {
    class: 'uart-quick-add',
    type: 'button',
    text: '+',
    title: t('quickAddHint'),
    onclick: async () => {
      const text = state.sendText.trim()
      if (text.length === 0) {
        notify({ tone: 'info', text: t('quickNeedText') })
        return
      }
      const label = await promptModal({ title: t('quickLabelPrompt'), defaultValue: text.slice(0, 24) })
      if (label === null || destroyed) return
      state.quick.unshift({ label: label.trim() || text.slice(0, 24), text, mode: state.sendMode })
      state.quick = state.quick.slice(0, 24)
      savePrefs()
      renderQuick()
    },
  })

  // Repeat send: interval + optional count, start/stop in place.
  refs.autoInterval = el('input', {
    class: 'uart-input',
    type: 'number',
    min: '20',
    step: '10',
    value: '500',
    style: { width: '78px' },
    oninput: (event) => { state.auto.intervalMs = Math.max(20, Number(event.target.value) || 500) },
  })
  refs.autoCount = el('input', {
    class: 'uart-input',
    type: 'number',
    min: '0',
    step: '1',
    value: '0',
    style: { width: '68px' },
    placeholder: '∞',
    oninput: (event) => { state.auto.count = Math.max(0, Number(event.target.value) || 0) },
  })
  refs.autoToggle = el('button', {
    class: 'uart-button',
    type: 'button',
    text: t('autoStart'),
    onclick: () => (state.auto.on ? stopAuto() : startAuto()),
  })

  const composer = el(
    'div',
    { class: 'uart-card uart-send-card' },
    refs.quickBar,
    el(
      'div',
      { class: 'uart-composer' },
      refs.sendText,
      refs.send,
    ),
    el(
      'div',
      { class: 'uart-composer-foot' },
      refs.sendModeSeg,
      el('div', { class: 'uart-composer-ending' },
        el('label', { class: 'uart-label', for: domId('line-ending'), text: t('lineEnding') }),
        refs.lineEnding,
      ),
      refs.sendError,
      el('div', { class: 'uart-auto-row' },
        el('label', { class: 'uart-label', text: t('autoInterval') }),
        refs.autoInterval,
        el('label', { class: 'uart-label', text: t('autoCount') }),
        refs.autoCount,
        refs.autoToggle,
      ),
      el('span', { class: 'uart-hint', text: t('sendHint') }),
    ),
    refs.replayInput,
  )

  // orchestrator ---------------------------------------------------------------------
  refs.orchestratorProfile = el('select', { class: 'uart-select', id: domId('orchestrator-profile'), onchange: (event) => { state.orchestrator.profile = event.target.value; selectOrchestratorProfile() } })
  refs.orchestratorPort = el('input', { class: 'uart-input', list: domId('port-list'), placeholder: t('portPlaceholder'), oninput: (event) => { state.orchestratorPort = event.target.value; syncOrchestrator() } })
  refs.orchestratorBaud = el('input', { class: 'uart-input', type: 'number', min: '110', step: '1', placeholder: t('orchestratorBaudAuto'), oninput: (event) => { state.orchestratorBaud = event.target.value } })
  refs.orchestratorDesc = el('p', { class: 'uart-orchestrator-desc' })
  refs.orchestratorMeta = el('p', { class: 'uart-orchestrator-meta' })
  refs.orchestratorTarget = el('p', { class: 'uart-orchestrator-target' })
  refs.orchestratorConnect = el('button', { class: 'uart-button is-primary is-block', type: 'button', text: t('orchestratorConnect'), onclick: connectOrchestrator })
  refs.orchestratorDisconnect = el('button', { class: 'uart-button is-danger is-block', type: 'button', text: t('orchestratorDisconnect'), style: { display: 'none' }, onclick: disconnectOrchestrator })
  refs.orchestratorStatus = el('div', { class: 'uart-orchestrator-kv' })
  refs.orchestratorSummary = el('span', { class: 'uart-count' })
  refs.orchestratorProgress = el('div', { class: 'uart-orchestrator-progress', style: { display: 'none' } })
  refs.orchestratorCopyReport = el('button', {
    class: 'uart-button is-quiet',
    type: 'button',
    text: t('orchestratorCopyReport'),
    title: t('orchestratorCopyReportHint'),
    onclick: () => {
      if (state.orchestrator.steps.length === 0) return
      copyText(orchestratorReport())
    },
  })
  refs.orchestratorCmdSearch = el('input', {
    class: 'uart-input uart-cmd-search',
    placeholder: t('orchestratorSearchCommands'),
    oninput: (event) => { state.orchestrator.query = event.target.value; renderOrchestratorCommands() },
  })
  refs.orchestratorLow = el('input', { type: 'checkbox', onchange: (event) => { state.orchestrator.includeLowPower = event.target.checked } })
  // Hidden unless the selected profile declares low-power steps: a profile is
  // free to have none, and a checkbox that does nothing is worse than no checkbox.
  refs.orchestratorLowLabel = el('label', { class: 'uart-toggle', style: { display: 'none' } }, refs.orchestratorLow, t('orchestratorLowPower'))
  refs.orchestratorSmoke = el('button', { class: 'uart-button is-primary', type: 'button', text: t('orchestratorRunSmoke'), onclick: runSmoke })
  refs.orchestratorSteps = el('div', { class: 'uart-orchestrator-steps' })
  refs.orchestratorCmds = el('div', { class: 'uart-cmd-list' })
  refs.orchestratorCmdsCount = el('span', { class: 'uart-count' })
  refs.orchestratorBadges = new Map()

  const orchestratorRail = el(
    'div',
    { class: 'uart-card uart-rail' },
    el(
      'div',
      { class: 'uart-group uart-orchestrator-form' },
      el('p', { class: 'uart-group-title', text: t('orchestratorSectionProfile') }),
      el('div', { class: 'uart-field' }, el('label', { class: 'uart-label', for: domId('orchestrator-profile'), text: t('orchestratorProfile') }), refs.orchestratorProfile),
      refs.orchestratorDesc,
      refs.orchestratorMeta,
      refs.orchestratorTarget,
      el('div', { class: 'uart-field' }, el('label', { class: 'uart-label', text: t('orchestratorPort') }), refs.orchestratorPort),
      el('div', { class: 'uart-field' }, el('label', { class: 'uart-label', text: t('orchestratorBaud') }), refs.orchestratorBaud),
      refs.orchestratorConnect,
      refs.orchestratorDisconnect,
    ),
    el('div', { class: 'uart-group' }, el('p', { class: 'uart-group-title', text: t('orchestratorSectionStatus') }), refs.orchestratorStatus),
  )

  const orchestratorSmokeCard = el(
    'div',
    { class: 'uart-card uart-orchestrator-smoke' },
    el(
      'div',
      { class: 'uart-orchestrator-head' },
      el('div', { class: 'uart-orchestrator-title', text: t('orchestratorSmoke') }),
      refs.orchestratorSummary,
      el('span', { class: 'uart-spacer' }),
      refs.orchestratorLowLabel,
      refs.orchestratorCopyReport,
      refs.orchestratorSmoke,
    ),
    refs.orchestratorProgress,
    refs.orchestratorSteps,
  )

  const orchestratorCommandsCard = el(
    'div',
    { class: 'uart-card uart-orchestrator-commands' },
    el(
      'div',
      { class: 'uart-orchestrator-head' },
      el('div', { class: 'uart-orchestrator-title', text: t('orchestratorCommands') }),
      refs.orchestratorCmdSearch,
      refs.orchestratorCmdsCount,
    ),
    refs.orchestratorCmds,
  )

  const orchestratorBody = el(
    'div',
    { class: 'uart-body uart-orchestrator-body', style: { display: 'none' } },
    orchestratorRail,
    el('div', { class: 'uart-main' }, orchestratorSmokeCard, orchestratorCommandsCard),
  )

  // history -----------------------------------------------------------------
  refs.histDir = el('select', {
    class: 'uart-select',
    'aria-label': t('filterAll'),
    onchange: () => loadHistory(),
  })
  refs.histDir.append(
    el('option', { value: 'all', text: t('filterAll') }),
    el('option', { value: 'rx', text: t('filterRx') }),
    el('option', { value: 'tx', text: t('filterTx') }),
  )
  refs.histText = el('input', {
    class: 'uart-input',
    placeholder: t('filterText'),
    oninput: (event) => { state.history.text = event.target.value; scheduleHistory() },
  })
  refs.histHex = el('input', {
    class: 'uart-input',
    placeholder: t('filterHex'),
    oninput: (event) => { state.history.hex = event.target.value; scheduleHistory() },
  })
  refs.histCount = el('span', { class: 'uart-count', text: t('frameCount', { count: 0 }) })
  refs.histReload = el('button', { class: 'uart-button', type: 'button', text: t('refresh'), onclick: () => loadHistory() })
  refs.histCopy = el('button', {
    class: 'uart-button',
    type: 'button',
    text: t('copy'),
    title: t('copyAllHint'),
    onclick: () => {
      if (state.history.frames.length === 0) return
      copyText(state.history.frames.map((frame) => textOf(frame)).join('\n'))
    },
  })
  refs.histList = el('div', { class: 'uart-tape uart-history-list' })

  const historyBody = el(
    'div',
    // NOT plain `uart-body`: that class is a two-column grid for the monitor
    // page, so a single child landed in the 248px rail column and the history
    // view rendered as a thin strip on the left.
    { class: 'uart-body uart-history-body', style: { display: 'none' } },
    el(
      'div',
      { class: 'uart-card uart-tape-card', style: { flex: '1 1 auto', minWidth: 0 } },
      el(
        'div',
        { class: 'uart-tape-head' },
        el(
          'div',
          { class: 'uart-tape-row' },
          refs.histDir,
          refs.histHex,
          refs.histText,
          el('span', { class: 'uart-spacer' }),
          refs.histCount,
          refs.histCopy,
          refs.histReload,
        ),
      ),
      el(
        'div',
        { class: 'uart-history-head' },
        el('span', { class: 'uart-time', text: t('histColTime') }),
        el('span', { class: 'uart-dir', text: t('histColDir') }),
        el('span', { class: 'uart-len', text: t('histColLen') }),
        el('span', { class: 'uart-ascii', text: t('histColText') }),
      ),
      refs.histList,
    ),
  )

  // capture / timeline tab: the same primitives the agent calls, for humans -----
  refs.capSend = el('input', { class: 'uart-input', placeholder: t('capSendPlaceholder') })
  refs.capFrames = el('input', { class: 'uart-input', type: 'number', min: '1', placeholder: 'N' })
  refs.capBytes = el('input', { class: 'uart-input', type: 'number', min: '1', placeholder: 'N' })
  refs.capUntil = el('input', { class: 'uart-input', placeholder: 'FF0D0A' })
  refs.capTimeout = el('input', { class: 'uart-input', type: 'number', min: '50', value: '3000' })
  refs.capSilence = el('input', { class: 'uart-input', type: 'number', min: '0', placeholder: '—' })
  refs.capRun = el('button', { class: 'uart-button is-primary', type: 'button', 'data-action': 'capture-run', text: t('capRun'), onclick: () => runCapture() })
  refs.capTimeline = el('textarea', {
    class: 'uart-textarea',
    style: { minHeight: '96px' },
    placeholder: t('capTimelinePlaceholder'),
  })
  refs.capTimelineRun = el('button', { class: 'uart-button', type: 'button', 'data-action': 'timeline-run', text: t('capTimelineRun'), onclick: () => runTimeline() })
  refs.capOutput = el('pre', { class: 'uart-capture-output', 'data-empty': t('capEmptyHint') })

  // One labelled control per cell: the panel's generic inputs are width:100%,
  // so they must sit in a grid, not in a wrapping flex row (that split every
  // label from its input and looked misaligned).
  const capField = (label, control) => el(
    'label',
    { class: 'uart-cap-field' },
    el('span', { class: 'uart-cap-label', text: label }),
    control,
  )

  const capSection = (title, ...children) => el(
    'section',
    { class: 'uart-cap-section' },
    el('h3', { class: 'uart-cap-section-title', text: title }),
    ...children,
  )

  const captureBody = el(
    'div',
    { class: 'uart-body uart-capture-body', style: { display: 'none' } },
    el(
      'div',
      { class: 'uart-card uart-tape-card uart-cap-card' },
      capSection(
        t('capSectionConditions'),
        el(
          'div',
          { class: 'uart-cap-grid' },
          el('div', { class: 'uart-cap-field is-wide' },
            el('span', { class: 'uart-cap-label', text: t('capLabelSend') }),
            refs.capSend,
          ),
          capField(t('capLabelFrames'), refs.capFrames),
          capField(t('capLabelBytes'), refs.capBytes),
          capField(t('capLabelUntil'), refs.capUntil),
          capField(t('capLabelTimeout'), refs.capTimeout),
          capField(t('capLabelSilence'), refs.capSilence),
        ),
        el('div', { class: 'uart-cap-actions' }, refs.capRun),
      ),
      capSection(
        t('capSectionTimeline'),
        el('div', { class: 'uart-cap-timeline-head' },
          refs.capTimelineRun,
          el('span', { class: 'uart-hint', text: t('capTimelineHint') }),
        ),
        refs.capTimeline,
      ),
      capSection(t('capSectionResult'), refs.capOutput),
    ),
  )

  // plotter ------------------------------------------------------------------
  refs.plotRegex = el('input', {
    class: 'uart-input uart-plot-regex',
    placeholder: t('plotRegexPlaceholder'),
    title: t('plotRegexHint'),
    oninput: (event) => { state.plotter.regex = event.target.value; savePrefs() },
  })
  refs.plotWindow = el('select', {
    class: 'uart-select',
    style: { width: '92px' },
    onchange: (event) => { state.plotter.window = Number(event.target.value) || 200; schedulePlotDraw() },
  })
  for (const n of [50, 200, 500, 1000]) refs.plotWindow.append(el('option', { value: String(n), text: t('plotPoints', { count: n }) }))
  refs.plotWindow.value = '200'
  refs.plotPause = el('button', {
    class: 'uart-button is-compact',
    type: 'button',
    'data-action': 'plot-pause',
    text: t('plotPause'),
    onclick: () => {
      state.plotter.paused = !state.plotter.paused
      refs.plotPause.textContent = state.plotter.paused ? t('plotResume') : t('plotPause')
      refs.plotPause.classList.toggle('is-active-soft', state.plotter.paused)
    },
  })
  refs.plotExport = el('button', {
    class: 'uart-button is-quiet is-compact',
    type: 'button',
    text: t('exportCsv'),
    onclick: () => exportPlotCsv(),
  })
  refs.plotClear = el('button', {
    class: 'uart-button is-quiet is-compact is-danger-hover',
    type: 'button',
    text: t('clear'),
    onclick: () => {
      state.plotter.channels.clear()
      state.plotter.samples = 0
      renderPlotLegend()
      schedulePlotDraw()
    },
  })
  refs.plotLegend = el('div', { class: 'uart-plot-legend' })
  refs.plotCanvas = el('canvas', { class: 'uart-plot-canvas' })
  refs.plotEmpty = el('div', { class: 'uart-empty uart-plot-empty' },
    el('div', { class: 'uart-empty-title', text: t('plotEmptyTitle') }),
    el('div', { class: 'uart-empty-body', text: t('plotEmptyBody') }),
  )
  refs.plotCanvas.addEventListener('pointermove', (event) => {
    const rect = refs.plotCanvas.getBoundingClientRect()
    state.plotter.hoverX = event.clientX - rect.left
    schedulePlotDraw()
  })
  refs.plotCanvas.addEventListener('pointerleave', () => {
    state.plotter.hoverX = null
    schedulePlotDraw()
  })
  const plotterBody = el(
    'div',
    { class: 'uart-body uart-plotter-body', style: { display: 'none' } },
    el(
      'div',
      { class: 'uart-tape-head uart-plot-head' },
      el(
        'div',
        { class: 'uart-tape-row' },
        refs.plotRegex,
        refs.plotWindow,
        el('span', { class: 'uart-spacer' }),
        refs.plotPause,
        refs.plotExport,
        refs.plotClear,
      ),
      refs.plotLegend,
    ),
    el('div', { class: 'uart-plot-stage' }, refs.plotCanvas, refs.plotEmpty),
  )

  refs.railGrip = el('div', { class: 'uart-grip', title: t('dragDivider') })
  refs.body = el('div', { class: 'uart-body is-monitor' }, rail, refs.railGrip, el('div', { class: 'uart-main' }, tapeCard, composer))
  root.append(header, refs.owner, refs.banner, refs.body, plotterBody, orchestratorBody, historyBody, captureBody, refs.toast)

  // ── rendering ────────────────────────────────────────────────────────────
  /**
   * Precompute the three display strings once, when the frame arrives, instead
   * of on every render. At a few hundred frames/second the old path ran a Date
   * construction, a HEX regex + replace, and a TextDecoder per row per paint —
   * multiplied by the 800 visible rows on each flush.
   */
  function packFrame(frame) {
    if (frame._packed) return frame
    const ts = Date.parse(frame.timestamp)
    frame._tsMs = Number.isFinite(ts) ? ts : null
    const prev = state.frames.length > 0 ? state.frames[state.frames.length - 1] : null
    frame._deltaMs = (frame._tsMs !== null && prev && prev._tsMs !== null) ? Math.max(0, frame._tsMs - prev._tsMs) : null
    frame._time = fmtTime(frame.timestamp)
    frame._hex = prettyHex(frame.raw)
    frame._text = textOf(frame)
    frame._packed = true
    return frame
  }
  const frameTime = (frame) => (state.showDelta ? fmtDelta(frame._deltaMs) : (frame._time ?? fmtTime(frame.timestamp)))
  const frameHex = (frame) => frame._hex ?? prettyHex(frame.raw)
  const frameText = (frame) => frame._text ?? textOf(frame)

  function renderTapeCols() {
    const hasHex = state.showHex
    const hasAscii = state.showAscii || !hasHex
    refs.tapeCols.className = `uart-tape-cols${hasHex ? ' has-hex' : ' no-hex'}${hasAscii ? ' has-ascii' : ' no-ascii'}`
    refs.tapeCols.textContent = ''
    refs.tapeCols.append(
      el('span', { class: 'uart-col-time', text: state.showDelta ? 'Δt' : t('histColTime') }),
      el('span', { class: 'uart-col-dir', text: t('histColDir') }),
      el('span', { class: 'uart-col-len', text: t('histColLen') }),
    )
    if (hasHex) refs.tapeCols.append(el('span', { class: 'uart-col-hex', text: 'HEX' }))
    if (hasHex && hasAscii) refs.tapeCols.append(el('span', { class: 'uart-col-sep' }))
    if (hasAscii) refs.tapeCols.append(el('span', { class: 'uart-col-ascii', text: t('histColText') }))
  }

  function renderInspector() {
    const seq = state.selectedSeq
    if (seq === null) {
      refs.inspector.style.display = 'none'
      return
    }
    const frame = state.frames.find((item) => item.seq === seq && !item._mark)
    if (!frame) {
      state.selectedSeq = null
      refs.inspector.style.display = 'none'
      return
    }
    const cks = checksumsOf(frame.raw)
    const decodedFields = decodeFrameFields(frame)
    const hasBookmark = state.bookmarks[frame.seq] !== undefined
    refs.inspector.style.display = ''
    refs.inspector.textContent = ''
    const isTx = frame.direction === 'tx'
    refs.inspector.append(
      el(
        'div',
        { class: 'uart-inspector-head' },
        el('span', { class: `uart-dir ${isTx ? 'is-tx' : 'is-rx'}`, text: isTx ? 'TX' : 'RX' }),
        el('span', { class: 'uart-inspector-meta', text: `#${frame.seq} · ${frame._time ?? fmtTime(frame.timestamp)} · ${fmtDelta(frame._deltaMs)} · ${frame.length} B` }),
        el('span', { class: 'uart-spacer' }),
        cks
          ? el(
              'span',
              { class: 'uart-inspector-cks' },
              el('span', { text: `Sum8 ${cks.sum8}` }),
              el('span', { text: `XOR ${cks.xor8}` }),
              el('span', { text: `CRC16 ${cks.crc16}` }),
            )
          : null,
        el('button', {
          class: `uart-button is-quiet is-compact${hasBookmark ? ' is-starred' : ''}`,
          type: 'button',
          'data-action': 'bookmark-frame',
          text: hasBookmark ? t('bookmarked') : t('bookmark'),
          onclick: () => toggleBookmark(frame.seq),
        }),
        el('button', { class: 'uart-button is-quiet is-compact', type: 'button', 'data-action': 'copy-frame-agent', text: t('copyAgent'), onclick: () => copyText(formatAgentMarkdown(frame)) }),
        el('button', { class: 'uart-button is-quiet is-compact', type: 'button', text: t('copyHex'), onclick: () => copyText(frameHex(frame)) }),
        el('button', { class: 'uart-button is-quiet is-compact', type: 'button', text: t('copyText'), onclick: () => copyText(frameText(frame)) }),
        el('button', { class: 'uart-button is-quiet is-compact', type: 'button', text: '×', title: t('close'), onclick: () => selectFrame(null) }),
      ),
      el(
        'div',
        { class: 'uart-inspector-body' },
        el('div', { class: 'uart-inspector-row' }, el('span', { class: 'uart-inspector-k', text: 'HEX' }), el('code', { class: 'uart-inspector-v', text: frameHex(frame) || '—' })),
        el('div', { class: 'uart-inspector-row' }, el('span', { class: 'uart-inspector-k', text: t('histColText') }), el('code', { class: 'uart-inspector-v', text: frameText(frame) || '—' })),
        decodedFields.length > 0
          ? el(
              'div',
              { class: 'uart-inspector-row' },
              el('span', { class: 'uart-inspector-k', text: t('fieldsLabel') }),
              el('div', { class: 'uart-inspector-fields' }, ...decodedFields.map((f) =>
                el('span', { class: 'uart-field-pill' }, el('span', { class: 'uart-field-pill-k', text: f.name }), el('strong', { text: f.value })),
              )),
            )
          : null,
        hasBookmark && state.bookmarks[frame.seq]
          ? el('div', { class: 'uart-inspector-row' }, el('span', { class: 'uart-inspector-k', text: t('bookmarkNote') }), el('span', { class: 'uart-inspector-note', text: state.bookmarks[frame.seq] }))
          : null,
      ),
    )
  }

  async function toggleBookmark(seq) {
    if (state.bookmarks[seq] !== undefined) {
      delete state.bookmarks[seq]
    } else {
      const note = await promptModal({ title: t('bookmarkPrompt'), defaultValue: '' })
      if (note === null || destroyed) return
      state.bookmarks[seq] = note.trim()
    }
    renderTape()
    renderInspector()
  }

  async function insertMark() {
    const label = await promptModal({ title: t('markPrompt'), defaultValue: t('markDefault') })
    if (label === null || destroyed) return
    const nowIso = new Date().toISOString()
    const markFrame = {
      _mark: true,
      _packed: true,
      _time: fmtTime(nowIso),
      _tsMs: Date.now(),
      _deltaMs: null,
      _hex: '',
      _text: label.trim() || t('markDefault'),
      seq: `m-${Date.now()}`,
      timestamp: nowIso,
      direction: 'mark',
      raw: '',
      data: label.trim() || t('markDefault'),
      length: 0,
    }
    state.frames.push(markFrame)
    renderTape()
    notify({ tone: 'ok', text: t('markAdded') })
  }

  // ── rules / dissector / auto-responder drawers ────────────────────────────
  function syncDrawerButtons() {
    const activeRules = state.rules.filter((r) => r.enabled).length + state.fields.length
    refs.rulesToggle.classList.toggle('is-active-soft', state.drawer === 'rules')
    refs.rulesToggle.textContent = activeRules > 0 ? `${t('rulesBtn')} · ${activeRules}` : t('rulesBtn')
    const activeResp = state.responder.enabled && state.responder.rules.some((r) => r.enabled)
    refs.responderToggle.classList.toggle('is-active-soft', state.drawer === 'responder' || activeResp)
    refs.responderToggle.textContent = activeResp ? `${t('responderBtn')} · ${t('responderOn')}` : t('responderBtn')
  }

  function toggleDrawer(kind) {
    state.drawer = state.drawer === kind ? null : kind
    renderDrawer()
    syncDrawerButtons()
  }

  function renderDrawer() {
    if (state.drawer === null) {
      refs.drawer.style.display = 'none'
      refs.drawer.textContent = ''
      return
    }
    refs.drawer.style.display = ''
    refs.drawer.textContent = ''
    if (state.drawer === 'rules') renderRulesDrawer()
    else if (state.drawer === 'responder') renderResponderDrawer()
  }

  function renderRulesDrawer() {
    const rulePat = el('input', { class: 'uart-input', placeholder: t('rulePatternPlaceholder') })
    const ruleMode = el('select', { class: 'uart-select', style: { width: '78px' } },
      el('option', { value: 'regex', text: 'Regex' }),
      el('option', { value: 'text', text: t('sendModeText') }),
      el('option', { value: 'hex', text: 'HEX' }),
    )
    const ruleAct = el('select', { class: 'uart-select', style: { width: '88px' } },
      el('option', { value: 'red', text: t('ruleRed') }),
      el('option', { value: 'amber', text: t('ruleAmber') }),
      el('option', { value: 'green', text: t('ruleGreen') }),
      el('option', { value: 'blue', text: t('ruleBlue') }),
      el('option', { value: 'mute', text: t('ruleMute') }),
    )
    const addRule = () => {
      const pattern = rulePat.value.trim()
      if (!pattern) return
      if (ruleMode.value === 'regex' && !compileSafeRegex(pattern, 'i')) {
        notify({ tone: 'error', text: t('invalidRegex') })
        return
      }
      state.rules.push({ id: `r-${Date.now()}`, enabled: true, pattern, mode: ruleMode.value, action: ruleAct.value })
      state.rulesVersion += 1
      savePrefs()
      renderRulesDrawer()
      renderTape()
      syncDrawerButtons()
    }

    const fieldName = el('input', { class: 'uart-input', placeholder: t('fieldNamePlaceholder') })
    const fieldHdr = el('input', { class: 'uart-input', placeholder: t('fieldHeaderPlaceholder') })
    const fieldOff = el('input', { class: 'uart-input', type: 'number', min: '0', step: '1', value: '2', title: t('fieldOffset') })
    const fieldType = el('select', { class: 'uart-select' },
      ...['u8', 'i8', 'u16le', 'u16be', 'i16le', 'i16be', 'u32le', 'u32be', 'f32le', 'hex'].map((tp) => el('option', { value: tp, text: tp })),
    )
    const fieldScale = el('input', { class: 'uart-input', type: 'number', step: 'any', value: '1', title: t('fieldScale') })
    const fieldUnit = el('input', { class: 'uart-input', placeholder: t('fieldUnitPlaceholder') })
    const addField = () => {
      const name = fieldName.value.trim()
      if (!name) return
      state.fields.push({
        id: `f-${Date.now()}`,
        name,
        headerHex: fieldHdr.value.trim(),
        offset: Math.max(0, Math.floor(Number(fieldOff.value) || 0)),
        type: fieldType.value,
        scale: Number(fieldScale.value) || 1,
        unit: fieldUnit.value.trim(),
      })
      savePrefs()
      renderRulesDrawer()
      renderInspector()
      syncDrawerButtons()
    }

    refs.drawer.textContent = ''
    refs.drawer.append(
      el(
        'div',
        { class: 'uart-drawer-head' },
        el('strong', { text: t('rulesDrawerTitle') }),
        el('span', { class: 'uart-spacer' }),
        el('button', { class: 'uart-button is-quiet is-compact', type: 'button', text: '×', onclick: () => toggleDrawer(null) }),
      ),
      el(
        'div',
        { class: 'uart-drawer-grid' },
        el(
          'div',
          { class: 'uart-drawer-col' },
          el('div', { class: 'uart-drawer-sub', text: t('rulesSectionHighlight') }),
          el('div', { class: 'uart-drawer-form' }, rulePat, ruleMode, ruleAct, el('button', { class: 'uart-button is-compact', type: 'button', 'data-action': 'add-rule', text: '+', onclick: addRule })),
          el('div', { class: 'uart-drawer-list' }, ...state.rules.map((r, i) =>
            el('div', { class: 'uart-drawer-item' },
              el('input', { type: 'checkbox', checked: r.enabled, onchange: (e) => { r.enabled = e.target.checked; state.rulesVersion += 1; savePrefs(); renderTape(); syncDrawerButtons() } }),
              el('span', { class: `uart-rule-dot is-${r.action}` }),
              el('code', { class: 'uart-drawer-code', text: r.pattern }),
              el('span', { class: 'uart-drawer-tag', text: r.mode }),
              el('button', { class: 'uart-button is-quiet is-compact', type: 'button', text: '×', onclick: () => { state.rules.splice(i, 1); state.rulesVersion += 1; savePrefs(); renderRulesDrawer(); renderTape(); syncDrawerButtons() } }),
            ),
          )),
        ),
        el(
          'div',
          { class: 'uart-drawer-col' },
          el('div', { class: 'uart-drawer-sub', text: t('rulesSectionFields') }),
          el('div', { class: 'uart-drawer-form uart-field-form' }, fieldName, fieldHdr, fieldOff, fieldType, fieldScale, fieldUnit, el('button', { class: 'uart-button is-compact', type: 'button', 'data-action': 'add-field', text: '+', onclick: addField })),
          el('div', { class: 'uart-drawer-list' }, state.fields.length === 0
            ? el('span', { class: 'uart-hint', text: t('fieldsEmptyHint') })
            : state.fields.map((f, i) =>
                el('div', { class: 'uart-drawer-item' },
                  el('strong', { text: f.name }),
                  el('code', { class: 'uart-drawer-code', text: `${f.headerHex ? `${f.headerHex}@` : ''}off=${f.offset} ${f.type}${f.scale !== 1 ? ` ×${f.scale}` : ''}${f.unit ? ` ${f.unit}` : ''}` }),
                  el('button', { class: 'uart-button is-quiet is-compact', type: 'button', text: '×', onclick: () => { state.fields.splice(i, 1); savePrefs(); renderRulesDrawer(); renderInspector(); syncDrawerButtons() } }),
                ),
              )),
        ),
      ),
    )
  }

  function renderResponderDrawer() {
    const matchIn = el('input', { class: 'uart-input', placeholder: t('respMatchPlaceholder') })
    const matchMode = el('select', { class: 'uart-select', style: { width: '74px' } },
      el('option', { value: 'regex', text: 'Regex' }),
      el('option', { value: 'text', text: t('sendModeText') }),
      el('option', { value: 'hex', text: 'HEX' }),
    )
    const replyIn = el('input', { class: 'uart-input', placeholder: t('respReplyPlaceholder') })
    const replyMode = el('select', { class: 'uart-select', style: { width: '70px' } },
      el('option', { value: 'text', text: t('sendModeText') }),
      el('option', { value: 'hex', text: 'HEX' }),
    )
    const delayIn = el('input', { class: 'uart-input', type: 'number', min: '0', value: '20', title: t('respDelay'), style: { width: '62px' } })
    const addResp = () => {
      const pattern = matchIn.value.trim()
      const reply = replyIn.value
      if (!pattern || !reply) return
      if (matchMode.value === 'regex' && !compileSafeRegex(pattern, 'i')) {
        notify({ tone: 'error', text: t('invalidRegex') })
        return
      }
      state.responder.rules.push({
        id: `ar-${Date.now()}`,
        enabled: true,
        pattern,
        matchMode: matchMode.value,
        reply,
        replyMode: replyMode.value,
        delayMs: Math.max(0, Number(delayIn.value) || 0),
        hits: 0,
      })
      state.responder.enabled = true
      savePrefs()
      renderResponderDrawer()
      syncDrawerButtons()
    }

    const masterToggle = el('input', {
      type: 'checkbox',
      checked: state.responder.enabled,
      onchange: (e) => {
        state.responder.enabled = e.target.checked
        if (!state.responder.enabled) clearResponderTimers()
        savePrefs()
        syncDrawerButtons()
      },
    })

    refs.drawer.textContent = ''
    refs.drawer.append(
      el(
        'div',
        { class: 'uart-drawer-head' },
        el('strong', { text: t('responderDrawerTitle') }),
        el('label', { class: 'uart-toggle' }, masterToggle, t('responderMaster')),
        el('span', { class: 'uart-hint', text: t('responderTemplateHint') }),
        el('span', { class: 'uart-spacer' }),
        el('button', { class: 'uart-button is-quiet is-compact', type: 'button', text: '×', onclick: () => toggleDrawer(null) }),
      ),
      el('div', { class: 'uart-drawer-form' }, matchIn, matchMode, el('span', { class: 'uart-drawer-arrow', text: '→' }), replyIn, replyMode, delayIn, el('span', { class: 'uart-hint', text: 'ms' }), el('button', { class: 'uart-button is-compact', type: 'button', 'data-action': 'add-responder', text: '+', onclick: addResp })),
      el('div', { class: 'uart-drawer-list' }, state.responder.rules.length === 0
        ? el('span', { class: 'uart-hint', text: t('responderEmpty') })
        : state.responder.rules.map((r, i) =>
            el('div', { class: 'uart-drawer-item' },
              el('input', { type: 'checkbox', checked: r.enabled, onchange: (e) => { r.enabled = e.target.checked; savePrefs(); syncDrawerButtons() } }),
              el('code', { class: 'uart-drawer-code', text: `[${r.matchMode}] ${r.pattern} → [${r.replyMode}] ${r.reply} (${r.delayMs}ms)` }),
              el('span', { class: 'uart-drawer-tag', text: `${r.hits ?? 0}×` }),
              el('button', { class: 'uart-button is-quiet is-compact', type: 'button', text: '×', onclick: () => { state.responder.rules.splice(i, 1); savePrefs(); renderResponderDrawer(); syncDrawerButtons() } }),
            ),
          )),
    )
  }

  function clearResponderTimers() {
    for (const handle of state.responder.timers) clearTimeout(handle)
    state.responder.timers.clear()
  }

  function feedResponder(frame) {
    if (destroyed || !state.connected || !state.responder.enabled || frame.direction !== 'rx' || frame._mark) return
    // Never auto-reply to historical SSE replay backlog from before this attach.
    if (typeof frame.seq === 'number' && frame.seq <= state.responder.watermarkSeq) return
    const txt = frameText(frame)
    const raw = String(frame.raw ?? '').toUpperCase()
    const now = Date.now()
    for (const rule of state.responder.rules) {
      if (!rule.enabled || !rule.pattern || typeof rule.reply !== 'string') continue
      let matched = false
      if (rule.matchMode === 'hex') {
        const needle = rule.pattern.replace(/\s+/g, '').toUpperCase()
        matched = needle.length > 0 && raw.includes(needle)
      } else if (rule.matchMode === 'text') {
        matched = txt.includes(rule.pattern)
      } else {
        matched = safeRegexTest(rule.pattern, 'i', txt)
      }
      if (!matched) continue
      // Loop / flood protection: cap each rule at 10 fires per 2 seconds.
      const recent = (rule._fires ??= []).filter((ts) => now - ts < 2000)
      if (recent.length >= 10) {
        rule._fires = recent
        continue
      }
      recent.push(now)
      rule._fires = recent
      // Dual-instance guard (e.g. main panel + floating window both open):
      // key includes connectionId so Hub restarts never drop replies.
      if (frame.seq !== undefined && frame.seq !== null) {
        const seen = (window.__uartResponderSeen ??= new Set())
        const key = `${apiBase}|${state.connectionId ?? ''}|${frame.seq}|${rule.id}`
        if (seen.has(key)) continue
        seen.add(key)
        if (seen.size > 256) seen.delete(seen.values().next().value)
      }
      const fire = () => {
        if (destroyed || !state.connected || !state.responder.enabled) return
        rule.hits = (rule.hits ?? 0) + 1
        if (rule.replyMode === 'hex') {
          const hex = expandResponderHex(rule.reply)
          if (!hex) {
            notify({ tone: 'error', text: t('hexInvalidChars') })
            return
          }
          postJson('api/write', { data: hex, encoding: 'hex' }).catch((err) => {
            if (!destroyed) notify({ tone: 'error', text: t('sendFailed', { reason: errorText(err) }) })
          })
        } else {
          const textEnc = (state.encoding === 'hex' || state.encoding === 'binary') ? 'utf8' : state.encoding
          postJson('api/write', { data: rule.reply.replace(/\\r/g, '\r').replace(/\\n/g, '\n'), encoding: textEnc }).catch((err) => {
            if (!destroyed) notify({ tone: 'error', text: t('sendFailed', { reason: errorText(err) }) })
          })
        }
        if (state.drawer === 'responder') renderResponderDrawer()
      }
      if (rule.delayMs > 0) {
        const handle = setTimeout(() => { state.responder.timers.delete(handle); fire() }, rule.delayMs)
        state.responder.timers.add(handle)
      } else {
        fire()
      }
    }
  }

  // ── real-time Canvas Serial Plotter ───────────────────────────────────────
  function feedPlotter(frame) {
    if (state.plotter.paused || frame._mark || frame.direction !== 'rx') return
    const pairs = parsePlotValues(frameText(frame), state.plotter.regex)
    if (!pairs) return
    const ts = frame._tsMs ?? Date.now()
    state.plotter.samples += 1
    let addedChannel = false
    for (const [name, value] of pairs) {
      let ch = state.plotter.channels.get(name)
      if (!ch) {
        if (state.plotter.channels.size >= 8) continue
        const color = PLOT_PALETTE[state.plotter.channels.size % PLOT_PALETTE.length]
        ch = { color, hidden: false, points: [] }
        state.plotter.channels.set(name, ch)
        addedChannel = true
      }
      ch.points.push({ t: ts, v: value })
      if (ch.points.length > 1500) ch.points.splice(0, ch.points.length - 1200)
    }
    if (state.tab === 'plotter') {
      const now = Date.now()
      if (addedChannel || now - plotLegendAt >= 200) {
        plotLegendAt = now
        renderPlotLegend()
      }
      schedulePlotDraw()
    }
  }

  function renderPlotLegend() {
    refs.plotLegend.textContent = ''
    if (state.plotter.channels.size === 0) {
      refs.plotLegend.append(el('span', { class: 'uart-hint', text: t('plotLegendEmpty') }))
      return
    }
    for (const [name, ch] of state.plotter.channels.entries()) {
      const pts = ch.points
      const start = Math.max(0, pts.length - state.plotter.window)
      let min = Infinity
      let max = -Infinity
      let last = 0
      for (let i = start; i < pts.length; i += 1) {
        const v = pts[i].v
        if (v < min) min = v
        if (v > max) max = v
        last = v
      }
      if (!Number.isFinite(min)) { min = 0; max = 0 }
      const chip = el(
        'button',
        {
          class: `uart-plot-chip${ch.hidden ? ' is-hidden' : ''}`,
          type: 'button',
          title: t('plotMinMax', { min: min.toFixed(2), max: max.toFixed(2) }),
          onclick: () => { ch.hidden = !ch.hidden; renderPlotLegend(); schedulePlotDraw() },
        },
        el('span', { class: 'uart-plot-swatch', style: { background: ch.color } }),
        el('span', { class: 'uart-plot-ch-name', text: name }),
        el('span', { class: 'uart-plot-ch-val', text: Number.isInteger(last) ? String(last) : last.toFixed(2) }),
      )
      refs.plotLegend.append(chip)
    }
  }

  function refreshPlotTheme() {
    const cs = getComputedStyle(root)
    plotThemeCache = {
      borderCol: cs.getPropertyValue('--uart-border').trim() || '#e5e7eb',
      textCol: cs.getPropertyValue('--uart-text-2').trim() || '#6b7280',
      surfaceCol: cs.getPropertyValue('--uart-surface').trim() || '#ffffff',
      inkCol: cs.getPropertyValue('--uart-text').trim() || '#111827',
    }
  }

  function schedulePlotDraw() {
    if (destroyed || state.plotter.raf) return
    state.plotter.raf = requestAnimationFrame(() => {
      state.plotter.raf = 0
      if (!destroyed) drawPlot()
    })
  }

  function drawPlot() {
    const canvas = refs.plotCanvas
    const activeChannels = [...state.plotter.channels.entries()].filter(([, ch]) => !ch.hidden && ch.points.length > 0)
    refs.plotEmpty.style.display = state.plotter.channels.size === 0 ? '' : 'none'
    const rect = canvas.getBoundingClientRect()
    if (rect.width < 20 || rect.height < 20) return
    const dpr = window.devicePixelRatio || 1
    const w = Math.floor(rect.width)
    const h = Math.floor(rect.height)
    if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
      canvas.width = Math.floor(w * dpr)
      canvas.height = Math.floor(h * dpr)
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, w, h)
    if (activeChannels.length === 0) return

    if (!plotThemeCache) refreshPlotTheme()
    const { borderCol, textCol, surfaceCol, inkCol } = plotThemeCache

    const pad = { top: 18, right: 16, bottom: 26, left: 54 }
    const plotW = Math.max(10, w - pad.left - pad.right)
    const plotH = Math.max(10, h - pad.top - pad.bottom)
    const win = state.plotter.window

    let yMin = Infinity
    let yMax = -Infinity
    let maxLen = 1
    const prepared = activeChannels.map(([name, ch]) => {
      const pts = ch.points.slice(-win)
      maxLen = Math.max(maxLen, pts.length)
      for (const p of pts) {
        if (p.v < yMin) yMin = p.v
        if (p.v > yMax) yMax = p.v
      }
      return { name, ch, pts }
    })
    if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) return
    if (yMax === yMin) { yMin -= 1; yMax += 1 }
    const yPad = (yMax - yMin) * 0.08
    yMin -= yPad
    yMax += yPad

    ctx.strokeStyle = borderCol
    ctx.lineWidth = 1
    ctx.font = '10.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
    ctx.fillStyle = textCol
    ctx.textAlign = 'right'
    ctx.textBaseline = 'middle'
    const ticks = 5
    for (let i = 0; i <= ticks; i += 1) {
      const frac = i / ticks
      const y = pad.top + plotH * (1 - frac)
      const val = yMin + (yMax - yMin) * frac
      ctx.beginPath()
      ctx.moveTo(pad.left, Math.round(y) + 0.5)
      ctx.lineTo(pad.left + plotW, Math.round(y) + 0.5)
      ctx.stroke()
      ctx.fillText(Math.abs(val) >= 100 ? val.toFixed(0) : val.toFixed(2), pad.left - 8, y)
    }

    const xOf = (idx, len) => pad.left + (len <= 1 ? plotW : (idx / (Math.max(maxLen - 1, 1))) * plotW)
    const yOf = (v) => pad.top + plotH * (1 - (v - yMin) / (yMax - yMin))
    for (const { ch, pts } of prepared) {
      ctx.strokeStyle = ch.color
      ctx.lineWidth = 1.75
      ctx.lineJoin = 'round'
      ctx.beginPath()
      for (let i = 0; i < pts.length; i += 1) {
        const x = xOf(i, pts.length)
        const y = yOf(pts[i].v)
        if (i === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      }
      ctx.stroke()
    }

    if (state.plotter.hoverX !== null && state.plotter.hoverX >= pad.left && state.plotter.hoverX <= pad.left + plotW && maxLen > 1) {
      const ratio = (state.plotter.hoverX - pad.left) / plotW
      const idx = Math.round(ratio * (maxLen - 1))
      const hx = pad.left + (idx / (maxLen - 1)) * plotW
      ctx.save()
      ctx.setLineDash([3, 3])
      ctx.strokeStyle = textCol
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(hx, pad.top)
      ctx.lineTo(hx, pad.top + plotH)
      ctx.stroke()
      ctx.restore()

      const lines = []
      for (const { name, ch, pts } of prepared) {
        const pt = pts[Math.min(idx, pts.length - 1)]
        if (!pt) continue
        ctx.fillStyle = ch.color
        ctx.beginPath()
        ctx.arc(hx, yOf(pt.v), 3.2, 0, Math.PI * 2)
        ctx.fill()
        lines.push(`${name}: ${Number.isInteger(pt.v) ? pt.v : pt.v.toFixed(3)}`)
      }
      if (lines.length > 0) {
        const boxW = Math.max(...lines.map((l) => ctx.measureText(l).width)) + 18
        const boxH = lines.length * 16 + 10
        const bx = hx + 12 + boxW > pad.left + plotW ? hx - boxW - 12 : hx + 12
        const by = pad.top + 6
        ctx.fillStyle = surfaceCol
        ctx.strokeStyle = borderCol
        ctx.lineWidth = 1
        ctx.fillRect(bx, by, boxW, boxH)
        ctx.strokeRect(bx, by, boxW, boxH)
        ctx.textAlign = 'left'
        ctx.textBaseline = 'top'
        ctx.fillStyle = inkCol
        lines.forEach((line, i) => ctx.fillText(line, bx + 9, by + 6 + i * 16))
      }
    }
  }

  /** Quote and neutralize leading formula triggers (= + - @ tab CR) for safe CSV export. */
  function csvCell(value) {
    let text = String(value ?? '')
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
    return `"${text.replace(/"/g, '""')}"`
  }

  function exportPlotCsv() {
    const names = [...state.plotter.channels.keys()]
    if (names.length === 0) {
      notify({ tone: 'info', text: t('exportEmpty') })
      return
    }
    const maxLen = Math.max(...names.map((n) => state.plotter.channels.get(n).points.length))
    const rows = [['index', ...names.map(csvCell)].join(',')]
    for (let i = 0; i < maxLen; i += 1) {
      const cols = [String(i)]
      for (const n of names) {
        const pt = state.plotter.channels.get(n).points[i]
        cols.push(pt ? String(pt.v) : '')
      }
      rows.push(cols.join(','))
    }
    if (downloadFile(`uart_plot_${Date.now()}.csv`, rows.join('\n'), 'text/csv')) {
      notify({ tone: 'ok', text: t('exported', { count: maxLen }) })
    }
  }

  // ── hardware reset / bootloader macros ────────────────────────────────────
  async function runResetMacro(macro) {
    if (!state.connected) {
      notify({ tone: 'info', text: t('autoNeedsConnection') })
      return
    }
    if (state.macroRunning) return
    const myGen = ++macroGen
    state.macroRunning = true
    sync()
    try {
      for (const step of macro.steps) {
        if (destroyed || !state.connected || myGen !== macroGen) return
        const patch = {}
        if (typeof step.dtr === 'boolean') patch.dtr = step.dtr
        if (typeof step.rts === 'boolean') patch.rts = step.rts
        if (typeof step.break === 'boolean') patch.break = step.break
        Object.assign(state.signals, patch)
        await postJson('api/signals', patch)
        if (step.waitMs > 0) await new Promise((r) => setTimeout(r, step.waitMs))
      }
      if (!destroyed && myGen === macroGen) {
        notify({ tone: 'ok', text: t('macroDone', { name: t(macro.labelKey) }) })
      }
    } catch (error) {
      if (!destroyed) notify({ tone: 'error', text: t('signalFailed', { reason: errorText(error) }) })
    } finally {
      state.macroRunning = false
      if (!destroyed) sync()
    }
  }

  function selectFrame(seq) {
    state.selectedSeq = state.selectedSeq === seq ? null : seq
    for (const row of refs.tape.querySelectorAll('.uart-frame.is-selected')) row.classList.remove('is-selected')
    if (state.selectedSeq !== null) {
      const target = refs.tape.querySelector(`.uart-frame[data-seq="${state.selectedSeq}"]`)
      if (target) target.classList.add('is-selected')
    }
    renderInspector()
  }

  function syncJumpBottom() {
    const show = !state.follow && state.visibleCount > 0
    refs.jumpBottom.style.display = show ? '' : 'none'
    if (show) {
      refs.jumpBottom.textContent = state.unseenWhilePaused > 0
        ? t('jumpBottomNew', { count: state.unseenWhilePaused })
        : t('jumpBottom')
    }
  }

  function passes(frame, hexFilter) {
    if (frame._mark) return true
    if (state.filter.dir !== 'all' && frame.direction !== state.filter.dir) return false
    if (hexFilter.length > 0 && !String(frame.raw ?? '').toUpperCase().includes(hexFilter)) return false
    if (state.filter.text.length > 0 && !frameText(frame).toLowerCase().includes(state.filter.text.toLowerCase())) return false
    if (matchFrameRule(frame) === 'mute') return false
    return true
  }

  // ── in-tape search ────────────────────────────────────────────────────────
  function updateSearchCount() {
    const total = state.search.hits.length
    if (total === 0) {
      refs.searchCount.textContent = state.search.query.trim() ? t('searchNoMatch') : ''
      refs.searchCount.classList.toggle('is-empty', Boolean(state.search.query.trim()))
      return
    }
    refs.searchCount.textContent = `${state.search.index + 1}/${total}`
    refs.searchCount.classList.remove('is-empty')
  }

  function applySearch(focusIndex) {
    const query = state.search.query.trim()
    if (query.length === 0) {
      state.search.hits = []
      state.search.hitSeqs = new Set()
      state.search.index = -1
      state.search.currentSeq = null
      renderTape()
      updateSearchCount()
      return
    }
    const needle = query.toLowerCase()
    const hexNeedle = query.replace(/\s+/g, '').toUpperCase()
    const hits = currentFrames().filter((frame) => (
      frameText(frame).toLowerCase().includes(needle)
      || String(frame.raw ?? '').toUpperCase().includes(hexNeedle)
    ))
    state.search.hits = hits
    state.search.hitSeqs = new Set(hits.map((frame) => frame.seq))
    if (hits.length === 0) {
      state.search.index = -1
      state.search.currentSeq = null
    } else {
      state.search.index = Math.min(Math.max(focusIndex, 0), hits.length - 1)
      state.search.currentSeq = hits[state.search.index].seq
    }
    renderTape()
    scrollToCurrentHit()
    updateSearchCount()
  }

  function runSearch() {
    applySearch(state.search.hits.length === 0 ? 0 : state.search.index)
  }

  function jumpSearch(step) {
    const total = state.search.hits.length
    if (total === 0) {
      runSearch()
      return
    }
    const next = (state.search.index + step + total) % total
    applySearch(next)
  }

  function clearSearch() {
    state.search.query = ''
    refs.searchInput.value = ''
    applySearch(-1)
  }

  function cssEscape(value) {
    const str = String(value ?? '')
    return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(str)
      : str.replace(/[^a-zA-Z0-9_-]/g, '\\$&')
  }

  function scrollToCurrentHit() {
    if (state.search.currentSeq === null) return
    const row = refs.tape.querySelector(`[data-seq="${cssEscape(state.search.currentSeq)}"]`)
    if (!row) return
    const top = row.offsetTop - refs.tape.clientHeight / 2 + row.offsetHeight / 2
    refs.tape.scrollTop = Math.max(0, top)
  }

  function frameRow(frame) {
    if (frame._mark) {
      return el(
        'div',
        { class: 'uart-mark-row', 'data-seq': String(frame.seq ?? '') },
        el('span', { class: 'uart-mark-time', text: frame._time }),
        el('span', { class: 'uart-mark-line' }),
        el('span', { class: 'uart-mark-label', text: frame._text }),
        el('span', { class: 'uart-mark-line' }),
      )
    }
    const isTx = frame.direction === 'tx'
    const hasHex = state.showHex
    const hasAscii = state.showAscii || !hasHex
    const searching = state.search.hitSeqs.size > 0
    const isHit = searching && state.search.hitSeqs.has(frame.seq)
    const isCurrent = isHit && state.search.currentSeq === frame.seq
    const isSelected = state.selectedSeq !== null && state.selectedSeq === frame.seq
    const ruleTone = matchFrameRule(frame)
    const hasBookmark = state.bookmarks[frame.seq] !== undefined
    const row = el(
      'div',
      {
        class: `uart-frame ${isTx ? 'is-tx' : 'is-rx'}${hasHex ? ' has-hex' : ' no-hex'}${hasAscii ? ' has-ascii' : ' no-ascii'}`
          + `${isHit ? ' is-hit' : ''}${isCurrent ? ' is-current-hit' : ''}${isSelected ? ' is-selected' : ''}`
          + `${ruleTone ? ` is-rule-${ruleTone}` : ''}${hasBookmark ? ' is-bookmarked' : ''}`,
        'data-seq': String(frame.seq ?? ''),
      },
      el('span', { class: 'uart-time', text: `${hasBookmark ? '★ ' : ''}${frameTime(frame)}` }),
      el('span', { class: 'uart-dir', text: isTx ? 'TX' : 'RX' }),
      el('span', { class: 'uart-len', text: `${frame.length}B` }),
    )
    if (hasHex) row.append(el('span', { class: 'uart-hex', text: frameHex(frame) }))
    if (hasHex && hasAscii) row.append(el('span', { class: 'uart-grip-hex', title: t('dragDivider') }))
    if (hasAscii) row.append(el('span', { class: 'uart-ascii', text: frameText(frame) }))
    return row
  }

  function renderTape() {
    pendingFrames.length = 0
    renderTapeCols()
    const visible = currentFrames()
    state.visibleCount = visible.length
    refs.count.textContent = `${t('frameCount', { count: visible.length })} · ${t('seq', { seq: state.lastSeq })}`
    refs.tape.textContent = ''
    if (visible.length === 0) {
      refs.tape.append(
        el(
          'div',
          { class: 'uart-empty' },
          el('div', { class: 'uart-empty-icon' }, uartGlyph(28)),
          el('div', { class: 'uart-empty-title', text: state.frames.length === 0 ? t('emptyTitle') : t('emptyFiltered') }),
          el('div', { class: 'uart-empty-body', text: state.frames.length === 0 ? t('emptyBody') : t('emptyFilteredBody') }),
        ),
      )
      syncJumpBottom()
      renderInspector()
      return
    }
    const fragment = document.createDocumentFragment()
    let slice = visible.slice(-MAX_ROWS)
    if (state.search.currentSeq !== null && visible.length > MAX_ROWS) {
      const hitPos = visible.findIndex((f) => f.seq === state.search.currentSeq)
      if (hitPos >= 0 && hitPos < visible.length - MAX_ROWS) {
        const start = Math.max(0, Math.min(hitPos - Math.floor(MAX_ROWS / 2), visible.length - MAX_ROWS))
        slice = visible.slice(start, start + MAX_ROWS)
      }
    }
    for (const frame of slice) fragment.append(frameRow(frame))
    refs.tape.append(fragment)
    if (state.follow) refs.tape.scrollTop = refs.tape.scrollHeight
    syncJumpBottom()
    renderInspector()
  }

  /**
   * Frame rendering is batched per animation frame.
   *
   * A busy line can deliver hundreds of frames per second; appending one DOM
   * row, rewriting the counter and forcing a scroll reflow for each of them
   * locks the renderer. Frames land in a queue and one fragment append per
   * animation frame paints them, so a burst costs one layout instead of N.
   */
  const MAX_ROWS = 800
  const pendingFrames = []
  let flushScheduled = false
  let flushHandle = 0

  function flushFrames() {
    flushScheduled = false
    if (pendingFrames.length === 0) return
    const batch = pendingFrames.splice(0, pendingFrames.length)
    const hexFilter = state.filter.hex.replace(/\s+/g, '').toUpperCase()
    let matched = 0
    const rows = []
    for (const frame of batch) {
      if (!passes(frame, hexFilter)) continue
      matched += 1
      rows.push(frame)
    }
    if (matched > 0) {
      // A hidden panel can queue a whole buffer before the next animation
      // frame; only the newest screenful survives the trim below, so build
      // that many rows instead of thousands that are removed immediately.
      const fragment = document.createDocumentFragment()
      for (const frame of rows.slice(-MAX_ROWS)) fragment.append(frameRow(frame))
      const empty = refs.tape.querySelector('.uart-empty')
      if (empty) empty.remove()
      refs.tape.append(fragment)
      state.visibleCount = Math.min(state.frames.length, state.visibleCount + matched)
      while (refs.tape.childElementCount > MAX_ROWS) refs.tape.firstElementChild.remove()
    }
    if (state.search.query.trim().length > 0 && matched > 0) {
      const needle = state.search.query.trim().toLowerCase()
      const hexNeedle = state.search.query.trim().replace(/\s+/g, '').toUpperCase()
      let addedHit = false
      for (const frame of rows) {
        if (frameText(frame).toLowerCase().includes(needle) || String(frame.raw ?? '').toUpperCase().includes(hexNeedle)) {
          state.search.hits.push(frame)
          state.search.hitSeqs.add(frame.seq)
          addedHit = true
        }
      }
      if (addedHit) updateSearchCount()
    }
    refs.count.textContent = `${t('frameCount', { count: state.visibleCount })} · ${t('seq', { seq: state.lastSeq })}`
    if (state.follow) {
      refs.tape.scrollTop = refs.tape.scrollHeight
    } else if (matched > 0) {
      state.unseenWhilePaused += matched
      syncJumpBottom()
    }
    if (pendingFrames.length > 0) scheduleFlush()
  }

  function scheduleFlush() {
    if (flushScheduled) return
    flushScheduled = true
    flushHandle = requestAnimationFrame(flushFrames)
  }

  function appendFrame(frame) {
    packFrame(frame)
    state.frames.push(frame)
    if (state.frames.length > 5000) state.frames.splice(0, state.frames.length - 4000)
    state.rate[state.rate.length - 1] += 1
    if (frame.direction === 'tx') state.txTotal += 1
    else state.rxTotal += 1
    feedPlotter(frame)
    feedResponder(frame)
    pendingFrames.push(frame)
    if (pendingFrames.length > 2000) pendingFrames.splice(0, pendingFrames.length - 2000)
    scheduleFlush()
  }

  /**
   * Telemetry strip: frames/second for the last minute plus the RX/TX split.
   *
   * This is the "is data actually flowing" indicator — a static frame count
   * cannot distinguish a live link from a stalled one.
   */
  function renderTelemetry() {
    const rates = state.rate
    // Average over the last 5 seconds: a single bucket reads 0 right after a
    // tick even on a live link, which looked like "no data".
    const recent = rates.slice(-5)
    const perSecond = Math.round(recent.reduce((sum, value) => sum + value, 0) / Math.max(1, recent.length))
    refs.rateLabel.textContent = `${perSecond}/s`
    // Idle is not an error — dim the rate instead of shouting a bare "0/s" next
    // to a long frame list.
    refs.rateLabel.classList.toggle('is-idle', perSecond === 0)
    refs.rateLabel.title = t('rateHint')
    refs.rxCount.textContent = t('tallyRx', { count: state.rxTotal })
    refs.txCount.textContent = t('tallyTx', { count: state.txTotal })
    refs.tally.title = t('tallyHint')
  }

  function sync() {
    const connected = state.connected
    refs.port.disabled = connected
    refs.portRefresh.disabled = connected
    refs.portHelp.style.display = !connected && state.hub === 'up' && state.ports.length === 0 ? '' : 'none'
    refs.baud.disabled = connected
    // Encoding is live-tunable: a GBK device already streaming must be readable
    // without dropping the port, so this one stays enabled while connected.
    refs.encoding.disabled = false
    refs.liveEncodingTag.style.display = connected ? '' : 'none'
    refs.rail.classList.toggle('is-connected', connected && state.ownsPort)
    refs.rail.classList.toggle('is-agent-held', connected && !state.ownsPort)
    refs.dataBits.disabled = connected
    refs.parity.disabled = connected
    refs.stopBits.disabled = connected
    // Framing is live-tunable too: switching from raw to line must take effect
    // on the open port, not force a reconnect.
    refs.protocol.disabled = false
    refs.connect.style.display = connected ? 'none' : ''
    refs.stop.style.display = connected ? '' : 'none'
    refs.stop.disabled = state.busy
    refs.close.style.display = connected ? '' : 'none'
    refs.connect.disabled = state.busy || String(state.port ?? '').trim().length === 0
    refs.connect.textContent = state.busy ? t('connecting') : t('connect')
    refs.dtrBtns.forEach((button, index) => {
      const active = state.signals.dtr === (index === 1)
      button.disabled = !connected
      button.setAttribute('aria-pressed', active ? 'true' : 'false')
      button.classList.toggle('is-active', active)
    })
    refs.rtsBtns.forEach((button, index) => {
      const active = state.signals.rts === (index === 1)
      button.disabled = !connected
      button.setAttribute('aria-pressed', active ? 'true' : 'false')
      button.classList.toggle('is-active', active)
    })
    refs.break.disabled = !connected || state.macroRunning
    for (const btn of refs.macroBtns) btn.disabled = !connected || state.macroRunning
    syncRecord()
    syncDrawerButtons()
    syncSend()
    syncChips()
    renderQuick()
  }

  function setSendMode(mode) {
    state.sendMode = mode === 'hex' ? 'hex' : 'text'
    refs.sendModeBtns.forEach((button) => {
      const active = button.getAttribute('data-send-mode') === state.sendMode
      button.classList.toggle('is-active', active)
      button.setAttribute('aria-pressed', active ? 'true' : 'false')
    })
    refs.sendText.placeholder = state.sendMode === 'hex' ? t('sendHexPlaceholder') : t('sendPlaceholder')
    refs.lineEnding.disabled = state.sendMode === 'hex'
    syncSend()
    savePrefs()
  }

  function parseSendPayload(text, mode = state.sendMode) {
    if (mode === 'hex') {
      const clean = String(text ?? '').replace(/\s+/g, '')
      if (clean.length === 0) return { ok: false, bytes: 0, error: '' }
      if (!/^[0-9A-Fa-f]+$/.test(clean)) return { ok: false, bytes: 0, error: t('hexInvalidChars') }
      if (clean.length % 2 !== 0) return { ok: false, bytes: 0, error: t('hexOddLength') }
      return { ok: true, bytes: clean.length / 2, data: clean.toUpperCase(), encoding: 'hex' }
    }
    if (String(text ?? '').length === 0) return { ok: false, bytes: 0, error: '' }
    const full = text + state.lineEnding
    return { ok: true, bytes: new TextEncoder().encode(full).length, data: full, encoding: state.encoding }
  }

  function syncSend() {
    const parsed = parseSendPayload(state.sendText, state.sendMode)
    refs.sendError.style.display = parsed.error ? '' : 'none'
    refs.sendError.textContent = parsed.error || ''
    refs.send.disabled = !state.connected || !parsed.ok
    refs.send.textContent = !parsed.ok ? t('send') : `${t('send')} · ${t('bytes', { count: parsed.bytes })}`
    refs.sendText.disabled = !state.connected
  }

  function syncRecord() {
    refs.record.disabled = !state.connected
    refs.record.classList.toggle('is-recording', state.recording)
    refs.record.textContent = state.recording ? t('recordStop') : t('recordStart')
    refs.record.title = state.recording ? t('recordActiveHint', { path: state.recordPath }) : t('recordHint')
  }

  function syncChips() {
    const online = state.hub === 'up'
    const offline = state.hub === 'down'
    refs.chip.className = `uart-chip${online ? ' is-online' : offline ? ' is-offline' : ''}`
    refs.chip.title = offline ? t('offlineHint') : ''
    const linkLabel = state.connected && state.activePort
      ? `${state.activePort}${state.activeBaud ? ` · ${state.activeBaud}` : ''}`
      : (online ? t('online') : offline ? t('offline') : '…')
    refs.chip.lastElementChild.textContent = linkLabel
    refs.session.style.display = state.connected ? '' : 'none'
    refs.session.textContent = state.connected ? (state.ownsPort ? t('owned') : t('agentChip')) : ''
    refs.session.title = state.connectionId ?? ''

    // Ownership: locking every input without saying why reads as a bug, so the
    // Agent-held case gets its own strip and an explicit way out.
    const agentHeld = state.connected && !state.ownsPort
    refs.owner.style.display = agentHeld ? '' : 'none'
    if (agentHeld) {
      refs.owner.textContent = ''
      refs.owner.append(
        el('span', { class: 'uart-agent-dot', 'aria-hidden': 'true' }),
        el('span', { class: 'uart-banner-text', text: t('agentOwned') }),
        el('button', { class: 'uart-button', type: 'button', text: t('stopMonitorAgent'), onclick: stopMonitoring }),
      )
    }
    // The rail keeps the short label: the long "does not close the Agent's
    // port" wording belongs to the ownership strip, and repeating it in both
    // places read as two different actions.
    refs.stop.textContent = t('stopMonitor')
  }

  /** Persisted user preferences; a missing storage entry keeps the defaults. */
  const PREF_KEY = 'mcp-uart.ui'
  const VALID_RULE_MODES = new Set(['regex', 'text', 'hex'])
  const VALID_RULE_ACTIONS = new Set(['red', 'amber', 'green', 'blue', 'mute'])
  const VALID_REPLY_MODES = new Set(['text', 'hex'])
  function savePrefs() {
    try {
      window.localStorage.setItem(PREF_KEY, JSON.stringify({
        rail: state.railWidth,
        ascii: state.asciiWidth,
        showHex: state.showHex,
        showAscii: state.showAscii,
        showDelta: state.showDelta,
        sendMode: state.sendMode,
        quick: state.quick,
        cmdHistory: state.cmdHistory.slice(0, 50),
        rules: state.rules,
        fields: state.fields,
        responder: { enabled: state.responder.enabled, rules: state.responder.rules.map(({ hits, _fires, ...rest }) => rest) },
        plotRegex: state.plotter.regex,
      }))
      window.dispatchEvent(new CustomEvent('uart-prefs-sync', { detail: { source: uid } }))
    } catch {
      /* storage disabled: the layout still works for this session */
    }
  }
  function loadPrefs() {
    try {
      const saved = JSON.parse(window.localStorage.getItem(PREF_KEY) ?? 'null')
      if (!saved || typeof saved !== 'object') return
      if (Number.isFinite(saved.rail)) state.railWidth = clamp(saved.rail, 190, 460)
      if (Number.isFinite(saved.ascii)) state.asciiWidth = clamp(saved.ascii, 100, 620)
      if (typeof saved.showHex === 'boolean') state.showHex = saved.showHex
      if (typeof saved.showAscii === 'boolean') state.showAscii = saved.showAscii
      if (typeof saved.showDelta === 'boolean') state.showDelta = saved.showDelta
      if (saved.sendMode === 'hex' || saved.sendMode === 'text') state.sendMode = saved.sendMode
      if (typeof saved.plotRegex === 'string' && saved.plotRegex.length <= MAX_REGEX_PATTERN) {
        state.plotter.regex = saved.plotRegex
        refs.plotRegex.value = saved.plotRegex
      }
      if (Array.isArray(saved.rules)) {
        state.rules = saved.rules
          .filter((r) => r && typeof r.pattern === 'string' && r.pattern.length <= MAX_REGEX_PATTERN)
          .slice(0, 32)
          .map((r, i) => ({
            id: typeof r.id === 'string' ? r.id : `r-${i}`,
            enabled: r.enabled !== false,
            pattern: r.pattern,
            mode: VALID_RULE_MODES.has(r.mode) ? r.mode : 'regex',
            action: VALID_RULE_ACTIONS.has(r.action) ? r.action : 'red',
          }))
        state.rulesVersion += 1
      }
      if (Array.isArray(saved.fields)) {
        state.fields = saved.fields
          .filter((f) => f && typeof f.name === 'string')
          .slice(0, 32)
          .map((f, i) => ({
            id: typeof f.id === 'string' ? f.id : `f-${i}`,
            name: f.name.slice(0, 40),
            headerHex: typeof f.headerHex === 'string' ? f.headerHex : '',
            offset: Math.max(0, Math.floor(Number(f.offset) || 0)),
            type: typeof f.type === 'string' ? f.type : 'u8',
            scale: Number.isFinite(Number(f.scale)) && Number(f.scale) !== 0 ? Number(f.scale) : 1,
            unit: typeof f.unit === 'string' ? f.unit.slice(0, 16) : '',
          }))
      }
      if (saved.responder && typeof saved.responder === 'object') {
        state.responder.enabled = saved.responder.enabled === true
        if (Array.isArray(saved.responder.rules)) {
          state.responder.rules = saved.responder.rules
            .filter((r) => r && typeof r.pattern === 'string' && r.pattern.length <= MAX_REGEX_PATTERN && typeof r.reply === 'string')
            .slice(0, 32)
            .map((r, i) => ({
              id: typeof r.id === 'string' ? r.id : `ar-${i}`,
              enabled: r.enabled !== false,
              pattern: r.pattern,
              matchMode: VALID_RULE_MODES.has(r.matchMode) ? r.matchMode : 'regex',
              reply: r.reply,
              replyMode: VALID_REPLY_MODES.has(r.replyMode) ? r.replyMode : 'text',
              delayMs: Number.isFinite(Number(r.delayMs)) ? Math.max(0, Number(r.delayMs)) : 0,
              hits: 0,
            }))
        }
      }
      if (Array.isArray(saved.quick)) {
        state.quick = saved.quick
          .filter((item) => item && typeof item.text === 'string')
          .slice(0, 24)
          .map((item) => ({ label: String(item.label ?? item.text).slice(0, 40), text: item.text, mode: item.mode === 'hex' ? 'hex' : 'text' }))
      }
      if (Array.isArray(saved.cmdHistory)) {
        state.cmdHistory = saved.cmdHistory
          .filter((item) => item && typeof item.text === 'string')
          .slice(0, 50)
          .map((item) => ({ text: item.text, mode: item.mode === 'hex' ? 'hex' : 'text' }))
      }
    } catch {
      /* ignore malformed prefs */
    }
  }
  const clamp = (value, min, max) => Math.min(Math.max(value, min), max)

  function applyColumnWidths() {
    refs.body.style.setProperty('--uart-rail-w', `${state.railWidth}px`)
    refs.tape.style.setProperty('--uart-ascii-w', `${state.asciiWidth}px`)
    refs.tapeCols.style.setProperty('--uart-ascii-w', `${state.asciiWidth}px`)
  }

  /**
   * Breakpoints measured from the console's own box, not from window.
   *
   * `is-tiny` is the "too small to lay out" state: below a usable width/height
   * the console keeps a minimum content size and lets the host scroll, so the
   * panel degrades into something you can pan through instead of clipping.
   */
  let sizeObserver = null
  function applyResponsive(width, height) {
    const hasHeight = typeof height === 'number' && height > 0
    // Wide-but-short docks/windows keep the side-by-side layout with a slimmer
    // rail so a stacked top bar doesn't starve the frame tape vertically.
    const wideShort = width >= 640 && hasHeight && height < 460
    root.classList.toggle('is-narrow', !wideShort && width < 860)
    root.classList.toggle('is-wide-short', wideShort)
    root.classList.toggle('is-tight', width < 620)
    root.classList.toggle('is-compact-composer', width < 460)
    root.classList.toggle('is-wrap-head', width < 460 || (width < 620 && !dense))
    root.classList.toggle('is-tiny', width < 430 || (hasHeight && height < 300))
    root.classList.toggle('is-short', hasHeight && height < 580)
    root.classList.toggle('is-very-short', hasHeight && height < 460)
  }
  function observeSize() {
    applyResponsive(root.clientWidth, root.clientHeight)
    if (typeof ResizeObserver === 'undefined') return
    sizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) applyResponsive(entry.contentRect.width, entry.contentRect.height)
      plotThemeCache = null
      if (state.tab === 'plotter') schedulePlotDraw()
    })
    sizeObserver.observe(root)
  }

  function syncHexToggle() {
    refs.hexToggle.classList.toggle('is-off', !state.showHex)
    refs.hexToggle.setAttribute('aria-pressed', state.showHex ? 'true' : 'false')
  }

  function syncDeltaToggle() {
    refs.deltaToggle.classList.toggle('is-off', !state.showDelta)
    refs.deltaToggle.setAttribute('aria-pressed', state.showDelta ? 'true' : 'false')
  }

  /** Click any frame row (outside an active text selection) to inspect its bytes and checksums. */
  refs.tape.addEventListener('click', (event) => {
    if (event.target instanceof Element && event.target.closest('.uart-grip-hex')) return
    const sel = window.getSelection?.()
    if (sel && sel.toString().length > 0) return
    const row = event.target instanceof Element ? event.target.closest('.uart-frame') : null
    if (!row) return
    const seq = Number(row.getAttribute('data-seq'))
    if (Number.isFinite(seq) && seq > 0) selectFrame(seq)
  })

  /** Hex-column grips are delegated on the tape, so no per-row listeners are needed. */
  refs.tape.addEventListener('pointerdown', (event) => {
    const grip = event.target instanceof Element ? event.target.closest('.uart-grip-hex') : null
    if (grip === null || event.button !== 0) return
    event.preventDefault()
    const startX = event.clientX
    const startW = state.asciiWidth
    grip.classList.add('is-dragging')
    root.classList.add('is-resizing')
    const move = (moveEvent) => {
      state.asciiWidth = clamp(startW - (moveEvent.clientX - startX), 100, 620)
      applyColumnWidths()
    }
    const teardown = () => {
      grip.classList.remove('is-dragging')
      root.classList.remove('is-resizing')
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancel)
      activeCleanups.delete(teardown)
    }
    const cancel = () => teardown()
    const up = () => {
      teardown()
      savePrefs()
    }
    activeCleanups.add(teardown)
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
  })

  /** Pointer-drag a vertical divider; deltas are in CSS pixels. */
  function bindGrip(node, getWidth, setWidth) {
    node.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return
      event.preventDefault()
      const startX = event.clientX
      const startW = getWidth()
      node.classList.add('is-dragging')
      root.classList.add('is-resizing')
      const move = (moveEvent) => setWidth(startW + (moveEvent.clientX - startX))
      const teardown = () => {
        node.classList.remove('is-dragging')
        root.classList.remove('is-resizing')
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', up)
        window.removeEventListener('pointercancel', cancel)
        activeCleanups.delete(teardown)
      }
      const cancel = () => teardown()
      const up = () => {
        teardown()
        savePrefs()
      }
      activeCleanups.add(teardown)
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
      window.addEventListener('pointercancel', cancel)
    })
  }

  function notify(notice) {
    if (notice === null) {
      refs.banner.style.display = 'none'
      refs.toast.style.display = 'none'
      return
    }
    if (notice.tone !== 'error') {
      refs.toast.className = `uart-toast is-${notice.tone ?? 'info'}`
      refs.toast.textContent = notice.text
      refs.toast.style.display = ''
      clearTimeout(refs.toastTimer)
      refs.toastTimer = setTimeout(() => { refs.toast.style.display = 'none' }, 3200)
      return
    }
    refs.banner.className = 'uart-banner is-error'
    refs.banner.style.display = ''
    refs.banner.textContent = ''
    refs.banner.append(
      el('span', { class: 'uart-banner-text', text: notice.text }),
      el('button', { class: 'uart-button is-quiet is-compact', type: 'button', text: '×', onclick: () => { refs.banner.style.display = 'none' } }),
    )
  }

  // ── orchestrator page ─────────────────────────────────────────────────────────────
  function orchestratorProfile() {
    return state.orchestrator.profiles.find((profile) => profile.name === state.orchestrator.profile) ?? null
  }

  function setTab(kind) {
    if (kind === 'orchestrator' && !state.orchestrator.available) return
    state.tab = ['plotter', 'history', 'orchestrator', 'capture'].includes(kind) ? kind : 'monitor'
    for (const [tabName, btn] of [
      ['monitor', refs.tabMonitor],
      ['plotter', refs.tabPlotter],
      ['orchestrator', refs.tabOrchestrator],
      ['history', refs.tabHistory],
      ['capture', refs.tabCapture],
    ]) {
      const active = state.tab === tabName
      btn.classList.toggle('is-active', active)
      btn.setAttribute('aria-selected', active ? 'true' : 'false')
    }
    refs.body.style.display = state.tab === 'monitor' ? '' : 'none'
    plotterBody.style.display = state.tab === 'plotter' ? '' : 'none'
    orchestratorBody.style.display = state.tab === 'orchestrator' ? '' : 'none'
    historyBody.style.display = state.tab === 'history' ? '' : 'none'
    captureBody.style.display = state.tab === 'capture' ? '' : 'none'
    if (state.tab === 'plotter') { renderPlotLegend(); schedulePlotDraw() }
    if (state.tab === 'orchestrator') refreshOrchestrator()
    if (state.tab === 'history') loadHistory()
  }

  /** Debounce history queries so typing in a filter does not spam the Hub. */
  function scheduleHistory() {
    clearTimeout(state.history.timer)
    state.history.timer = setTimeout(() => loadHistory(), 250)
  }

  /**
   * Read the Hub's session archive.
   *
   * Unlike the live tape this survives reconnects and is searchable, which is
   * what "历史消息" needs: look back at what the device said earlier without
   * keeping the window open.
   */
  async function loadHistory() {
    try {
      const params = new URLSearchParams({ limit: '500' })
      if (state.history.text) params.set('text', state.history.text)
      if (state.history.hex) params.set('hex', state.history.hex)
      if (refs.histDir.value !== 'all') params.set('direction', refs.histDir.value)
      const data = await readJson(`api/history?${params.toString()}`)
      state.history.frames = Array.isArray(data?.frames) ? data.frames : []
      state.history.total = Number(data?.total ?? 0)
      state.history.loaded = true
      renderHistory()
    } catch (error) {
      notify({ tone: 'error', text: t('historyFailed', { reason: errorText(error) }) })
    }
  }

  function renderHistory() {
    const frames = state.history.frames
    refs.histCount.textContent = t('historyCount', { shown: frames.length, total: state.history.total })
    refs.histList.textContent = ''
    if (frames.length === 0) {
      refs.histList.append(
        el(
          'div',
          { class: 'uart-empty' },
          el('div', { class: 'uart-empty-title', text: t('historyEmpty') }),
          el('div', { class: 'uart-empty-body', text: t('historyEmptyBody') }),
        ),
      )
      return
    }
    const fragment = document.createDocumentFragment()
    for (const frame of frames) {
      const isTx = frame.direction === 'tx'
      const row = el(
        'div',
        { class: `uart-frame has-ascii no-hex ${isTx ? 'is-tx' : 'is-rx'} uart-history-row` },
        el('span', { class: 'uart-time', text: fmtTime(frame.timestamp) }),
        el('span', { class: 'uart-dir', text: isTx ? 'TX' : 'RX' }),
        el('span', { class: 'uart-len', text: `${frame.length}B` }),
        el('span', { class: 'uart-ascii', text: textOf(frame) }),
      )
      fragment.append(row)
    }
    refs.histList.append(fragment)
  }

  function selectOrchestratorProfile() {
    const profile = orchestratorProfile()
    if (profile !== null) {
      state.orchestratorBaud = String(profile.serial.baudRate)
      refs.orchestratorBaud.value = String(profile.serial.baudRate)
    }
    renderOrchestratorCommands()
    syncOrchestrator()
  }

  function renderOrchestratorCommands() {
    const profile = orchestratorProfile()
    refs.orchestratorCmds.textContent = ''
    refs.orchestratorBadges.clear()
    if (profile === null) {
      refs.orchestratorCmdsCount.textContent = ''
      refs.orchestratorCmds.append(el('div', { class: 'uart-orchestrator-idle', text: t('orchestratorNoProfile') }))
      return
    }
    refs.orchestratorCmdsCount.textContent = t('orchestratorCommandsCount', { count: profile.commands.length })
    const query = String(state.orchestrator.query ?? '').trim().toLowerCase()
    const commands = query.length === 0
      ? profile.commands
      : profile.commands.filter((command) => command.name.toLowerCase().includes(query) || String(command.title ?? '').toLowerCase().includes(query))
    if (commands.length === 0) {
      refs.orchestratorCmds.append(el('div', { class: 'uart-orchestrator-idle', text: t('orchestratorNoMatch') }))
      return
    }
    for (const command of commands) {
      const badge = el('span', { class: 'uart-verdict', text: '—' })
      refs.orchestratorBadges.set(command.name, badge)
      const title = el('span', { class: 'uart-cmd-title', text: command.title })
      if (command.fpgaSuitable) title.append(el('span', { class: 'uart-cmd-flag', text: 'FPGA' }))
      refs.orchestratorCmds.append(
        el(
          'div',
          { class: 'uart-cmd' },
          el('span', { class: 'uart-cmd-name', text: command.name }),
          title,
          badge,
          el('button', { class: 'uart-button is-quiet', type: 'button', text: t('orchestratorRunOne'), onclick: () => runOrchestratorCommand(command.name) }),
        ),
      )
    }
  }

  function setVerdict(name, verdict, elapsedMs) {
    const badge = refs.orchestratorBadges.get(name)
    if (badge === undefined) return
    const tone = String(verdict ?? 'report').toLowerCase()
    badge.className = 'uart-verdict is-' + tone
    badge.textContent = elapsedMs === undefined ? String(verdict) : String(verdict) + ' · ' + Math.round(elapsedMs) + 'ms'
  }

  /** One-line-per-step text report, for pasting into a bug note or a chat. */
  function orchestratorReport() {
    const summary = state.orchestrator.summary
    const lines = []
    if (summary !== null) {
      lines.push(
        `${summary.profile}: PASS ${summary.passed} / FAIL ${summary.failed} / REPORT ${summary.report} (${Math.round(summary.elapsedMs ?? 0)}ms)`,
      )
    }
    for (const step of state.orchestrator.steps) {
      lines.push(`[${step.verdict}] ${step.command} ${step.title ? '- ' + step.title : ''} (${Math.round(step.elapsedMs ?? 0)}ms)`)
      if (Array.isArray(step.failedChecks) && step.failedChecks.length > 0) lines.push(`    failed: ${step.failedChecks.join('; ')}`)
      if (Array.isArray(step.sent) && step.sent.length > 0) lines.push(`    tx: ${step.sent.join(' ')}`)
      if (Array.isArray(step.frames) && step.frames.length > 0) {
        lines.push(`    rx: ${step.frames.map((frame) => frame.bytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ')).join(' | ')}`)
      }
    }
    return lines.join('\n')
  }

  function stepRow(step) {
    const verdict = String(step.verdict ?? 'REPORT')
    const tone = verdict.toLowerCase()
    const icon = verdict === 'PASS' ? '✓' : verdict === 'FAIL' ? '✗' : verdict === 'TIMEOUT' ? '⏱' : '○'
    const open = state.orchestrator.expanded.has(step.command)
    const hasDetail =
      (Array.isArray(step.failedChecks) && step.failedChecks.length > 0) ||
      (Array.isArray(step.sent) && step.sent.length > 0) ||
      (Array.isArray(step.frames) && step.frames.length > 0) ||
      Boolean(step.note)

    const header = el(
      'div',
      {
        class: `uart-step${hasDetail ? ' is-expandable' : ''}${open ? ' is-open' : ''}`,
        onclick: hasDetail
          ? () => {
              if (open) state.orchestrator.expanded.delete(step.command)
              else state.orchestrator.expanded.add(step.command)
              renderOrchestratorSmoke()
            }
          : undefined,
      },
      el('span', { class: 'uart-step-icon is-' + tone, text: icon }),
      el('span', { class: 'uart-step-cmd', text: step.command }),
      el('span', { class: 'uart-step-title', text: step.title ?? '' }),
      el('span', { class: 'uart-verdict is-' + tone, text: verdict }),
      el('span', { class: 'uart-step-ms', text: Math.round(step.elapsedMs ?? 0) + 'ms' }),
      hasDetail ? el('span', { class: 'uart-step-chevron', text: open ? '▾' : '▸' }) : null,
    )

    if (!hasDetail || !open) return header

    const detail = el('div', { class: 'uart-step-detail' })
    if (Array.isArray(step.failedChecks) && step.failedChecks.length > 0) {
      detail.append(el('div', { class: 'uart-step-detail-row is-bad' }, el('span', { class: 'uart-step-detail-key', text: t('orchestratorFailedChecks') }), el('span', { text: step.failedChecks.join('; ') })))
    }
    if (Array.isArray(step.sent) && step.sent.length > 0) {
      detail.append(el('div', { class: 'uart-step-detail-row' }, el('span', { class: 'uart-step-detail-key', text: 'TX' }), el('code', { text: step.sent.join(' ') })))
    }
    if (Array.isArray(step.frames) && step.frames.length > 0) {
      for (const frame of step.frames) {
        const hex = frame.bytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ')
        detail.append(el('div', { class: 'uart-step-detail-row' }, el('span', { class: 'uart-step-detail-key', text: 'RX' }), el('code', { text: hex })))
      }
    }
    if (step.note) {
      detail.append(el('div', { class: 'uart-step-detail-row' }, el('span', { class: 'uart-step-detail-key', text: t('orchestratorNote') }), el('span', { text: step.note })))
    }
    return el('div', { class: 'uart-step-block' }, header, detail)
  }

  function renderOrchestratorSmoke() {
    refs.orchestratorSteps.textContent = ''
    // Live progress while a smoke run is in flight.
    if (state.orchestrator.running && state.orchestrator.total > 0) {
      const done = state.orchestrator.steps.length
      const percent = Math.min(100, Math.round((done / state.orchestrator.total) * 100))
      refs.orchestratorProgress.style.display = ''
      refs.orchestratorProgress.textContent = ''
      refs.orchestratorProgress.append(
        el('div', { class: 'uart-orchestrator-progress-track' }, el('div', { class: 'uart-orchestrator-progress-fill', style: { width: `${percent}%` } })),
        el('span', { class: 'uart-orchestrator-progress-label', text: `${done}/${state.orchestrator.total}` }),
      )
    } else {
      refs.orchestratorProgress.style.display = 'none'
    }
    if (state.orchestrator.steps.length === 0) {
      refs.orchestratorSteps.append(
        el(
          'div',
          { class: 'uart-empty' },
          el('div', { class: 'uart-empty-title', text: state.orchestrator.running ? t('orchestratorRunning') : t('orchestratorEmpty') }),
          el('div', { class: 'uart-empty-body', text: state.orchestrator.running ? t('orchestratorWaiting') : t('orchestratorEmptyBody') }),
        ),
      )
    } else {
      for (const step of state.orchestrator.steps) refs.orchestratorSteps.append(stepRow(step))
      if (state.orchestrator.running) {
        refs.orchestratorSteps.append(
          el('div', { class: 'uart-step is-pending' }, el('span', { class: 'uart-step-icon', text: '…' }), el('span', { class: 'uart-step-cmd', text: t('orchestratorRunning') })),
        )
      }
    }
    refs.orchestratorSteps.scrollTop = refs.orchestratorSteps.scrollHeight
    const summary = state.orchestrator.summary
    refs.orchestratorSummary.className = 'uart-count' + (summary === null ? '' : summary.failed > 0 ? ' is-bad' : ' is-good')
    refs.orchestratorSummary.textContent = summary === null ? '' : t('orchestratorSummary', { passed: summary.passed, failed: summary.failed, ms: Math.round(summary.elapsedMs ?? 0) })
  }

  function syncOrchestrator() {
    const status = state.orchestrator.status
    const connected = status !== null && status.connected === true
    const profile = orchestratorProfile()
    const active = state.orchestrator.active
    refs.orchestratorProfile.disabled = connected || state.orchestrator.connecting
    refs.orchestratorPort.disabled = connected || state.orchestrator.connecting
    refs.orchestratorBaud.disabled = connected || state.orchestrator.connecting
    refs.orchestratorConnect.style.display = connected ? 'none' : ''
    refs.orchestratorDisconnect.style.display = connected ? '' : 'none'
    refs.orchestratorConnect.disabled = state.orchestrator.connecting || profile === null || (active === null && String(state.orchestratorPort ?? '').trim().length === 0)
    refs.orchestratorConnect.textContent = state.orchestrator.connecting ? t('orchestratorConnecting') : t('orchestratorConnect')
    refs.orchestratorDesc.textContent = profile === null ? '' : profile.description
    // Only offer low-power coverage when the profile actually declares it.
    const lowPowerCount = Array.isArray(profile?.lowPower) ? profile.lowPower.length : 0
    refs.orchestratorLowLabel.style.display = lowPowerCount > 0 ? '' : 'none'
    if (lowPowerCount === 0) {
      refs.orchestratorLow.checked = false
      state.orchestrator.includeLowPower = false
    }
    // Frame contract and wiring, so the operator can sanity-check the hookup
    // without opening the profile JSON.
    refs.orchestratorMeta.textContent = profile === null
      ? ''
      : [
          t('orchestratorFrameMeta', { length: profile.frame?.length ?? '?', checksum: profile.frame?.checksum ?? '?' }),
          profile.serial?.wiring ? t('orchestratorWiringMeta', { wiring: profile.serial.wiring }) : '',
        ].filter((part) => part.length > 0).join(' · ')
    if (connected) refs.orchestratorTarget.textContent = t('orchestratorConnectedHint', { profile: status.profile ?? '', port: status.port ?? '', baud: status.baudRate ?? '' })
    else if (active !== null) refs.orchestratorTarget.textContent = t('orchestratorAttachHint', { port: active.port ?? '' })
    else refs.orchestratorTarget.textContent = t('orchestratorOpenHint')
    refs.orchestratorStatus.textContent = ''
    if (!connected) {
      refs.orchestratorStatus.append(el('p', { class: 'uart-orchestrator-idle', text: t('orchestratorIdle') }))
    } else {
      const stats = status.stats ?? { framesParsed: 0, framesSent: 0, noiseBytes: 0 }
      const rows = [
        [t('orchestratorLabelProfile'), String(status.profile ?? '') + ' · ' + String(status.chip ?? '')],
        [t('orchestratorLabelPort'), String(status.port ?? '—') + ' @ ' + String(status.baudRate ?? '—')],
        [t('orchestratorLabelFrames'), t('orchestratorFramesValue', { parsed: stats.framesParsed, sent: stats.framesSent })],
        [t('orchestratorLabelNoise'), t('bytes', { count: stats.noiseBytes })],
      ]
      for (const [key, value] of rows) {
        refs.orchestratorStatus.append(
          el('div', { class: 'uart-kv-row' }, el('span', { class: 'uart-kv-key', text: key }), el('span', { class: 'uart-kv-value', text: value })),
        )
      }
    }
    refs.orchestratorSmoke.disabled = !connected || state.orchestrator.running
    refs.orchestratorSmoke.textContent = state.orchestrator.running ? t('orchestratorRunning') : t('orchestratorRunSmoke')
    refs.orchestratorLow.disabled = state.orchestrator.running || !connected
    for (const button of refs.orchestratorCmds.querySelectorAll('button')) button.disabled = !connected || state.orchestrator.running
  }

  let orchestratorLoading = false
  let hubErrorShown = false

  async function loadOrchestrator() {
    if (orchestratorLoading) return
    orchestratorLoading = true
    try {
      const data = await readJson('api/orchestrator')
      if (destroyed) return
      state.orchestrator.available = data?.available === true
      if (state.orchestrator.available) {
        state.orchestrator.profiles = Array.isArray(data?.profiles) ? data.profiles : []
        state.orchestrator.status = data?.status ?? null
        state.orchestrator.active = data?.active ?? null
        if (!state.orchestrator.profiles.some((profile) => profile.name === state.orchestrator.profile)) {
          state.orchestrator.profile = state.orchestrator.profiles.length > 0 ? state.orchestrator.profiles[0].name : ''
        }
        refs.orchestratorProfile.textContent = ''
        for (const profile of state.orchestrator.profiles) {
          refs.orchestratorProfile.append(el('option', { value: profile.name, text: profile.name + ' · ' + profile.chip }))
        }
        refs.orchestratorProfile.value = state.orchestrator.profile
        // The tab row is always visible now (History lives there too); only the
        // Orchestrator tab itself is disabled when this Hub has no Orchestrator layer.
        refs.tabOrchestrator.disabled = state.orchestrator.profiles.length === 0
        refs.tabOrchestrator.title = state.orchestrator.profiles.length === 0 ? t('orchestratorUnavailable') : ''
        selectOrchestratorProfile()
      } else {
        refs.tabOrchestrator.disabled = true
        refs.tabOrchestrator.title = t('orchestratorUnavailable')
      }
    } catch {
      if (destroyed) return
      state.orchestrator.available = false
      refs.tabOrchestrator.disabled = true
      refs.tabOrchestrator.title = t('orchestratorUnavailable')
    } finally {
      orchestratorLoading = false
    }
    syncOrchestrator()
    renderOrchestratorSmoke()
  }

  async function refreshOrchestrator() {
    try {
      const data = await readJson('api/orchestrator/status')
      state.orchestrator.status = data?.status ?? null
      state.orchestrator.active = data?.active ?? null
      state.orchestrator.available = data?.available !== false && state.orchestrator.profiles.length > 0
      syncOrchestrator()
    } catch {
      /* keep the last known Orchestrator state; the next poll retries */
    }
  }

  async function connectOrchestrator() {
    if (state.orchestrator.profile === '') return
    state.orchestrator.connecting = true
    syncOrchestrator()
    try {
      const opening = state.orchestrator.active === null
      const path = opening ? String(state.orchestratorPort ?? '').trim() : undefined
      const baud = opening && String(state.orchestratorBaud ?? '').trim() !== '' ? Number(state.orchestratorBaud) : undefined
      const data = await postJson('api/orchestrator/connect', { profile: state.orchestrator.profile, path, baudRate: baud })
      state.orchestrator.status = data?.status ?? null
      state.orchestrator.active = data?.active ?? null
      if (data?.connectionId && data.connectionId !== state.connectionId) attach(data.connectionId, data.opened === true)
      notify({ tone: 'ok', text: t('orchestratorConnected', { profile: state.orchestrator.profile, port: data?.status?.port ?? '' }) })
    } catch (error) {
      notify({ tone: 'error', text: t('orchestratorFailed', { reason: errorText(error) }) })
    } finally {
      state.orchestrator.connecting = false
      syncOrchestrator()
    }
  }

  async function disconnectOrchestrator() {
    const closePort = state.ownsPort === true
    try {
      const data = await postJson('api/orchestrator/disconnect', { closePort })
      state.orchestrator.status = data?.status ?? null
      state.orchestrator.active = data?.active ?? null
      notify({ tone: 'info', text: t('orchestratorDisconnected') })
      if (closePort) {
        closeStream()
        detachLocal()
        state.frames = []
        renderTape()
      }
    } catch (error) {
      notify({ tone: 'error', text: t('orchestratorFailed', { reason: errorText(error) }) })
    }
    syncOrchestrator()
  }

  async function runSmoke() {
    if (state.orchestrator.running) return
    state.orchestrator.running = true
    state.orchestrator.steps = []
    state.orchestrator.summary = null
    state.orchestrator.total = 0
    state.orchestrator.expanded.clear()
    renderOrchestratorSmoke()
    syncOrchestrator()
    try {
      const data = await postJson('api/orchestrator/smoke', { includeLowPower: state.orchestrator.includeLowPower })
      const result = data?.result ?? null
      state.orchestrator.summary = result
      if (result !== null && Array.isArray(result.steps)) state.orchestrator.steps = result.steps
      if (result !== null) {
        for (const step of result.steps ?? []) setVerdict(step.command, step.verdict, step.elapsedMs)
        notify({
          tone: result.allPassed ? 'ok' : 'error',
          text: result.allPassed ? t('orchestratorSmokeDone', result) : t('orchestratorSmokeFailed', result),
        })
      }
    } catch (error) {
      notify({ tone: 'error', text: t('orchestratorFailed', { reason: errorText(error) }) })
    } finally {
      state.orchestrator.running = false
      renderOrchestratorSmoke()
      syncOrchestrator()
    }
  }

  async function runOrchestratorCommand(name) {
    if (state.orchestrator.running) return
    try {
      const data = await postJson('api/orchestrator/run', { name })
      const result = data?.result
      if (result !== undefined) setVerdict(result.command, result.verdict, result.elapsedMs)
      notify({
        tone: result !== undefined && (result.verdict === 'PASS' || result.verdict === 'REPORT') ? 'ok' : 'error',
        text: t('orchestratorRunDone', { command: name, verdict: result?.verdict ?? '?', ms: Math.round(result?.elapsedMs ?? 0) }),
      })
    } catch (error) {
      notify({ tone: 'error', text: t('orchestratorFailed', { reason: errorText(error) }) })
    }
  }


  // ── backend ──────────────────────────────────────────────────────────────
  async function loadPorts(announce = false) {
    try {
      const data = await readJson('api/ports')
      state.ports = Array.isArray(data?.ports) ? data.ports : []
      state.hub = 'up'
      refs.portList.textContent = ''
      for (const port of state.ports) refs.portList.append(el('option', { value: port.path, text: port.manufacturer ?? '' }))
      if ((state.port ?? '').length === 0 && state.ports.length > 0) {
        state.port = state.ports[0].path
        refs.port.value = state.port
      }
      if (announce) notify({ tone: 'ok', text: t('portsRefreshed', { count: state.ports.length }) })
    } catch {
      state.hub = 'down'
    }
    syncChips()
    sync()
  }

  async function syncStatusMeta() {
    if (destroyed) return
    try {
      const data = await readJson('api/status')
      if (destroyed) return
      const cfg = data?.active?.config
      state.activePort = cfg?.path ?? ''
      state.activeBaud = Number(cfg?.baudRate ?? 0)
      state.recording = Boolean(data?.monitor?.active)
      state.recordPath = data?.monitor?.logPath ?? ''
      if (state.connected && cfg) {
        if (state.activePort && !state.port) {
          state.port = state.activePort
          refs.port.value = state.activePort
        }
        if (cfg.baudRate) {
          const b = String(cfg.baudRate)
          if ([...refs.baud.options].some((o) => o.value === b)) {
            state.baud = b
            refs.baud.value = b
          }
        }
        if (cfg.encoding && [...refs.encoding.options].some((o) => o.value === cfg.encoding)) {
          state.encoding = cfg.encoding
          refs.encoding.value = cfg.encoding
        }
        if (cfg.protocol && [...refs.protocol.options].some((o) => o.value === cfg.protocol)) {
          state.protocol = cfg.protocol
          refs.protocol.value = cfg.protocol
        }
      }
      syncChips()
      syncRecord()
    } catch {
      /* ignore transient poll error */
    }
  }

  function openStream(sinceSeq) {
    closeStream()
    if (destroyed || !state.connected) return
    const source = new EventSource(apiUrl(`events/stream?sinceSeq=${sinceSeq}`))
    source.addEventListener('open', () => { streamRetries = 0 })
    source.addEventListener('frame', (event) => {
      if (destroyed) return
      try {
        const frame = JSON.parse(event.data)
        if (typeof frame?.seq === 'number') {
          if (frame.seq <= state.lastSeq) return
          state.lastSeq = frame.seq
        }
        appendFrame(frame)
      } catch {
        /* a malformed frame must not kill the stream */
      }
    })
    source.addEventListener('orchestrator', (event) => {
      if (destroyed) return
      try {
        const payload = JSON.parse(event.data)
        if (payload?.kind === 'smoke-start') {
          state.orchestrator.running = true
          state.orchestrator.steps = []
          state.orchestrator.summary = null
          state.orchestrator.total = Number(payload.total ?? 0)
          renderOrchestratorSmoke()
          syncOrchestrator()
        } else if (payload?.kind === 'smoke-step' && payload.step) {
          state.orchestrator.steps.push(payload.step)
          renderOrchestratorSmoke()
          setVerdict(payload.step.command, payload.step.verdict, payload.step.elapsedMs)
        } else if (payload?.kind === 'smoke-done' && payload.summary) {
          state.orchestrator.summary = payload.summary
          renderOrchestratorSmoke()
        }
      } catch {
        /* a malformed progress event must not kill the stream */
      }
    })
    source.addEventListener('close', () => {
      closeStream()
      detachLocal()
      if (!destroyed) notify({ tone: 'info', text: t('streamClosed') })
    })
    source.onerror = () => {
      if (destroyed || !state.connected || state.stream !== source) return
      // Reconnect manually with bounded backoff using the latest lastSeq so we
      // never replay stale sinceSeq URLs in a tight browser loop.
      closeStream()
      const delay = Math.min(15000, 1000 * (2 ** Math.min(streamRetries, 4)))
      streamRetries += 1
      streamRetryTimer = setTimeout(() => {
        streamRetryTimer = 0
        if (!destroyed && state.connected) openStream(state.lastSeq)
      }, delay)
    }
    state.stream = source
  }

  function closeStream() {
    if (streamRetryTimer) {
      clearTimeout(streamRetryTimer)
      streamRetryTimer = 0
    }
    if (state.stream !== null) {
      state.stream.close()
      state.stream = null
    }
  }

  function detachLocal() {
    stopAuto()
    clearResponderTimers()
    replayGen += 1
    macroGen += 1
    state.replaying = false
    state.connected = false
    state.connectionId = null
    state.ownsPort = false
    state.activePort = ''
    state.activeBaud = 0
    state.recording = false
    state.recordPath = ''
    state.selectedSeq = null
    if (!destroyed) {
      renderInspector()
      sync()
    }
  }

  function attach(connectionId, ownsPort) {
    if (destroyed) return
    state.connected = true
    state.connectionId = connectionId
    state.ownsPort = ownsPort === true
    state.lastSeq = 0
    state.responder.watermarkSeq = 0
    state.frames = []
    state.selectedSeq = null
    state.unseenWhilePaused = 0
    streamRetries = 0
    renderTape()
    sync()
    syncStatusMeta()
    // Replay only the recent tail: a full backlog makes the first paint heavy
    // and the reader does not need history older than the last screenful.
    readJson('api/health')
      .then((health) => {
        if (destroyed || !state.connected || state.connectionId !== connectionId) return
        const seq = typeof health?.seq === 'number' ? health.seq : 0
        // Set watermark so historical replay frames never trigger auto-responder.
        state.responder.watermarkSeq = seq
        openStream(Math.max(0, seq - 200))
      })
      .catch(() => {
        if (destroyed || !state.connected || state.connectionId !== connectionId) return
        openStream(0)
      })
  }

  async function attachIfNeeded(force = false) {
    if (destroyed) return
    if (!force && document.hidden) return
    // Follow the Hub's active connection unless the operator deliberately
    // detached: when the Agent opens a port (or switches ports), the panel
    // starts showing that session within one poll instead of staying blank.
    if (!state.autoAttach && !force) return
    try {
      const health = await readJson('api/health')
      if (destroyed) return
      const wasDown = state.hub !== 'up'
      state.hub = 'up'
      if (hubErrorShown) {
        hubErrorShown = false
        notify(null)
      }
      syncChips()
      // Recover Orchestrator & port list automatically when Hub finishes booting
      // after initial panel mount (so the Orchestrator tab never stays locked disabled).
      if (!state.orchestrator.available || state.orchestrator.profiles.length === 0) {
        loadOrchestrator()
      }
      if (wasDown && state.ports.length === 0) {
        loadPorts()
      }
      if (!health?.activeConnectionId) return
      if (state.connected && health.activeConnectionId === state.connectionId) return
      attach(health.activeConnectionId, health.ownsPort === true)
      notify({ tone: 'info', text: t('monitorAttached') })
    } catch (error) {
      if (destroyed) return
      state.hub = 'down'
      syncChips()
      if (!hubErrorShown) {
        const msg = errorText(error)
        if (msg) {
          hubErrorShown = true
          notify({ tone: 'error', text: msg })
        }
      }
    }
  }

  async function connect() {
    const path = String(state.port ?? '').trim()
    if (path.length === 0) return
    // A manual connect re-arms following: the panel mirrors the Hub again.
    state.autoAttach = true
    state.busy = true
    sync()
    notify(null)
    try {
      const data = await postJson('api/connect', {
        path,
        baudRate: Number(state.baud),
        dataBits: Number(state.dataBits),
        stopBits: Number(state.stopBits),
        parity: state.parity,
        encoding: state.encoding,
        protocol: state.protocol,
      })
      attach(data.connectionId, true)
      notify({ tone: 'ok', text: t('connected', { path: data?.info?.config?.path ?? path, baud: String(data?.info?.config?.baudRate ?? state.baud) }) })
    } catch (error) {
      notify({ tone: 'error', text: t('connectFailed', { reason: errorText(error) }) })
    } finally {
      state.busy = false
      sync()
    }
  }

  async function stopMonitoring() {
    state.autoAttach = false
    try {
      await postJson('api/detach', {})
      notify({ tone: 'info', text: t('detached') })
    } catch (error) {
      notify({ tone: 'error', text: errorText(error) })
    }
    closeStream()
    detachLocal()
    state.frames = []
    renderTape()
  }

  async function closePort() {
    try {
      await postJson('api/disconnect', {})
      notify({ tone: 'info', text: t('closed') })
    } catch (error) {
      notify({ tone: 'error', text: errorText(error) })
    }
    closeStream()
    detachLocal()
    state.frames = []
    renderTape()
  }

  function rememberCmd(text, mode) {
    const trimmed = String(text ?? '').trim()
    if (!trimmed) return
    const first = state.cmdHistory[0]
    if (first && first.text === trimmed && first.mode === mode) return
    state.cmdHistory.unshift({ text: trimmed, mode })
    state.cmdHistory = state.cmdHistory.slice(0, 50)
    state.cmdHistIdx = -1
    savePrefs()
  }

  async function send() {
    const parsed = parseSendPayload(state.sendText, state.sendMode)
    if (!parsed.ok) return
    try {
      const result = await postJson('api/write', { data: parsed.data, encoding: parsed.encoding })
      rememberCmd(state.sendText, state.sendMode)
      notify({ tone: 'ok', text: t('sent', { count: result?.bytesWritten ?? parsed.bytes }) })
    } catch (error) {
      notify({ tone: 'error', text: t('sendFailed', { reason: errorText(error) }) })
    }
  }

  /** Write one string immediately without touching the composer (quick/auto). */
  async function sendString(text, mode = state.sendMode) {
    if (!state.connected || !text) return false
    const parsed = parseSendPayload(text, mode)
    if (!parsed.ok) {
      if (parsed.error) notify({ tone: 'error', text: parsed.error })
      return false
    }
    try {
      await postJson('api/write', { data: parsed.data, encoding: parsed.encoding })
      return true
    } catch (error) {
      notify({ tone: 'error', text: t('sendFailed', { reason: errorText(error) }) })
      return false
    }
  }

  async function toggleRecord() {
    if (!state.connected) {
      notify({ tone: 'info', text: t('autoNeedsConnection') })
      return
    }
    try {
      if (!state.recording) {
        const data = await postJson('api/monitor/start', {})
        state.recording = true
        state.recordPath = data?.logPath ?? ''
        syncRecord()
        notify({ tone: 'ok', text: t('recordStarted', { path: state.recordPath }) })
      } else {
        const data = await postJson('api/monitor/stop', {})
        const info = data?.result ?? {}
        state.recording = false
        state.recordPath = ''
        syncRecord()
        notify({ tone: 'info', text: t('recordStopped', { count: info.messageCount ?? 0, path: info.logPath ?? '' }) })
      }
    } catch (error) {
      notify({ tone: 'error', text: t('recordFailed', { reason: errorText(error) }) })
    }
  }

  async function exportHtmlReport() {
    try {
      const data = await postJson('api/visualize', { kind: 'timeline', title: `UART ${state.activePort || 'Timeline'}`, limit: 500 })
      notify({ tone: 'ok', text: t('htmlExported', { path: data?.htmlPath ?? '' }) })
    } catch (error) {
      notify({ tone: 'error', text: t('exportFailed', { reason: errorText(error) }) })
    }
  }

  // ── capture / timeline (same primitives the agent uses) ──────────────────
  function formatCaptureText(data) {
    const frames = Array.isArray(data?.frames) ? data.frames : []
    const head = t('capResultHead', {
      count: data?.frameCount ?? frames.length,
      bytes: data?.totalBytes ?? 0,
      elapsed: data?.elapsedMs ?? 0,
      reason: data?.reason ?? '?',
    })
    const lines = frames.map((frame) => `+${String(frame.tMs ?? 0).padStart(5)}ms  `
      + `${String(frame.direction ?? '').toUpperCase().padEnd(2)}  `
      + `${String(frame.raw ?? '').padEnd(24)}  ${frame.data ?? ''}`)
    return [head, ...lines].join('\n')
  }

  function formatTimelineText(data) {
    const summary = data?.summary ?? {}
    const lines = [t('capTimelineHead', {
      steps: summary.stepCount ?? 0,
      frames: summary.frameCount ?? 0,
      elapsed: data?.elapsedMs ?? 0,
      jitter: summary.jitterMaxMs ?? 0,
    })]
    for (const step of Array.isArray(data?.steps) ? data.steps : []) {
      lines.push(`[${step.i}] ${step.action}  ${step.plannedMs}ms → ${step.actualMs}ms (+${step.jitterMs})`
        + `${step.mark ? `  mark=${step.mark}` : ''}${step.error ? `  ERROR ${step.error}` : ''}`)
    }
    for (const frame of Array.isArray(data?.frames) ? data.frames : []) {
      lines.push(`+${String(frame.tMs ?? 0).padStart(5)}ms (step ${frame.afterStep}) `
        + `${String(frame.direction ?? '').toUpperCase().padEnd(2)}  ${frame.raw ?? ''}  ${frame.data ?? ''}`)
    }
    return lines.join('\n')
  }

  async function runCapture() {
    if (!state.connected) {
      notify({ tone: 'info', text: t('autoNeedsConnection') })
      return
    }
    const stop = {}
    const frames = Number(refs.capFrames.value)
    if (frames > 0) stop.frames = frames
    const bytes = Number(refs.capBytes.value)
    if (bytes > 0) stop.bytes = bytes
    const untilHex = refs.capUntil.value.trim()
    if (untilHex) stop.untilHex = untilHex
    const body = { timeoutMs: Number(refs.capTimeout.value) || 3000, stop }
    const silence = Number(refs.capSilence.value)
    if (silence > 0) body.silenceMs = silence
    const send = refs.capSend.value.trim()
    if (send) body.send = { data: send }

    refs.capRun.disabled = true
    refs.capOutput.textContent = t('capRunning')
    try {
      const data = await postJson('api/capture', body)
      refs.capOutput.textContent = formatCaptureText(data)
    } catch (error) {
      refs.capOutput.textContent = t('capFailed', { reason: errorText(error) })
    } finally {
      refs.capRun.disabled = false
    }
  }

  /** Parse "0: AT+RST" / "200: mark boot" / "250: hex AA55" / "300: wait 500". */
  function parseTimeline(text) {
    const steps = []
    for (const rawLine of text.split('\n')) {
      const line = rawLine.trim()
      if (line.length === 0 || line.startsWith('#')) continue
      const match = line.match(/^(\d+)\s*:\s*(.+)$/)
      if (!match) throw new Error(t('capTimelineBadLine', { line }))
      const atMs = Number(match[1])
      const rest = match[2].trim()
      if (rest.startsWith('mark ')) steps.push({ atMs, mark: rest.slice(5).trim() })
      else if (rest.startsWith('hex ')) steps.push({ atMs, send: { hex: rest.slice(4).trim() } })
      else if (rest.startsWith('wait ')) {
        const waitMs = Number(rest.slice(5).trim())
        if (!Number.isFinite(waitMs) || waitMs < 0) throw new Error(t('capTimelineBadLine', { line }))
        steps.push({ atMs, wait: { timeoutMs: Math.round(waitMs) } })
      }
      else steps.push({ atMs, send: { data: rest } })
    }
    if (steps.length === 0) throw new Error(t('capTimelineEmpty'))
    return steps
  }

  async function runTimeline() {
    if (!state.connected) {
      notify({ tone: 'info', text: t('autoNeedsConnection') })
      return
    }
    let steps
    try {
      steps = parseTimeline(refs.capTimeline.value)
    } catch (error) {
      refs.capOutput.textContent = errorText(error)
      return
    }
    const last = steps[steps.length - 1].atMs
    refs.capTimelineRun.disabled = true
    refs.capOutput.textContent = t('capTimelineRunning')
    try {
      const data = await postJson('api/timeline', { steps, timeoutMs: last + 3000, tailMs: 200 })
      refs.capOutput.textContent = formatTimelineText(data)
    } catch (error) {
      refs.capOutput.textContent = t('capFailed', { reason: errorText(error) })
    } finally {
      refs.capTimelineRun.disabled = false
    }
  }

  // ── quick commands ────────────────────────────────────────────────────────
  function renderQuick() {
    refs.quickBar.textContent = ''
    if (state.quick.length === 0) {
      refs.quickBar.append(el('span', { class: 'uart-hint', text: t('quickEmpty') }))
    }
    for (const [index, item] of state.quick.entries()) {
      const isHex = item.mode === 'hex'
      const sendBtn = el('button', {
        class: 'uart-quick-send',
        type: 'button',
        title: `${isHex ? '[HEX] ' : ''}${item.text}`,
        disabled: !state.connected,
        onclick: () => { sendString(item.text, item.mode ?? 'text') },
      }, isHex ? el('span', { class: 'uart-quick-tag', text: 'HEX' }) : null, el('span', { text: item.label }))
      const removeBtn = el('button', {
        class: 'uart-quick-x',
        type: 'button',
        text: '×',
        title: t('quickRemove'),
        'aria-label': t('quickRemove'),
        onclick: () => {
          state.quick.splice(index, 1)
          savePrefs()
          renderQuick()
        },
      })
      refs.quickBar.append(el('div', { class: 'uart-quick-chip' }, sendBtn, removeBtn))
    }
    refs.quickBar.append(refs.quickAdd)
  }

  // ── repeat send ───────────────────────────────────────────────────────────
  function syncAuto() {
    refs.autoToggle.textContent = state.auto.on ? t('autoStop', { count: state.auto.sent }) : t('autoStart')
    refs.autoToggle.classList.toggle('is-danger', state.auto.on)
  }
  function startAuto() {
    if (!state.connected) { notify({ tone: 'info', text: t('autoNeedsConnection') }); return }
    if (state.sendText.length === 0) { notify({ tone: 'info', text: t('autoNeedsText') }); return }
    const owners = (window.__uartAutoOwners ??= new Map())
    const prevOwner = owners.get(apiBase)
    if (typeof prevOwner === 'function' && prevOwner !== stopAuto) prevOwner()
    owners.set(apiBase, stopAuto)
    state.auto.on = true
    state.auto.sent = 0
    const runNext = async () => {
      if (destroyed || !state.auto.on || !state.connected) {
        stopAuto()
        return
      }
      const ok = await sendString(state.sendText)
      if (destroyed || !state.auto.on) return
      if (ok) {
        state.auto.sent += 1
        syncAuto()
      }
      if (state.auto.count > 0 && state.auto.sent >= state.auto.count) {
        stopAuto()
        return
      }
      state.auto.timer = window.setTimeout(runNext, state.auto.intervalMs)
    }
    syncAuto()
    runNext()
  }
  function stopAuto() {
    const owners = window.__uartAutoOwners
    if (owners && owners.get(apiBase) === stopAuto) owners.delete(apiBase)
    state.auto.on = false
    if (state.auto.timer) {
      window.clearTimeout(state.auto.timer)
      state.auto.timer = 0
    }
    if (!destroyed) syncAuto()
  }

  // ── export / replay ───────────────────────────────────────────────────────
  function downloadFile(name, body, mime) {
    try {
      const blob = new Blob([body], { type: `${mime};charset=utf-8` })
      const url = URL.createObjectURL(blob)
      const link = el('a', { href: url, download: name })
      document.body.append(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 2000)
      return true
    } catch (error) {
      notify({ tone: 'error', text: t('exportFailed', { reason: errorText(error) }) })
      return false
    }
  }

  function currentFrames() {
    const hexFilter = state.filter.hex.replace(/\s+/g, '').toUpperCase()
    return state.frames.filter((frame) => passes(frame, hexFilter))
  }

  function exportFrames(format) {
    const frames = currentFrames()
    if (frames.length === 0) {
      notify({ tone: 'info', text: t('exportEmpty') })
      return
    }
    if (format === 'csv') {
      const lines = ['time,direction,length,raw,data']
      for (const frame of frames) {
        lines.push([
          csvCell(frame.timestamp),
          csvCell(frame.direction),
          String(frame.length ?? 0),
          csvCell(frame.raw),
          csvCell(frameText(frame)),
        ].join(','))
      }
      if (downloadFile(`${state.port || 'serial'}_${Date.now()}.csv`, lines.join('\n'), 'text/csv')) {
        notify({ tone: 'ok', text: t('exported', { count: frames.length }) })
      }
      return
    }
    const payload = {
      exportedAt: new Date().toISOString(),
      port: state.port,
      baudRate: Number(state.baud),
      encoding: state.encoding,
      frames: frames.map((frame) => ({
        timestamp: frame.timestamp,
        direction: frame.direction,
        length: frame.length,
        raw: frame.raw,
        data: frameText(frame),
      })),
    }
    if (downloadFile(`${state.port || 'serial'}_${Date.now()}.json`, JSON.stringify(payload, null, 2), 'application/json')) {
      notify({ tone: 'ok', text: t('exported', { count: frames.length }) })
    }
  }

  function pickReplayFile() {
    if (!state.connected) {
      notify({ tone: 'info', text: t('autoNeedsConnection') })
      return
    }
    refs.replayInput.click()
  }

  /** Re-send TX frames from an exported JSON file, one every 100 ms. */
  async function replayFile(file) {
    if (!file || state.replaying) return
    if (file.size > 5 * 1024 * 1024) {
      notify({ tone: 'error', text: t('replayFailed', { reason: 'file exceeds 5 MB limit' }) })
      return
    }
    const myGen = ++replayGen
    state.replaying = true
    try {
      const text = await file.text()
      if (destroyed || myGen !== replayGen) return
      const parsed = JSON.parse(text)
      const rawList = (Array.isArray(parsed) ? parsed : parsed.frames ?? [])
        .filter((frame) => frame && typeof frame.raw === 'string' && hexBytesOf(frame.raw) !== null)
      // Prefer TX frames from exported captures so device responses are not echoed back.
      const txOnly = rawList.filter((frame) => frame.direction === 'tx')
      const hasDirection = rawList.some((frame) => frame.direction === 'tx' || frame.direction === 'rx')
      const frames = (hasDirection ? txOnly : rawList).slice(0, 500)
      if (frames.length === 0) {
        notify({ tone: 'info', text: t('replayEmpty') })
        return
      }
      notify({ tone: 'info', text: t('replayStart', { count: frames.length }) })
      let sent = 0
      for (const frame of frames) {
        if (destroyed || !state.connected || myGen !== replayGen) break
        try {
          await postJson('api/write', { data: frame.raw, encoding: 'hex' })
          sent += 1
        } catch {
          break
        }
        await new Promise((resolve) => window.setTimeout(resolve, 100))
      }
      if (!destroyed && myGen === replayGen) {
        notify({ tone: sent === frames.length ? 'ok' : 'error', text: t('replayDone', { sent, count: frames.length }) })
      }
    } catch (error) {
      if (!destroyed) notify({ tone: 'error', text: t('replayFailed', { reason: errorText(error) }) })
    } finally {
      if (myGen === replayGen) state.replaying = false
    }
  }

  /**
   * Push the current encoding to the live connection.
   *
   * The Hub decodes each incoming chunk with the connection's encoding, so this
   * must reach the backend — changing only the local select left the stream
   * decoded as before, which is why switching to GBK appeared to do nothing.
   * Frames already on screen keep their old decoding; new ones use the new one.
   */
  async function applyEncoding() {
    if (!state.connected) return
    try {
      await postJson('api/config', { encoding: state.encoding })
      notify({ tone: 'ok', text: t('encodingApplied', { encoding: state.encoding }) })
    } catch (error) {
      notify({ tone: 'error', text: t('encodingFailed', { reason: errorText(error) }) })
    }
  }

  /**
   * Push the current framing to the live connection.
   *
   * The backend rebuilds its parser on a protocol change, so this is what turns
   * "one frame per USB chunk" into "one frame per line" without a reconnect.
   */
  async function applyProtocol() {
    if (!state.connected) return
    try {
      await postJson('api/config', { protocol: state.protocol })
      notify({ tone: 'ok', text: t('protocolApplied', { protocol: state.protocol }) })
    } catch (error) {
      notify({ tone: 'error', text: t('protocolFailed', { reason: errorText(error) }) })
    }
  }

  async function setSignal(patch) {
    Object.assign(state.signals, patch)
    sync()
    try {
      await postJson('api/signals', patch)
    } catch (error) {
      notify({ tone: 'error', text: t('signalFailed', { reason: errorText(error) }) })
    }
  }

  // ── wiring / lifecycle ───────────────────────────────────────────────────
  state.port = ''
  state.baud = '115200'
  state.encoding = 'utf8'
  state.dataBits = '8'
  state.parity = 'none'
  state.stopBits = '1'
  state.protocol = 'line'
  refs.baud.value = state.baud
  refs.encoding.value = state.encoding
  refs.dataBits.value = state.dataBits
  refs.parity.value = state.parity
  refs.stopBits.value = state.stopBits
  refs.protocol.value = state.protocol
  refs.lineEnding.value = state.lineEnding

  loadPrefs()
  refs.ascii.checked = state.showAscii
  syncHexToggle()
  syncDeltaToggle()
  setSendMode(state.sendMode)
  applyColumnWidths()
  observeSize()
  const onKeyDown = (event) => {
    if ((event.ctrlKey || event.metaKey) && String(event.key).toLowerCase() === 'f') {
      if (state.tab !== 'monitor' || !root.isConnected || root.offsetParent === null) return
      const active = document.activeElement
      // Only intercept Ctrl+F when focus is inside this console instance, so
      // Panel + Floating Window do not hijack each other or unrelated DSH views.
      if (!(active instanceof Node && root.contains(active))) return
      event.preventDefault()
      refs.searchInput.focus()
      refs.searchInput.select()
    }
  }
  window.addEventListener('keydown', onKeyDown)
  const syncPrefsFromExternal = () => {
    loadPrefs()
    refs.ascii.checked = state.showAscii
    syncHexToggle()
    syncDeltaToggle()
    applyColumnWidths()
    renderQuick()
    renderTape()
    syncDrawerButtons()
    if (state.drawer !== null) renderDrawer()
  }
  const onStorage = (event) => {
    if (event.key === PREF_KEY) syncPrefsFromExternal()
  }
  const onPrefsSync = (event) => {
    if (event?.detail?.source !== uid) syncPrefsFromExternal()
  }
  window.addEventListener('storage', onStorage)
  window.addEventListener('uart-prefs-sync', onPrefsSync)
  bindGrip(
    refs.railGrip,
    () => state.railWidth,
    (width) => { state.railWidth = clamp(width, 190, 460); applyColumnWidths() },
  )

  const onDocClick = (event) => {
    for (const menu of root.querySelectorAll('details.uart-menu[open]')) {
      if (!(event.target instanceof Node) || !menu.contains(event.target) || event.target.closest('.uart-menu-pop button')) {
        menu.removeAttribute('open')
      }
    }
  }
  document.addEventListener('click', onDocClick)

  renderTape()
  renderTelemetry()
  renderQuick()
  syncDrawerButtons()
  syncAuto()
  sync()
  loadPorts()
  attachIfNeeded()
  loadOrchestrator()
  state.timer = setInterval(() => attachIfNeeded(), 1500)
  state.orchestrator.timer = setInterval(() => { if (!document.hidden && state.tab === 'orchestrator') refreshOrchestrator() }, 3000)
  state.rateTimer = setInterval(() => {
    state.rate.push(0)
    state.rate.shift()
    renderTelemetry()
  }, 1000)

  return {
    setExternalUrl(nextUrl) {
      if (destroyed) return
      refs.externalLink.href = safeHref(nextUrl)
    },
    destroy() {
      destroyed = true
      state.connected = false
      replayGen += 1
      macroGen += 1
      stopAuto()
      clearResponderTimers()
      clearTimeout(breakTimer)
      clearInterval(state.timer)
      clearInterval(state.orchestrator.timer)
      clearInterval(state.rateTimer)
      clearTimeout(refs.toastTimer)
      clearTimeout(state.history.timer)
      for (const cleanup of [...activeCleanups]) cleanup()
      activeCleanups.clear()
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('uart-prefs-sync', onPrefsSync)
      document.removeEventListener('click', onDocClick)
      if (sizeObserver !== null) sizeObserver.disconnect()
      if (flushScheduled) cancelAnimationFrame(flushHandle)
      if (state.plotter.raf) cancelAnimationFrame(state.plotter.raf)
      flushScheduled = false
      pendingFrames.length = 0
      closeStream()
      root.textContent = ''
      root.classList.remove('uart-root', 'is-embedded', 'is-narrow', 'is-wide-short', 'is-tight', 'is-compact-composer', 'is-wrap-head', 'is-tiny', 'is-short', 'is-very-short', 'is-resizing')
    },
  }
}

/** Same waveform mark as the plugin icon, drawn for the empty state. */
function uartGlyph(size) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('aria-hidden', 'true')
  svg.innerHTML =
    '<rect x="1.2" y="2.2" width="13.6" height="11.6" rx="2.4" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.7"/>' +
    '<path d="M3.2 10.4h2.1V6.2h2.3v4.2h2.2V6.2h2.4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>'
  return svg
}

const ZH = {
  nav: '串口',
  title: '串口调试',
  intro: '与 Agent 共用同一条串口会话',
  openInBrowser: '在浏览器打开',
  refresh: '刷新',
  online: '在线',
  offline: '离线',
  shared: '共享会话',
  encodingApplied: '编码已切换为 {encoding}（对之后收到的帧生效）',
  encodingFailed: '切换编码失败：{reason}',
  copyAll: '复制',
  histColTime: '时间',
  histColDir: '方向',
  histColLen: '长度',
  histColText: '内容',
  copyAllHint: '复制当前过滤结果中的全部 ASCII 文本',
  copied: '已复制 {count} 个字符',
  copyFailed: '复制失败：{reason}',
  protocolApplied: '分段方式已切换为 {protocol}（对之后收到的数据生效）',
  protocolFailed: '切换分段方式失败：{reason}',
  protocolHint: '按行(line)=以 CR/LF 为一段；raw=每个串口数据块为一段',
  agentChip: 'Agent 接管',
  agentOwned: 'Agent 正在使用这条串口：面板只读监视，参数已锁定',
  stopMonitorAgent: '停止监视（不关闭 Agent 的串口）',
  owned: '面板会话',
  offlineHint: '串口 Hub 未运行。让 Agent 调用一次串口工具，或在本机执行 npx serialkit-hub。',
  sectionPort: '串口',
  sectionSignal: '调制解调器信号',
  advanced: '高级参数',
  portPlaceholder: 'COM3 或 /dev/ttyUSB0',
  baud: '波特率',
  dataBits: '数据位',
  parity: '校验',
  stopBits: '停止位',
  encoding: '编码',
  protocol: '协议',
  connect: '连接',
  connecting: '连接中…',
  connected: '已连接 {path} @ {baud}',
  connectFailed: '连接失败：{reason}',
  stopMonitor: '停止监视',
  closePort: '断开串口',
  detached: '已停止监视，MCP 打开的串口不会被关闭',
  closed: '串口已断开',
  filterAll: '全部',
  filterRx: 'RX',
  filterTx: 'TX',
  filterHex: '按 HEX 过滤',
  filterText: '按文本过滤',
  hex: 'HEX',
  toggleHex: '显示 / 折叠原始 HEX',
  dragDivider: '拖动调整列宽',
  ascii: 'ASCII',
  follow: '跟随',
  clear: '清空',
  frameCount: '{count} 帧',
  seq: 'seq {seq}',
  emptyTitle: '暂无帧',
  emptyBody: '连接串口后，TX/RX 会实时写入这里。',
  emptyFiltered: '没有匹配的帧',
  emptyFilteredBody: '放宽过滤条件试试。',
  sendPlaceholder: '输入要发送的数据…',
  sendHint: 'Ctrl+Enter 发送',
  searchPlaceholder: '搜索帧…',
  searchPrev: '上一个匹配',
  searchNext: '下一个匹配',
  searchHint: 'Ctrl+F 搜索 · Enter 下一个 · Esc 清除',
  searchNoMatch: '无匹配',
  tabCapture: '采集',
  capLabelSend: '发送',
  capSendPlaceholder: '可选：采集前先发这条',
  capLabelFrames: '帧数',
  capLabelBytes: '字节',
  capLabelUntil: '结束标志',
  capLabelTimeout: '超时(ms)',
  capLabelSilence: '静默(ms)',
  capLabelTimeline: '时序计划',
  capRun: '开始采集',
  capTimelineRun: '执行时序',
  capTimelineHint: '每行：0: AT+RST · 200: mark boot · 250: hex AA55 · 300: wait 500',
  capTimelinePlaceholder: '0: AT+RST\n200: mark boot\n250: hex AA55\n300: wait 500',
  capRunning: '采集中…',
  capTimelineRunning: '执行中…',
  capFailed: '失败：{reason}',
  capResultHead: '采集 {count} 帧 / {bytes}B / {elapsed}ms（{reason}）',
  capTimelineHead: '时序 {steps} 步 / {frames} 帧 / {elapsed}ms · 最大抖动 {jitter}ms',
  capTimelineBadLine: '无法解析这一行：{line}',
  capTimelineEmpty: '时序计划是空的',
  capSectionConditions: '采集条件',
  capSectionTimeline: '时序计划',
  capSectionResult: '结果',
  capEmptyHint: '还没有采集。设置条件后点「开始采集」，或在下面执行一次时序计划。',
  exportCsv: '导出 CSV',
  exportJson: '导出 JSON',
  exportHint: '导出当前过滤后的帧',
  exported: '已导出 {count} 帧',
  exportEmpty: '没有可导出的帧',
  exportFailed: '导出失败：{reason}',
  replay: '回放',
  replayHint: '选择导出的 JSON 文件，按 100ms 间隔重新发送',
  replayStart: '开始回放 {count} 帧…',
  replayDone: '回放完成：{sent}/{count}',
  replayEmpty: '文件里没有可回放的帧',
  replayFailed: '回放失败：{reason}',
  quickEmpty: '快捷指令：写好内容后点 + 保存',
  quickAddHint: '把当前输入保存为快捷指令',
  quickNeedText: '先在输入框输入内容',
  quickLabelPrompt: '快捷指令名称',
  quickRemove: '删除这条快捷指令',
  autoInterval: '间隔(ms)',
  autoCount: '次数',
  autoStart: '循环发送',
  autoStop: '停止 ({count})',
  autoNeedsConnection: '先连接串口',
  autoNeedsText: '先输入要发送的内容',
  send: '发送',
  lineEnding: '行尾',
  none: '无',
  bytes: '{count} B',
  sent: '已发送 {count} 字节',
  sendFailed: '发送失败：{reason}',
  dtr: 'DTR',
  rts: 'RTS',
  breakPulse: 'Break',
  signalFailed: '信号切换失败：{reason}',
  monitorAttached: '已挂上当前串口会话',
  streamClosed: '串口已关闭',
  tabMonitor: '监视',
  tabOrchestrator: '编排',
  tabHistory: '历史',
  orchestratorUnavailable: '当前 Hub 没有编排层',
  historyCount: '{shown} / {total} 条',
  historyEmpty: '暂无历史',
  historyEmptyBody: '这个 Hub 启动以来收到的帧会一直留在这里，重连也不会清空。',
  historyFailed: '读取历史失败：{reason}',
  copy: '复制',
  orchestratorSectionProfile: '编排上位机',
  orchestratorSectionStatus: '状态',
  orchestratorProfile: '设备配置',
  orchestratorPort: '串口',
  orchestratorBaud: '波特率',
  orchestratorBaudAuto: '跟随配置',
  orchestratorConnect: '连接编排',
  orchestratorConnecting: '连接中…',
  orchestratorDisconnect: '断开编排',
  orchestratorIdle: '未连接编排。选好配置后连接，或让 Agent 先跑 orchestrator_connect。',
  orchestratorAttachHint: '将附加到当前串口会话 {port}',
  orchestratorOpenHint: '将打开所选串口并挂上该配置',
  orchestratorConnectedHint: '{profile} · {port} @ {baud}',
  orchestratorConnected: '编排上位机已连接：{profile} @ {port}',
  orchestratorDisconnected: '编排上位机已断开',
  orchestratorSmoke: '冒烟测试',
  orchestratorCopyReport: '复制结果',
  orchestratorCopyReportHint: '把本次冒烟结果（判定、耗时、收发帧、未过项）复制为文本',
  orchestratorSearchCommands: '搜索命令',
  orchestratorNoMatch: '没有匹配的命令',
  orchestratorFailedChecks: '未过项',
  orchestratorNote: '备注',
  orchestratorFrameMeta: '帧 {length}B · 校验 {checksum}',
  orchestratorWiringMeta: '接线 {wiring}',
  orchestratorRunSmoke: '运行冒烟',
  orchestratorRunning: '运行中…',
  orchestratorLowPower: '含低功耗',
  tallyRx: 'RX {count}',
  tallyTx: 'TX {count}',
  tallyHint: '本次会话累计接收 / 发送的帧数',
  rateHint: '最近 5 秒的平均帧率',
  orchestratorCommands: '命令',
  orchestratorCommandsCount: '{count} 条',
  orchestratorNoProfile: '没有可用的编排配置',
  orchestratorRunOne: '运行',
  orchestratorEmpty: '还没有结果',
  orchestratorEmptyBody: '连接编排 后运行冒烟，或从下面挑一条命令单跑。',
  orchestratorWaiting: '正在执行，结果会逐条出现…',
  orchestratorSummary: 'PASS {passed} · FAIL {failed} · {ms}ms',
  orchestratorSmokeDone: '冒烟通过：PASS {passed} / FAIL {failed}（{elapsedMs}ms）',
  orchestratorSmokeFailed: '冒烟未通过：PASS {passed} / FAIL {failed}（{elapsedMs}ms）',
  orchestratorRunDone: '{command} → {verdict}（{ms}ms）',
  orchestratorFailed: '编排操作失败：{reason}',
  orchestratorLabelProfile: '配置',
  orchestratorLabelPort: '串口',
  orchestratorLabelFrames: '帧',
  orchestratorLabelNoise: '噪声',
  orchestratorFramesValue: '解析 {parsed} · 发送 {sent}',
  refreshPorts: '重新扫描串口',
  portsRefreshed: '已扫描到 {count} 个串口',
  noPortsHelpTitle: '未检测到串口？查看排查建议',
  noPortsTipCable: '确认使用带数据线的 USB 线（非纯充电线），插好后点击右侧 ↻ 刷新。',
  noPortsTipDriver: 'Windows 设备管理器若有感叹号，请安装 CH340 / CP2102 / FTDI 驱动。',
  noPortsTipPerm: 'Linux 需将用户加入 dialout 组：sudo usermod -aG dialout $USER 后重新登录。',
  liveTag: '实时',
  toggleDelta: '切换时间戳 / 帧间隔 (Δt)',
  recordStart: '录制日志',
  recordStop: '● 停止录制',
  recordHint: '把收发帧持续写入本地 .log 文件',
  recordActiveHint: '正在写入：{path}',
  recordStarted: '已开始录制日志：{path}',
  recordStopped: '录制已停止：{count} 条消息已写入 {path}',
  recordFailed: '录制失败：{reason}',
  exportHtml: 'HTML 报告',
  exportHtmlHint: '生成独立的时间线 HTML 分析报告',
  htmlExported: 'HTML 报告已写入：{path}',
  copyHex: '复制 HEX',
  copyText: '复制文本',
  close: '关闭',
  jumpBottom: '↓ 回到底部',
  jumpBottomNew: '↓ {count} 条新帧',
  sendModeText: '文本',
  sendHexPlaceholder: '输入十六进制字节，例如 AA 55 01 0D…',
  hexInvalidChars: '仅允许 0-9 / A-F 十六进制字符',
  hexOddLength: 'HEX 字节需为偶数位',
  tabPlotter: '波形',
  sectionMacros: '复位与烧录宏',
  macroRtsReset: '硬件复位',
  macroRtsResetHint: 'RTS 脉冲 100ms 复位目标板',
  macroEsp32: 'ESP32 下载',
  macroEsp32Hint: 'EN/IO0 时序进入 ESP32 Bootloader',
  macroStm32: 'STM32 ISP',
  macroStm32Hint: '拉高 Boot0 (DTR) 并触发 RTS 复位',
  macroBreakWake: 'Break 唤醒',
  macroBreakWakeHint: '发送 60ms TX Break 唤醒低功耗 MCU',
  macroDone: '已执行：{name}',
  rulesBtn: '规则',
  rulesHint: '行着色、静音折叠与二进制字段解码规则',
  rulesDrawerTitle: '规则与协议字段解码',
  rulesSectionHighlight: '行高亮 / 静音规则',
  rulesSectionFields: '二进制帧字段解码（点击帧查看）',
  rulePatternPlaceholder: '正则 / 文本 / HEX…',
  ruleRed: '标红',
  ruleAmber: '标黄',
  ruleGreen: '标绿',
  ruleBlue: '标蓝',
  ruleMute: '静音折叠',
  fieldNamePlaceholder: '字段名',
  fieldHeaderPlaceholder: '帧头HEX(选)',
  fieldOffset: '起始字节偏移',
  fieldScale: '缩放系数',
  fieldUnitPlaceholder: '单位',
  fieldsLabel: '字段',
  fieldsEmptyHint: '添加偏移与类型（如 off=2 u16le ×0.01 V），点击任意帧即自动解码。',
  responderBtn: '自动应答',
  responderHint: '收到匹配 RX 帧时自动延迟回复（支持 {CRC16}/{SUM8}）',
  responderDrawerTitle: '自动应答 / 虚拟对端',
  responderMaster: '启用自动应答',
  responderTemplateHint: 'HEX 回复末尾支持 {CRC16} / {SUM8} / {XOR8}',
  respMatchPlaceholder: '匹配 RX…',
  respReplyPlaceholder: '回复内容（如 OK\\r\\n 或 AA5500 {CRC16}）',
  respDelay: '延迟(ms)',
  responderEmpty: '还没有应答规则。添加一条即可模拟对端自动回复。',
  moreMenu: '更多 ▾',
  addMark: '+ 书签',
  addMarkHint: '在日志流当前位置插入时间线书签',
  markPrompt: '书签说明',
  markDefault: '事件标记',
  markAdded: '已插入时间线书签',
  bookmark: '☆ 标星',
  bookmarked: '★ 已标星',
  bookmarkPrompt: '为这一帧添加备注（可留空）',
  bookmarkNote: '备注',
  copyAgent: '发给 Agent',
  copyAgentHint: '复制带上下文与校验和的 Markdown 诊断片段',
  plotRegexPlaceholder: '自动识别 KEY=VAL 或 CSV（可填自定义正则）',
  plotRegexHint: '留空自动解析 TEMP=27.4 / ch0:12 / 逗号分隔数值；也可输入含捕获组的正则',
  plotPoints: '{count} 点',
  plotPause: '暂停',
  plotResume: '继续',
  plotLegendEmpty: '等待带数值的 RX 帧（如 TEMP=27.4C VDD=3.30V 或 12.3,45.6）…',
  plotEmptyTitle: '等待波形数据',
  plotEmptyBody: '连接串口后，包含 KEY=VALUE、KEY:VALUE 或逗号分隔数值的 RX 帧会自动绘制成实时多通道曲线。',
  plotMinMax: '最小 {min} · 最大 {max}',
  responderOn: '已开',
  invalidRegex: '正则表达式无效或存在回溯风险',
  modalConfirm: '确定',
  modalCancel: '取消',
}

const EN = {
  nav: 'UART',
  title: 'Serial console',
  intro: 'One serial session, shared with the Agent',
  openInBrowser: 'Open in browser',
  refresh: 'Refresh',
  online: 'Online',
  offline: 'Offline',
  shared: 'Shared session',
  encodingApplied: 'Encoding switched to {encoding} (applies to new frames)',
  encodingFailed: 'Could not switch encoding: {reason}',
  copyAll: 'Copy',
  histColTime: 'Time',
  histColDir: 'Dir',
  histColLen: 'Len',
  histColText: 'Payload',
  copyAllHint: 'Copy every ASCII payload in the current filter',
  copied: 'Copied {count} characters',
  copyFailed: 'Copy failed: {reason}',
  protocolApplied: 'Framing switched to {protocol} (applies to incoming data)',
  protocolFailed: 'Could not switch framing: {reason}',
  protocolHint: 'line = split on CR/LF; raw = one frame per serial chunk',
  agentChip: 'Agent held',
  agentOwned: 'The Agent is using this port: the panel is read-only and its settings are locked',
  stopMonitorAgent: "Stop monitoring (leave the Agent's port open)",
  owned: 'Panel session',
  offlineHint: 'The serial hub is not running. Call any serial tool from the Agent, or run npx serialkit-hub locally.',
  sectionPort: 'Port',
  sectionSignal: 'Modem signals',
  advanced: 'Advanced',
  portPlaceholder: 'COM3 or /dev/ttyUSB0',
  baud: 'Baud rate',
  dataBits: 'Data bits',
  parity: 'Parity',
  stopBits: 'Stop bits',
  encoding: 'Encoding',
  protocol: 'Protocol',
  connect: 'Connect',
  connecting: 'Connecting…',
  connected: 'Connected to {path} at {baud}',
  connectFailed: 'Could not connect: {reason}',
  stopMonitor: 'Stop monitoring',
  closePort: 'Close port',
  detached: 'Stopped monitoring; a port opened by MCP stays open.',
  closed: 'Port closed',
  filterAll: 'All',
  filterRx: 'RX',
  filterTx: 'TX',
  filterHex: 'Filter hex',
  filterText: 'Filter text',
  hex: 'HEX',
  toggleHex: 'Show / collapse raw HEX',
  dragDivider: 'Drag to resize columns',
  ascii: 'ASCII',
  follow: 'Follow',
  clear: 'Clear',
  frameCount: '{count} frames',
  seq: 'seq {seq}',
  emptyTitle: 'No frames yet',
  emptyBody: 'TX and RX appear here as soon as a port is connected.',
  emptyFiltered: 'No matching frames',
  emptyFilteredBody: 'Try a looser filter.',
  sendPlaceholder: 'Type data to send…',
  sendHint: 'Ctrl+Enter sends',
  searchPlaceholder: 'Search frames…',
  searchPrev: 'Previous match',
  searchNext: 'Next match',
  searchHint: 'Ctrl+F to search · Enter next · Esc clears',
  searchNoMatch: 'no match',
  tabCapture: 'Capture',
  capLabelSend: 'Send',
  capSendPlaceholder: 'Optional: send this first',
  capLabelFrames: 'Frames',
  capLabelBytes: 'Bytes',
  capLabelUntil: 'Until',
  capLabelTimeout: 'Timeout (ms)',
  capLabelSilence: 'Silence (ms)',
  capLabelTimeline: 'Timeline',
  capRun: 'Capture now',
  capTimelineRun: 'Run timeline',
  capTimelineHint: 'One per line: 0: AT+RST · 200: mark boot · 250: hex AA55 · 300: wait 500',
  capTimelinePlaceholder: '0: AT+RST\n200: mark boot\n250: hex AA55\n300: wait 500',
  capRunning: 'Capturing…',
  capTimelineRunning: 'Running…',
  capFailed: 'Failed: {reason}',
  capResultHead: 'captured {count} frame(s) / {bytes}B / {elapsed}ms ({reason})',
  capTimelineHead: 'timeline {steps} steps / {frames} frames / {elapsed}ms · max jitter {jitter}ms',
  capTimelineBadLine: 'cannot parse line: {line}',
  capTimelineEmpty: 'the timeline is empty',
  capSectionConditions: 'Capture conditions',
  capSectionTimeline: 'Timeline',
  capSectionResult: 'Result',
  capEmptyHint: 'Nothing captured yet. Set the conditions and press Capture, or run a timeline below.',
  exportCsv: 'Export CSV',
  exportJson: 'Export JSON',
  exportHint: 'Export the frames that pass the current filter',
  exported: 'Exported {count} frame(s)',
  exportEmpty: 'No frames to export',
  exportFailed: 'Export failed: {reason}',
  replay: 'Replay',
  replayHint: 'Pick an exported JSON file and re-send it at 100 ms intervals',
  replayStart: 'Replaying {count} frame(s)…',
  replayDone: 'Replay finished: {sent}/{count}',
  replayEmpty: 'No replayable frames in that file',
  replayFailed: 'Replay failed: {reason}',
  quickEmpty: 'Quick commands: type a command, then press +',
  quickAddHint: 'Save the current input as a quick command',
  quickNeedText: 'Type something first',
  quickLabelPrompt: 'Quick command name',
  quickRemove: 'Remove this quick command',
  autoInterval: 'Interval (ms)',
  autoCount: 'Repeat',
  autoStart: 'Repeat send',
  autoStop: 'Stop ({count})',
  autoNeedsConnection: 'Connect a port first',
  autoNeedsText: 'Type the payload first',
  send: 'Send',
  lineEnding: 'Line ending',
  none: 'None',
  bytes: '{count} B',
  sent: 'Sent {count} bytes',
  sendFailed: 'Could not send: {reason}',
  dtr: 'DTR',
  rts: 'RTS',
  breakPulse: 'Break',
  signalFailed: 'Could not change signals: {reason}',
  monitorAttached: 'Attached to the current serial session',
  streamClosed: 'The port was closed',
  tabMonitor: 'Monitor',
  tabOrchestrator: 'Orchestrator',
  tabHistory: 'History',
  orchestratorUnavailable: 'This Hub has no Orchestrator layer',
  historyCount: '{shown} / {total}',
  historyEmpty: 'No history yet',
  historyEmptyBody: 'Frames received since this Hub started stay here, even across reconnects.',
  historyFailed: 'Could not read history: {reason}',
  copy: 'Copy',
  orchestratorSectionProfile: 'Orchestrator',
  orchestratorSectionStatus: 'Status',
  orchestratorProfile: 'Profile',
  orchestratorPort: 'Port',
  orchestratorBaud: 'Baud rate',
  orchestratorBaudAuto: 'From profile',
  orchestratorConnect: 'Connect Orchestrator',
  orchestratorConnecting: 'Connecting…',
  orchestratorDisconnect: 'Disconnect Orchestrator',
  orchestratorIdle: 'No Orchestrator session. Pick a profile and connect, or let the Agent run orchestrator_connect first.',
  orchestratorAttachHint: 'Will attach to the open serial session {port}',
  orchestratorOpenHint: 'Will open the selected port with this profile',
  orchestratorConnectedHint: '{profile} · {port} at {baud}',
  orchestratorConnected: 'Orchestrator connected: {profile} on {port}',
  orchestratorDisconnected: 'Orchestrator disconnected',
  orchestratorSmoke: 'Smoke test',
  orchestratorCopyReport: 'Copy result',
  orchestratorCopyReportHint: 'Copy this smoke run as text: verdicts, timings, frames, failed checks',
  orchestratorSearchCommands: 'Search commands',
  orchestratorNoMatch: 'No matching command',
  orchestratorFailedChecks: 'Failed',
  orchestratorNote: 'Note',
  orchestratorFrameMeta: 'frame {length}B · checksum {checksum}',
  orchestratorWiringMeta: 'wiring {wiring}',
  orchestratorRunSmoke: 'Run smoke',
  orchestratorRunning: 'Running…',
  orchestratorLowPower: 'Low power',
  tallyRx: 'RX {count}',
  tallyTx: 'TX {count}',
  tallyHint: 'Frames received / sent in this session',
  rateHint: 'Average frame rate over the last 5 s',
  orchestratorCommands: 'Commands',
  orchestratorCommandsCount: '{count} commands',
  orchestratorNoProfile: 'No Orchestrator profile is available',
  orchestratorRunOne: 'Run',
  orchestratorEmpty: 'No results yet',
  orchestratorEmptyBody: 'Connect an Orchestrator and run the smoke test, or run a single command below.',
  orchestratorWaiting: 'Running — results appear as each step finishes…',
  orchestratorSummary: 'PASS {passed} · FAIL {failed} · {ms}ms',
  orchestratorSmokeDone: 'Smoke passed: PASS {passed} / FAIL {failed} ({elapsedMs}ms)',
  orchestratorSmokeFailed: 'Smoke failed: PASS {passed} / FAIL {failed} ({elapsedMs}ms)',
  orchestratorRunDone: '{command} → {verdict} ({ms}ms)',
  orchestratorFailed: 'Orchestrator operation failed: {reason}',
  orchestratorLabelProfile: 'Profile',
  orchestratorLabelPort: 'Port',
  orchestratorLabelFrames: 'Frames',
  orchestratorLabelNoise: 'Noise',
  orchestratorFramesValue: '{parsed} parsed · {sent} sent',
  refreshPorts: 'Rescan serial ports',
  portsRefreshed: 'Found {count} serial port(s)',
  noPortsHelpTitle: 'No serial ports? Troubleshooting',
  noPortsTipCable: 'Use a data-capable USB cable (not charge-only), then click ↻ to rescan.',
  noPortsTipDriver: 'On Windows, install CH340 / CP2102 / FTDI drivers if Device Manager shows a warning.',
  noPortsTipPerm: 'On Linux, grant port access: sudo usermod -aG dialout $USER, then log out and back in.',
  liveTag: 'Live',
  toggleDelta: 'Toggle timestamp / inter-frame delta (Δt)',
  recordStart: 'Record log',
  recordStop: '● Stop log',
  recordHint: 'Stream frames into a local .log file',
  recordActiveHint: 'Recording to: {path}',
  recordStarted: 'Recording log: {path}',
  recordStopped: 'Log saved: {count} message(s) in {path}',
  recordFailed: 'Recording failed: {reason}',
  exportHtml: 'HTML report',
  exportHtmlHint: 'Write a standalone HTML timeline report',
  htmlExported: 'HTML report written: {path}',
  copyHex: 'Copy HEX',
  copyText: 'Copy text',
  close: 'Close',
  jumpBottom: '↓ Latest',
  jumpBottomNew: '↓ {count} new',
  sendModeText: 'Text',
  sendHexPlaceholder: 'Enter hex bytes, e.g. AA 55 01 0D…',
  hexInvalidChars: 'Only 0-9 / A-F hex digits allowed',
  hexOddLength: 'HEX payload must have even digits',
  tabPlotter: 'Plotter',
  sectionMacros: 'Reset & boot macros',
  macroRtsReset: 'HW Reset',
  macroRtsResetHint: '100ms RTS pulse to reset target',
  macroEsp32: 'ESP32 Boot',
  macroEsp32Hint: 'DTR/RTS bootloader entry sequence for ESP32',
  macroStm32: 'STM32 ISP',
  macroStm32Hint: 'Assert Boot0 (DTR) and pulse RTS reset',
  macroBreakWake: 'Break Wake',
  macroBreakWakeHint: 'Send 60ms TX Break pulse for low-power wake',
  macroDone: 'Executed: {name}',
  rulesBtn: 'Rules',
  rulesHint: 'Row highlighting, muting, and binary field dissector',
  rulesDrawerTitle: 'Rules & field dissector',
  rulesSectionHighlight: 'Highlight / mute rules',
  rulesSectionFields: 'Binary field dissector (shown in Frame Inspector)',
  rulePatternPlaceholder: 'Regex / text / HEX…',
  ruleRed: 'Red',
  ruleAmber: 'Amber',
  ruleGreen: 'Green',
  ruleBlue: 'Blue',
  ruleMute: 'Mute',
  fieldNamePlaceholder: 'Field name',
  fieldHeaderPlaceholder: 'Header HEX',
  fieldOffset: 'Byte offset',
  fieldScale: 'Scale factor',
  fieldUnitPlaceholder: 'Unit',
  fieldsLabel: 'Fields',
  fieldsEmptyHint: 'Add offset & type (e.g. off=2 u16le ×0.01 V) to decode clicked frames.',
  responderBtn: 'Auto-reply',
  responderHint: 'Automatically reply to matched RX frames ({CRC16}/{SUM8} supported)',
  responderDrawerTitle: 'Auto-responder / mock peer',
  responderMaster: 'Enable auto-reply',
  responderTemplateHint: 'HEX replies support trailing {CRC16} / {SUM8} / {XOR8}',
  respMatchPlaceholder: 'Match RX…',
  respReplyPlaceholder: 'Reply (e.g. OK\\r\\n or AA5500 {CRC16})',
  respDelay: 'Delay (ms)',
  responderEmpty: 'No auto-reply rules yet. Add one to mock a peer device.',
  moreMenu: 'More ▾',
  addMark: '+ Mark',
  addMarkHint: 'Insert a timeline bookmark divider at the end of the tape',
  markPrompt: 'Bookmark label',
  markDefault: 'Marker',
  markAdded: 'Timeline bookmark added',
  bookmark: '☆ Star',
  bookmarked: '★ Starred',
  bookmarkPrompt: 'Optional note for this frame',
  bookmarkNote: 'Note',
  copyAgent: 'Copy for Agent',
  copyAgentHint: 'Copy a Markdown diagnostic snippet with context and checksums',
  plotRegexPlaceholder: 'Auto KEY=VAL / CSV (or enter custom regex)',
  plotRegexHint: 'Leave empty to auto-parse TEMP=27.4 / ch0:12 / CSV numbers, or provide a regex with capture groups',
  plotPoints: '{count} pts',
  plotPause: 'Pause',
  plotResume: 'Resume',
  plotLegendEmpty: 'Waiting for numeric RX frames (e.g. TEMP=27.4C VDD=3.30V or 12.3,45.6)…',
  plotEmptyTitle: 'Waiting for numeric data',
  plotEmptyBody: 'RX frames containing KEY=VALUE, KEY:VALUE, or comma-separated numbers are plotted automatically in real time.',
  plotMinMax: 'min {min} · max {max}',
  responderOn: 'ON',
  invalidRegex: 'Invalid or potentially unsafe regular expression',
  modalConfirm: 'OK',
  modalCancel: 'Cancel',
}

const CSS = `
.uart-root {
  /* Native desktop workbench palette: inherit only the host's base paper and
     primary ink so light/dark DSH themes adapt automatically, while deriving
     sidebar tints, borders, and secondary inks via color-mix so ultra-faint
     host border tokens never erase layout boundaries. */
  --uart-bg: var(--dsw-alias-bg-base, #ffffff);
  --uart-surface: var(--dsw-alias-bg-layer-1, #ffffff);
  --uart-text: var(--dsw-alias-label-primary, #18181b);
  --uart-ink-strong: var(--uart-text);
  --uart-sidebar: color-mix(in srgb, var(--uart-text) 3.5%, var(--uart-surface));
  --uart-surface-2: color-mix(in srgb, var(--uart-text) 6.5%, var(--uart-surface));
  --uart-hover: color-mix(in srgb, var(--uart-text) 6%, transparent);
  --uart-border: color-mix(in srgb, var(--uart-text) 14%, var(--uart-surface));
  --uart-border-strong: color-mix(in srgb, var(--uart-text) 24%, var(--uart-surface));
  --uart-ink-2: color-mix(in srgb, var(--uart-text) 68%, var(--uart-surface));
  --uart-ink-3: color-mix(in srgb, var(--uart-text) 48%, var(--uart-surface));
  --uart-text-2: var(--uart-ink-2);
  --uart-brand: #2563eb;
  --uart-on-brand: #ffffff;
  --uart-accent: var(--uart-brand);
  --uart-ok: #16a34a;
  --uart-err: #dc2626;
  --uart-error: var(--uart-err);
  --uart-warn: #d97706;
  --uart-tx: var(--uart-brand);
  --uart-rx: var(--uart-ok);
  --uart-danger: var(--uart-err);
  --uart-mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  position: relative;
  display: flex; flex-direction: column;
  width: 100%; min-width: 0;
  height: 100%; min-height: 0; box-sizing: border-box;
  overflow: hidden;
  padding: 0; gap: 0;
  background: var(--uart-bg);
  color: var(--uart-text);
  font: 12px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  -webkit-font-smoothing: antialiased;
}
@media (prefers-color-scheme: dark) {
  .uart-root {
    --uart-bg: var(--dsw-alias-bg-base, #111214);
    --uart-surface: var(--dsw-alias-bg-layer-1, #111214);
    --uart-text: var(--dsw-alias-label-primary, #ededef);
    --uart-ink-strong: var(--uart-text);
    --uart-sidebar: color-mix(in srgb, var(--uart-text) 4%, var(--uart-surface));
    --uart-surface-2: color-mix(in srgb, var(--uart-text) 8%, var(--uart-surface));
    --uart-hover: color-mix(in srgb, var(--uart-text) 6%, transparent);
    --uart-border: color-mix(in srgb, var(--uart-text) 14%, var(--uart-surface));
    --uart-border-strong: color-mix(in srgb, var(--uart-text) 24%, var(--uart-surface));
    --uart-ink-2: color-mix(in srgb, var(--uart-text) 72%, var(--uart-surface));
    --uart-ink-3: color-mix(in srgb, var(--uart-text) 50%, var(--uart-surface));
    --uart-brand: #3b82f6;
    --uart-on-brand: #ffffff;
    --uart-ok: #22c55e;
    --uart-err: #f87171;
    --uart-warn: #f59e0b;
  }
}
.uart-root *, .uart-root *::before, .uart-root *::after { box-sizing: border-box; }

/* ── Top workbench bar ──────────────────────────────────────────────────── */
.uart-header {
  display: flex; align-items: stretch; gap: 16px;
  height: 40px; padding: 0 14px; flex: none;
  border-bottom: 1px solid var(--uart-border);
  background: var(--uart-surface);
}
.uart-root.is-embedded .uart-header { height: 38px; padding: 0 10px; gap: 10px; }
.uart-root.is-embedded .uart-heading { display: none; }
.uart-heading { display: flex; align-items: center; gap: 8px; min-width: 0; }
.uart-title {
  margin: 0; font-size: 13px; font-weight: 600;
  letter-spacing: -0.01em; line-height: 1; white-space: nowrap;
  color: var(--uart-text);
}
.uart-tabs {
  display: inline-flex; align-items: stretch; gap: 2px;
  margin-bottom: -1px; min-width: 0; overflow-x: auto; scrollbar-width: none;
}
.uart-tabs::-webkit-scrollbar { display: none; }
.uart-tab {
  position: relative; display: inline-flex; align-items: center;
  padding: 0 10px; border: 0; border-bottom: 2px solid transparent;
  background: transparent; color: var(--uart-text-2);
  font: inherit; font-size: 12px; font-weight: 500;
  cursor: pointer; white-space: nowrap;
  transition: color .12s ease, border-color .12s ease;
}
.uart-tab:hover:not(.is-active) { color: var(--uart-text); }
.uart-tab.is-active {
  color: var(--uart-text); font-weight: 600;
  border-bottom-color: var(--uart-text);
}
.uart-head-actions { display: flex; align-items: center; align-self: center; gap: 4px; flex-shrink: 0; }
.uart-chip {
  display: inline-flex; align-items: center; gap: 6px;
  height: 22px; padding: 0 8px;
  border: 1px solid var(--uart-border); border-radius: 999px;
  background: var(--uart-sidebar);
  color: var(--uart-text-2);
  font-size: 11.5px; font-weight: 500; font-variant-numeric: tabular-nums; white-space: nowrap;
}
.uart-chip.is-online { color: var(--uart-text); }
.uart-chip.is-offline { color: var(--uart-danger); }
.uart-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--uart-ink-3); flex: none; }
.uart-chip.is-online .uart-dot { background: var(--uart-ok); }
.uart-chip.is-offline .uart-dot { background: var(--uart-danger); }
.uart-link {
  display: inline-flex; align-items: center; height: 24px; padding: 0 7px; border-radius: 5px;
  border: 0; background: transparent;
  color: var(--uart-text-2); font: inherit; font-size: 11.5px; font-weight: 500;
  cursor: pointer; text-decoration: none; white-space: nowrap;
  transition: color .12s ease, background-color .12s ease;
}
.uart-link:hover { color: var(--uart-text); background: var(--uart-hover); }

/* ── Split-pane workbench body ──────────────────────────────────────────── */
.uart-body {
  flex: 1 1 auto; min-height: 0; min-width: 0;
  display: grid; grid-template-columns: 236px minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  gap: 0; overflow: hidden;
  --uart-rail-w: 236px;
}
.uart-body.is-monitor { grid-template-columns: var(--uart-rail-w) 1px minmax(0, 1fr); }
.uart-main { display: flex; flex-direction: column; gap: 0; min-width: 0; min-height: 0; overflow: hidden; background: var(--uart-surface); }
.uart-card {
  display: flex; flex-direction: column;
  min-height: 0; border: 0; border-radius: 0;
  background: var(--uart-surface);
}

/* ── Left connection & signal sidebar ───────────────────────────────────── */
.uart-rail {
  padding: 14px 12px; gap: 16px;
  overflow-y: auto; overflow-x: hidden;
  background: var(--uart-sidebar);
  border-top: 2px solid transparent;
  transition: border-top-color .18s ease;
  flex: none; min-height: 0;
}
.uart-rail.is-connected { border-top-color: var(--uart-ok); }
.uart-rail.is-agent-held { border-top-color: var(--uart-warn); }
.uart-group { display: flex; flex-direction: column; gap: 8px; }
.uart-group + .uart-group { padding-top: 14px; border-top: 1px solid var(--uart-border); }
.uart-group-title {
  margin: 0; font-size: 10.5px; font-weight: 600;
  letter-spacing: 0.04em; text-transform: uppercase;
  color: var(--uart-ink-3);
}
.uart-sub-title { margin-top: 6px; }
.uart-port-input-row { display: flex; align-items: center; gap: 4px; }
.uart-port-refresh {
  width: 28px; height: 28px; padding: 0; flex: none; font-size: 13px;
  border: 1px solid var(--uart-border); background: var(--uart-surface); border-radius: 6px;
}
.uart-port-refresh:hover:not(:disabled) { border-color: var(--uart-border-strong); background: var(--uart-hover); }
.uart-label-row { display: flex; align-items: center; justify-content: space-between; gap: 4px; }
.uart-live-tag {
  font-size: 9.5px; font-weight: 600; line-height: 1; padding: 2px 4px; border-radius: 3px;
  color: var(--uart-ok);
  background: color-mix(in srgb, var(--uart-ok) 12%, transparent);
}
.uart-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.uart-row2 { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 8px; }
.uart-label { color: var(--uart-text-2); font-size: 11px; font-weight: 500; }

/* ── Form controls & tactile buttons ────────────────────────────────────── */
.uart-input, .uart-select {
  width: 100%; min-width: 0; height: 28px; padding: 0 8px;
  border: 1px solid var(--uart-border);
  border-radius: 6px;
  background: var(--uart-surface);
  color: var(--uart-text);
  font: inherit; font-size: 12px;
  transition: border-color .12s ease;
}
.uart-select { padding-right: 4px; cursor: pointer; }
.uart-input::placeholder { color: var(--uart-ink-3); opacity: 1; }
.uart-input:hover:not(:disabled), .uart-select:hover:not(:disabled) { border-color: var(--uart-border-strong); }
.uart-input:disabled, .uart-select:disabled { opacity: 0.52; cursor: default; }
.uart-input:focus-visible, .uart-select:focus-visible, .uart-textarea:focus-visible,
.uart-button:focus-visible, .uart-seg-button:focus-visible, .uart-link:focus-visible,
.uart-summary:focus-visible, .uart-tab:focus-visible {
  outline: 2px solid var(--uart-brand); outline-offset: -1px;
}
.uart-advanced { display: flex; flex-direction: column; gap: 6px; }
.uart-port-help {
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px dashed var(--uart-border-strong);
  background: var(--uart-surface-2);
  font-size: 11px;
  color: var(--uart-text-2);
}
.uart-port-help[open] .uart-summary::before { transform: rotate(90deg); }
.uart-port-help-list {
  margin: 6px 0 0;
  padding-left: 16px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  line-height: 1.4;
}
.uart-summary {
  width: fit-content; list-style: none; cursor: pointer;
  color: var(--uart-text-2); font-size: 11px; font-weight: 500; user-select: none;
}
.uart-summary::-webkit-details-marker { display: none; }
.uart-summary::before { content: '›'; display: inline-block; width: 12px; transition: transform .12s ease; }
.uart-advanced[open] .uart-summary::before { transform: rotate(90deg); }
.uart-summary:hover { color: var(--uart-text); }

.uart-button {
  display: inline-flex; align-items: center; justify-content: center; gap: 5px;
  height: 28px; padding: 0 10px;
  border-radius: 6px;
  border: 1px solid var(--uart-border);
  background: var(--uart-surface);
  color: var(--uart-text);
  font: inherit; font-size: 12px; font-weight: 500;
  white-space: nowrap; cursor: pointer;
  transition: background-color .12s ease, border-color .12s ease, color .12s ease, opacity .12s ease;
}
.uart-button:hover:not(:disabled) { background: var(--uart-surface-2); border-color: var(--uart-border-strong); }
.uart-button:disabled { opacity: 0.54; cursor: default; }
.uart-button.is-primary {
  height: 30px; background: var(--uart-brand); border-color: var(--uart-brand);
  color: var(--uart-on-brand); font-weight: 600;
}
.uart-button.is-primary:disabled { opacity: 0.45; }
.uart-button.is-primary:hover:not(:disabled) { filter: brightness(1.06); }
.uart-button.is-block { width: 100%; }
.uart-button.is-compact { height: 24px; padding: 0 8px; font-size: 11.5px; border-radius: 5px; }
.uart-button.is-quiet { border-color: transparent; background: transparent; color: var(--uart-text-2); }
.uart-button.is-quiet:hover:not(:disabled) { background: var(--uart-hover); color: var(--uart-text); border-color: transparent; }
.uart-button.is-active-soft {
  background: var(--uart-surface-2); color: var(--uart-text);
  border-color: var(--uart-border); font-weight: 600;
}
.uart-button.is-starred { color: var(--uart-warn); font-weight: 600; }
.uart-button.is-danger-hover:hover:not(:disabled) { background: color-mix(in srgb, var(--uart-danger) 10%, transparent); color: var(--uart-danger); }
.uart-button.is-danger { border-color: transparent; background: transparent; color: var(--uart-danger); }
.uart-button.is-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--uart-danger) 10%, transparent); }

/* Hardware switches & segmented controls: graphite ink, never blue noise */
.uart-seg {
  display: inline-flex; border: 1px solid var(--uart-border);
  border-radius: 6px; overflow: hidden; background: var(--uart-surface);
}
.uart-seg-button {
  height: 24px; min-width: 30px; padding: 0 8px; border: 0;
  background: transparent; color: var(--uart-text-2);
  font: inherit; font-size: 11px; font-weight: 600; cursor: pointer;
  transition: background-color .12s ease, color .12s ease;
}
.uart-seg-button + .uart-seg-button { border-left: 1px solid var(--uart-border); }
.uart-seg-button.is-active { background: var(--uart-ink-strong); color: var(--uart-bg); }
.uart-seg-button:hover:not(:disabled):not(.is-active) { background: var(--uart-hover); color: var(--uart-text); }
.uart-seg-button:disabled { opacity: .42; cursor: default; }
.uart-signal-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.uart-signal-name { font-size: 11px; font-weight: 600; letter-spacing: .04em; color: var(--uart-text-2); font-family: var(--uart-mono); }
.uart-macro-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 5px; }
.uart-macro-btn { font-size: 11px; padding: 0 6px; height: 25px; overflow: hidden; text-overflow: ellipsis; }

/* ── Monitor tape toolbar, menu & collapsible drawer ────────────────────── */
.uart-tape-card { flex: 1 1 0; min-height: 0; overflow: hidden; }
.uart-tape-head {
  position: relative; z-index: 5;
  display: flex; flex-direction: column; gap: 5px;
  padding: 7px 14px 6px;
  border-bottom: 1px solid var(--uart-border);
  background: var(--uart-surface);
}
.uart-tape-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.uart-tape-meta { gap: 8px; color: var(--uart-text-2); font-size: 11px; }
.uart-vsep { width: 1px; height: 14px; background: var(--uart-border); flex: none; margin: 0 2px; }
.uart-tape-head .uart-input { height: 25px; width: 106px; font-size: 11.5px; }
.uart-tape-head .uart-select { height: 25px; width: auto; font-size: 11.5px; }
.uart-search-group {
  display: inline-flex; align-items: center; height: 25px;
  border: 1px solid var(--uart-border); border-radius: 6px;
  background: var(--uart-surface); overflow: hidden;
  transition: border-color .12s ease;
}
.uart-search-group:hover { border-color: var(--uart-border-strong); }
.uart-search-group:focus-within { border-color: var(--uart-brand); }
.uart-search-group .uart-search-input {
  width: 118px; height: 23px; border: 0; border-radius: 0;
  background: transparent; padding: 0 7px; font-size: 11.5px; outline: none;
}
.uart-search-group .uart-search-count { padding: 0 5px; font-size: 10.5px; font-family: var(--uart-mono); white-space: nowrap; }
.uart-search-group .uart-button {
  width: 22px; height: 23px; padding: 0; border: 0; border-radius: 0;
  border-left: 1px solid var(--uart-border); color: var(--uart-text-2); font-size: 11px;
}
.uart-search-group .uart-button:hover:not(:disabled) { background: var(--uart-hover); color: var(--uart-text); }
.uart-tool-btn {
  height: 24px; padding: 0 8px; border-radius: 5px;
  border: 1px solid var(--uart-border); background: var(--uart-sidebar);
  color: var(--uart-text-2);
}
.uart-tool-btn:hover:not(:disabled) {
  background: var(--uart-surface-2); color: var(--uart-text);
  border-color: var(--uart-border-strong);
}
.uart-tool-btn.is-active-soft {
  background: var(--uart-surface-2); color: var(--uart-text);
  border-color: var(--uart-border-strong); font-weight: 600;
}
.uart-tape-meta .uart-button.is-compact { height: 22px; padding: 0 7px; font-size: 11px; }
.uart-spacer { flex: 1 1 auto; }

/* More actions popover menu */
.uart-menu { position: relative; }
.uart-menu > summary { list-style: none; }
.uart-menu > summary::-webkit-details-marker { display: none; }
.uart-menu[open] > .uart-menu-btn { background: var(--uart-surface-2); color: var(--uart-text); }
.uart-menu-pop {
  position: absolute; right: 0; top: calc(100% + 4px); z-index: 30;
  min-width: 144px; padding: 4px;
  display: flex; flex-direction: column; gap: 1px;
  border: 1px solid var(--uart-border-strong); border-radius: 8px;
  background: var(--uart-surface);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.12);
}
.uart-menu-pop .uart-button { width: 100%; justify-content: flex-start; height: 26px; padding: 0 8px; border-radius: 5px; }

/* Collapsible Rules / Dissector / Auto-Responder drawer */
.uart-drawer {
  flex: none; display: flex; flex-direction: column; gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--uart-border);
  background: var(--uart-sidebar);
  max-height: 220px; overflow-y: auto;
}
.uart-drawer-head { display: flex; align-items: center; gap: 10px; font-size: 11.5px; }
.uart-drawer-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 14px; }
.uart-drawer-col { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.uart-drawer-sub { font-size: 10.5px; font-weight: 600; color: var(--uart-ink-3); text-transform: uppercase; letter-spacing: 0.04em; }
.uart-drawer-form { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.uart-drawer-form.uart-field-form {
  display: grid;
  grid-template-columns: minmax(72px, 1fr) 74px 48px 66px 48px 54px auto;
  gap: 5px; align-items: center;
}
.uart-drawer-form.uart-field-form .uart-input,
.uart-drawer-form.uart-field-form .uart-select { width: 100%; min-width: 0; }
.uart-drawer-form .uart-input { height: 24px; font-size: 11.5px; flex: 1 1 90px; min-width: 50px; }
.uart-drawer-form .uart-select { height: 24px; font-size: 11.5px; }
.uart-drawer-arrow { color: var(--uart-ink-3); font-size: 12px; }
.uart-drawer-list { display: flex; flex-direction: column; gap: 4px; }
.uart-drawer-item {
  display: flex; align-items: center; gap: 6px;
  padding: 3px 6px; border-radius: 5px;
  border: 1px solid var(--uart-border); background: var(--uart-surface);
  font-size: 11.5px;
}
.uart-drawer-item input[type=checkbox] { margin: 0; accent-color: var(--uart-brand); }
.uart-drawer-code {
  flex: 1 1 auto; min-width: 0; font-family: var(--uart-mono); font-size: 11px;
  color: var(--uart-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.uart-drawer-tag {
  font-size: 10px; font-family: var(--uart-mono); color: var(--uart-ink-3);
  padding: 1px 5px; border-radius: 4px; background: var(--uart-surface-2);
}
.uart-rule-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: var(--uart-ink-3); }
.uart-rule-dot.is-red { background: var(--uart-err); }
.uart-rule-dot.is-amber { background: var(--uart-warn); }
.uart-rule-dot.is-green { background: var(--uart-ok); }
.uart-rule-dot.is-blue { background: var(--uart-brand); }
.uart-rule-dot.is-mute { background: transparent; border: 1.5px dashed var(--uart-ink-3); }

/* Telemetry inline line (transparent, borderless, left-aligned) */
.uart-rate { font-size: 11px; color: var(--uart-text-2); font-variant-numeric: tabular-nums; white-space: nowrap; }
.uart-rate.is-idle { opacity: 0.78; }
.uart-telemetry {
  display: inline-flex; align-items: center; gap: 10px;
  border: 0; background: transparent;
  font-family: var(--uart-mono);
  font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap;
  color: var(--uart-text-2);
}
.uart-tally-group { display: inline-flex; align-items: center; gap: 10px; }
.uart-tally { display: inline-flex; align-items: center; gap: 5px; color: var(--uart-text); }
.uart-tally::before { content: ''; width: 6px; height: 6px; border-radius: 50%; flex: none; }
.uart-tally.is-rx::before { background: var(--uart-ok); }
.uart-tally.is-tx::before { background: var(--uart-brand); }
.uart-toggle {
  display: inline-flex; align-items: center; gap: 5px;
  height: 22px; padding: 0 5px; border-radius: 5px;
  color: var(--uart-text-2); font-size: 11px; cursor: pointer; user-select: none;
  transition: background-color .12s ease, color .12s ease;
}
.uart-toggle:hover { background: var(--uart-hover); color: var(--uart-text); }
.uart-toggle input { margin: 0; accent-color: var(--uart-ink-strong); }
.uart-count { font-family: var(--uart-mono); color: var(--uart-text-2); font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.uart-search-count { font-size: 11px; color: var(--uart-text-2); font-variant-numeric: tabular-nums; }
.uart-search-count.is-empty { color: var(--uart-danger); font-weight: 500; }

/* ── Live frame tape ────────────────────────────────────────────────────── */
.uart-tape-wrap { position: relative; flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.uart-tape-cols {
  display: grid; grid-template-columns: 84px 32px 42px minmax(0, 1fr) 5px var(--uart-ascii-w, minmax(0, 220px));
  gap: 8px; align-items: center; flex: none;
  padding: 4px 14px;
  border-bottom: 1px solid var(--uart-border);
  background: var(--uart-sidebar);
  color: var(--uart-ink-3);
  font-size: 10px; font-weight: 600; letter-spacing: 0.05em; text-transform: uppercase;
  user-select: none;
}
.uart-tape-cols.has-hex.no-ascii,
.uart-tape-cols.no-hex.has-ascii { grid-template-columns: 84px 32px 42px minmax(0, 1fr); }
.uart-tape-cols .uart-col-len { text-align: right; }
.uart-tape { flex: 1 1 auto; min-height: 0; overflow: auto; background: var(--uart-surface); padding: 2px 0 8px; }
.uart-jump-bottom {
  position: absolute; right: 16px; bottom: 12px; z-index: 4;
  height: 26px; padding: 0 11px; border-radius: 999px;
  border: 1px solid var(--uart-border-strong);
  background: var(--uart-ink-strong);
  color: var(--uart-bg);
  font: inherit; font-size: 11px; font-weight: 600; cursor: pointer;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.16);
}
.uart-jump-bottom:hover { filter: brightness(1.08); }
.uart-record-btn.is-recording {
  color: var(--uart-danger);
  background: color-mix(in srgb, var(--uart-danger) 10%, transparent);
  border-color: color-mix(in srgb, var(--uart-danger) 30%, transparent);
  font-weight: 600;
}

.uart-frame {
  --uart-hex-w: minmax(0, 1fr);
  display: grid; grid-template-columns: 84px 32px 42px minmax(0, 1fr) minmax(0, 210px);
  gap: 8px; align-items: start;
  padding: 3px 14px 3px 12px;
  border-left: 2px solid transparent;
  border-bottom: 1px solid color-mix(in srgb, var(--uart-border) 38%, transparent);
  font-family: var(--uart-mono);
  font-size: 12px; line-height: 1.55;
  cursor: pointer;
}
.uart-frame:hover { background: var(--uart-hover); }
.uart-frame.is-tx { border-left-color: color-mix(in srgb, var(--uart-tx) 70%, transparent); }
.uart-frame.is-rx { border-left-color: color-mix(in srgb, var(--uart-rx) 60%, transparent); }
.uart-frame.is-rule-red { background: color-mix(in srgb, var(--uart-err) 11%, transparent); border-left-color: var(--uart-err); }
.uart-frame.is-rule-amber { background: color-mix(in srgb, var(--uart-warn) 12%, transparent); border-left-color: var(--uart-warn); }
.uart-frame.is-rule-green { background: color-mix(in srgb, var(--uart-ok) 11%, transparent); border-left-color: var(--uart-ok); }
.uart-frame.is-rule-blue { background: color-mix(in srgb, var(--uart-brand) 11%, transparent); border-left-color: var(--uart-brand); }
.uart-frame.is-bookmarked .uart-time { color: var(--uart-warn); font-weight: 600; }
.uart-frame.is-selected {
  background: color-mix(in srgb, var(--uart-brand) 10%, var(--uart-surface-2));
  border-left-color: var(--uart-brand);
}
.uart-frame.is-hit { background: color-mix(in srgb, var(--uart-warn) 16%, transparent); }
.uart-frame.is-current-hit { background: color-mix(in srgb, var(--uart-warn) 28%, transparent); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--uart-warn) 55%, transparent); }

/* Timeline bookmark divider */
.uart-mark-row {
  display: flex; align-items: center; gap: 8px;
  padding: 5px 14px; user-select: none;
}
.uart-mark-time { font-family: var(--uart-mono); font-size: 10.5px; color: var(--uart-ink-3); font-variant-numeric: tabular-nums; }
.uart-mark-line { flex: 1 1 auto; height: 1px; background: var(--uart-border); }
.uart-mark-label {
  font-size: 11px; font-weight: 500; color: var(--uart-text-2);
  padding: 1px 8px; border-radius: 999px;
  border: 1px solid var(--uart-border); background: var(--uart-sidebar);
}

.uart-time { color: var(--uart-ink-3); font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.uart-dir {
  display: inline-flex; align-items: center; justify-content: center;
  height: 16px; border-radius: 3px;
  font-size: 9.5px; font-weight: 700; letter-spacing: .05em;
  font-family: var(--uart-mono);
}
.uart-frame.is-tx .uart-dir { color: var(--uart-tx); background: color-mix(in srgb, var(--uart-tx) 12%, transparent); }
.uart-frame.is-rx .uart-dir { color: var(--uart-rx); background: color-mix(in srgb, var(--uart-rx) 12%, transparent); }
.uart-len { color: var(--uart-ink-3); font-size: 11px; text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.uart-hex { min-width: 0; color: var(--uart-text); font-weight: 500; white-space: pre-wrap; overflow-wrap: anywhere; }
.uart-ascii { min-width: 0; color: var(--uart-ink-2); white-space: pre-wrap; overflow-wrap: anywhere; }
.uart-frame, .uart-history-row { user-select: none; -webkit-user-select: none; }
.uart-hex, .uart-ascii { user-select: text; -webkit-user-select: text; cursor: text; }
.uart-frame ::selection, .uart-frame::selection { background: color-mix(in srgb, var(--uart-brand) 24%, transparent); }

/* ── Frame Inspector (docked bottom of tape) ────────────────────────────── */
.uart-inspector {
  flex: none;
  border-top: 1px solid var(--uart-border);
  background: var(--uart-sidebar);
  padding: 8px 14px;
  display: flex; flex-direction: column; gap: 6px;
}
.uart-inspector-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.uart-inspector-head .uart-dir.is-tx { color: var(--uart-tx); background: color-mix(in srgb, var(--uart-tx) 12%, transparent); padding: 0 5px; }
.uart-inspector-head .uart-dir.is-rx { color: var(--uart-rx); background: color-mix(in srgb, var(--uart-rx) 12%, transparent); padding: 0 5px; }
.uart-inspector-meta { font-size: 11px; color: var(--uart-text-2); font-family: var(--uart-mono); font-variant-numeric: tabular-nums; }
.uart-inspector-cks {
  display: inline-flex; align-items: center; gap: 8px;
  padding: 2px 7px; border-radius: 5px;
  border: 1px solid var(--uart-border);
  background: var(--uart-surface);
  font: 10.5px/1.4 var(--uart-mono);
  color: var(--uart-text-2); font-variant-numeric: tabular-nums;
}
.uart-inspector-body { display: flex; flex-direction: column; gap: 3px; }
.uart-inspector-row { display: grid; grid-template-columns: 46px minmax(0, 1fr); gap: 8px; align-items: baseline; }
.uart-inspector-k { font-size: 10px; font-weight: 600; color: var(--uart-ink-3); text-transform: uppercase; letter-spacing: .04em; }
.uart-inspector-v {
  font-family: var(--uart-mono); font-size: 11.5px; color: var(--uart-text);
  white-space: pre-wrap; overflow-wrap: anywhere;
  user-select: text; -webkit-user-select: text;
}
.uart-inspector-fields { display: flex; flex-wrap: wrap; gap: 6px; }
.uart-field-pill {
  display: inline-flex; align-items: baseline; gap: 5px;
  padding: 1px 7px; border-radius: 4px;
  border: 1px solid var(--uart-border); background: var(--uart-surface);
  font-family: var(--uart-mono); font-size: 11px;
}
.uart-field-pill-k { color: var(--uart-ink-3); font-size: 10px; }
.uart-inspector-note { font-size: 11.5px; color: var(--uart-warn); }

.uart-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; height: 100%; min-height: 150px; padding: 24px; text-align: center; }
.uart-empty-icon { color: var(--uart-border-strong); }
.uart-empty-title { font-size: 13px; font-weight: 600; color: var(--uart-text); }
.uart-empty-body { color: var(--uart-text-2); font-size: 12px; max-width: 36ch; }

/* ── Docked Composer ────────────────────────────────────────────────────── */
.uart-send-card {
  flex: none; padding: 10px 14px 10px; gap: 7px;
  border-top: 1px solid var(--uart-border);
  background: var(--uart-sidebar);
}
.uart-composer { display: flex; gap: 8px; align-items: stretch; flex: none; }
.uart-textarea {
  flex: 1 1 auto; min-width: 0; min-height: 40px; max-height: 130px;
  padding: 7px 10px;
  border: 1px solid var(--uart-border);
  border-radius: 6px;
  background: var(--uart-surface);
  color: var(--uart-text);
  font-family: var(--uart-mono);
  font-size: 12px; line-height: 1.5; resize: vertical;
}
.uart-textarea::placeholder { color: var(--uart-ink-3); opacity: 1; }
.uart-send-btn { flex: none; min-width: 92px; height: auto; min-height: 40px; padding: 0 14px; align-self: stretch; }
.uart-send-mode { flex: none; }
.uart-send-error { font-size: 11px; color: var(--uart-danger); font-weight: 500; }
.uart-composer-foot { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.uart-composer-ending { display: inline-flex; align-items: center; gap: 5px; }
.uart-composer-foot .uart-select,
.uart-composer-foot .uart-input { height: 24px; font-size: 11.5px; }
.uart-composer-foot .uart-button { height: 24px; padding: 0 9px; font-size: 11.5px; }
.uart-hint { color: var(--uart-ink-3); font-size: 11px; text-align: right; white-space: nowrap; }
.uart-quick { display: flex; flex-wrap: wrap; gap: 5px; align-items: center; }
.uart-quick-chip {
  display: inline-flex; align-items: center;
  max-width: 220px;
  border: 1px solid var(--uart-border); border-radius: 5px;
  background: var(--uart-surface); color: var(--uart-text);
  font-size: 11px; overflow: hidden;
}
.uart-quick-send {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 2px 6px 2px 7px; border: 0; background: transparent; color: inherit;
  font: inherit; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.uart-quick-send:hover:not(:disabled) { background: var(--uart-surface-2); }
.uart-quick-send:disabled { opacity: 0.45; cursor: default; }
.uart-quick-tag {
  font-size: 9px; font-weight: 700; letter-spacing: .04em;
  padding: 0 4px; border-radius: 3px;
  color: var(--uart-text-2); background: var(--uart-surface-2);
}
.uart-quick-x {
  border: 0; background: transparent; padding: 2px 6px 2px 3px;
  color: var(--uart-ink-3); font-size: 12px; line-height: 1; cursor: pointer;
}
.uart-quick-x:hover { color: var(--uart-danger); }
.uart-quick-add {
  width: 20px; height: 20px; padding: 0; line-height: 1;
  border: 1px dashed var(--uart-border-strong); border-radius: 5px;
  background: transparent; color: var(--uart-text-2); cursor: pointer; font-size: 12px;
}
.uart-quick-add:hover { border-color: var(--uart-text); color: var(--uart-text); }
.uart-auto-row { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.uart-auto-row .uart-label { font-size: 11px; }

/* ── Real-time Canvas Serial Plotter ────────────────────────────────────── */
.uart-plotter-body {
  display: flex; flex-direction: column;
  flex: 1 1 auto; min-height: 0; min-width: 0; overflow-x: hidden; overflow-y: auto;
  background: var(--uart-surface);
}
.uart-plot-head { gap: 7px; }
.uart-plot-regex { width: 240px !important; font-family: var(--uart-mono); }
.uart-plot-legend { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-height: 24px; }
.uart-plot-chip {
  display: inline-flex; align-items: center; gap: 6px;
  height: 24px; padding: 0 8px;
  border: 1px solid var(--uart-border); border-radius: 5px;
  background: var(--uart-sidebar); color: var(--uart-text);
  font: inherit; font-size: 11.5px; cursor: pointer;
}
.uart-plot-chip:hover { border-color: var(--uart-border-strong); }
.uart-plot-chip.is-hidden { opacity: 0.42; text-decoration: line-through; }
.uart-plot-swatch { width: 8px; height: 8px; border-radius: 2px; flex: none; }
.uart-plot-ch-name { font-weight: 500; color: var(--uart-text-2); }
.uart-plot-ch-val { font-family: var(--uart-mono); font-weight: 600; font-variant-numeric: tabular-nums; }
.uart-plot-stage { position: relative; flex: 1 1 auto; min-height: 160px; width: 100%; overflow: hidden; }
.uart-plot-canvas { display: block; width: 100%; height: 100%; }
.uart-plot-empty { position: absolute; inset: 0; pointer-events: none; }

/* ── Banners & non-intrusive floating toast ─────────────────────────────── */
.uart-banner {
  display: flex; align-items: center; gap: 8px;
  padding: 6px 14px; font-size: 12px; flex: none;
  border-bottom: 1px solid var(--uart-border);
  background: var(--uart-sidebar);
}
.uart-banner.is-error {
  border-bottom-color: color-mix(in srgb, var(--uart-danger) 30%, transparent);
  background: color-mix(in srgb, var(--uart-danger) 8%, var(--uart-surface));
  color: var(--uart-danger);
}
.uart-banner.is-agent {
  border-bottom-color: color-mix(in srgb, var(--uart-warn) 35%, transparent);
  background: color-mix(in srgb, var(--uart-warn) 9%, var(--uart-surface));
  color: var(--uart-text);
}
.uart-agent-dot { width: 7px; height: 7px; flex: none; border-radius: 50%; background: var(--uart-warn); }
.uart-banner-text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.uart-banner .uart-button { height: 24px; }

.uart-toast {
  position: absolute; left: 50%; top: 7px; transform: translateX(-50%); z-index: 40;
  max-width: min(380px, calc(100% - 32px));
  padding: 5px 12px; border-radius: 6px;
  background: var(--uart-ink-strong); color: var(--uart-bg);
  font-size: 11.5px; font-weight: 500; white-space: nowrap;
  overflow: hidden; text-overflow: ellipsis;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.16);
  pointer-events: none;
}
.uart-modal-backdrop {
  position: absolute; inset: 0; z-index: 50;
  display: flex; align-items: center; justify-content: center;
  background: rgba(0, 0, 0, 0.36); padding: 16px;
}
.uart-modal {
  width: min(340px, 100%); padding: 14px; border-radius: 10px;
  background: var(--uart-surface); color: var(--uart-text);
  border: 1px solid var(--uart-border-strong);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.24);
  display: flex; flex-direction: column; gap: 10px;
}
.uart-modal-title { font-size: 12.5px; font-weight: 600; }
.uart-modal-input { width: 100%; }
.uart-modal-actions { display: flex; justify-content: flex-end; gap: 6px; }
.uart-signal-group > summary { cursor: pointer; list-style: none; }
.uart-signal-body { display: flex; flex-direction: column; gap: 7px; margin-top: 6px; }

/* ── Capture / Timeline view ────────────────────────────────────────────── */
.uart-capture-body {
  display: flex; flex-direction: column; overflow: auto; min-width: 0;
  scrollbar-gutter: stable; background: var(--uart-surface);
}
.uart-cap-card { flex: 1 1 auto; min-height: 0; width: 100%; padding: 16px 20px; gap: 18px; }
.uart-cap-section { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.uart-cap-section + .uart-cap-section { padding-top: 16px; border-top: 1px solid var(--uart-border); }
.uart-cap-section:last-child { flex: 1 1 auto; min-height: 0; }
.uart-cap-section:last-child .uart-capture-output { flex: 1 1 auto; }
.uart-cap-section-title { margin: 0; font-size: 11px; font-weight: 600; letter-spacing: 0.03em; text-transform: uppercase; color: var(--uart-ink-3); }
.uart-cap-grid {
  display: grid; flex: none;
  grid-template-columns: repeat(auto-fit, minmax(132px, 1fr));
  gap: 10px 12px; align-items: end;
}
.uart-cap-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.uart-cap-field.is-wide { grid-column: span 2; }
.uart-cap-label { font-size: 11px; color: var(--uart-text-2); white-space: nowrap; }
.uart-cap-field .uart-input { width: 100%; min-width: 0; }
.uart-cap-actions { display: flex; justify-content: flex-end; gap: 8px; }
.uart-cap-actions .uart-button { min-width: 124px; }
.uart-cap-timeline-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.uart-cap-timeline-head .uart-hint { text-align: left; white-space: normal; }
.uart-cap-card .uart-textarea { min-height: 92px; }
.uart-capture-output {
  margin: 0; padding: 10px 12px; min-height: 140px;
  flex: 1 1 auto; min-width: 0;
  border: 1px solid var(--uart-border); border-radius: 6px;
  background: var(--uart-sidebar); color: var(--uart-text);
  font: 11.5px/1.6 var(--uart-mono);
  white-space: pre; overflow: auto;
}
.uart-capture-output:empty::before {
  content: attr(data-empty);
  color: var(--uart-ink-3);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-size: 12px; white-space: normal;
}

/* ── Orchestrator view ──────────────────────────────────────────────────── */
.uart-orchestrator-body {
  display: flex; flex-direction: column; gap: 0;
  overflow-y: auto; overflow-x: hidden;
  scrollbar-gutter: stable; background: var(--uart-surface);
}
.uart-orchestrator-body > .uart-rail {
  flex: none; width: 100%; height: auto; overflow: visible; gap: 12px;
  padding: 14px 20px; border-top: 0; border-bottom: 1px solid var(--uart-border);
}
.uart-orchestrator-body > .uart-main { flex: 1 0 auto; width: 100%; min-height: 300px; }
.uart-orchestrator-body > .uart-rail > .uart-orchestrator-form {
  display: grid;
  grid-template-columns: minmax(180px, 1fr) minmax(160px, 1fr) auto;
  align-items: end; gap: 8px 10px;
}
.uart-orchestrator-body > .uart-rail > .uart-orchestrator-form > .uart-group-title,
.uart-orchestrator-body > .uart-rail > .uart-orchestrator-form > .uart-orchestrator-desc,
.uart-orchestrator-body > .uart-rail > .uart-orchestrator-form > .uart-orchestrator-meta,
.uart-orchestrator-body > .uart-rail > .uart-orchestrator-form > .uart-orchestrator-target { grid-column: 1 / -1; }
.uart-orchestrator-body > .uart-rail > .uart-orchestrator-form > .uart-field:first-of-type { grid-column: 1 / -1; max-width: 360px; }
.uart-orchestrator-body > .uart-rail > .uart-orchestrator-form > .uart-button { width: auto; min-width: 112px; height: 28px; }
.uart-orchestrator-desc { margin: 0; color: var(--uart-text-2); font-size: 11.5px; line-height: 1.55; }
.uart-orchestrator-meta { margin: 0; color: var(--uart-ink-3); font-size: 11px; line-height: 1.5; }
.uart-orchestrator-target { margin: 0; color: var(--uart-text-2); font-size: 11px; line-height: 1.5; }
.uart-orchestrator-kv { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px 12px; }
.uart-kv-row { display: flex; flex-direction: column; gap: 2px; font-size: 12px; padding: 6px 10px; border-radius: 6px; background: var(--uart-surface); border: 1px solid var(--uart-border); }
.uart-kv-key { color: var(--uart-ink-3); font-size: 10.5px; font-weight: 500; white-space: nowrap; }
.uart-kv-value { color: var(--uart-text); font-weight: 600; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.uart-orchestrator-idle { margin: 0; color: var(--uart-text-2); font-size: 11.5px; line-height: 1.6; }
.uart-orchestrator-smoke { flex: 1 1 56%; min-height: 168px; overflow: hidden; border-bottom: 1px solid var(--uart-border); }
.uart-orchestrator-commands { flex: 1 1 44%; min-height: 140px; overflow: hidden; }
.uart-orchestrator-head { display: flex; align-items: center; gap: 10px; padding: 9px 20px; border-bottom: 1px solid var(--uart-border); flex-wrap: wrap; background: var(--uart-surface); }
.uart-orchestrator-title { font-size: 12px; font-weight: 600; }
.uart-orchestrator-head .uart-button.is-primary { height: 25px; padding: 0 10px; font-size: 11.5px; }
.uart-orchestrator-steps { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 4px 0 8px; }
.uart-step {
  display: grid; grid-template-columns: 16px 168px minmax(0, 1fr) 76px 60px 16px;
  gap: 8px; align-items: baseline; padding: 5px 20px;
  border-left: 2px solid transparent; font-size: 12px;
}
.uart-step-icon { font-weight: 700; text-align: center; }
.uart-step-icon.is-pass { color: var(--uart-ok); }
.uart-step-icon.is-fail, .uart-step-icon.is-timeout { color: var(--uart-danger); }
.uart-step-icon.is-report { color: var(--uart-text-2); }
.uart-step.is-pending { color: var(--uart-text-2); font-style: italic; }
.uart-step-cmd { font-family: var(--uart-mono); font-size: 11.5px; overflow-wrap: anywhere; }
.uart-step-title { color: var(--uart-text-2); font-size: 11.5px; overflow-wrap: anywhere; }
.uart-step-ms { color: var(--uart-ink-3); font-size: 11px; text-align: right; font-variant-numeric: tabular-nums; }
.uart-step-note { grid-column: 2 / -1; color: var(--uart-danger); font-size: 11px; overflow-wrap: anywhere; }
.uart-verdict {
  justify-self: start; padding: 1px 6px; border-radius: 4px;
  background: var(--uart-surface-2); color: var(--uart-text-2);
  font-size: 10px; font-weight: 700; letter-spacing: 0.04em;
  font-variant-numeric: tabular-nums; white-space: nowrap;
}
.uart-verdict.is-pass { color: var(--uart-ok); background: color-mix(in srgb, var(--uart-ok) 12%, transparent); }
.uart-verdict.is-fail, .uart-verdict.is-timeout { color: var(--uart-danger); background: color-mix(in srgb, var(--uart-danger) 10%, transparent); }
.uart-cmd-list { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 4px 0 8px; }
.uart-cmd { display: grid; grid-template-columns: 168px minmax(0, 1fr) auto auto; gap: 8px; align-items: center; padding: 4px 20px; font-size: 12px; border-bottom: 1px solid color-mix(in srgb, var(--uart-border) 40%, transparent); }
.uart-cmd:hover { background: var(--uart-hover); }
.uart-cmd-name { font-family: var(--uart-mono); font-size: 11.5px; overflow-wrap: anywhere; }
.uart-cmd-title { color: var(--uart-text-2); font-size: 11.5px; overflow-wrap: anywhere; }
.uart-cmd-flag { margin-left: 6px; padding: 0 4px; border-radius: 3px; background: var(--uart-surface-2); color: var(--uart-text-2); font-size: 9.5px; letter-spacing: 0.05em; }
.uart-cmd .uart-button { height: 22px; padding: 0 8px; font-size: 11px; }
.uart-count.is-good { color: var(--uart-ok); }
.uart-count.is-bad { color: var(--uart-danger); }
.uart-orchestrator-progress { display: flex; align-items: center; gap: 8px; padding: 6px 20px 0; }
.uart-orchestrator-progress-track { flex: 1 1 auto; height: 3px; border-radius: 999px; background: var(--uart-surface-2); overflow: hidden; }
.uart-orchestrator-progress-fill { height: 100%; background: var(--uart-brand); transition: width .2s ease; }
.uart-orchestrator-progress-label { font-size: 11px; color: var(--uart-text-2); font-variant-numeric: tabular-nums; }
.uart-cmd-search { width: 150px; height: 24px; font-size: 11.5px; }
.uart-step-block { border-bottom: 1px solid color-mix(in srgb, var(--uart-border) 50%, transparent); }
.uart-step.is-expandable { cursor: pointer; }
.uart-step.is-expandable:hover { background: var(--uart-hover); }
.uart-step-chevron { color: var(--uart-ink-3); font-size: 10px; text-align: right; }
.uart-step-detail { display: flex; flex-direction: column; gap: 4px; padding: 4px 20px 8px 44px; }
.uart-step-detail-row { display: flex; gap: 8px; align-items: baseline; font-size: 11.5px; overflow-wrap: anywhere; }
.uart-step-detail-row code { font-family: var(--uart-mono); font-size: 11.5px; }
.uart-step-detail-row.is-bad { color: var(--uart-danger); }
.uart-step-detail-key { flex: none; width: 64px; color: var(--uart-ink-3); font-size: 11px; }

/* ── History view ───────────────────────────────────────────────────────── */
.uart-history-body { display: flex; flex-direction: column; gap: 0; min-width: 0; overflow: hidden; }
.uart-history-body > .uart-card { width: 100%; min-width: 0; }
.uart-history-head {
  display: grid; grid-template-columns: 84px 32px 42px minmax(0, 1fr);
  gap: 8px; align-items: center;
  padding: 5px 14px;
  border-bottom: 1px solid var(--uart-border);
  background: var(--uart-sidebar);
  color: var(--uart-ink-3);
  font-size: 10px; font-weight: 600; letter-spacing: 0.05em; text-transform: uppercase;
}
.uart-history-row { border-bottom: 1px solid color-mix(in srgb, var(--uart-border) 42%, transparent); }
.uart-history-row:hover { background: var(--uart-hover); }

/* ── Resizable column dividers ──────────────────────────────────────────── */
.uart-grip { cursor: col-resize; background: var(--uart-border); position: relative; touch-action: none; }
.uart-grip::before { content: ''; position: absolute; inset: 0 -3px; }
.uart-grip:hover, .uart-grip.is-dragging { background: var(--uart-brand); }
.uart-grip-hex { width: 5px; cursor: col-resize; background: transparent; position: relative; flex: none; touch-action: none; }
.uart-grip-hex::after { content: ''; position: absolute; inset: 0 2px; border-left: 1px solid var(--uart-border); }
.uart-grip-hex:hover::after, .uart-grip-hex.is-dragging::after { border-left: 2px solid var(--uart-brand); }
.uart-root.is-resizing, .uart-root.is-resizing * { cursor: col-resize !important; user-select: none !important; }
.uart-frame.has-hex.has-ascii { grid-template-columns: 84px 32px 42px var(--uart-hex-w) 5px var(--uart-ascii-w, minmax(0, 210px)); }
.uart-frame.has-hex.has-ascii > .uart-grip-hex { grid-column: 5; }
.uart-frame.has-hex.has-ascii > .uart-ascii { grid-column: 6; }
.uart-frame.has-hex.no-ascii,
.uart-frame.no-hex.has-ascii { grid-template-columns: 84px 32px 42px minmax(0, 1fr); }
.uart-hex-toggle {
  font-size: 11px; font-weight: 500; color: var(--uart-text-2);
  border: 1px solid var(--uart-border); background: var(--uart-sidebar);
  border-radius: 5px; padding: 0 7px; height: 22px; line-height: 20px; cursor: pointer;
  transition: color .12s ease, background-color .12s ease, border-color .12s ease;
}
.uart-hex-toggle:hover { color: var(--uart-text); background: var(--uart-surface-2); border-color: var(--uart-border-strong); }
.uart-hex-toggle.is-off { color: var(--uart-ink-3); text-decoration: line-through; background: transparent; }

/* ── Container-driven responsive layout ─────────────────────────────────── */
.uart-root.is-narrow .uart-body,
.uart-root.is-narrow .uart-body.is-monitor {
  grid-template-columns: minmax(0, 1fr) !important;
  grid-template-rows: auto auto minmax(0, 1fr);
}
.uart-root.is-narrow > .uart-body > .uart-grip { display: none; }
.uart-root.is-narrow > .uart-body {
  display: flex; flex-direction: column; gap: 0;
  min-height: 0; overflow-y: auto; overflow-x: hidden;
}
.uart-root.is-narrow .uart-rail {
  overflow: visible; flex: 0 0 auto; max-height: none; min-height: 0;
  padding: 8px 12px 10px; gap: 8px;
  border-bottom: 1px solid var(--uart-border);
}
.uart-root.is-narrow > .uart-body > .uart-rail { flex: 0 0 auto; }
.uart-root.is-narrow .uart-orchestrator-body > .uart-rail { padding: 12px 14px; }
.uart-root.is-narrow .uart-main { flex: 1 0 auto; min-height: 0; overflow: visible; }
.uart-root.is-narrow .uart-tape-card { flex: 1 0 auto; min-height: 220px; }
.uart-root.is-narrow.is-short .uart-tape-card { flex: 1 1 168px; min-height: 168px; }
.uart-root.is-narrow .uart-tape-wrap { min-height: 120px; }
.uart-root.is-narrow.is-short .uart-tape-wrap { min-height: 82px; }
.uart-root.is-narrow .uart-tape-row { gap: 4px; }
.uart-root.is-narrow .uart-tape-head .uart-input { width: 88px; }
.uart-root.is-narrow .uart-search-group .uart-search-input { width: 92px; }
.uart-root.is-narrow .uart-tool-btn,
.uart-root.is-narrow .uart-menu-btn { padding: 0 6px; }
.uart-root.is-narrow .uart-port-group { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); align-items: end; gap: 6px; }
.uart-root.is-narrow .uart-port-group > .uart-group-title,
.uart-root.is-narrow .uart-port-group > .uart-advanced,
.uart-root.is-narrow .uart-port-group > .uart-button.is-block,
.uart-root.is-narrow .uart-port-group > .uart-row2,
.uart-root.is-narrow .uart-port-group > .uart-port-field { grid-column: 1 / -1; }
.uart-root.is-narrow .uart-signal-group { border-top: 1px solid var(--uart-border); padding-top: 6px; }
.uart-root.is-narrow .uart-signal-group:not([open]) > .uart-signal-body { display: none; }
.uart-root.is-narrow .uart-drawer-grid { grid-template-columns: minmax(0, 1fr); }
.uart-root.is-narrow .uart-plot-regex { width: auto !important; flex: 1 1 140px; min-width: 110px; max-width: 100%; }

.uart-root.is-wide-short .uart-body.is-monitor { grid-template-columns: 204px 1px minmax(0, 1fr); }
.uart-root.is-wide-short .uart-rail { padding: 10px; gap: 10px; }
.uart-root.is-wide-short .uart-port-group { gap: 6px; }
.uart-root.is-wide-short .uart-group + .uart-group { padding-top: 10px; }
.uart-root.is-wide-short .uart-orchestrator-body > .uart-rail { padding: 10px 14px; gap: 8px; }

.uart-root.is-short .uart-send-card { padding: 8px 10px; gap: 6px; }
.uart-root.is-short .uart-textarea { min-height: 34px; padding: 5px 8px; }
.uart-root.is-short .uart-send-btn { min-height: 34px; }
.uart-root.is-short .uart-drawer { max-height: min(210px, 42vh); overflow-y: auto; }
.uart-root.is-short .uart-plot-stage { min-height: 130px; }
.uart-root.is-short .uart-cap-card { padding: 12px 14px; gap: 12px; }
.uart-root.is-short .uart-capture-output { min-height: 96px; }
.uart-root.is-short .uart-empty { padding: 10px 14px; gap: 4px; }
.uart-root.is-very-short .uart-tape-meta .uart-telemetry,
.uart-root.is-very-short .uart-tape-meta .uart-vsep { display: none; }
.uart-root.is-very-short .uart-hint { display: none; }
.uart-root.is-very-short .uart-empty { padding: 8px 12px; gap: 3px; }
.uart-root.is-very-short .uart-empty svg { width: 20px; height: 20px; }

.uart-root.is-wrap-head .uart-header { height: auto; flex-wrap: wrap; padding: 6px 10px 0; gap: 6px 10px; }
.uart-root.is-wrap-head .uart-head-actions { flex-wrap: wrap; gap: 6px; padding-bottom: 6px; }
.uart-root.is-wrap-head .uart-tabs { flex: 1 1 100%; order: 3; overflow-x: auto; }
.uart-root.is-wrap-head .uart-tab { height: 30px; padding: 0 8px; }

.uart-root.is-compact-composer .uart-composer { flex-direction: column; }
.uart-root.is-compact-composer .uart-send-btn { width: 100%; min-height: 32px; }

.uart-root.is-tight .uart-composer-foot { gap: 6px 8px; }
.uart-root.is-tight .uart-send-btn { min-width: 76px; }
.uart-root.is-tight .uart-orchestrator-body > .uart-rail > .uart-orchestrator-form { grid-template-columns: minmax(0, 1fr); }
.uart-root.is-tight .uart-orchestrator-body > .uart-rail > .uart-orchestrator-form > .uart-button { width: 100%; }
.uart-root.is-tight .uart-tape-head { padding: 6px 10px; }
.uart-root.is-tight .uart-tape-head .uart-input { width: 92px; flex: 1 1 82px; }
.uart-root.is-tight .uart-vsep { display: none; }
.uart-root.is-tight .uart-tape-cols { display: none; }
.uart-root.is-tight .uart-history-head {
  grid-template-columns: 74px 28px 34px minmax(0, 1fr);
  padding: 5px 10px;
}
.uart-root.is-tight .uart-frame,
.uart-root.is-tight .uart-frame.has-hex.has-ascii {
  grid-template-columns: 74px 28px 34px minmax(0, 1fr);
  padding-right: 10px;
}
.uart-root.is-tight .uart-frame.has-hex.has-ascii > .uart-grip-hex { display: none; }
.uart-root.is-tight .uart-frame.has-hex.has-ascii > .uart-ascii {
  grid-column: 4; font-size: 11.5px; padding-top: 1px;
  border-top: 1px dashed color-mix(in srgb, var(--uart-border) 70%, transparent);
}
.uart-root.is-tight .uart-step { grid-template-columns: 14px minmax(0, 1fr) 64px 46px 14px; padding: 5px 12px; }
.uart-root.is-tight .uart-step-title { display: none; }
.uart-root.is-tight .uart-cmd { grid-template-columns: minmax(0, 1fr) auto auto; padding: 4px 12px; }
.uart-root.is-tight .uart-cmd-title { display: none; }
.uart-root.is-tight .uart-cap-card { padding: 12px; }
.uart-root.is-tight .uart-cap-field.is-wide { grid-column: 1 / -1; }
.uart-root.is-tight .uart-plot-regex { width: auto !important; flex: 1 1 120px; min-width: 100px; max-width: 100%; }

.uart-root.is-tiny { overflow-x: hidden; overflow-y: auto; }
.uart-root.is-tiny .uart-main { min-height: 220px; }
.uart-root.is-tiny .uart-cap-grid { grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); }
.uart-root.is-tiny .uart-head-actions .uart-link { font-size: 10.5px; }
`
