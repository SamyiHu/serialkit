//! Orchestrator manager — Rust port of `src/orchestrator/manager.ts` + the HubOrchestrator façade in
//! `src/hub/orchestrator-backend.ts`. Holds attached sessions keyed by connection id
//! and exposes profile/status/connect/disconnect/run/smoke to the Hub.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde_json::{json, Value};

use crate::orchestrator_engine::{checksum_of, OrchestratorSession};
use crate::model::{OrchestratorProfile, OrchestratorRunResult};
use crate::serial::SerialManager;

/// Progress event sent to the Hub while a smoke run is in progress.
#[derive(Clone, Debug)]
pub enum OrchestratorEvent {
    SmokeStart { profile: String, total: usize },
    SmokeStep { index: usize, total: usize, step: OrchestratorRunResult },
    SmokeDone { profile: String, pass: usize, fail: usize, report: usize, elapsed_ms: u64 },
}

struct BusyGuard<'a>(&'a AtomicBool);

impl Drop for BusyGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// Manager for one Hub: profiles + attached sessions.
pub struct OrchestratorManager {
    serial: Arc<SerialManager>,
    profiles: Vec<OrchestratorProfile>,
    sessions: Mutex<HashMap<String, Arc<OrchestratorSession>>>,
    busy: AtomicBool,
}

impl OrchestratorManager {
    /// Load profiles from a directory (the Hub passes src/orchestrator/profiles).
    pub fn new(serial: Arc<SerialManager>, profiles_dir: &std::path::Path) -> Arc<Self> {
        let profiles = load_profiles(profiles_dir);
        Arc::new(Self {
            serial,
            profiles,
            sessions: Mutex::new(HashMap::new()),
            busy: AtomicBool::new(false),
        })
    }

    pub fn profiles(&self) -> Vec<Value> {
        self.profiles.iter().map(|p| {
            json!({
                "name": p.name,
                "chip": p.chip,
                "description": p.description,
                "serial": {
                    "baudRate": p.serial.baud_rate,
                    "wiring": p.serial.wiring,
                },
                "frame": p.frame.as_ref().map(|f| json!({
                    "length": f.length, "checksumIndex": f.checksum_index, "checksum": f.checksum
                })).unwrap_or(Value::Null),
                "commands": p.commands.iter().map(|c| json!({
                    "name": c.name,
                    "title": c.title,
                    "fpgaSuitable": c.fpga_suitable.unwrap_or(false),
                })).collect::<Vec<_>>(),
                "smoke": p.smoke,
                "lowPower": p.low_power,
            })
        }).collect()
    }

    pub fn busy(&self) -> bool { self.busy.load(Ordering::Relaxed) }

    fn acquire_busy(&self) -> Result<BusyGuard<'_>, String> {
        if self.busy.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_err() {
            return Err("An orchestrator run is already in progress".into());
        }
        Ok(BusyGuard(&self.busy))
    }

    fn find_profile(&self, name: &str) -> Result<OrchestratorProfile, String> {
        self.profiles.iter().find(|p| p.name == name).cloned()
            .ok_or_else(|| format!("Unknown Orchestrator profile '{name}'. Available: {}",
                self.profiles.iter().map(|p| p.name.as_str()).collect::<Vec<_>>().join(", ")))
    }

    #[allow(dead_code)]
    pub fn has_session(&self, connection_id: &str) -> bool {
        self.sessions.lock().unwrap().contains_key(connection_id)
    }

    /// Detach any orchestrator session attached to `connection_id` without closing the port.
    pub fn detach_connection(&self, connection_id: &str) {
        if let Some(session) = self.sessions.lock().unwrap().remove(connection_id) {
            session.detach();
        }
    }

    /// Status shape matches Node `status()` in orchestrator-backend.ts.
    pub fn status(&self, connection_id: Option<String>) -> Value {
        let sessions = self.sessions.lock().unwrap();
        let s = match connection_id.as_ref() {
            Some(id) => sessions.get(id),
            None => sessions.values().find(|sess| self.serial.is_open(sess.connection_id())),
        };
        match s {
            None => json!({
                "connected": false,
                "profile": null,
                "chip": null,
                "connectionId": null,
                "port": null,
                "baudRate": null,
                "stats": null,
                "busy": self.busy(),
            }),
            Some(session) => {
                let p = session.profile();
                let cid = session.connection_id();
                let (frames_parsed, noise_bytes, frames_sent, raw_bytes_sent) = session.stats();
                let conn_info = self.serial.info(cid);
                let alive = conn_info.as_ref().map(|c| c.status == "open").unwrap_or(false);
                json!({
                    "connected": alive,
                    "profile": p.name,
                    "chip": p.chip,
                    "connectionId": cid,
                    "port": conn_info.as_ref().map(|c| c.config.path.clone()),
                    "baudRate": conn_info.as_ref().map(|c| c.config.baud_rate),
                    "stats": {
                        "framesParsed": frames_parsed,
                        "framesSent": frames_sent,
                        "rawBytesSent": raw_bytes_sent,
                        "noiseBytes": noise_bytes,
                    },
                    "busy": self.busy(),
                })
            }
        }
    }

    /// Attach an Orchestrator session to an existing connection (or open a new port when
    /// no connection id is supplied). Replaces an existing session when switching profiles.
    pub fn connect(
        &self,
        profile: &str,
        path: Option<&str>,
        baud_rate: Option<u32>,
        connection_id: Option<String>,
    ) -> Result<(String, bool), String> {
        let profile_def = self.find_profile(profile)?;
        // If the caller passed an active connection, validate it is open and attach (or switch profile).
        if let Some(id) = connection_id {
            if !self.serial.is_open(&id) {
                return Err(format!("connection {id} is not open"));
            }
            let mut sessions = self.sessions.lock().unwrap();
            let same_profile = sessions
                .get(&id)
                .map(|s| s.profile().name == profile_def.name)
                .unwrap_or(false);
            if !same_profile {
                if let Some(prev) = sessions.remove(&id) {
                    prev.detach();
                }
                let session = OrchestratorSession::attach(Arc::new(profile_def), id.clone(), self.serial.clone());
                sessions.insert(id.clone(), session);
            }
            return Ok((id, false));
        }
        let path = path.ok_or("path is required to open a Orchestrator port")?;
        let mut config = crate::model::SerialConfig::default();
        config.path = path.to_string();
        config.baud_rate = baud_rate.unwrap_or(profile_def.serial.baud_rate);
        config.data_bits = profile_def.serial.data_bits.unwrap_or(8);
        config.stop_bits = profile_def.serial.stop_bits.unwrap_or(1);
        config.parity = profile_def.serial.parity.clone().unwrap_or_else(|| "none".into());
        let (id, _info) = self.serial.open(config)?;
        let session = OrchestratorSession::attach(Arc::new(profile_def), id.clone(), self.serial.clone());
        self.sessions.lock().unwrap().insert(id.clone(), session);
        Ok((id, true))
    }

    pub fn disconnect(&self, connection_id: Option<String>, close_port: bool) -> Result<(), String> {
        let id = connection_id.ok_or("No active connection")?;
        let session = self.sessions.lock().unwrap().remove(&id);
        if let Some(s) = session { s.detach(); }
        if close_port { self.serial.close(&id)?; }
        Ok(())
    }

    fn require_session(&self, connection_id: Option<String>) -> Result<Arc<OrchestratorSession>, String> {
        let id = connection_id.ok_or("No Orchestrator session. Connect a profile first.")?;
        self.sessions.lock().unwrap().get(&id).cloned()
            .ok_or_else(|| format!("No Orchestrator session on {id}. Call orchestrator_connect first."))
    }

    pub fn run_command(&self, connection_id: Option<String>, name: &str) -> Result<OrchestratorRunResult, String> {
        let _guard = self.acquire_busy()?;
        let session = self.require_session(connection_id)?;
        let def = session.profile().commands.iter().find(|c| c.name == name)
            .cloned()
            .ok_or_else(|| format!("Command '{name}' not in profile '{}'. Available: {}",
                session.profile().name,
                session.profile().commands.iter().map(|c| c.name.as_str()).collect::<Vec<_>>().join(", ")))?;
        let started = Instant::now();
        let out = session.run_actions(&def.actions, None)?;
        Ok(session.judge(&def, &out, started))
    }

    /// Run the profile smoke sequence, emitting progress events.
    pub fn run_smoke(
        &self,
        connection_id: Option<String>,
        include_low_power: bool,
        on_event: &dyn Fn(OrchestratorEvent),
    ) -> Result<Value, String> {
        let session = self.require_session(connection_id)?;
        let _guard = self.acquire_busy()?;
        let started = Instant::now();
        let p = session.profile();
        let mut names = p.smoke.clone();
        if include_low_power { names.extend(p.low_power.clone()); }
        let planned: Vec<&String> = names.iter().filter(|n| p.commands.iter().any(|c| &c.name == *n)).collect();
        on_event(OrchestratorEvent::SmokeStart { profile: p.name.clone(), total: planned.len() });

        let mut steps: Vec<OrchestratorRunResult> = Vec::new();
        for (i, name) in planned.iter().enumerate() {
            let def = p.commands.iter().find(|c| &c.name == *name).unwrap();
            let t0 = Instant::now();
            let out = session.run_actions(&def.actions, None)?;
            let result = session.judge(def, &out, t0);
            steps.push(result.clone());
            on_event(OrchestratorEvent::SmokeStep { index: i, total: planned.len(), step: result });
        }
        let pass = steps.iter().filter(|s| s.verdict == "PASS").count();
        let fail = steps.iter().filter(|s| s.verdict == "FAIL" || s.verdict == "TIMEOUT").count();
        let report = steps.len() - pass - fail;
        let elapsed_ms = started.elapsed().as_millis() as u64;
        on_event(OrchestratorEvent::SmokeDone { profile: p.name.clone(), pass, fail, report, elapsed_ms });

        Ok(json!({
            "profile": p.name,
            "steps": steps,
            "passed": pass,
            "failed": fail,
            "report": report,
            "allPassed": fail == 0 && pass > 0,
            "elapsedMs": elapsed_ms,
        }))
    }

    /// Run a free-form action sequence (the `sequence` tool action).
    ///
    /// Mirrors the Node `orchestrator_sequence` engine: budget, poll loops, repeats,
    /// step logging and signal restore all live in `orchestrator_sequence`.
    pub fn run_sequence(
        &self,
        connection_id: Option<String>,
        actions: &[Value],
        options: &Value,
    ) -> Result<Value, String> {
        let session = self.require_session(connection_id)?;
        let _guard = self.acquire_busy()?;
        crate::orchestrator_sequence::run_sequence(&session, actions, options)
    }

    /// Utility used by checksum tests and the HTTP layer to explain a frame.
    pub fn checksum_of(bytes: &[u8], index: usize, algorithm: &str) -> u8 {
        checksum_of(bytes, index, algorithm)
    }
}

const EMBEDDED_PROFILES: &[(&str, &str)] = &[
    ("frame-demo.json", include_str!("../../src/orchestrator/profiles/frame-demo.json")),
    ("text-console.json", include_str!("../../src/orchestrator/profiles/text-console.json")),
];

fn parse_valid_profile(label: &str, text: &str) -> Option<OrchestratorProfile> {
    match serde_json::from_str::<OrchestratorProfile>(text) {
        Ok(profile) => {
            if let Some(f) = &profile.frame {
                if f.length == 0 || f.checksum_index >= f.length {
                    eprintln!(
                        "orchestrator: skipped {label}: invalid frame descriptor (length={}, checksumIndex={})",
                        f.length, f.checksum_index
                    );
                    return None;
                }
            }
            Some(profile)
        }
        Err(err) => {
            eprintln!("orchestrator: skipped {label}: {err}");
            None
        }
    }
}

/// Load every `*.json` profile from a directory, falling back to the built-in
/// demo profiles embedded in the binary when the directory is missing or empty.
pub fn load_profiles(dir: &std::path::Path) -> Vec<OrchestratorProfile> {
    let mut out = Vec::new();
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") { continue; }
            match std::fs::read_to_string(&path) {
                Ok(text) => {
                    if let Some(profile) = parse_valid_profile(&path.display().to_string(), &text) {
                        out.push(profile);
                    }
                }
                Err(err) => eprintln!("orchestrator: skipped {}: {err}", path.display()),
            }
        }
    }
    if out.is_empty() {
        for (name, text) in EMBEDDED_PROFILES {
            if let Some(profile) = parse_valid_profile(name, text) {
                out.push(profile);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn load_profiles_falls_back_to_embedded_when_dir_missing() {
        let missing = std::env::temp_dir().join("serialkit-nonexistent-profiles-dir");
        let profiles = load_profiles(&missing);
        assert!(profiles.len() >= 2, "expected built-in embedded profiles, got {}", profiles.len());
        assert!(profiles.iter().any(|p| p.name == "frame-demo"));
        assert!(profiles.iter().any(|p| p.name == "text-console"));
    }
}
