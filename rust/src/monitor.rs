//! File-log monitors, shared by the MCP server and the HTTP hub.
//!
//! A monitor subscribes to the frame stream of one connection and appends every
//! frame to a log file until it is stopped. Keeping the registry here means the
//! daemon's two front-ends behave identically instead of each having its own
//! half-implementation.

use std::collections::HashMap;
use std::io::Write;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::serial::SerialManager;

struct Entry {
    log_path: String,
    started: Instant,
    count: Arc<AtomicU64>,
    stop: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
}

pub struct MonitorRegistry {
    entries: Mutex<HashMap<String, Entry>>,
}

impl MonitorRegistry {
    pub fn new() -> Arc<Self> {
        Arc::new(Self { entries: Mutex::new(HashMap::new()) })
    }

    /// Start logging `connection_id` to `log_path` (generated when absent).
    /// Confines the output path to the allowed logs/temp directory.
    pub fn start(
        &self,
        manager: &Arc<SerialManager>,
        connection_id: &str,
        log_path: Option<&str>,
    ) -> Result<String, String> {
        let mut guard = self.entries.lock().unwrap();
        if guard.contains_key(connection_id) {
            return Err("Monitor already running; stop it first".into());
        }
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let default_name = format!("serial_{connection_id}_{stamp}.log");
        let resolved = crate::util::safe_output_path(log_path, "logs", &default_name, &["log", "txt"])?;
        let path = resolved.to_string_lossy().into_owned();
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&resolved)
            .map_err(|e| format!("cannot open log {path}: {e}"))?;
        let _ = writeln!(file, "=== Serial Monitor Started ===");
        let _ = writeln!(file, "Connection: {connection_id}");
        let _ = writeln!(file, "Time: {}", crate::util::now_iso());

        let stop = Arc::new(AtomicBool::new(false));
        let count = Arc::new(AtomicU64::new(0));
        let subscription = manager.subscribe();
        let wanted = connection_id.to_string();
        let thread_stop = Arc::clone(&stop);
        let thread_count = Arc::clone(&count);

        let handle = std::thread::spawn(move || {
            let rx = subscription.0;
            while !thread_stop.load(Ordering::Relaxed) {
                match rx.recv_timeout(Duration::from_millis(50)) {
                    Ok((wire_id, message)) if wire_id == wanted => {
                        let dir = match message.direction {
                            crate::model::Direction::Rx => "RX",
                            crate::model::Direction::Tx => "TX",
                        };
                        let _ = writeln!(file, "{} {} {} {}", message.timestamp, dir, message.raw, message.data);
                        let _ = file.flush();
                        thread_count.fetch_add(1, Ordering::Relaxed);
                    }
                    Ok(_) => {}
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
            let _ = writeln!(file, "=== Monitor Stopped ===");
            let _ = file.flush();
        });

        guard.insert(connection_id.to_string(), Entry {
            log_path: path.clone(),
            started: Instant::now(),
            count,
            stop,
            handle: Some(handle),
        });
        Ok(path)
    }

    pub fn stop(&self, connection_id: &str) -> Result<Value, String> {
        let mut entry = {
            let mut guard = self.entries.lock().unwrap();
            guard.remove(connection_id)
                .ok_or_else(|| "No monitor running for this connection".to_string())?
        };
        entry.stop.store(true, Ordering::Relaxed);
        if let Some(handle) = entry.handle.take() {
            let _ = handle.join();
        }
        Ok(json!({
            "logPath": entry.log_path,
            "messageCount": entry.count.load(Ordering::Relaxed),
            "durationMs": entry.started.elapsed().as_millis() as u64,
        }))
    }

    /// Stop a monitor if one is running for `connection_id` (used on port close/disconnect).
    pub fn stop_if_running(&self, connection_id: &str) {
        let _ = self.stop(connection_id);
    }

    /// Stop every running monitor cleanly (used on daemon shutdown).
    #[allow(dead_code)]
    pub fn stop_all(&self) {
        let ids: Vec<String> = self.entries.lock().unwrap().keys().cloned().collect();
        for id in ids {
            let _ = self.stop(&id);
        }
    }

    pub fn status(&self, connection_id: &str) -> Option<Value> {
        let guard = self.entries.lock().unwrap();
        guard.get(connection_id).map(|entry| {
            json!({
                "active": true,
                "logPath": entry.log_path,
                "messageCount": entry.count.load(Ordering::Relaxed),
                "durationMs": entry.started.elapsed().as_millis() as u64,
            })
        })
    }
}
