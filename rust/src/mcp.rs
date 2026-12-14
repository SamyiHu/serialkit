//! MCP stdio server (JSON-RPC 2.0, newline-delimited).
//!
//! Three grouped tools, matching the Node build and the DSH-native tools:
//!   uart_serial  serial port control
//!   uart_orchestrator     Orchestrator (orchestrator) profiles and smoke runs
//!   uart_view    frames / history / visualisations
//!
//! Keeping the transport hand rolled avoids a heavy async runtime for what is
//! a line-oriented loop.

use std::collections::HashSet;
use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use crate::hub::HubState;
use crate::orchestrator::OrchestratorEvent;
use crate::model::SerialConfig;

pub fn serve(state: Arc<HubState>, hub_url: Option<String>) -> std::io::Result<()> {
    // MCP stdio shares the exact same `HubState` (SerialManager, OrchestratorManager,
    // MonitorRegistry, active connection, cross-reconnect history, and live SSE
    // broadcast) with the embedded local Web Console Hub so any MCP Harness and a
    // browser tab stay 100% in sync on one serial session.
    let orch_owned_ports: Mutex<HashSet<String>> = Mutex::new(HashSet::new());
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();

    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(_) => break,
        };
        if line.trim().is_empty() {
            continue;
        }
        let request: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(err) => {
                let _ = writeln!(stdout, "{}", json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":err.to_string()}}));
                let _ = stdout.flush();
                continue;
            }
        };

        // JSON-RPC 2.0: messages without an `id` field are notifications and must
        // never receive a response (e.g. notifications/initialized, notifications/cancelled).
        let Some(id) = request.get("id").cloned() else {
            continue;
        };
        let method = request.get("method").and_then(|v| v.as_str()).unwrap_or("");
        let params = request.get("params").cloned().unwrap_or(json!({}));

        let response = match method {
            "initialize" => Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "uartd", "version": env!("CARGO_PKG_VERSION") }
                }
            })),
            "ping" => Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {}
            })),
            "tools/list" => Some(json!({ "jsonrpc": "2.0", "id": id, "result": { "tools": tool_schemas() } })),
            "tools/call" => {
                let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let args = params.get("arguments").cloned().unwrap_or(json!({}));
                match call_tool(&state, hub_url.as_deref(), &orch_owned_ports, name, &args) {
                    Ok(text) => Some(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "content": [ { "type": "text", "text": text } ], "isError": false }
                    })),
                    Err(err) => Some(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "content": [ { "type": "text", "text": err } ], "isError": true }
                    })),
                }
            }
            _ => Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": format!("Method not found: {method}") }
            })),
        };

        if let Some(payload) = response {
            let _ = writeln!(stdout, "{}", payload);
            let _ = stdout.flush();
        }
    }
    // Graceful cleanup when the MCP client closes stdin.
    state.monitors.stop_all();
    state.manager.close_all();
    Ok(())
}

/// Input schema shared shape: `action` enum plus the merged parameters of the
/// member operations. All fields are optional so a single schema can serve all
/// actions; the chosen action is validated in call_tool.
fn serial_parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "action": {
                "type": "string",
                "enum": ["list_ports","open","close","write","read","capture","timeline","extract","wait","wait_frame","start_monitor","stop_monitor","status","reconfigure","list_encodings","list_protocols","set_signals","configure"],
                "description": "Operation to run."
            },
            "connectionId": { "type": "string", "description": "Optional connection id (defaults to active open connection)." },
            "path": { "type": "string", "description": "Serial port, e.g. COM6 or /dev/ttyUSB0." },
            "baudRate": { "type": "integer", "description": "Baud rate (default 115200)." },
            "dataBits": { "type": "integer", "enum": [5, 6, 7, 8] },
            "stopBits": { "type": "integer", "enum": [1, 2] },
            "parity": { "type": "string", "enum": ["none", "odd", "even"] },
            "data": { "type": "string", "description": "Payload to send." },
            "encoding": { "type": "string", "description": "utf8 | gbk | gb18030 | big5 | shift_jis | euc-kr | latin1 | hex | base64." },
            "protocol": { "type": "string", "enum": ["line","raw","delimiter","modbus-rtu","hex-frame","slip"] },
            "delimiter": { "type": "string", "description": "Hex delimiter bytes for protocol=delimiter." },
            "frameStart": { "type": "string", "description": "Hex start marker for protocol=hex-frame." },
            "frameEnd": { "type": "string", "description": "Hex end marker for protocol=hex-frame." },
            "bufferSize": { "type": "integer", "description": "Ring buffer frame capacity." },
            "count": { "type": "integer", "description": "How many recent frames to return." },
            "direction": { "type": "string", "enum": ["all","rx","tx"] },
            "dtr": { "type": "boolean" },
            "rts": { "type": "boolean" },
            "break": { "type": "boolean" },
            "timeoutMs": { "type": "integer", "description": "capture/wait: hard upper bound (ms)." },
            "silenceMs": { "type": "integer", "description": "capture/wait: stop after this much RX silence." },
            "silenceTimeout": { "type": "integer", "description": "Alias for silenceMs on action=wait." },
            "send": { "type": "object", "description": "capture: optional trigger written at t0, e.g. {data, encoding}." },
            "filter": { "type": "object", "description": "capture: direction/matchHex/matchText/minLength/maxLength." },
            "stop": { "type": "object", "description": "capture: bytes/frames/untilHex/untilText conditions (first match wins)." },
            "startHex": { "type": "string", "description": "capture: drop frames before this HEX marker." },
            "includeTx": { "type": "boolean", "description": "capture: include TX frames (default false)." },
            "steps": { "type": "array", "items": { "type": "object" }, "description": "timeline: [{atMs, send|signals|mark|wait}] executed on one clock." },
            "tailMs": { "type": "integer", "description": "timeline: keep collecting this long after the last step." },
            "path_spec": { "type": "string", "description": "extract: field path, e.g. last.raw / rxHex / messages[-1].data." },
            "pathSpec": { "type": "string", "description": "Alias for path_spec on action=extract." },
            "logPath": { "type": "string", "description": "start_monitor: output log path (confined to logs/temp dir)." },
            "matchHex": { "type": "string", "description": "wait/wait_frame: keep frames whose raw hex contains this." },
            "matchText": { "type": "string", "description": "wait/wait_frame: keep frames whose text contains this." },
            "timeout": { "type": "integer", "description": "wait/wait_frame: timeout in ms (default 5000)." }
        },
        "required": ["action"],
        "additionalProperties": false
    })
}

fn orchestrator_parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "action": {
                "type": "string",
                "enum": ["list","connect","disconnect","run","sequence","smoke","status"],
                "description": "Operation to run."
            },
            "connectionId": { "type": "string" },
            "profile": { "type": "string", "description": "Profile name." },
            "path": { "type": "string" },
            "baudRate": { "type": "integer" },
            "closePort": { "type": "boolean", "description": "disconnect: also close the underlying serial port." },
            "name": { "type": "string", "description": "Command name for action=run." },
            "actions": { "type": "array", "items": { "type": "object" }, "description": "Action list for action=sequence." },
            "steps": { "type": "array", "items": { "type": "object" }, "description": "Alias for actions on action=sequence." },
            "options": { "type": "object", "description": "totalBudgetMs / abortOnError / captureFrames." },
            "includeLowPower": { "type": "boolean" }
        },
        "required": ["action"],
        "additionalProperties": false
    })
}

fn view_parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "action": {
                "type": "string",
                "enum": ["panel","frames","history","ports","visualize","visualize_smoke"],
                "description": "Operation to run."
            },
            "connectionId": { "type": "string" },
            "count": { "type": "integer" },
            "limit": { "type": "integer" },
            "offset": { "type": "integer" },
            "text": { "type": "string" },
            "hex": { "type": "string" },
            "direction": { "type": "string", "enum": ["all","rx","tx"] },
            "outputPath": { "type": "string", "description": "visualize: output .html path (confined to reports/temp dir)." },
            "title": { "type": "string", "description": "visualize: report title." },
            "result": { "type": "object", "description": "visualize_smoke: smoke result object returned by uart_orchestrator(smoke)." }
        },
        "required": ["action"],
        "additionalProperties": false
    })
}

fn tool_schemas() -> Vec<Value> {
    vec![
        json!({
            "name": "uart_serial",
            "title": "Serial port",
            "description": "Serial port control: list ports, open/close, send and read data, condition-driven capture, modem signals, live encoding/framing changes. Select the operation with `action`.",
            "inputSchema": serial_parameters()
        }),
        json!({
            "name": "uart_orchestrator",
            "title": "Orchestrator test profiles",
            "description": "Profile-driven Orchestrator testing: list profiles, connect, run a command or the smoke sequence, and read session status. Select the operation with `action`.",
            "inputSchema": orchestrator_parameters()
        }),
        json!({
            "name": "uart_view",
            "title": "Serial views",
            "description": "Read-side view: panel/Hub status, buffered frames, archived history with text/HEX search, and port details. Select the operation with `action`.",
            "inputSchema": view_parameters()
        }),
    ]
}

fn call_tool(
    state: &Arc<HubState>,
    hub_url: Option<&str>,
    orch_owned_ports: &Mutex<HashSet<String>>,
    name: &str,
    args: &Value,
) -> Result<String, String> {
    match name {
        "uart_serial" => call_serial(state, hub_url, args),
        "uart_orchestrator" => call_orchestrator(state, orch_owned_ports, args),
        "uart_view" => call_view(state, hub_url, args),
        // Accept the old flat names too, so any stale caller keeps working.
        "serial_list_ports" => call_serial(state, hub_url, &json!({"action":"list_ports"})),
        "serial_open" => call_serial(state, hub_url, &json!({"action":"open","path":args.get("path").cloned().unwrap_or(Value::Null),"baudRate":args.get("baudRate").cloned().unwrap_or(Value::Null)})),
        "serial_write" => call_serial(state, hub_url, &json!({"action":"write","data":args.get("data").cloned().unwrap_or(Value::Null),"encoding":args.get("encoding").cloned().unwrap_or(Value::Null)})),
        "serial_read" => call_serial(state, hub_url, &json!({"action":"read","count":args.get("count").cloned().unwrap_or(Value::Null)})),
        "serial_status" => call_serial(state, hub_url, &json!({"action":"status"})),
        "serial_close" => call_serial(state, hub_url, &json!({"action":"close"})),
        "serial_set_signals" => call_serial(state, hub_url, &json!({"action":"set_signals","dtr":args.get("dtr").cloned().unwrap_or(Value::Null),"rts":args.get("rts").cloned().unwrap_or(Value::Null),"break":args.get("break").cloned().unwrap_or(Value::Null)})),
        other => Err(format!("Unknown tool: {other}")),
    }
}

fn active_id(state: &Arc<HubState>) -> Result<String, String> {
    if let Some(id) = state.active.lock().unwrap().clone() {
        if state.manager.is_open(&id) {
            return Ok(id);
        }
    }
    state
        .manager
        .list_connections()
        .into_iter()
        .find(|c| c.status == "open")
        .map(|c| c.id)
        .ok_or_else(|| "Not connected".into())
}

fn resolve_conn_id(state: &Arc<HubState>, args: &Value) -> Result<String, String> {
    match args.get("connectionId").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        Some(s) => Ok(s.to_string()),
        None => active_id(state),
    }
}

fn call_serial(
    state: &Arc<HubState>,
    hub_url: Option<&str>,
    args: &Value,
) -> Result<String, String> {
    let manager = &state.manager;
    let monitors = &state.monitors;
    let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("");
    match action {
        "list_ports" => {
            let ports = manager.list_ports();
            if ports.is_empty() { return Ok("No serial ports found.".into()); }
            Ok(ports.iter().map(|p| {
                let mut parts = vec![p.path.clone()];
                if let Some(m) = &p.manufacturer { parts.push(m.clone()); }
                if let (Some(v), Some(pr)) = (&p.vendor_id, &p.product_id) { parts.push(format!("{v}:{pr}")); }
                parts.join("  ")
            }).collect::<Vec<_>>().join("\n"))
        }
        "open" => {
            let path = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
            if path.is_empty() { return Err("path is required".into()); }
            let mut config = SerialConfig::default();
            config.path = path.to_string();
            if let Some(v) = args.get("baudRate").and_then(|v| v.as_u64()) { config.baud_rate = v as u32; }
            if let Some(v) = args.get("dataBits").and_then(|v| v.as_u64()) { config.data_bits = v as u8; }
            if let Some(v) = args.get("stopBits").and_then(|v| v.as_u64()) { config.stop_bits = v as u8; }
            if let Some(v) = args.get("parity").and_then(|v| v.as_str()) { config.parity = v.to_string(); }
            if let Some(v) = args.get("encoding").and_then(|v| v.as_str()) { config.encoding = v.to_string(); }
            if let Some(v) = args.get("protocol").and_then(|v| v.as_str()) { config.protocol = v.to_string(); }
            if let Some(v) = args.get("delimiter").and_then(|v| v.as_str()) { config.delimiter = Some(v.to_string()); }
            if let Some(v) = args.get("frameStart").and_then(|v| v.as_str()) { config.frame_start = Some(v.to_string()); }
            if let Some(v) = args.get("frameEnd").and_then(|v| v.as_str()) { config.frame_end = Some(v.to_string()); }
            if let Some(v) = args.get("bufferSize").and_then(|v| v.as_u64()) { config.buffer_size = (v as usize).clamp(1, 50_000); }
            if let Some(v) = args.get("dtr").and_then(|v| v.as_bool()) { config.dtr = v; }
            if let Some(v) = args.get("rts").and_then(|v| v.as_bool()) { config.rts = v; }
            let (id, info, reused) = state.open_or_reuse_connection(config, args, true)?;
            let mut msg = format!(
                "{} {id} on {} @ {}",
                if reused { "reused" } else { "opened" },
                info.config.path,
                info.config.baud_rate
            );
            if let Some(url) = hub_url {
                msg.push_str(&format!("\nwebConsole: {url}"));
            }
            Ok(msg)
        }
        "close" => {
            let id = resolve_conn_id(state, args)?;
            state.close_connection(&id)?;
            Ok(format!("closed {id}"))
        }
        "write" => {
            let id = resolve_conn_id(state, args)?;
            let data = args.get("data").and_then(|v| v.as_str()).unwrap_or("");
            if data.is_empty() { return Err("data is required".into()); }
            let encoding = args.get("encoding").and_then(|v| v.as_str());
            let (written, raw) = manager.write(&id, data, encoding)?;
            Ok(format!("wrote {written} bytes  HEX: {raw}"))
        }
        "read" => {
            let id = resolve_conn_id(state, args)?;
            let count = args.get("count").and_then(|v| v.as_u64()).map(|v| v as usize).unwrap_or(50).min(500);
            let mut messages = manager.messages(&id, Some(count));
            if let Some(dir) = args.get("direction").and_then(|v| v.as_str()) {
                if dir != "all" {
                    let want = if dir == "tx" { crate::model::Direction::Tx } else { crate::model::Direction::Rx };
                    messages.retain(|m| m.direction == want);
                }
            }
            if messages.is_empty() { return Ok("No frames buffered.".into()); }
            Ok(messages.iter().map(frame_line).collect::<Vec<_>>().join("\n"))
        }
        "capture" => {
            let id = resolve_conn_id(state, args)?;
            let mut params = json!({});
            if let Some(v) = args.get("timeoutMs") { params["timeoutMs"] = v.clone(); }
            if let Some(v) = args.get("silenceMs") { params["silenceMs"] = v.clone(); }
            if let Some(v) = args.get("send") { params["send"] = v.clone(); }
            if let Some(v) = args.get("filter") { params["filter"] = v.clone(); }
            if let Some(v) = args.get("stop") { params["stop"] = v.clone(); }
            if let Some(v) = args.get("startHex") { params["startHex"] = v.clone(); }
            if let Some(v) = args.get("includeTx") { params["includeTx"] = v.clone(); }
            if params.get("timeoutMs").is_none() { params["timeoutMs"] = json!(3000); }
            let result = crate::capture::capture(manager, &id, &params)?;
            Ok(format_capture(&result))
        }
        "timeline" => {
            let id = resolve_conn_id(state, args)?;
            let mut params = json!({});
            for key in ["steps", "timeoutMs", "tailMs", "includeTx"] {
                if let Some(v) = args.get(key) { params[key] = v.clone(); }
            }
            let result = crate::timeline::run(manager, &id, &params)?;
            Ok(format_timeline(&result))
        }
        "extract" => {
            let id = resolve_conn_id(state, args)?;
            let path = args.get("path_spec")
                .or_else(|| args.get("pathSpec"))
                .or_else(|| args.get("path"))
                .and_then(|v| v.as_str())
                .ok_or("path_spec is required")?;
            let mut messages = manager.messages(&id, None);
            if let Some(dir) = args.get("direction").and_then(|v| v.as_str()) {
                if dir != "all" {
                    let want = if dir == "tx" { crate::model::Direction::Tx } else { crate::model::Direction::Rx };
                    messages.retain(|m| m.direction == want);
                }
            }
            let value = crate::mcp_extra::extract(&messages, path)?;
            Ok(format!("{path} = {value}"))
        }
        "wait" | "wait_frame" => {
            let id = resolve_conn_id(state, args)?;
            let timeout = args.get("timeout")
                .or_else(|| args.get("timeoutMs"))
                .and_then(|v| v.as_u64())
                .unwrap_or(5000);
            let silence = args.get("silenceMs")
                .or_else(|| args.get("silenceTimeout"))
                .and_then(|v| v.as_u64())
                .unwrap_or(500)
                .min(timeout);
            let mut stop = json!({});
            if action == "wait_frame" { stop["frames"] = json!(1); }
            let mut params = json!({
                "timeoutMs": timeout,
                "stop": stop,
            });
            if action == "wait" { params["silenceMs"] = json!(silence); }
            let mut filter = serde_json::Map::new();
            if let Some(v) = args.get("matchHex") { filter.insert("matchHex".into(), v.clone()); }
            if let Some(v) = args.get("matchText") { filter.insert("matchText".into(), v.clone()); }
            if let Some(v) = args.get("direction") { filter.insert("direction".into(), v.clone()); }
            if !filter.is_empty() {
                params["filter"] = Value::Object(filter);
            }
            let result = crate::capture::capture(manager, &id, &params)?;
            Ok(format_capture(&result))
        }
        "start_monitor" => {
            let id = resolve_conn_id(state, args)?;
            let path = monitors.start(manager, &id, args.get("logPath").and_then(|v| v.as_str()))?;
            Ok(format!("Monitor log: {path}\nStop with action=stop_monitor."))
        }
        "stop_monitor" => {
            let id = resolve_conn_id(state, args)?;
            let info = monitors.stop(&id)?;
            Ok(format!(
                "Monitor stopped: {} ({} messages, {}ms)",
                info["logPath"].as_str().unwrap_or(""),
                info["messageCount"].as_u64().unwrap_or(0),
                info["durationMs"].as_u64().unwrap_or(0),
            ))
        }
        "list_encodings" => {
            let encs = crate::mcp_extra::list_encodings();
            Ok(encs.iter().map(|e| format!("  {:<12} — {}", e["name"].as_str().unwrap_or(""), e["description"].as_str().unwrap_or(""))).collect::<Vec<_>>().join("\n"))
        }
        "list_protocols" => {
            let protos = crate::mcp_extra::list_protocols();
            Ok(protos.iter().map(|p| format!("  {:<14} — {}", p["name"].as_str().unwrap_or(""), p["description"].as_str().unwrap_or(""))).collect::<Vec<_>>().join("\n"))
        }
        "reconfigure" | "configure" => {
            let id = resolve_conn_id(state, args)?;
            let mut updates = json!({});
            for key in ["encoding", "protocol", "baudRate", "delimiter", "frameStart", "frameEnd"] {
                if let Some(v) = args.get(key) { updates[key] = v.clone(); }
            }
            state.reconfigure_connection(&id, &updates)?;
            Ok(format!("reconfigured: {updates}"))
        }
        "status" => {
            let connections = manager.list_connections();
            let active_conn_id = state.active.lock().unwrap().clone();
            let active = active_conn_id
                .as_ref()
                .and_then(|id| connections.iter().find(|c| &c.id == id && c.status == "open"))
                .or_else(|| connections.iter().find(|c| c.status == "open"));
            let mut lines = vec![
                format!("connections: {}", connections.len()),
                match active { Some(c) => format!("active: {} @ {} ({})", c.config.path, c.config.baud_rate, c.config.encoding), None => "active: (none)".into() },
            ];
            if let Some(c) = active { lines.push(format!("frames: {}", c.message_count)); }
            if let Some(url) = hub_url { lines.push(format!("webConsole: {url}")); }
            Ok(lines.join("\n"))
        }
        "set_signals" => {
            let id = resolve_conn_id(state, args)?;
            manager.set_signals(&id,
                args.get("break").and_then(|v| v.as_bool()),
                args.get("dtr").and_then(|v| v.as_bool()),
                args.get("rts").and_then(|v| v.as_bool()))?;
            Ok("signals applied".into())
        }
        other => Err(format!("Unknown uart_serial action: {other}")),
    }
}

fn frame_line(message: &crate::model::SerialMessage) -> String {
    let time = message.timestamp.get(11..23).unwrap_or(&message.timestamp);
    let dir = match message.direction { crate::model::Direction::Tx => "TX", crate::model::Direction::Rx => "RX" };
    let body = match message.direction { crate::model::Direction::Tx => &message.raw, crate::model::Direction::Rx => &message.data };
    format!("{time} {dir}  {body}")
}

fn format_timeline(result: &Value) -> String {
    let elapsed = result.get("elapsedMs").and_then(|v| v.as_u64()).unwrap_or(0);
    let summary = result.get("summary").cloned().unwrap_or(json!({}));
    let steps = result.get("steps").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let frames = result.get("frames").and_then(|v| v.as_array()).cloned().unwrap_or_default();

    let mut lines = vec![format!(
        "timeline ok: {} steps, {} frames, {}ms, jitter max {}ms / avg {}ms",
        summary.get("stepCount").and_then(|v| v.as_u64()).unwrap_or(0),
        summary.get("frameCount").and_then(|v| v.as_u64()).unwrap_or(0),
        elapsed,
        summary.get("jitterMaxMs").and_then(|v| v.as_u64()).unwrap_or(0),
        summary.get("jitterAvgMs").and_then(|v| v.as_u64()).unwrap_or(0),
    )];
    for s in &steps {
        let i = s.get("i").and_then(|v| v.as_u64()).unwrap_or(0);
        let action = s.get("action").and_then(|v| v.as_str()).unwrap_or("");
        let planned = s.get("plannedMs").and_then(|v| v.as_u64()).unwrap_or(0);
        let actual = s.get("actualMs").and_then(|v| v.as_u64()).unwrap_or(0);
        let jitter = s.get("jitterMs").and_then(|v| v.as_u64()).unwrap_or(0);
        let mut line = format!("  [{i}] {action} planned {planned}ms → actual {actual}ms (+{jitter})");
        if let Some(mark) = s.get("mark").and_then(|v| v.as_str()) { line.push_str(&format!(" mark={mark}")); }
        if let Some(err) = s.get("error").and_then(|v| v.as_str()) { line.push_str(&format!(" ERROR {err}")); }
        lines.push(line);
    }
    for f in &frames {
        let t = f.get("tMs").and_then(|v| v.as_u64()).unwrap_or(0);
        let step = f.get("afterStep").and_then(|v| v.as_u64()).unwrap_or(0);
        let dir = f.get("direction").and_then(|v| v.as_str()).unwrap_or("");
        let raw = f.get("raw").and_then(|v| v.as_str()).unwrap_or("");
        let data = f.get("data").and_then(|v| v.as_str()).unwrap_or("");
        lines.push(format!("  +{t:>5}ms (step {step}) {dir:<2} {raw:<24} {data}"));
    }
    lines.join("\n")
}

fn format_capture(result: &Value) -> String {
    let reason = result.get("reason").and_then(|v| v.as_str()).unwrap_or("");
    let elapsed = result.get("elapsedMs").and_then(|v| v.as_u64()).unwrap_or(0);
    let count = result.get("frameCount").and_then(|v| v.as_u64()).unwrap_or(0);
    let bytes = result.get("totalBytes").and_then(|v| v.as_u64()).unwrap_or(0);
    let frames = result.get("frames").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let lines = frames.iter().map(|f| {
        let t = f.get("tMs").and_then(|v| v.as_u64()).unwrap_or(0);
        let dir = f.get("direction").and_then(|v| v.as_str()).unwrap_or("");
        let raw = f.get("raw").and_then(|v| v.as_str()).unwrap_or("");
        let data = f.get("data").and_then(|v| v.as_str()).unwrap_or("");
        format!("+{t:>5}ms  {dir:<2}  {raw:<24}  {data}")
    }).collect::<Vec<_>>().join("\n");
    format!("captured {count} frame(s), {bytes}B in {elapsed}ms (reason={reason})\n{lines}")
}

fn history_value_line(v: &Value) -> String {
    let ts = v.get("timestamp").and_then(|x| x.as_str()).unwrap_or("");
    let time = ts.get(11..23).unwrap_or(ts);
    let dir = match v.get("direction").and_then(|x| x.as_str()) {
        Some("tx") => "TX",
        _ => "RX",
    };
    let body = if dir == "TX" {
        v.get("raw").and_then(|x| x.as_str()).unwrap_or("")
    } else {
        v.get("data").and_then(|x| x.as_str()).unwrap_or("")
    };
    format!("{time} {dir}  {body}")
}

fn call_view(
    state: &Arc<HubState>,
    hub_url: Option<&str>,
    args: &Value,
) -> Result<String, String> {
    let manager = &state.manager;
    let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("");
    match action {
        "ports" => {
            let ports = manager.list_ports();
            if ports.is_empty() { return Ok("No serial ports found.".into()); }
            Ok(ports.iter().map(|p| serde_json::to_string(p).unwrap_or_default()).collect::<Vec<_>>().join("\n"))
        }
        "panel" => call_serial(state, hub_url, &json!({"action":"status"})),
        "frames" => {
            let id = resolve_conn_id(state, args)?;
            let count = args.get("limit").or_else(|| args.get("count")).and_then(|v| v.as_u64()).map(|v| v as usize).unwrap_or(50).min(500);
            let mut messages = manager.messages(&id, Some(count));
            if let Some(dir) = args.get("direction").and_then(|v| v.as_str()) {
                if dir != "all" {
                    let want = if dir == "tx" { crate::model::Direction::Tx } else { crate::model::Direction::Rx };
                    messages.retain(|m| m.direction == want);
                }
            }
            if messages.is_empty() { return Ok("No frames buffered.".into()); }
            Ok(messages.iter().map(frame_line).collect::<Vec<_>>().join("\n"))
        }
        "history" => {
            // Query the shared Hub cross-reconnect archive (survives reconnects
            // and includes frames from both MCP calls and the browser Web Console).
            let limit = args.get("limit").or_else(|| args.get("count")).and_then(|v| v.as_u64()).map(|v| v as usize).unwrap_or(50).min(500);
            let offset = args.get("offset").and_then(|v| v.as_u64()).map(|v| v as usize).unwrap_or(0);
            let direction = args.get("direction").and_then(|v| v.as_str()).unwrap_or("all");
            let text = args.get("text").and_then(|v| v.as_str()).unwrap_or("");
            let hex = args.get("hex").and_then(|v| v.as_str()).unwrap_or("");
            let (_total, page) = state.query_history(direction, hex, text, offset, limit);
            if page.is_empty() { return Ok("No frames matched.".into()); }
            Ok(page.iter().map(history_value_line).collect::<Vec<_>>().join("\n"))
        }
        "visualize" => {
            let id = resolve_conn_id(state, args).unwrap_or_default();
            let count = args.get("count").or_else(|| args.get("limit"))
                .and_then(|v| v.as_u64()).map(|v| v as usize).unwrap_or(200).min(2000);
            let mut messages = if id.is_empty() { Vec::new() } else { manager.messages(&id, Some(count)) };
            if let Some(dir) = args.get("direction").and_then(|v| v.as_str()) {
                if dir != "all" {
                    let want = if dir == "tx" { crate::model::Direction::Tx } else { crate::model::Direction::Rx };
                    messages.retain(|m| m.direction == want);
                }
            }
            let title = args.get("title").and_then(|v| v.as_str()).unwrap_or("Serial timeline");
            let meta = format!("{} frames", messages.len());
            let html = crate::mcp_extra::render_timeline_html(title, &meta, &messages);
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis();
            let default_name = format!("serial_viz_{}_{}.html", if id.is_empty() { "idle" } else { &id }, stamp);
            let path = crate::mcp_extra::write_report(args.get("outputPath").and_then(|v| v.as_str()), &default_name, &html)?;
            Ok(format!("Timeline written ({} frames):\n  {path}\nOpen in a browser.", messages.len()))
        }
        "visualize_smoke" => {
            let title = args.get("title").and_then(|v| v.as_str()).unwrap_or("Orchestrator smoke report");
            let result = match args.get("result") {
                Some(r) => r.clone(),
                None => return Err("visualize_smoke requires result (run smoke first)".into()),
            };
            let html = crate::mcp_extra::render_smoke_html(title, &result);
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis();
            let default_name = format!("orchestrator_smoke_{stamp}.html");
            let path = crate::mcp_extra::write_report(args.get("outputPath").and_then(|v| v.as_str()), &default_name, &html)?;
            Ok(format!("Smoke report written:\n  {path}\nOpen in a browser."))
        }
        other => Err(format!("Unknown uart_view action: {other}")),
    }
}

fn call_orchestrator(
    state: &Arc<HubState>,
    orch_owned_ports: &Mutex<HashSet<String>>,
    args: &Value,
) -> Result<String, String> {
    let manager = &state.manager;
    let orchestrator = &state.orchestrator;
    let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("");
    match action {
        "list" => {
            let profiles = orchestrator.profiles();
            if profiles.is_empty() { return Ok("No Orchestrator profiles installed.".into()); }
            Ok(profiles.iter().map(|p| {
                let name = p.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let desc = p.get("description").and_then(|v| v.as_str()).unwrap_or("");
                let cmds = p.get("commands").and_then(|v| v.as_array()).map(|a| a.iter().filter_map(|c| c.get("name").and_then(|v| v.as_str())).collect::<Vec<_>>().join(", ")).unwrap_or_default();
                format!("{name}: {desc}\n  commands: {cmds}")
            }).collect::<Vec<_>>().join("\n\n"))
        }
        "connect" => {
            let profile = args.get("profile").and_then(|v| v.as_str()).ok_or("profile is required")?;
            let path = args.get("path").and_then(|v| v.as_str());
            let baud = args.get("baudRate").and_then(|v| v.as_u64()).map(|v| v as u32);
            let explicit_conn = args.get("connectionId").and_then(|v| v.as_str()).map(|s| s.to_string());
            let attach_conn = if explicit_conn.is_some() {
                explicit_conn
            } else if let Some(req_path) = path {
                manager
                    .list_connections()
                    .into_iter()
                    .find(|c| c.status == "open" && c.config.path == req_path)
                    .map(|c| c.id)
            } else {
                active_id(state).ok()
            };
            let (id, opened) = orchestrator.connect(profile, path, baud, attach_conn)?;
            if opened {
                orch_owned_ports.lock().unwrap().insert(id.clone());
                state.adopt_active_connection(id.clone(), true);
            } else {
                state.adopt_active_connection(id.clone(), false);
            }
            Ok(format!("Orchestrator {profile} connected to {id}{}", if opened { " (port opened)" } else { " (attached)" }))
        }
        "disconnect" => {
            let id = args.get("connectionId").and_then(|v| v.as_str()).map(|s| s.to_string())
                .or_else(|| orchestrator.status(None).get("connectionId").and_then(|v| v.as_str()).map(|s| s.to_string()));
            let owned = id.as_deref().map(|cid| orch_owned_ports.lock().unwrap().remove(cid)).unwrap_or(false);
            let close_port = args.get("closePort").and_then(|v| v.as_bool()).unwrap_or(owned);
            if close_port {
                if let Some(ref cid) = id {
                    state.monitors.stop_if_running(cid);
                }
            }
            orchestrator.disconnect(id.clone(), close_port)?;
            if close_port {
                let mut active = state.active.lock().unwrap();
                if active.as_deref() == id.as_deref() {
                    active.take();
                    *state.owns_port.lock().unwrap() = false;
                    state.frames.lock().unwrap().clear();
                    state.broadcast_close(id.as_deref());
                }
            }
            Ok(if close_port { "Orchestrator session and port closed".into() } else { "Orchestrator session closed".into() })
        }
        "status" => {
            let s = orchestrator.status(None);
            Ok(format!("profile: {}\nconnected: {}\nbusy: {}",
                s.get("profile").and_then(|v| v.as_str()).unwrap_or("(none)"),
                s.get("connected").and_then(|v| v.as_bool()).unwrap_or(false),
                s.get("busy").and_then(|v| v.as_bool()).unwrap_or(false)))
        }
        "run" => {
            let name = args.get("name").and_then(|v| v.as_str()).ok_or("name is required")?;
            let id = orchestrator.status(None).get("connectionId").and_then(|v| v.as_str()).map(|s| s.to_string());
            let r = orchestrator.run_command(id, name)?;
            let mut lines = vec![format!("[{}] {} — {} ({}ms)", r.verdict, r.command, r.title, r.elapsed_ms)];
            if !r.failed_checks.is_empty() { lines.push(format!("failed: {}", r.failed_checks.join("; "))); }
            if !r.frames.is_empty() {
                let rx = r.frames.iter().map(|f| f.bytes.iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(" ")).collect::<Vec<_>>().join(" | ");
                lines.push(format!("rx: {rx}"));
            }
            Ok(lines.join("\n"))
        }
        "sequence" => {
            let actions = args.get("actions")
                .or_else(|| args.get("steps"))
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            if actions.is_empty() { return Err("actions[] is required".into()); }
            let options = args.get("options").cloned().unwrap_or(json!({}));
            let id = orchestrator.status(None).get("connectionId").and_then(|v| v.as_str()).map(|s| s.to_string());
            let result = orchestrator.run_sequence(id, &actions, &options)?;
            let stopped = result.get("stopped").and_then(|v| v.as_str()).unwrap_or("null");
            let elapsed = result.get("elapsedMs").and_then(|v| v.as_u64()).unwrap_or(0);
            let steps = result.get("steps").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let lines = steps.iter().map(|s| {
                let i = s.get("i").and_then(|v| v.as_u64()).unwrap_or(0);
                let action = s.get("action").and_then(|v| v.as_str()).unwrap_or("");
                let verdict = s.get("verdict").and_then(|v| v.as_str()).unwrap_or("");
                let at = s.get("atMs").and_then(|v| v.as_u64()).unwrap_or(0);
                format!("[{i}] {action} @{at}ms {verdict}")
            }).collect::<Vec<_>>().join("\n");
            Ok(format!("ok={} stopped={stopped} elapsed={elapsed}ms\n{lines}",
                result.get("ok").and_then(|v| v.as_bool()).unwrap_or(false)))
        }
        "smoke" => {
            let id = orchestrator.status(None).get("connectionId").and_then(|v| v.as_str()).map(|s| s.to_string());
            let low = args.get("includeLowPower").and_then(|v| v.as_bool()).unwrap_or(false);
            let broadcast_conn = id.clone();
            let emit = |event: OrchestratorEvent| state.broadcast_orchestrator(&event, broadcast_conn.as_deref());
            let result = orchestrator.run_smoke(id, low, &emit)?;
            let steps = result.get("steps").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            let head = format!("PASS {} · FAIL {} · REPORT {} ({}ms)",
                result.get("passed").and_then(|v| v.as_u64()).unwrap_or(0),
                result.get("failed").and_then(|v| v.as_u64()).unwrap_or(0),
                result.get("report").and_then(|v| v.as_u64()).unwrap_or(0),
                result.get("elapsedMs").and_then(|v| v.as_u64()).unwrap_or(0));
            let body = steps.iter().map(|s| {
                let verdict = s.get("verdict").and_then(|v| v.as_str()).unwrap_or("");
                let cmd = s.get("command").and_then(|v| v.as_str()).unwrap_or("");
                let title = s.get("title").and_then(|v| v.as_str()).unwrap_or("");
                let ms = s.get("elapsedMs").and_then(|v| v.as_u64()).unwrap_or(0);
                format!("[{verdict}] {cmd} — {title} ({ms}ms)")
            }).collect::<Vec<_>>().join("\n");
            Ok(format!("{head}\n{body}"))
        }
        other => Err(format!("Unknown uart_orchestrator action: {other}")),
    }
}
