/**
 * Agent tools for DSH.
 *
 * Three grouped tools instead of 28 MCP tools. Each is one `action` enum that
 * dispatches to the Hub's HTTP API — the same endpoints the panel uses, so the
 * tool layer never re-implements serial logic and both surfaces always agree.
 *
 * Why grouped: the MCP server exposes 28 separate tools (~4.1k tokens of schema
 * in every request, with near-identical names that invite wrong picks). Grouping
 * by domain keeps the model's tool list small and unambiguous. External users on
 * other clients still get the full 28 through the MCP server — unchanged.
 */

const TIMEOUT_MS = 60000

/** Call the Hub; returns the parsed JSON body or throws with the Hub's message. */
async function callHub(hubUrl, path, init = {}) {
  if (!hubUrl) throw new Error('UART Hub is not running')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? TIMEOUT_MS)
  const method = init.method ?? 'GET'
  const headers = {}
  if (init.body !== undefined || method === 'POST') headers['content-type'] = 'application/json'
  const hubToken = process.env.UART_HUB_TOKEN?.trim()
  if (hubToken) headers.authorization = `Bearer ${hubToken}`
  try {
    const response = await fetch(new URL(path, hubUrl.endsWith('/') ? hubUrl : `${hubUrl}/`), {
      method,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: controller.signal,
    })
    const text = await response.text()
    let payload
    try {
      payload = text.length === 0 ? {} : JSON.parse(text)
    } catch {
      payload = { ok: response.ok, text }
    }
    if (!response.ok || payload?.ok === false) {
      throw new Error(payload?.error ?? `Hub responded ${response.status}`)
    }
    return payload
  } finally {
    clearTimeout(timer)
  }
}

function text(value) {
  return { text: value }
}

/** Capability tables — kept identical to the daemon's list_* actions. */
const ENCODINGS = [
  { name: 'utf8', description: 'UTF-8 (default, universal Unicode)' },
  { name: 'ascii', description: '7-bit ASCII' },
  { name: 'latin1', description: 'ISO-8859-1 / Latin-1 (Western European)' },
  { name: 'gbk', description: 'GBK (Simplified Chinese, Windows)' },
  { name: 'gb2312', description: 'GB2312 (Simplified Chinese, basic)' },
  { name: 'gb18030', description: 'GB18030 (Simplified Chinese, full)' },
  { name: 'big5', description: 'Big5 (Traditional Chinese)' },
  { name: 'shift_jis', description: 'Shift_JIS (Japanese)' },
  { name: 'euc-kr', description: 'EUC-KR (Korean)' },
  { name: 'hex', description: "Hexadecimal string (e.g. '48656C6C6F')" },
  { name: 'base64', description: 'Base64 encoded' },
  { name: 'binary', description: 'Binary / raw hex (same as hex)' },
]

const PROTOCOLS = [
  { name: 'raw', description: 'No parsing — raw byte stream, data delivered as-is' },
  { name: 'line', description: 'Line-based — splits on \\r\\n (newline-delimited)' },
  { name: 'delimiter', description: 'Custom delimiter — splits on configurable hex byte sequence' },
  { name: 'modbus-rtu', description: 'Modbus RTU — detects frame boundaries by inter-frame silence gap' },
  { name: 'hex-frame', description: 'Hex frame — extracts data between configurable start/end hex markers' },
  { name: 'slip', description: 'SLIP (RFC 1055) — de-frames SLIP-encoded packets (END=0xC0, ESC=0xDB)' },
]

function formatCapture(data) {
  const frames = Array.isArray(data?.frames) ? data.frames : []
  const head = `captured ${data?.frameCount ?? frames.length} frame(s), ${data?.totalBytes ?? 0}B `
    + `in ${data?.elapsedMs ?? 0}ms (reason=${data?.reason ?? '?'})`
  const lines = frames.map((frame) => `  +${String(frame.tMs ?? 0).padStart(5)}ms  `
    + `${String(frame.direction ?? '').toUpperCase().padEnd(2)}  `
    + `${String(frame.raw ?? '').padEnd(24)}  ${frame.data ?? ''}`)
  return [head, ...lines].join('\n')
}

function formatTimeline(data) {
  const summary = data?.summary ?? {}
  const lines = [`timeline ok: ${summary.stepCount ?? 0} steps, ${summary.frameCount ?? 0} frames, `
    + `${data?.elapsedMs ?? 0}ms, jitter max ${summary.jitterMaxMs ?? 0}ms / avg ${summary.jitterAvgMs ?? 0}ms`]
  for (const step of Array.isArray(data?.steps) ? data.steps : []) {
    let line = `  [${step.i}] ${step.action} planned ${step.plannedMs}ms → actual ${step.actualMs}ms (+${step.jitterMs})`
    if (step.mark) line += ` mark=${step.mark}`
    if (step.error) line += ` ERROR ${step.error}`
    lines.push(line)
  }
  for (const frame of Array.isArray(data?.frames) ? data.frames : []) {
    lines.push(`  +${String(frame.tMs ?? 0).padStart(5)}ms (step ${frame.afterStep}) `
      + `${String(frame.direction ?? '').toUpperCase().padEnd(2)}  ${String(frame.raw ?? '').padEnd(24)}  ${frame.data ?? ''}`)
  }
  return lines.join('\n')
}

/** Minimal path extractor mirroring the daemon's `extract` action. */
function extractPath(frames, path) {
  const rx = frames.filter((frame) => frame.direction === 'rx')
  const tx = frames.filter((frame) => frame.direction === 'tx')
  const field = (frame, key) => {
    if (!frame) throw new Error('no frames')
    if (key === 'raw' || key === 'data' || key === 'length' || key === 'timestamp' || key === 'direction') {
      return frame[key]
    }
    throw new Error(`unknown field: ${key}`)
  }
  const messagesMatch = path.match(/^messages\[(-?\d+)\]\.(\w+)$/)
  if (messagesMatch) {
    const index = Number(messagesMatch[1])
    const resolved = index < 0 ? frames.length + index : index
    return field(frames[resolved], messagesMatch[2])
  }
  const lastMatch = path.match(/^last\.(\w+)$/)
  if (lastMatch) return field(frames[frames.length - 1], lastMatch[1])
  const firstMatch = path.match(/^first\.(\w+)$/)
  if (firstMatch) return field(frames[0], firstMatch[1])
  switch (path) {
    case 'rx.count': return rx.length
    case 'tx.count': return tx.length
    case 'count': return frames.length
    case 'rxHex': return rx.map((frame) => frame.raw).join('')
    case 'rxText': return rx.map((frame) => frame.data).join('')
    case 'hex': return frames.map((frame) => frame.raw).join('')
    case 'totalBytes': return frames.reduce((sum, frame) => sum + (frame.length ?? 0), 0)
    default: throw new Error(`unknown path: ${path}`)
  }
}

const serialParameters = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['list_ports', 'open', 'close', 'write', 'read', 'capture', 'timeline', 'wait', 'wait_frame', 'extract', 'start_monitor', 'stop_monitor', 'status', 'reconfigure', 'configure', 'list_encodings', 'list_protocols', 'set_signals'],
      description:
        'list_ports: serial ports on this machine. open: connect (path + baudRate). close: disconnect. '
        + 'write: send data (accepts \\n, \\r\\n or HEX with encoding "hex"). read: recent frames. '
        + 'status: current connection. set_signals: pulse break / set DTR or RTS. configure: change '
        + 'encoding or framing on the live connection.',
    },
    path: { type: 'string', description: 'Serial port, e.g. COM6 or /dev/ttyUSB0 (action=open).' },
    baudRate: { type: 'integer', description: 'Baud rate (action=open), default 115200.' },
    dataBits: { type: 'integer', enum: [5, 6, 7, 8], description: 'Data bits (action=open), default 8.' },
    stopBits: { type: 'integer', enum: [1, 2], description: 'Stop bits (action=open), default 1.' },
    parity: { type: 'string', enum: ['none', 'odd', 'even'], description: 'Parity (action=open), default none.' },
    data: { type: 'string', description: 'Payload to send (action=write).' },
    encoding: { type: 'string', description: 'utf8 | gbk | gb18030 | big5 | shift_jis | euc-kr | latin1 | hex | base64.' },
    protocol: { type: 'string', enum: ['line', 'raw', 'delimiter', 'modbus-rtu', 'hex-frame', 'slip'], description: 'Framing rule (action=open/configure).' },
    delimiter: { type: 'string', description: 'Hex delimiter bytes (protocol=delimiter).' },
    frameStart: { type: 'string', description: 'Hex start marker (protocol=hex-frame).' },
    frameEnd: { type: 'string', description: 'Hex end marker (protocol=hex-frame).' },
    count: { type: 'integer', description: 'How many recent frames to return (action=read), default 50.' },
    direction: { type: 'string', enum: ['all', 'rx', 'tx'], description: 'Frame filter (action=read/extract).' },
    dtr: { type: 'boolean', description: 'DTR level (action=set_signals/open).' },
    rts: { type: 'boolean', description: 'RTS level (action=set_signals/open).' },
    break: { type: 'boolean', description: 'Pulse BREAK (action=set_signals).' },
    timeoutMs: { type: 'integer', description: 'capture/timeline/wait: hard upper bound in ms (capture default 3000).' },
    timeout: { type: 'integer', description: 'Alias for timeoutMs on wait/wait_frame.' },
    silenceMs: { type: 'integer', description: 'capture/wait: stop after this much RX silence.' },
    silenceTimeout: { type: 'integer', description: 'Alias for silenceMs on action=wait.' },
    matchHex: { type: 'string', description: 'wait/wait_frame: keep frames whose raw hex contains this.' },
    matchText: { type: 'string', description: 'wait/wait_frame: keep frames whose text contains this.' },
    send: { type: 'object', description: 'capture: trigger written at t0, e.g. {"data":"READ?\\r\\n"} or {"hex":"AA55"}.' },
    filter: { type: 'object', description: 'capture: {direction, matchHex, matchText, minLength, maxLength}.' },
    stop: { type: 'object', description: 'capture: {bytes, frames, untilHex, untilText} — first match wins.' },
    startHex: { type: 'string', description: 'capture: drop frames before this HEX marker.' },
    includeTx: { type: 'boolean', description: 'capture/timeline: include TX frames in the result.' },
    steps: { type: 'array', items: { type: 'object' }, description: 'timeline: [{atMs, send|signals|mark|wait}] run on one clock.' },
    tailMs: { type: 'integer', description: 'timeline: keep collecting this long after the last step.' },
    pathSpec: { type: 'string', description: 'extract: last.raw | messages[-1].data | rxHex | rxText | totalBytes | count.' },
    path_spec: { type: 'string', description: 'Alias for pathSpec on action=extract.' },
    logPath: { type: 'string', description: 'start_monitor: log file path (generated when omitted).' },
  },
  required: ['action'],
  additionalProperties: false,
}

const orchestratorParameters = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['list', 'connect', 'disconnect', 'run', 'sequence', 'smoke', 'status'],
      description:
        'list: available Orchestrator profiles and their commands. connect: open a profile (profile + optional path/baudRate). '
        + 'disconnect: end the Orchestrator session. run: execute one command by name. '
        + 'sequence: run a free-form action list with budget and poll/repeat. '
        + 'smoke: run the profile smoke sequence. status: Orchestrator session state.',
    },
    profile: { type: 'string', description: 'Profile name, e.g. frame-demo (action=connect).' },
    path: { type: 'string', description: 'Serial port override (action=connect).' },
    baudRate: { type: 'integer', description: 'Baud rate override (action=connect).' },
    name: { type: 'string', description: 'Command name (action=run).' },
    closePort: { type: 'boolean', description: 'Also close the serial port on action=disconnect.' },
    includeLowPower: { type: 'boolean', description: 'Include low-power steps in smoke (action=smoke).' },
    steps: { type: 'array', items: { type: 'object' }, description: 'Action list (action=sequence).' },
    actions: { type: 'array', items: { type: 'object' }, description: 'Alias for steps (action=sequence).' },
    options: { type: 'object', description: 'totalBudgetMs / abortOnError / captureFrames (action=sequence).' },
  },
  required: ['action'],
  additionalProperties: false,
}

const viewParameters = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['panel', 'frames', 'history', 'ports', 'visualize', 'visualize_smoke'],
      description:
        'panel: Hub/panel status (URL, active connection). frames: buffered frames of the live session. '
        + 'history: archived frames across reconnects, with text/hex search. ports: ports with USB ids. '
        + 'visualize: write an HTML timeline. visualize_smoke: write an HTML smoke report from a prior result.',
    },
    limit: { type: 'integer', description: 'Max rows to return (action=frames/history), default 50.' },
    offset: { type: 'integer', description: 'Skip rows, newest first (action=history).' },
    text: { type: 'string', description: 'Substring filter on decoded text (action=history).' },
    hex: { type: 'string', description: 'Substring filter on raw HEX (action=history).' },
    outputPath: { type: 'string', description: 'visualize: output .html path.' },
    title: { type: 'string', description: 'visualize: report title.' },
    result: { type: 'object', description: 'visualize_smoke: a smoke result to render.' },
    direction: { type: 'string', enum: ['all', 'rx', 'tx'] },
  },
  required: ['action'],
  additionalProperties: false,
}

/** Compact one frame for the model: no seq noise, payload kept verbatim. */
function frameLine(frame) {
  const time = String(frame?.timestamp ?? '').slice(11, 23)
  const dir = String(frame?.direction ?? '').toUpperCase()
  const body = frame?.direction === 'tx' ? frame?.raw ?? frame?.data ?? '' : frame?.data ?? frame?.raw ?? ''
  return `${time} ${dir}  ${body}`
}

/**
 * Build the three tool definitions.
 *
 * @param {(() => string | null) | string} hubUrl  Hub address, or an accessor
 *   returning the current one (preferred: the address can change when the Hub
 *   restarts on another port).
 */
export function createAgentTools(hubUrl) {
  // Accept a plain string too: passing one instead of an accessor is an easy
  // mistake, and it must not turn every tool call into "hubUrl is not a function".
  const currentUrl = typeof hubUrl === 'function' ? hubUrl : () => hubUrl
  const serial = {
    name: 'uart_serial',
    description:
      'Serial port over the DSH UART panel: list ports, open/close, send and read data, modem signals, '
      + 'and live encoding/framing changes. Uses the same session the panel shows.',
    parameters: serialParameters,
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
    },
    async execute(args = {}) {
      const url = currentUrl()
      switch (args.action) {
        case 'list_ports': {
          const data = await callHub(url, 'api/ports')
          const ports = Array.isArray(data.ports) ? data.ports : []
          if (ports.length === 0) return text('No serial ports found.')
          return text(ports.map((p) => [p.path, p.manufacturer, p.vendorId && p.productId ? `${p.vendorId}:${p.productId}` : ''].filter(Boolean).join('  ')).join('\n'))
        }
        case 'open': {
          if (!args.path) throw new Error('path is required for action=open')
          const body = { path: args.path, baudRate: args.baudRate ?? 115200 }
          if (typeof args.dataBits === 'number') body.dataBits = args.dataBits
          if (typeof args.stopBits === 'number') body.stopBits = args.stopBits
          if (args.parity) body.parity = args.parity
          if (args.encoding) body.encoding = args.encoding
          if (args.protocol) body.protocol = args.protocol
          if (args.delimiter) body.delimiter = args.delimiter
          if (args.frameStart) body.frameStart = args.frameStart
          if (args.frameEnd) body.frameEnd = args.frameEnd
          if (typeof args.dtr === 'boolean') body.dtr = args.dtr
          if (typeof args.rts === 'boolean') body.rts = args.rts
          const data = await callHub(url, 'api/connect', { method: 'POST', body })
          // The Hub hands over an already-open port instead of closing and
          // reopening it, so say so rather than implying a fresh open.
          return text(
            data.reused === true
              ? `attached to the open session on ${args.path} @ ${body.baudRate} (connection ${data.connectionId ?? '?'})`
              : `opened ${args.path} @ ${body.baudRate} (connection ${data.connectionId ?? '?'})`,
          )
        }
        case 'close': {
          await callHub(url, 'api/disconnect', { method: 'POST' })
          return text('connection closed')
        }
        case 'write': {
          if (typeof args.data !== 'string' || args.data.length === 0) throw new Error('data is required for action=write')
          const body = { data: args.data }
          if (args.encoding) body.encoding = args.encoding
          const data = await callHub(url, 'api/write', { method: 'POST', body })
          return text(`wrote ${data.bytesWritten ?? 0} bytes  HEX: ${data.raw ?? ''}`)
        }
        case 'read': {
          const limit = Math.max(1, Math.min(500, args.count ?? 50))
          const query = new URLSearchParams({ limit: String(limit) })
          if (args.direction) query.set('direction', args.direction)
          const data = await callHub(url, `api/frames?${query}`)
          const frames = Array.isArray(data.frames) ? data.frames : []
          if (frames.length === 0) return text('No frames buffered.')
          return text(frames.map(frameLine).join('\n'))
        }
        case 'status': {
          const data = await callHub(url, 'api/status')
          const active = data.active
          return text([
            `hub: ${url}`,
            `connected: ${active ? 'yes' : 'no'}`,
            active ? `port: ${active.config?.path} @ ${active.config?.baudRate}` : null,
            active ? `encoding: ${active.config?.encoding}  protocol: ${active.config?.protocol}` : null,
            `frames buffered: ${data.frameCount ?? 0}`,
          ].filter(Boolean).join('\n'))
        }
        case 'set_signals': {
          const body = {}
          if (typeof args.dtr === 'boolean') body.dtr = args.dtr
          if (typeof args.rts === 'boolean') body.rts = args.rts
          if (typeof args.break === 'boolean') body.break = args.break
          await callHub(url, 'api/signals', { method: 'POST', body })
          return text(`signals set: ${JSON.stringify(body)}`)
        }
        case 'capture': {
          const body = {}
          if (args.send) body.send = args.send
          if (args.filter) body.filter = args.filter
          if (args.stop) body.stop = args.stop
          if (args.startHex) body.startHex = args.startHex
          if (typeof args.includeTx === 'boolean') body.includeTx = args.includeTx
          if (typeof args.silenceMs === 'number') body.silenceMs = args.silenceMs
          body.timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : 3000
          const data = await callHub(url, 'api/capture', { method: 'POST', body, timeoutMs: body.timeoutMs + 5000 })
          return text(formatCapture(data))
        }
        case 'timeline': {
          if (!Array.isArray(args.steps) || args.steps.length === 0) throw new Error('timeline needs steps[]')
          const body = { steps: args.steps }
          if (typeof args.timeoutMs === 'number') body.timeoutMs = args.timeoutMs
          if (typeof args.tailMs === 'number') body.tailMs = args.tailMs
          if (typeof args.includeTx === 'boolean') body.includeTx = args.includeTx
          const budget = typeof args.timeoutMs === 'number' ? args.timeoutMs : 10000
          const data = await callHub(url, 'api/timeline', { method: 'POST', body, timeoutMs: budget + 5000 })
          return text(formatTimeline(data))
        }
        case 'wait': {
          const timeoutMs = typeof args.timeoutMs === 'number'
            ? args.timeoutMs
            : (typeof args.timeout === 'number' ? args.timeout : 10000)
          const silenceMs = typeof args.silenceMs === 'number'
            ? args.silenceMs
            : (typeof args.silenceTimeout === 'number' ? args.silenceTimeout : undefined)
          const body = { timeoutMs }
          if (typeof silenceMs === 'number') body.silenceMs = silenceMs
          const filter = { ...(args.filter ?? {}) }
          if (args.matchHex) filter.matchHex = args.matchHex
          if (args.matchText) filter.matchText = args.matchText
          if (args.direction) filter.direction = args.direction
          if (Object.keys(filter).length > 0) body.filter = filter
          const data = await callHub(url, 'api/capture', { method: 'POST', body, timeoutMs: body.timeoutMs + 5000 })
          return text(formatCapture(data))
        }
        case 'wait_frame': {
          const timeoutMs = typeof args.timeoutMs === 'number'
            ? args.timeoutMs
            : (typeof args.timeout === 'number' ? args.timeout : 5000)
          const body = { timeoutMs, stop: { frames: 1 } }
          const filter = { ...(args.filter ?? {}) }
          if (args.matchHex) filter.matchHex = args.matchHex
          if (args.matchText) filter.matchText = args.matchText
          if (args.direction) filter.direction = args.direction
          if (Object.keys(filter).length > 0) body.filter = filter
          const data = await callHub(url, 'api/capture', { method: 'POST', body, timeoutMs: body.timeoutMs + 5000 })
          return text(formatCapture(data))
        }
        case 'extract': {
          const spec = args.pathSpec ?? args.path_spec
          if (!spec) throw new Error('extract needs pathSpec')
          const query = new URLSearchParams({ limit: '500' })
          if (args.direction && args.direction !== 'all') query.set('direction', args.direction)
          const data = await callHub(url, `api/frames?${query}`)
          const frames = Array.isArray(data.frames) ? data.frames : []
          return text(`${spec} = ${JSON.stringify(extractPath(frames, spec))}`)
        }
        case 'start_monitor': {
          const body = {}
          if (args.logPath) body.logPath = args.logPath
          const data = await callHub(url, 'api/monitor/start', { method: 'POST', body })
          return text(`Monitor log: ${data.logPath}\nStop with action=stop_monitor.`)
        }
        case 'stop_monitor': {
          const data = await callHub(url, 'api/monitor/stop', { method: 'POST', body: {} })
          const info = data.result ?? {}
          return text(`Monitor stopped: ${info.logPath ?? ''} (${info.messageCount ?? 0} messages, ${info.durationMs ?? 0}ms)`)
        }
        case 'list_encodings':
          return text(ENCODINGS.map((item) => `  ${item.name.padEnd(12)} — ${item.description}`).join('\n'))
        case 'list_protocols':
          return text(PROTOCOLS.map((item) => `  ${item.name.padEnd(14)} — ${item.description}`).join('\n'))
        case 'reconfigure':
        case 'configure': {
          const body = {}
          if (args.encoding) body.encoding = args.encoding
          if (args.protocol) body.protocol = args.protocol
          if (args.baudRate) body.baudRate = args.baudRate
          if (args.delimiter) body.delimiter = args.delimiter
          if (args.frameStart) body.frameStart = args.frameStart
          if (args.frameEnd) body.frameEnd = args.frameEnd
          await callHub(url, 'api/config', { method: 'POST', body })
          return text(`reconfigured: ${JSON.stringify(body)}`)
        }
        default:
          throw new Error(`Unknown action: ${args.action}`)
      }
    },
  }

  const orchestrator = {
    name: 'uart_orchestrator',
    description:
      'Run the project Orchestrator test profiles over the UART panel session: list profiles, connect one, '
      + 'execute single commands, or run the whole smoke sequence. Profiles carry their own framing and pass/fail rules.',
    parameters: orchestratorParameters,
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
    },
    async execute(args = {}) {
      const url = currentUrl()
      switch (args.action) {
        case 'list': {
          const data = await callHub(url, 'api/orchestrator')
          if (data.available === false) throw new Error('This Hub was started without a Orchestrator manager')
          const profiles = Array.isArray(data.profiles) ? data.profiles : []
          if (profiles.length === 0) return text('No Orchestrator profiles installed.')
          return text(profiles.map((p) => {
            const cmds = Array.isArray(p.commands) ? p.commands.map((c) => c.name).join(', ') : ''
            return `${p.name}: ${p.description ?? ''}\n  commands: ${cmds}`
          }).join('\n\n'))
        }
        case 'connect': {
          if (!args.profile) throw new Error('profile is required for action=connect')
          const body = { profile: args.profile }
          if (args.path) body.path = args.path
          if (args.baudRate) body.baudRate = args.baudRate
          const data = await callHub(url, 'api/orchestrator/connect', { method: 'POST', body })
          return text(`Orchestrator ${args.profile} connected${data.opened ? ' (port opened)' : ' (attached to the current port)'}`)
        }
        case 'disconnect': {
          const body = typeof args.closePort === 'boolean' ? { closePort: args.closePort } : {}
          await callHub(url, 'api/orchestrator/disconnect', { method: 'POST', body })
          return text('Orchestrator session closed')
        }
        case 'run': {
          if (!args.name) throw new Error('name is required for action=run')
          const data = await callHub(url, 'api/orchestrator/run', { method: 'POST', body: { name: args.name } })
          const result = data.result ?? data
          const lines = [`[${result.verdict}] ${result.command ?? args.name} — ${result.title ?? ''} (${result.elapsedMs ?? 0}ms)`]
          if (Array.isArray(result.failedChecks) && result.failedChecks.length > 0) lines.push(`failed: ${result.failedChecks.join('; ')}`)
          if (Array.isArray(result.frames) && result.frames.length > 0) lines.push(`rx: ${result.frames.map((f) => f.bytes?.map((b) => b.toString(16).padStart(2, '0')).join(' ')).join(' | ')}`)
          return text(lines.join('\n'))
        }
        case 'sequence': {
          const actionList = Array.isArray(args.steps) ? args.steps : args.actions
          if (!Array.isArray(actionList) || actionList.length === 0) throw new Error('steps[] or actions[] is required for action=sequence')
          const budget = Number(args.options?.totalBudgetMs ?? 25000)
          const data = await callHub(url, 'api/orchestrator/sequence', {
            method: 'POST',
            body: { actions: actionList, options: args.options ?? {} },
            timeoutMs: budget + 5000,
          })
          const result = data.result ?? data
          const steps = Array.isArray(result.steps) ? result.steps : []
          const head = `ok=${result.ok} stopped=${result.stopped ?? 'null'} elapsed=${result.elapsedMs ?? 0}ms`
          const lines = steps.map((step) => `[${step.i}] ${step.action} @${step.atMs}ms ${step.verdict ?? ''}${step.note ? ` — ${step.note}` : ''}`)
          return text([head, ...lines].join('\n'))
        }
        case 'smoke': {
          const data = await callHub(url, 'api/orchestrator/smoke', { method: 'POST', body: { includeLowPower: args.includeLowPower === true }, timeoutMs: 300000 })
          const res = data.result ?? data
          const steps = Array.isArray(res.steps) ? res.steps : []
          const passed = res.passed ?? res.pass ?? 0
          const failed = res.failed ?? res.fail ?? 0
          const report = res.report ?? 0
          const elapsedMs = Math.round(res.elapsedMs ?? 0)
          const head = `PASS ${passed} · FAIL ${failed} · REPORT ${report} (${elapsedMs}ms)`
          const body = steps.map((s) => `[${s.verdict}] ${s.command} — ${s.title ?? ''} (${Math.round(s.elapsedMs ?? 0)}ms)`).join('\n')
          const failedSteps = steps.filter((s) => s.verdict === 'FAIL' || s.verdict === 'TIMEOUT')
          const detail = failedSteps.length === 0
            ? ''
            : '\n\n' + failedSteps.map((s) => `${s.command}: ${(s.failedChecks ?? []).join('; ') || s.verdict}`).join('\n')
          return text(`${head}\n${body}${detail}`)
        }
        case 'status': {
          const data = await callHub(url, 'api/orchestrator/status')
          const status = data.status ?? {}
          return text([
            `profile: ${status.profile ?? '(none)'}`,
            `connected: ${status.connected === true ? 'yes' : 'no'}`,
            `busy: ${status.busy === true ? 'yes' : 'no'}`,
          ].join('\n'))
        }
        default:
          throw new Error(`Unknown action: ${args.action}`)
      }
    },
  }

  const view = {
    name: 'uart_view',
    description:
      'Read-side view of the DSH UART panel: panel/Hub status, buffered frames of the live session, '
      + 'and the archived frame history with text or HEX search.',
    parameters: viewParameters,
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
    },
    async execute(args = {}) {
      const url = currentUrl()
      switch (args.action) {
        case 'panel': {
          const data = await callHub(url, 'api/status')
          const active = data.active
          return text([
            `hub: ${url}`,
            `panel route: /uart/`,
            `active connection: ${active ? `${active.config?.path} @ ${active.config?.baudRate}` : '(none)'}`,
            `frames buffered: ${data.frameCount ?? 0}`,
            `connections: ${Array.isArray(data.connections) ? data.connections.length : 0}`,
          ].join('\n'))
        }
        case 'frames': {
          const limit = Math.max(1, Math.min(500, args.limit ?? 50))
          const query = new URLSearchParams({ limit: String(limit) })
          if (args.direction) query.set('direction', args.direction)
          const data = await callHub(url, `api/frames?${query}`)
          const frames = Array.isArray(data.frames) ? data.frames : []
          return text(frames.length === 0 ? 'No frames buffered.' : frames.map(frameLine).join('\n'))
        }
        case 'history': {
          const query = new URLSearchParams({ limit: String(Math.max(1, Math.min(500, args.limit ?? 50))) })
          if (args.offset) query.set('offset', String(args.offset))
          if (args.text) query.set('text', args.text)
          if (args.hex) query.set('hex', args.hex)
          if (args.direction) query.set('direction', args.direction)
          const data = await callHub(url, `api/history?${query}`)
          const frames = Array.isArray(data.frames) ? data.frames : []
          const head = `${data.total ?? frames.length} matching rows (newest first)`
          return text(frames.length === 0 ? `${head}\n(nothing matched)` : `${head}\n${frames.map(frameLine).join('\n')}`)
        }
        case 'visualize': {
          const body = { kind: 'timeline', title: args.title ?? 'Serial timeline' }
          if (typeof args.limit === 'number') body.limit = args.limit
          if (args.outputPath) body.outputPath = args.outputPath
          const data = await callHub(url, 'api/visualize', { method: 'POST', body })
          return text(`Timeline written:\n  ${data.htmlPath}\nOpen in a browser.`)
        }
        case 'visualize_smoke': {
          if (!args.result) throw new Error('visualize_smoke needs result (run smoke first)')
          const body = { kind: 'smoke', title: args.title ?? 'Orchestrator smoke report', result: args.result }
          if (args.outputPath) body.outputPath = args.outputPath
          const data = await callHub(url, 'api/visualize', { method: 'POST', body })
          return text(`Smoke report written:\n  ${data.htmlPath}\nOpen in a browser.`)
        }
        case 'ports': {
          const data = await callHub(url, 'api/ports')
          const ports = Array.isArray(data.ports) ? data.ports : []
          if (ports.length === 0) return text('No serial ports found.')
          return text(ports.map((p) => JSON.stringify(p)).join('\n'))
        }
        default:
          throw new Error(`Unknown action: ${args.action}`)
      }
    },
  }

  return [serial, orchestrator, view]
}
