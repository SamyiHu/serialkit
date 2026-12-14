//! Local HTTP + SSE hub.
//!
//! Route-for-route compatible with the Node Hub, because the browser console and
//! the DSH panel are unchanged consumers: `/api/health`, `/api/ports`,
//! `/api/status`, `/api/frames`, `/api/history`, `/api/connect`, `/api/write`,
//! `/api/config`, `/api/signals`, `/api/disconnect`, `/api/detach` and
//! `/events/stream`, plus the static UI.

use std::collections::VecDeque;
use std::io::Read;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;

use serde_json::{json, Value};
use tiny_http::{Header, Method, Response, Server, StatusCode};

use crate::orchestrator::{OrchestratorEvent, OrchestratorManager};
use crate::model::{ConnectionInfo, SerialConfig};
use crate::serial::SerialManager;
use crate::util::{json_error, now_iso};

const SSE_QUEUE_CAP: usize = 512;
const MAX_CONCURRENT_REQUESTS: usize = 96;
const MAX_JSON_BODY: usize = 1_048_576;

#[derive(Clone, Debug)]
struct SseEvent {
    seq: Option<u64>,
    connection_id: Option<String>,
    block: String,
}

pub struct HubState {
    pub manager: Arc<SerialManager>,
    pub orchestrator: Arc<OrchestratorManager>,
    pub monitors: Arc<crate::monitor::MonitorRegistry>,
    pub active: Mutex<Option<String>>,
    pub owns_port: Mutex<bool>,
    conn_op_lock: Mutex<()>,
    pub frames: Mutex<VecDeque<Value>>,
    pub history: Mutex<VecDeque<Value>>,
    pub seq: AtomicU64,
    sse: Mutex<Vec<mpsc::SyncSender<SseEvent>>>,
    pub started_at: String,
    pub max_frames: usize,
    pub max_history: usize,
    pub loopback_only: bool,
    pub auth_token: Option<String>,
}

impl HubState {
    #[allow(dead_code)]
    pub fn new(manager: Arc<SerialManager>, profiles_dir: &std::path::Path) -> Arc<Self> {
        Self::new_with_security(manager, profiles_dir, true, None)
    }

    pub fn new_with_security(
        manager: Arc<SerialManager>,
        profiles_dir: &std::path::Path,
        loopback_only: bool,
        auth_token: Option<String>,
    ) -> Arc<Self> {
        let orchestrator = OrchestratorManager::new(manager.clone(), profiles_dir);
        let state = Arc::new(Self {
            manager: manager.clone(),
            orchestrator,
            monitors: crate::monitor::MonitorRegistry::new(),
            active: Mutex::new(None),
            owns_port: Mutex::new(false),
            conn_op_lock: Mutex::new(()),
            frames: Mutex::new(VecDeque::new()),
            history: Mutex::new(VecDeque::new()),
            seq: AtomicU64::new(0),
            sse: Mutex::new(Vec::new()),
            started_at: now_iso(),
            max_frames: 2000,
            max_history: 20000,
            loopback_only,
            auth_token,
        });

        // Clean up monitors, orchestrator, and active state if the serial port
        // disappears unexpectedly (e.g. USB unplug).
        let weak_close = Arc::downgrade(&state);
        manager.add_close_hook(Arc::new(move |cid: &str| {
            let Some(st) = weak_close.upgrade() else { return; };
            st.monitors.stop_if_running(cid);
            st.orchestrator.detach_connection(cid);
            let was_active = {
                let mut active = st.active.lock().unwrap();
                if active.as_deref() == Some(cid) {
                    active.take();
                    *st.owns_port.lock().unwrap() = false;
                    true
                } else {
                    false
                }
            };
            if was_active {
                st.broadcast_close(Some(cid));
            }
        }));

        // Bridge serial frames into the hub buffers and the SSE fan-out.
        let subscription = manager.subscribe();
        let bridge = Arc::clone(&state);
        thread::spawn(move || {
            for (connection_id, message) in subscription.0.iter() {
                let seq = bridge.seq.fetch_add(1, Ordering::Relaxed) + 1;
                let mut payload = message.to_wire();
                payload["seq"] = json!(seq);
                payload["connectionId"] = json!(connection_id);

                {
                    let mut frames = bridge.frames.lock().unwrap();
                    frames.push_back(payload.clone());
                    let headroom = 256;
                    if frames.len() > bridge.max_frames + headroom {
                        let excess = frames.len() - bridge.max_frames;
                        frames.drain(..excess);
                    }
                }
                {
                    let mut history = bridge.history.lock().unwrap();
                    history.push_back(payload.clone());
                    let headroom = 2048;
                    if history.len() > bridge.max_history + headroom {
                        let excess = history.len() - bridge.max_history;
                        history.drain(..excess);
                    }
                }

                let block = format!(
                    "id: {seq}\nevent: frame\ndata: {}\n\n",
                    serde_json::to_string(&payload).unwrap_or_default()
                );
                bridge.send_sse(SseEvent {
                    seq: Some(seq),
                    connection_id: Some(connection_id),
                    block,
                });
            }
        });

        state
    }

    fn subscribe_sse(&self) -> mpsc::Receiver<SseEvent> {
        let (tx, rx) = mpsc::sync_channel(SSE_QUEUE_CAP);
        self.sse.lock().unwrap().push(tx);
        rx
    }

    fn send_sse(&self, event: SseEvent) {
        let mut subs = self.sse.lock().unwrap();
        subs.retain(|tx| match tx.try_send(event.clone()) {
            Ok(()) | Err(mpsc::TrySendError::Full(_)) => true,
            Err(mpsc::TrySendError::Disconnected(_)) => false,
        });
    }

    /// Re-decode buffered Hub replay/history frames for `connection_id` after a
    /// live encoding switch so `/api/frames` and `/api/history` match the new encoding.
    pub fn redecode_hub_buffers(&self, connection_id: &str, encoding: &str) {
        for buf in [&self.frames, &self.history] {
            let mut guard = buf.lock().unwrap();
            for entry in guard.iter_mut() {
                if entry.get("connectionId").and_then(|v| v.as_str()) != Some(connection_id) {
                    continue;
                }
                if let Some(raw) = entry.get("raw").and_then(|v| v.as_str()) {
                    let bytes = crate::encoding::parse_hex(raw);
                    entry["data"] = json!(crate::encoding::decode(&bytes, encoding));
                }
            }
        }
    }

    /// Broadcast an `event: orchestrator` block to every SSE client, matching the Node
    /// Hub's `broadcast("orchestrator", event, connectionId)`.
    pub fn broadcast_orchestrator(&self, event: &OrchestratorEvent, connection_id: Option<&str>) {
        let payload = match event {
            OrchestratorEvent::SmokeStart { profile, total } => json!({
                "kind": "smoke-start", "profile": profile, "total": total
            }),
            OrchestratorEvent::SmokeStep { index, total, step } => json!({
                "kind": "smoke-step", "index": index, "total": total, "step": step
            }),
            OrchestratorEvent::SmokeDone { profile, pass, fail, report, elapsed_ms } => json!({
                "kind": "smoke-done",
                "summary": {
                    "profile": profile,
                    "passed": pass,
                    "failed": fail,
                    "report": report,
                    "allPassed": *fail == 0 && *pass > 0,
                    "elapsedMs": elapsed_ms,
                }
            }),
        };
        let block = format!("event: orchestrator\ndata: {}\n\n", payload);
        self.send_sse(SseEvent {
            seq: None,
            connection_id: connection_id.map(|s| s.to_string()),
            block,
        });
    }

    pub fn broadcast_close(&self, connection_id: Option<&str>) {
        let block = format!(
            "event: close\ndata: {}\n\n",
            json!({ "connectionId": connection_id })
        );
        self.send_sse(SseEvent {
            seq: None,
            connection_id: connection_id.map(|s| s.to_string()),
            block,
        });
    }

    /// Open a serial connection (or reuse an already-open connection on the same
    /// path) while keeping `active`, `owns_port`, monitors, orchestrator, and SSE
    /// clients strictly synchronized across HTTP and MCP callers.
    pub fn open_or_reuse_connection(
        &self,
        config: SerialConfig,
        reconfig_body: &Value,
        owns_port: bool,
    ) -> Result<(String, ConnectionInfo, bool), String> {
        let _op = self.conn_op_lock.lock().unwrap();
        let existing = self.active.lock().unwrap().clone();
        if let Some(ref cur_id) = existing {
            if let Some(cur) = self.manager.info(cur_id) {
                if cur.config.path == config.path && cur.status == "open" {
                    let info = self.manager.reconfigure(cur_id, reconfig_body)?;
                    if let Some(enc) = reconfig_body.get("encoding").and_then(|v| v.as_str()) {
                        self.redecode_hub_buffers(cur_id, enc);
                    }
                    if owns_port {
                        *self.owns_port.lock().unwrap() = true;
                    }
                    return Ok((cur_id.clone(), info, true));
                }
            }
            self.monitors.stop_if_running(cur_id);
            self.orchestrator.detach_connection(cur_id);
            let _ = self.manager.close(cur_id);
            *self.active.lock().unwrap() = None;
            *self.owns_port.lock().unwrap() = false;
            self.frames.lock().unwrap().clear();
            self.broadcast_close(Some(cur_id));
        }

        let (id, info) = self.manager.open(config)?;
        self.frames.lock().unwrap().clear();
        *self.active.lock().unwrap() = Some(id.clone());
        *self.owns_port.lock().unwrap() = owns_port;
        Ok((id, info, false))
    }

    /// Close a connection cleanly and notify any attached browser SSE clients.
    pub fn close_connection(&self, id: &str) -> Result<(), String> {
        let _op = self.conn_op_lock.lock().unwrap();
        self.monitors.stop_if_running(id);
        self.orchestrator.detach_connection(id);
        let res = self.manager.close(id);
        let mut active = self.active.lock().unwrap();
        if active.as_deref() == Some(id) {
            active.take();
            *self.owns_port.lock().unwrap() = false;
            self.frames.lock().unwrap().clear();
            self.broadcast_close(Some(id));
        }
        res
    }

    /// Adopt a connection opened externally (e.g. via Orchestrator) as the Hub's active session.
    pub fn adopt_active_connection(&self, id: String, opened: bool) {
        let mut active = self.active.lock().unwrap();
        if active.as_deref() != Some(id.as_str()) {
            *active = Some(id);
            *self.owns_port.lock().unwrap() = opened;
        }
    }

    /// Reconfigure an active connection and live-redecode buffered Hub frames when encoding changes.
    pub fn reconfigure_connection(&self, id: &str, updates: &Value) -> Result<ConnectionInfo, String> {
        let info = self.manager.reconfigure(id, updates)?;
        if let Some(enc) = updates.get("encoding").and_then(|v| v.as_str()) {
            self.redecode_hub_buffers(id, enc);
        }
        Ok(info)
    }

    /// Query the cross-reconnect Hub history archive (newest first).
    pub fn query_history(
        &self,
        direction: &str,
        hex: &str,
        text: &str,
        offset: usize,
        limit: usize,
    ) -> (usize, Vec<Value>) {
        let hex_norm = hex.replace(' ', "").to_uppercase();
        let history = self.history.lock().unwrap();
        let filtered: Vec<&Value> = history
            .iter()
            .filter(|f| direction == "all" || f.get("direction").and_then(|v| v.as_str()) == Some(direction))
            .filter(|f| hex_norm.is_empty() || f.get("raw").and_then(|v| v.as_str()).unwrap_or("").to_uppercase().contains(&hex_norm))
            .filter(|f| text.is_empty() || f.get("data").and_then(|v| v.as_str()).unwrap_or("").contains(text))
            .collect();
        let total = filtered.len();
        let page: Vec<Value> = filtered.iter().rev().skip(offset).take(limit).map(|v| (*v).clone()).collect();
        (total, page)
    }
}

/// Blocking reader that turns SSE channel messages into a response body,
/// deduplicating replayed frames and applying optional `connectionId` filtering.
struct SseBody {
    rx: mpsc::Receiver<SseEvent>,
    pending: Vec<u8>,
    min_seq: u64,
    conn_filter: Option<String>,
}

impl Read for SseBody {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        while self.pending.is_empty() {
            match self.rx.recv_timeout(std::time::Duration::from_secs(15)) {
                Ok(ev) => {
                    if let Some(seq) = ev.seq {
                        if seq <= self.min_seq {
                            continue;
                        }
                    }
                    if let (Some(want), Some(got)) = (&self.conn_filter, &ev.connection_id) {
                        if want != got {
                            continue;
                        }
                    }
                    self.pending = ev.block.into_bytes();
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    self.pending = b"event: ping\ndata: {}\n\n".to_vec();
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(0),
            }
        }
        let n = self.pending.len().min(buf.len());
        buf[..n].copy_from_slice(&self.pending[..n]);
        self.pending.drain(..n);
        Ok(n)
    }
}

struct WorkerGuard(Arc<AtomicUsize>);

impl Drop for WorkerGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

pub fn bind(addr: &str) -> std::io::Result<Arc<Server>> {
    let server = Server::http(addr).map_err(|e| {
        // tiny_http boxes the error without raw_os_error; carry the text so the
        // launcher can detect WSAEADDRINUSE (10048) for port fallback.
        let message = e.to_string();
        if message.contains("10048") || message.to_lowercase().contains("address already in use") {
            std::io::Error::new(std::io::ErrorKind::AddrInUse, message)
        } else {
            std::io::Error::new(std::io::ErrorKind::Other, message)
        }
    })?;
    Ok(Arc::new(server))
}

pub fn serve_bound(
    state: Arc<HubState>,
    server: Arc<Server>,
    addr: &str,
    open_browser: bool,
) -> std::io::Result<()> {
    let url = format!("http://{addr}");
    eprintln!("UART hub listening on {url}");
    // Machine-readable line for the DSH host plugin (same marker as dist/hub.js).
    eprintln!("HUB_URL={url}");
    if open_browser {
        eprintln!("Opening SerialKit Web Console in your browser: {url}");
        crate::util::open_in_browser(&url);
    }

    let active_workers = Arc::new(AtomicUsize::new(0));
    for request in server.incoming_requests() {
        let prev = active_workers.fetch_add(1, Ordering::AcqRel);
        if prev >= MAX_CONCURRENT_REQUESTS {
            active_workers.fetch_sub(1, Ordering::AcqRel);
            let _ = respond_json(request, 503, json_error("Too many concurrent requests"));
            continue;
        }
        let state = Arc::clone(&state);
        let guard = WorkerGuard(Arc::clone(&active_workers));
        thread::spawn(move || {
            let _guard = guard;
            if let Err(err) = handle(state, request) {
                eprintln!("request failed: {err}");
            }
        });
    }
    Ok(())
}

#[allow(dead_code)]
pub fn serve(state: Arc<HubState>, addr: &str, open_browser: bool) -> std::io::Result<()> {
    let server = bind(addr)?;
    serve_bound(state, server, addr, open_browser)
}

/// Summary of the Hub's active connection, matching Node's `activeSummary()`.
fn active_summary(state: &HubState) -> Value {
    let Some(id) = state.active.lock().unwrap().clone() else { return Value::Null; };
    let connections = state.manager.list_connections();
    match connections.iter().find(|c| c.id == id) {
        Some(info) => json!({
            "connectionId": id,
            "port": info.config.path,
            "baudRate": info.config.baud_rate,
        }),
        None => Value::Null,
    }
}

/// `/api/orchestrator` and `/api/orchestrator/*` — route-for-route compatible with the Node Hub.
fn handle_orchestrator(
    state: Arc<HubState>,
    mut request: tiny_http::Request,
    method: &Method,
    path: &str,
) -> std::io::Result<()> {
    let active = state.active.lock().unwrap().clone();

    if *method == Method::Get && path == "/api/orchestrator" {
        return respond_json(request, 200, json!({
            "ok": true,
            "available": true,
            "profiles": state.orchestrator.profiles(),
            "status": state.orchestrator.status(active),
            "active": active_summary(&state),
        }));
    }
    if *method == Method::Get && path == "/api/orchestrator/status" {
        return respond_json(request, 200, json!({
            "ok": true,
            "available": true,
            "status": state.orchestrator.status(active),
            "active": active_summary(&state),
        }));
    }
    if *method == Method::Post && path == "/api/orchestrator/connect" {
        let body = match read_json(&mut request) {
            Ok(v) => v,
            Err((code, e)) => return respond_json(request, code, json_error(e)),
        };
        let profile = body.get("profile").and_then(|v| v.as_str()).unwrap_or("");
        if profile.is_empty() { return respond_json(request, 400, json_error("profile is required")); }
        let _op = state.conn_op_lock.lock().unwrap();
        let active = state.active.lock().unwrap().clone();
        let path_arg = body.get("path").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
        let baud = body.get("baudRate").and_then(|v| v.as_u64()).map(|v| v as u32);
        let explicit_conn = body.get("connectionId").and_then(|v| v.as_str()).map(|s| s.to_string());
        // If caller explicitly specified a different serial `path` than the active
        // connection, open that port instead of silently attaching to the active one.
        let conn = if explicit_conn.is_some() {
            explicit_conn
        } else if let Some(req_path) = path_arg {
            active.as_ref().and_then(|cid| {
                state.manager.info(cid)
                    .filter(|info| info.status == "open" && info.config.path == req_path)
                    .map(|_| cid.clone())
            })
        } else {
            active
        };
        match state.orchestrator.connect(profile, path_arg, baud, conn) {
            Ok((id, opened)) => {
                // Only adopt as the Hub's active connection if it changed.
                let is_active = *state.active.lock().unwrap() == Some(id.clone());
                if !is_active {
                    *state.active.lock().unwrap() = Some(id.clone());
                    *state.owns_port.lock().unwrap() = opened;
                }
                respond_json(request, 200, json!({
                    "ok": true,
                    "connectionId": id,
                    "opened": opened,
                    "status": state.orchestrator.status(Some(id)),
                    "active": active_summary(&state),
                }))
            }
            Err(e) => respond_json(request, classify_error(&e), json_error(e)),
        }
    } else if *method == Method::Post && path == "/api/orchestrator/disconnect" {
        let body = match read_json(&mut request) {
            Ok(v) => v,
            Err((code, e)) => return respond_json(request, code, json_error(e)),
        };
        let _op = state.conn_op_lock.lock().unwrap();
        let active = state.active.lock().unwrap().clone();
        let wants_close = body.get("closePort").and_then(|v| v.as_bool()).unwrap_or(false);
        let close_port = wants_close && *state.owns_port.lock().unwrap();
        if close_port {
            if let Some(ref cid) = active {
                state.monitors.stop_if_running(cid);
            }
        }
        match state.orchestrator.disconnect(active.clone(), close_port) {
            Ok(()) => {
                if close_port {
                    let prev = state.active.lock().unwrap().take();
                    *state.owns_port.lock().unwrap() = false;
                    state.frames.lock().unwrap().clear();
                    state.broadcast_close(prev.as_deref());
                }
                respond_json(request, 200, json!({
                    "ok": true,
                    "status": state.orchestrator.status(state.active.lock().unwrap().clone()),
                    "active": active_summary(&state),
                }))
            }
            Err(e) => respond_json(request, classify_error(&e), json_error(e)),
        }
    } else if *method == Method::Post && path == "/api/orchestrator/run" {
        let body = match read_json(&mut request) {
            Ok(v) => v,
            Err((code, e)) => return respond_json(request, code, json_error(e)),
        };
        let name = body.get("name").and_then(|v| v.as_str()).unwrap_or("");
        if name.is_empty() { return respond_json(request, 400, json_error("name is required")); }
        if !state.orchestrator.status(active.clone()).get("connected").and_then(|v| v.as_bool()).unwrap_or(false) {
            return respond_json(request, 409, json_error("No Orchestrator session. Connect a profile first."));
        }
        if state.orchestrator.busy() {
            return respond_json(request, 409, json_error("An orchestrator run is already in progress"));
        }
        match state.orchestrator.run_command(active.clone(), name) {
            Ok(result) => respond_json(request, 200, json!({ "ok": true, "result": result })),
            Err(e) => respond_json(request, classify_error(&e), json_error(e)),
        }
    } else if *method == Method::Post && path == "/api/orchestrator/smoke" {
        let body = match read_json(&mut request) {
            Ok(v) => v,
            Err((code, e)) => return respond_json(request, code, json_error(e)),
        };
        if !state.orchestrator.status(active.clone()).get("connected").and_then(|v| v.as_bool()).unwrap_or(false) {
            return respond_json(request, 409, json_error("No Orchestrator session. Connect a profile first."));
        }
        if state.orchestrator.busy() {
            return respond_json(request, 409, json_error("An orchestrator run is already in progress"));
        }
        let low = body.get("includeLowPower").and_then(|v| v.as_bool()).unwrap_or(false);
        let conn = active.clone();
        let emit = |event: OrchestratorEvent| state.broadcast_orchestrator(&event, conn.as_deref());
        match state.orchestrator.run_smoke(active.clone(), low, &emit) {
            Ok(result) => respond_json(request, 200, json!({ "ok": true, "result": result })),
            Err(e) => respond_json(request, classify_error(&e), json_error(e)),
        }
    } else if *method == Method::Post && path == "/api/orchestrator/sequence" {
        let body = match read_json(&mut request) {
            Ok(v) => v,
            Err((code, e)) => return respond_json(request, code, json_error(e)),
        };
        if !state.orchestrator.status(active.clone()).get("connected").and_then(|v| v.as_bool()).unwrap_or(false) {
            return respond_json(request, 409, json_error("No orchestrator session. Connect a profile first."));
        }
        let actions = body.get("actions")
            .or_else(|| body.get("steps"))
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        if actions.is_empty() {
            return respond_json(request, 400, json_error("actions[] is required"));
        }
        let options = body.get("options").cloned().unwrap_or(json!({}));
        match state.orchestrator.run_sequence(active.clone(), &actions, &options) {
            Ok(result) => respond_json(request, 200, json!({ "ok": true, "result": result })),
            Err(e) => respond_json(request, classify_error(&e), json_error(e)),
        }
    } else {
        respond_json(request, 404, json_error(format!("Not found: {method} {path}")))
    }
}

fn handle(state: Arc<HubState>, mut request: tiny_http::Request) -> std::io::Result<()> {
    let url = request.url().to_string();
    let path = url.split('?').next().unwrap_or("/").to_string();
    let query = url.split('?').nth(1).unwrap_or("").to_string();
    let method = request.method().clone();

    if let Err((code, msg)) = check_request_security(&request, &state, &method, &path) {
        return respond_json(request, code, json_error(msg));
    }

    // Orchestrator routes use a path prefix; handle them before the exact-match
    // table. `/api/dut*` stays as a one-release alias for existing clients.
    if path == "/api/orchestrator" || path.starts_with("/api/orchestrator/")
        || path == "/api/dut" || path.starts_with("/api/dut/")
    {
        let normalised = path.replace("/api/dut", "/api/orchestrator");
        return handle_orchestrator(state, request, &method, &normalised);
    }

    match (method, path.as_str()) {
        (Method::Get, "/api/health") => {
            let active = state.active.lock().unwrap().clone();
            let owns = *state.owns_port.lock().unwrap();
            let frames = state.frames.lock().unwrap().len();
            let seq = state.seq.load(Ordering::Relaxed);
            respond_json(
                request,
                200,
                json!({
                    "ok": true,
                    "activeConnectionId": active,
                    "ownsPort": owns,
                    "frameCount": frames,
                    "seq": seq,
                    "orchestrator": true,
                    "pid": std::process::id(),
                    "startedAt": state.started_at.clone(),
                    "features": { "history": true, "orchestrator": true },
                }),
            )
        }
        (Method::Get, "/api/ports") => {
            let ports = state.manager.list_ports();
            respond_json(request, 200, json!({ "ok": true, "ports": ports }))
        }
        (Method::Get, "/api/status") => {
            let active = state.active.lock().unwrap().clone();
            let connections = state.manager.list_connections();
            let active_info = active
                .as_ref()
                .and_then(|id| connections.iter().find(|c| &c.id == id).cloned());
            let monitor = active
                .as_deref()
                .and_then(|id| state.monitors.status(id));
            respond_json(
                request,
                200,
                json!({
                    "ok": true,
                    "activeConnectionId": active,
                    "frameCount": state.frames.lock().unwrap().len(),
                    "seq": state.seq.load(Ordering::Relaxed),
                    "active": active_info,
                    "monitor": monitor,
                    "connections": connections,
                }),
            )
        }
        (Method::Get, "/api/frames") => {
            let params = parse_query(&query);
            let limit = params.get("limit").and_then(|v| v.parse::<usize>().ok()).unwrap_or(200);
            let since = params.get("sinceSeq").and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
            let direction = params.get("direction").cloned().unwrap_or_else(|| "all".into());
            let frames = state.frames.lock().unwrap();
            let matched: Vec<&Value> = frames
                .iter()
                .filter(|f| f.get("seq").and_then(|v| v.as_u64()).unwrap_or(0) > since)
                .filter(|f| direction == "all" || f.get("direction").and_then(|v| v.as_str()) == Some(direction.as_str()))
                .collect();
            let start = if limit > 0 && matched.len() > limit { matched.len() - limit } else { 0 };
            let list: Vec<Value> = matched[start..].iter().map(|v| (*v).clone()).collect();
            respond_json(request, 200, json!({ "ok": true, "seq": state.seq.load(Ordering::Relaxed), "frames": list }))
        }
        (Method::Get, "/api/history") => {
            let params = parse_query(&query);
            let limit = params.get("limit").and_then(|v| v.parse::<usize>().ok()).unwrap_or(500).min(5000);
            let offset = params.get("offset").and_then(|v| v.parse::<usize>().ok()).unwrap_or(0);
            let direction = params.get("direction").cloned().unwrap_or_else(|| "all".into());
            let text = params.get("text").cloned().unwrap_or_default();
            let hex = params.get("hex").cloned().unwrap_or_default();
            let (total, page) = state.query_history(&direction, &hex, &text, offset, limit);
            respond_json(request, 200, json!({ "ok": true, "total": total, "offset": offset, "limit": limit, "frames": page }))
        }
        (Method::Post, "/api/connect") => {
            let body: Value = match read_json(&mut request) {
                Ok(v) => v,
                Err((code, err)) => return respond_json(request, code, json_error(err)),
            };
            let path = body.get("path").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if path.is_empty() {
                return respond_json(request, 400, json_error("path is required"));
            }

            let mut config = SerialConfig::default();
            config.path = path;
            if let Some(v) = body.get("baudRate").and_then(|v| v.as_u64()) {
                config.baud_rate = v as u32;
            }
            if let Some(v) = body.get("dataBits").and_then(|v| v.as_u64()) {
                config.data_bits = v as u8;
            }
            if let Some(v) = body.get("stopBits").and_then(|v| v.as_u64()) {
                config.stop_bits = v as u8;
            }
            if let Some(v) = body.get("parity").and_then(|v| v.as_str()) {
                config.parity = v.to_string();
            }
            if let Some(v) = body.get("encoding").and_then(|v| v.as_str()) {
                config.encoding = v.to_string();
            }
            if let Some(v) = body.get("protocol").and_then(|v| v.as_str()) {
                config.protocol = v.to_string();
            }
            if let Some(v) = body.get("delimiter").and_then(|v| v.as_str()) {
                config.delimiter = Some(v.to_string());
            }
            if let Some(v) = body.get("frameStart").and_then(|v| v.as_str()) {
                config.frame_start = Some(v.to_string());
            }
            if let Some(v) = body.get("frameEnd").and_then(|v| v.as_str()) {
                config.frame_end = Some(v.to_string());
            }
            if let Some(v) = body.get("bufferSize").and_then(|v| v.as_u64()) {
                config.buffer_size = (v as usize).clamp(1, 50_000);
            }
            if let Some(v) = body.get("dtr").and_then(|v| v.as_bool()) {
                config.dtr = v;
            }
            if let Some(v) = body.get("rts").and_then(|v| v.as_bool()) {
                config.rts = v;
            }

            match state.open_or_reuse_connection(config, &body, true) {
                Ok((id, info, reused)) => respond_json(
                    request,
                    200,
                    json!({ "ok": true, "connectionId": id, "reused": reused, "info": info }),
                ),
                Err(err) => respond_json(request, classify_error(&err), json_error(err)),
            }
        }
        (Method::Post, "/api/write") => {
            let body: Value = match read_json(&mut request) {
                Ok(v) => v,
                Err((code, err)) => return respond_json(request, code, json_error(err)),
            };
            let active = state.active.lock().unwrap().clone();
            let Some(id) = active else {
                return respond_json(request, 409, json_error("Not connected"));
            };
            let data = body.get("data").and_then(|v| v.as_str()).unwrap_or("");
            if data.is_empty() {
                return respond_json(request, 400, json_error("data is required"));
            }
            let encoding = body.get("encoding").and_then(|v| v.as_str());
            match state.manager.write(&id, data, encoding) {
                Ok((written, raw)) => respond_json(request, 200, json!({ "ok": true, "bytesWritten": written, "raw": raw })),
                Err(err) => respond_json(request, classify_error(&err), json_error(err)),
            }
        }
        (Method::Post, "/api/timeline") => {
            let body: Value = match read_json(&mut request) {
                Ok(v) => v,
                Err((code, err)) => return respond_json(request, code, json_error(err)),
            };
            let active = state.active.lock().unwrap().clone();
            let Some(id) = active else {
                return respond_json(request, 409, json_error("Not connected"));
            };
            match crate::timeline::run(&state.manager, &id, &body) {
                Ok(result) => respond_json(request, 200, result),
                Err(err) => respond_json(request, 400, json_error(err)),
            }
        }
        (Method::Post, "/api/monitor/start") => {
            let body: Value = match read_json(&mut request) {
                Ok(v) => v,
                Err((code, err)) => return respond_json(request, code, json_error(err)),
            };
            let active = state.active.lock().unwrap().clone();
            let Some(id) = active else {
                return respond_json(request, 409, json_error("Not connected"));
            };
            let log_path = body.get("logPath").and_then(|v| v.as_str());
            match state.monitors.start(&state.manager, &id, log_path) {
                Ok(path) => respond_json(request, 200, json!({ "ok": true, "logPath": path })),
                Err(err) => respond_json(request, classify_error(&err), json_error(err)),
            }
        }
        (Method::Post, "/api/monitor/stop") => {
            let active = state.active.lock().unwrap().clone();
            let Some(id) = active else {
                return respond_json(request, 409, json_error("Not connected"));
            };
            match state.monitors.stop(&id) {
                Ok(info) => respond_json(request, 200, json!({ "ok": true, "result": info })),
                Err(err) => respond_json(request, 400, json_error(err)),
            }
        }
        (Method::Post, "/api/visualize") => {
            let body: Value = match read_json(&mut request) {
                Ok(v) => v,
                Err((code, err)) => return respond_json(request, code, json_error(err)),
            };
            let kind = body.get("kind").and_then(|v| v.as_str()).unwrap_or("timeline");
            let title = body.get("title").and_then(|v| v.as_str()).unwrap_or("Serial report");
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis();
            let safe_kind = if kind == "smoke" { "smoke" } else { "timeline" };
            let default_name = format!("{safe_kind}_{stamp}.html");
            let requested = body.get("outputPath").and_then(|v| v.as_str());
            let html = if kind == "smoke" {
                let result = body.get("result").cloned().unwrap_or(json!({}));
                crate::mcp_extra::render_smoke_html(title, &result)
            } else {
                let limit = body.get("limit").and_then(|v| v.as_u64()).map(|v| v as usize).unwrap_or(500);
                let active = state.active.lock().unwrap().clone();
                let messages = active.map(|id| state.manager.messages(&id, Some(limit))).unwrap_or_default();
                let meta = format!("{} frames", messages.len());
                crate::mcp_extra::render_timeline_html(title, &meta, &messages)
            };
            match crate::mcp_extra::write_report(requested, &default_name, &html) {
                Ok(path) => respond_json(request, 200, json!({ "ok": true, "htmlPath": path })),
                Err(err) => respond_json(request, classify_error(&err), json_error(err)),
            }
        }
        (Method::Post, "/api/capture") => {
            let body: Value = match read_json(&mut request) {
                Ok(v) => v,
                Err((code, err)) => return respond_json(request, code, json_error(err)),
            };
            let active = state.active.lock().unwrap().clone();
            let Some(id) = active else {
                return respond_json(request, 409, json_error("Not connected"));
            };
            match crate::capture::capture(&state.manager, &id, &body) {
                Ok(result) => respond_json(request, 200, result),
                Err(err) => respond_json(request, classify_error(&err), json_error(err)),
            }
        }
        (Method::Post, "/api/signals") => {
            let body: Value = match read_json(&mut request) {
                Ok(v) => v,
                Err((code, err)) => return respond_json(request, code, json_error(err)),
            };
            let active = state.active.lock().unwrap().clone();
            let Some(id) = active else {
                return respond_json(request, 409, json_error("Not connected"));
            };
            let brk = body.get("break").and_then(|v| v.as_bool());
            let dtr = body.get("dtr").and_then(|v| v.as_bool());
            let rts = body.get("rts").and_then(|v| v.as_bool());
            match state.manager.set_signals(&id, brk, dtr, rts) {
                Ok(()) => respond_json(request, 200, json!({ "ok": true, "signals": body })),
                Err(err) => respond_json(request, classify_error(&err), json_error(err)),
            }
        }
        (Method::Post, "/api/config") => {
            let body: Value = match read_json(&mut request) {
                Ok(v) => v,
                Err((code, err)) => return respond_json(request, code, json_error(err)),
            };
            let active = state.active.lock().unwrap().clone();
            let Some(id) = active else {
                return respond_json(request, 409, json_error("Not connected"));
            };
            match state.reconfigure_connection(&id, &body) {
                Ok(info) => respond_json(request, 200, json!({ "ok": true, "info": info })),
                Err(err) => respond_json(request, classify_error(&err), json_error(err)),
            }
        }
        (Method::Post, "/api/detach") => {
            let _op = state.conn_op_lock.lock().unwrap();
            let prev = state.active.lock().unwrap().take();
            *state.owns_port.lock().unwrap() = false;
            state.frames.lock().unwrap().clear();
            state.broadcast_close(prev.as_deref());
            respond_json(request, 200, json!({ "ok": true, "detached": true, "closedPort": false }))
        }
        (Method::Post, "/api/disconnect") => {
            let _op = state.conn_op_lock.lock().unwrap();
            let active = state.active.lock().unwrap().take();
            let owned = *state.owns_port.lock().unwrap();
            *state.owns_port.lock().unwrap() = false;
            state.frames.lock().unwrap().clear();
            if let Some(ref id) = active {
                state.monitors.stop_if_running(id);
                state.orchestrator.detach_connection(id);
            }
            state.broadcast_close(active.as_deref());
            if let Some(id) = active {
                if owned {
                    let _ = state.manager.close(&id);
                }
            }
            respond_json(request, 200, json!({ "ok": true, "closedPort": owned }))
        }
        (Method::Get, "/events/stream") => {
            let params = parse_query(&query);
            let since_seq = params.get("sinceSeq").and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
            let conn_filter = params.get("connectionId").cloned().or_else(|| state.active.lock().unwrap().clone());
            // Subscribe before snapshotting frames so no live frame is lost between replay and stream.
            let rx = state.subscribe_sse();
            let mut initial = String::from("retry: 2000\n\n");
            let mut max_replayed_seq = since_seq;
            {
                let frames = state.frames.lock().unwrap();
                for f in frames.iter() {
                    let seq = f.get("seq").and_then(|v| v.as_u64()).unwrap_or(0);
                    if seq <= since_seq { continue; }
                    if let Some(ref cid) = conn_filter {
                        if f.get("connectionId").and_then(|v| v.as_str()) != Some(cid.as_str()) {
                            continue;
                        }
                    }
                    if seq > max_replayed_seq {
                        max_replayed_seq = seq;
                    }
                    if let Ok(text) = serde_json::to_string(f) {
                        initial.push_str(&format!("id: {seq}\nevent: frame\ndata: {text}\n\n"));
                    }
                }
            }
            let body = SseBody {
                rx,
                pending: initial.into_bytes(),
                min_seq: max_replayed_seq,
                conn_filter,
            };
            // data_length: None → chunked transfer, which is what SSE needs.
            let headers = vec![
                header("Content-Type", "text/event-stream; charset=utf-8"),
                header("Cache-Control", "no-cache, no-transform"),
                header("Connection", "keep-alive"),
            ];
            request.respond(Response::new(StatusCode(200), headers, Box::new(body), None, None))
        }
        (Method::Get, path) if path == "/" || path == "/index.html" => serve_file(request, "index.html"),
        (Method::Get, path) if path.starts_with("/static/") => {
            let rel = path.trim_start_matches("/static/").to_string();
            serve_file(request, &rel)
        }
        _ => respond_json(request, 404, json_error(format!("Not found: {path}"))),
    }
}

fn resolve_public_dir() -> std::path::PathBuf {
    if let Ok(val) = std::env::var("UART_PUBLIC_DIR") {
        let p = std::path::PathBuf::from(val);
        if p.is_dir() { return p; }
    }
    let mut candidates = vec![
        std::path::PathBuf::from("dist/hub/public"),
        std::path::PathBuf::from("src/hub/public"),
    ];
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("public"));
            candidates.push(dir.join("../../dist/hub/public"));
            candidates.push(dir.join("../../src/hub/public"));
            // Installed as optional platform package next to host serialkit package:
            // node_modules/serialkit-uartd-<os>-<arch>/uartd
            candidates.push(dir.join("../serialkit/dist/hub/public"));
        }
    }
    candidates.into_iter().find(|p| p.is_dir()).unwrap_or_else(|| {
        std::path::PathBuf::from("dist/hub/public")
    })
}

/// Built-in Web Console assets compiled directly into `uartd` so standalone
/// single-file binaries and global npm installs always serve the UI even
/// without `dist/hub/public` on disk.
fn embedded_public_asset(rel: &str) -> Option<(&'static [u8], &'static str)> {
    match rel {
        "index.html" => Some((
            include_bytes!("../../src/hub/public/index.html"),
            "text/html; charset=utf-8",
        )),
        "app.js" => Some((
            include_bytes!("../../src/hub/public/app.js"),
            "text/javascript; charset=utf-8",
        )),
        "uart-ui.js" => Some((
            include_bytes!("../../src/hub/public/uart-ui.js"),
            "text/javascript; charset=utf-8",
        )),
        _ => None,
    }
}

fn serve_file(request: tiny_http::Request, rel: &str) -> std::io::Result<()> {
    if rel.is_empty() || rel.contains("..") || rel.contains('\\') || rel.starts_with('/') {
        return respond_json(request, 403, json_error("Forbidden"));
    }
    let base = resolve_public_dir();
    if let Ok(canon_base) = std::fs::canonicalize(&base) {
        let candidate = canon_base.join(rel);
        if let Ok(canon_file) = std::fs::canonicalize(&candidate) {
            // Prevent path traversal outside publicDir (e.g. /static/../../package.json).
            if !canon_file.starts_with(&canon_base) {
                return respond_json(request, 403, json_error("Forbidden"));
            }
            if canon_file.is_file() {
                if let Ok(bytes) = std::fs::read(&canon_file) {
                    let mime = match canon_file.extension().and_then(|e| e.to_str()) {
                        Some("html") => "text/html; charset=utf-8",
                        Some("js") => "text/javascript; charset=utf-8",
                        Some("css") => "text/css; charset=utf-8",
                        Some("svg") => "image/svg+xml",
                        _ => "application/octet-stream",
                    };
                    return request
                        .respond(Response::from_data(bytes).with_header(header("Content-Type", mime)));
                }
            }
        }
    }
    if let Some((bytes, mime)) = embedded_public_asset(rel) {
        return request
            .respond(Response::from_data(bytes.to_vec()).with_header(header("Content-Type", mime)));
    }
    respond_json(request, 404, json_error("Not found"))
}

fn header_value<'a>(request: &'a tiny_http::Request, name: &str) -> Option<&'a str> {
    request
        .headers()
        .iter()
        .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str().trim())
}

fn is_allowed_host(host: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    if h.is_empty() {
        return false;
    }
    let bare = if let Some(rest) = h.strip_prefix('[') {
        match rest.split_once(']') {
            Some((inner, _)) => inner,
            None => return false,
        }
    } else {
        h.split(':').next().unwrap_or("")
    };
    matches!(bare, "127.0.0.1" | "localhost" | "::1")
}

fn is_allowed_origin(origin: &str) -> bool {
    let o = origin.trim().to_ascii_lowercase();
    if o.starts_with("dsh-app://") {
        return true;
    }
    let rest = o
        .strip_prefix("http://")
        .or_else(|| o.strip_prefix("https://"));
    let Some(authority) = rest else {
        return false;
    };
    // Reject paths/userinfo in Origin header.
    if authority.contains('/') || authority.contains('@') {
        return false;
    }
    is_allowed_host(authority)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn check_request_security(
    request: &tiny_http::Request,
    state: &HubState,
    method: &Method,
    path: &str,
) -> Result<(), (u16, String)> {
    // 1. Defend against DNS rebinding on loopback bindings.
    if state.loopback_only {
        if let Some(host) = header_value(request, "Host") {
            if !is_allowed_host(host) {
                return Err((403, format!("Forbidden Host header: {host}")));
            }
        }
    }

    // 2. Defend against cross-site browser CSRF.
    if let Some(sfs) = header_value(request, "Sec-Fetch-Site") {
        if sfs.eq_ignore_ascii_case("cross-site") {
            return Err((403, "Forbidden cross-site request".into()));
        }
    }
    if let Some(origin) = header_value(request, "Origin") {
        if !is_allowed_origin(origin) {
            return Err((403, format!("Forbidden Origin: {origin}")));
        }
    }

    // 3. Require application/json on mutating requests so simple cross-origin
    //    forms / text/plain POSTs are rejected before touching any state.
    if matches!(method, Method::Post | Method::Put | Method::Patch) {
        let ct = header_value(request, "Content-Type").unwrap_or("");
        let ct_lower = ct.to_ascii_lowercase();
        if ct_lower.starts_with("text/plain")
            || ct_lower.starts_with("application/x-www-form-urlencoded")
            || ct_lower.starts_with("multipart/form-data")
        {
            return Err((415, "Content-Type must be application/json".into()));
        }
        let body_len = request.body_length().unwrap_or(0);
        if body_len > 0 && !ct_lower.starts_with("application/json") {
            return Err((415, "Content-Type must be application/json".into()));
        }
    }

    // 4. Optional Bearer token auth (mandatory whenever bound to a non-loopback host).
    if let Some(expected) = &state.auth_token {
        if path.starts_with("/api/") || path.starts_with("/events/") {
            let provided = header_value(request, "Authorization")
                .and_then(|v| v.strip_prefix("Bearer ").or_else(|| v.strip_prefix("bearer ")))
                .unwrap_or("");
            if !constant_time_eq(provided.as_bytes(), expected.as_bytes()) {
                return Err((401, "Unauthorized".into()));
            }
        }
    }

    Ok(())
}

fn classify_error(err: &str) -> u16 {
    let lower = err.to_ascii_lowercase();
    if lower.contains("already in progress")
        || lower.contains("already running")
        || lower.contains("not open")
        || lower.contains("not connected")
    {
        409
    } else if lower.contains("unknown orchestrator profile")
        || lower.contains("not in profile")
        || lower.contains("not found")
    {
        404
    } else if lower.contains("invalid")
        || lower.contains("required")
        || lower.contains("output path")
        || lower.contains("extension")
    {
        400
    } else {
        500
    }
}

fn read_json(request: &mut tiny_http::Request) -> Result<Value, (u16, String)> {
    let mut raw = Vec::new();
    request
        .as_reader()
        .take((MAX_JSON_BODY + 1) as u64)
        .read_to_end(&mut raw)
        .map_err(|e| (400, e.to_string()))?;
    if raw.len() > MAX_JSON_BODY {
        return Err((413, "Request body exceeds 1 MB limit".into()));
    }
    let body = String::from_utf8(raw).map_err(|e| (400, format!("Invalid UTF-8 body: {e}")))?;
    if body.trim().is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str(&body).map_err(|e| (400, format!("Invalid JSON body: {e}")))
}

fn respond_json(request: tiny_http::Request, status: u16, body: Value) -> std::io::Result<()> {
    let text = body.to_string();
    let response = Response::from_string(text)
        .with_status_code(StatusCode(status))
        .with_header(header("Content-Type", "application/json; charset=utf-8"))
        .with_header(header("Cache-Control", "no-store"));
    request.respond(response)
}

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("valid header")
}

fn parse_query(query: &str) -> std::collections::HashMap<String, String> {
    query
        .split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| {
            let mut parts = pair.splitn(2, '=');
            let key = parts.next().unwrap_or("").to_string();
            let value = parts.next().unwrap_or("").to_string();
            (key, urldecode(&value))
        })
        .collect()
}

fn urldecode(value: &str) -> String {
    let mut out: Vec<u8> = Vec::with_capacity(value.len());
    let bytes = value.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
                if let Ok(byte) = u8::from_str_radix(hex, 16) {
                    out.push(byte);
                    i += 3;
                    continue;
                }
                out.push(b'%');
                i += 1;
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Direction, SerialMessage};

    #[test]
    fn urldecode_handles_utf8_percent_encoding() {
        assert_eq!(urldecode("%E4%B8%AD%E6%96%87+test%20%21"), "中文 test !");
    }

    #[test]
    fn hub_state_buffers_frames_and_caps_replay_and_history() {
        let manager = SerialManager::new();
        let profiles = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..").join("src").join("orchestrator").join("profiles");
        let state = HubState::new(manager.clone(), &profiles);
        let rx = state.subscribe_sse();

        for i in 0..2500u32 {
            manager.emit_message(SerialMessage {
                timestamp: now_iso(),
                connection_id: "c-sim".into(),
                data: format!("FRAME-{i}"),
                raw: format!("{:04X}", i),
                length: 2,
                direction: if i % 5 == 0 { Direction::Tx } else { Direction::Rx },
            });
        }

        // Wait briefly for the bridge thread to process all 2500 emitted messages.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while state.seq.load(Ordering::Relaxed) < 2500 && std::time::Instant::now() < deadline {
            thread::sleep(std::time::Duration::from_millis(5));
        }

        assert_eq!(state.seq.load(Ordering::Relaxed), 2500, "every emitted frame gets a monotonic seq");
        let frames_len = state.frames.lock().unwrap().len();
        assert!(frames_len <= state.max_frames + 256, "replay buffer must be capped: {frames_len}");
        assert_eq!(state.history.lock().unwrap().len(), 2500, "history retains full burst under max_history");

        // Verify SSE subscriber received frames in order.
        let first = rx.recv_timeout(std::time::Duration::from_secs(1)).expect("SSE frame");
        assert!(first.block.contains("event: frame") && first.block.contains("FRAME-0"), "got: {}", first.block);
    }

    #[test]
    fn hub_sse_broadcast_close_and_orchestrator_summary() {
        let manager = SerialManager::new();
        let state = HubState::new(manager, std::path::Path::new("."));
        let rx = state.subscribe_sse();

        state.broadcast_orchestrator(
            &OrchestratorEvent::SmokeDone {
                profile: "frame-demo".into(),
                pass: 2,
                fail: 0,
                report: 1,
                elapsed_ms: 123,
            },
            Some("c1"),
        );
        let ev = rx.recv_timeout(std::time::Duration::from_secs(1)).unwrap();
        assert!(ev.block.contains("\"kind\":\"smoke-done\""));
        assert!(ev.block.contains("\"summary\""));
        assert!(ev.block.contains("\"passed\":2"));
        assert!(ev.block.contains("\"allPassed\":true"));

        state.broadcast_close(Some("c1"));
        let bye = rx.recv_timeout(std::time::Duration::from_secs(1)).unwrap();
        assert!(bye.block.contains("event: close") && bye.block.contains("\"connectionId\":\"c1\""));
    }

    #[test]
    fn host_and_origin_validation_blocks_rebinding_and_csrf() {
        assert!(is_allowed_host("127.0.0.1:8787"));
        assert!(is_allowed_host("localhost:8787"));
        assert!(is_allowed_host("[::1]:8787"));
        assert!(!is_allowed_host("evil.com"));
        assert!(!is_allowed_host("127.0.0.1.evil.com:8787"));

        assert!(is_allowed_origin("http://127.0.0.1:8787"));
        assert!(is_allowed_origin("http://localhost:3000"));
        assert!(is_allowed_origin("dsh-app://local"));
        assert!(!is_allowed_origin("https://evil.com"));
        assert!(!is_allowed_origin("http://127.0.0.1@evil.com"));
    }

    #[test]
    fn embedded_public_assets_are_bundled() {
        let (html, mime) = embedded_public_asset("index.html").expect("index.html embedded");
        assert!(mime.starts_with("text/html"));
        assert!(std::str::from_utf8(html).unwrap().contains("SerialKit"));
        assert!(embedded_public_asset("app.js").is_some());
        assert!(embedded_public_asset("uart-ui.js").is_some());
        assert!(embedded_public_asset("../package.json").is_none());
    }
}
