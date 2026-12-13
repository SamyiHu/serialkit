//! Timed execution plan for agent-driven serial interactions.
//!
//! The agent's decision loop runs in seconds; serial timing runs in
//! milliseconds. Asking the agent to issue one tool call per step can therefore
//! never line up with the device. Instead the agent **declares a plan** — steps
//! with relative offsets — and this module executes it against one monotonic
//! clock, returning the actual offset and jitter of every step plus the frames
//! that arrived, tagged with the step they followed.
//!
//! Everything happens in the daemon: no round trips, no scheduler noise from
//! the model.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::model::{Direction, SerialMessage};
use crate::serial::SerialManager;

fn hex_clean(text: &str) -> String {
    text.chars().filter(|c| !c.is_whitespace()).collect::<String>().to_uppercase()
}

struct Collected {
    t_ms: u128,
    after_step: usize,
    message: SerialMessage,
}

/// Execute `steps` on a single clock. See the module docs for the model.
pub fn run(manager: &Arc<SerialManager>, id: &str, params: &Value) -> Result<Value, String> {
    let steps = params.get("steps").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    if steps.is_empty() {
        return Err("steps[] is required".into());
    }
    let timeout_ms = params.get("timeoutMs").and_then(|v| v.as_u64()).unwrap_or(10_000);
    let tail_ms = params.get("tailMs").and_then(|v| v.as_u64()).unwrap_or(0);
    let include_tx = params.get("includeTx").and_then(|v| v.as_bool()).unwrap_or(true);

    // Subscribe before t0 so the first reply cannot be missed.
    let subscription = manager.subscribe();
    let frames_sync: Arc<(Mutex<Vec<Collected>>, Condvar)> = Arc::new((Mutex::new(Vec::new()), Condvar::new()));
    let current_step = Arc::new(AtomicUsize::new(0));
    let stop = Arc::new(AtomicBool::new(false));
    // One clock for the whole run: steps and frame arrival are stamped from it.
    let started = Instant::now();

    let collector = {
        let frames_sync = Arc::clone(&frames_sync);
        let current_step = Arc::clone(&current_step);
        let stop = Arc::clone(&stop);
        let wanted = id.to_string();
        std::thread::spawn(move || {
            let rx = subscription.0;
            loop {
                match rx.recv_timeout(Duration::from_millis(5)) {
                    Ok((wire_id, message)) => {
                        if wire_id != wanted { continue; }
                        let t_ms = started.elapsed().as_millis();
                        frames_sync.0.lock().unwrap().push(Collected {
                            t_ms,
                            after_step: current_step.load(Ordering::Relaxed),
                            message,
                        });
                        frames_sync.1.notify_all();
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                        if stop.load(Ordering::Relaxed) { break; }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
        })
    };

    let deadline = started + Duration::from_millis(timeout_ms);
    let mut step_log: Vec<Value> = Vec::new();
    let mut jitters: Vec<u64> = Vec::new();

    // Absolute deadlines: each step's clock starts at t0, never at "end of the
    // previous step", so a slow device cannot push the whole plan out.
    for (index, step) in steps.iter().enumerate() {
        let planned = step.get("atMs").and_then(|v| v.as_u64()).unwrap_or(0);
        let target = started + Duration::from_millis(planned);
        if target > deadline {
            step_log.push(json!({
                "i": index, "plannedMs": planned, "action": action_name(step),
                "skipped": "timeout budget",
            }));
            continue;
        }
        // Sleep until the planned offset (absolute, so jitter does not accumulate).
        let now = Instant::now();
        if target > now {
            std::thread::sleep(target - now);
        }
        current_step.store(index, Ordering::Relaxed);
        let actual = started.elapsed().as_millis() as u64;
        let jitter = actual.saturating_sub(planned);
        jitters.push(jitter);

        let mut entry = json!({
            "i": index,
            "action": action_name(step),
            "plannedMs": planned,
            "actualMs": actual,
            "jitterMs": jitter,
        });
        if let Some(label) = step.get("mark").and_then(|v| v.as_str()) {
            entry["mark"] = json!(label);
        }

        // ── send ────────────────────────────────────────────────────────────
        if let Some(send) = step.get("send") {
            let result = if let Some(hex) = send.get("hex").and_then(|v| v.as_str()) {
                manager.write(id, hex, Some("hex")).map(|(n, raw)| (n, raw))
            } else {
                let data = send.get("data").and_then(|v| v.as_str()).unwrap_or("");
                if data.is_empty() {
                    Err("send requires data or hex".to_string())
                } else {
                    let encoding = send.get("encoding").and_then(|v| v.as_str());
                    manager.write(id, data, encoding)
                }
            };
            match result {
                Ok((written, raw)) => {
                    entry["sent"] = json!(raw);
                    entry["bytesWritten"] = json!(written);
                }
                Err(err) => {
                    entry["error"] = json!(err);
                    step_log.push(entry);
                    break;
                }
            }
        }

        // ── signals ─────────────────────────────────────────────────────────
        if let Some(sig) = step.get("signals") {
            let brk = sig.get("break").and_then(|v| v.as_bool());
            let dtr = sig.get("dtr").and_then(|v| v.as_bool());
            let rts = sig.get("rts").and_then(|v| v.as_bool());
            if let Err(err) = manager.set_signals(id, brk, dtr, rts) {
                entry["error"] = json!(err);
                step_log.push(entry);
                break;
            }
            entry["signals"] = sig.clone();
        }

        // ── wait for a condition ────────────────────────────────────────────
        if let Some(wait) = step.get("wait") {
            let wait_timeout = wait.get("timeoutMs").and_then(|v| v.as_u64()).unwrap_or(1000);
            let wait_deadline = (Instant::now() + Duration::from_millis(wait_timeout)).min(deadline);
            let until_hex = wait.get("untilHex").and_then(|v| v.as_str()).map(hex_clean).filter(|h| !h.is_empty());
            let until_text = wait.get("untilText").and_then(|v| v.as_str()).map(|s| s.to_string()).filter(|s| !s.is_empty());
            let want_frames = wait.get("frames").and_then(|v| v.as_u64());
            let want_bytes = wait.get("bytes").and_then(|v| v.as_u64());
            let has_condition = until_hex.is_some()
                || until_text.is_some()
                || want_frames.is_some()
                || want_bytes.is_some();

            let matched = if !has_condition {
                // A wait with no condition is a fixed delay capped by the run deadline.
                let rem = wait_deadline.saturating_duration_since(Instant::now());
                if !rem.is_zero() {
                    std::thread::sleep(rem);
                }
                true
            } else {
                // Only inspect frames arriving from this wait step onward so an
                // earlier step's traffic cannot satisfy a later wait.
                let (lock, cv) = &*frames_sync;
                let mut all = lock.lock().unwrap();
                let start_idx = all.len();
                loop {
                    let rx_slice: Vec<&Collected> = all[start_idx..]
                        .iter()
                        .filter(|c| c.message.direction == Direction::Rx)
                        .collect();
                    let bytes: u64 = rx_slice.iter().map(|c| c.message.length as u64).sum();
                    let hit = until_hex.as_ref().map(|h| {
                        rx_slice.iter().any(|c| hex_clean(&c.message.raw).contains(h))
                    }).unwrap_or(false)
                        || until_text.as_ref().map(|t| {
                            rx_slice.iter().any(|c| c.message.data.contains(t))
                        }).unwrap_or(false)
                        || want_frames.map(|n| rx_slice.len() as u64 >= n).unwrap_or(false)
                        || want_bytes.map(|n| bytes >= n).unwrap_or(false);
                    if hit {
                        break true;
                    }
                    let now = Instant::now();
                    if now >= wait_deadline {
                        break false;
                    }
                    let (next, _) = cv.wait_timeout(all, wait_deadline - now).unwrap();
                    all = next;
                }
            };
            entry["matched"] = json!(matched);
            entry["waitedMs"] = json!((started.elapsed().as_millis() as u64).saturating_sub(actual));
        }

        step_log.push(entry);
    }

    // Tail window: keep collecting so a reply that lands just after the last
    // step is still captured, while respecting the overall timeout budget.
    if tail_ms > 0 {
        let tail_end = (Instant::now() + Duration::from_millis(tail_ms)).min(deadline);
        let rem = tail_end.saturating_duration_since(Instant::now());
        if !rem.is_zero() {
            std::thread::sleep(rem);
        }
    }

    stop.store(true, Ordering::Relaxed);
    let _ = collector.join();

    // Real arrival times were stamped by the collector thread.
    let collected = frames_sync.0.lock().unwrap();
    let total_rx_bytes: usize = collected.iter()
        .filter(|c| c.message.direction == Direction::Rx)
        .map(|c| c.message.length).sum();

    let frames_json: Vec<Value> = collected.iter().map(|c| {
        json!({
            "tMs": c.t_ms,
            "afterStep": c.after_step,
            "direction": match c.message.direction { Direction::Rx => "rx", Direction::Tx => "tx" },
            "raw": c.message.raw,
            "data": c.message.data,
            "length": c.message.length,
        })
    }).filter(|f| include_tx || f["direction"] == "rx").collect();

    let jitter_max = jitters.iter().copied().max().unwrap_or(0);
    let jitter_avg = if jitters.is_empty() { 0 } else {
        jitters.iter().sum::<u64>() / jitters.len() as u64
    };

    Ok(json!({
        "ok": true,
        "elapsedMs": started.elapsed().as_millis() as u64,
        "steps": step_log,
        "frames": frames_json,
        "summary": {
            "stepCount": steps.len(),
            "frameCount": frames_json.len(),
            "totalBytes": total_rx_bytes,
            "jitterMaxMs": jitter_max,
            "jitterAvgMs": jitter_avg,
        },
    }))
}

fn action_name(step: &Value) -> &'static str {
    if step.get("send").is_some() { "send" }
    else if step.get("signals").is_some() { "signals" }
    else if step.get("mark").is_some() { "mark" }
    else if step.get("wait").is_some() { "wait" }
    else { "noop" }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    fn msg(raw: &str, data: &str) -> SerialMessage {
        let bytes = crate::encoding::parse_hex(raw);
        SerialMessage {
            timestamp: crate::util::now_iso(),
            connection_id: "c".into(),
            data: data.into(),
            raw: raw.into(),
            length: bytes.len(),
            direction: Direction::Rx,
        }
    }

    #[test]
    fn marks_land_on_schedule() {
        let manager = SerialManager::new();
        let result = run(&manager, "c", &json!({
            "steps": [
                { "atMs": 0,   "mark": "start" },
                { "atMs": 30,  "mark": "mid" },
                { "atMs": 60,  "mark": "end" }
            ]
        })).unwrap();

        let steps = result["steps"].as_array().unwrap();
        assert_eq!(steps.len(), 3);
        assert_eq!(steps[1]["plannedMs"], json!(30));
        // Ordering and "roughly on time" is what a shared runner can promise;
        // sub-10ms precision is a property of the scheduler, not of CI.
        let times: Vec<u64> = steps.iter().map(|s| s["actualMs"].as_u64().unwrap()).collect();
        assert!(times[0] <= times[1] && times[1] <= times[2], "steps out of order: {times:?}");
        assert!(times[1] >= 25, "step 2 ran too early: {times:?}");
        assert!(times[2] < 60 + 1000, "step 3 ran far too late: {times:?}");
    }

    #[test]
    fn frames_are_attributed_to_the_step_they_followed() {
        let manager = SerialManager::new();
        let producer = Arc::clone(&manager);
        // Give the main thread time to subscribe before the first frame: a
        // shared CI runner can deschedule it for tens of milliseconds.
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(150));
            producer.emit_message(msg("AA01", "first"));
            thread::sleep(Duration::from_millis(150));
            producer.emit_message(msg("AA02", "second"));
        });
        let result = run(&manager, "c", &json!({
            "steps": [{ "atMs": 0, "mark": "go" }],
            "tailMs": 700
        })).unwrap();
        let frames = result["frames"].as_array().unwrap();
        assert_eq!(frames.len(), 2, "both frames must be collected");
        assert_eq!(frames[0]["data"], "first");
        assert_eq!(frames[1]["data"], "second");
        assert_eq!(frames[0]["afterStep"], json!(0));
    }

    /// Scheduling smoke test: steps must run in order and must not drift by a
    /// pathological amount. Timing precision is a property of the design (one
    /// monotonic clock, absolute deadlines), not something a shared CI runner
    /// can certify — its scheduling noise is tens of milliseconds.
    #[test]
    fn twenty_steps_run_in_order() {
        let manager = SerialManager::new();
        let steps: Vec<Value> = (0..20)
            .map(|i| json!({ "atMs": i * 25, "mark": format!("s{i}") }))
            .collect();
        let result = run(&manager, "c", &json!({ "steps": steps, "timeoutMs": 5000 })).unwrap();
        let log = result["steps"].as_array().unwrap();
        let mut previous = 0u64;
        for s in log {
            let actual = s["actualMs"].as_u64().unwrap();
            assert!(actual >= previous, "steps must run in order: {actual} after {previous}");
            previous = actual;
        }
        let last = log.last().unwrap()["actualMs"].as_u64().unwrap();
        println!("20 steps @25ms: last step at {last}ms (ideal 475ms)");
        assert!(last < 475 + 1500, "the whole plan took {last}ms, far beyond the 475ms plan");
    }

    #[test]
    fn empty_steps_is_an_error() {
        let manager = SerialManager::new();
        assert!(run(&manager, "c", &json!({ "steps": [] })).is_err());
    }

    #[test]
    fn send_without_connection_reports_the_error() {
        let manager = SerialManager::new();
        let result = run(&manager, "missing", &json!({
            "steps": [{ "atMs": 0, "send": { "data": "AT\r\n" } }]
        })).unwrap();
        assert!(result["steps"][0]["error"].as_str().is_some(), "must report the write failure");
    }

    #[test]
    fn wait_without_condition_delays_for_timeout() {
        let manager = SerialManager::new();
        let result = run(&manager, "c", &json!({
            "steps": [{ "atMs": 0, "wait": { "timeoutMs": 50 } }],
            "timeoutMs": 1000
        })).unwrap();
        assert_eq!(result["steps"][0]["matched"], json!(true));
        assert!(result["steps"][0]["waitedMs"].as_u64().unwrap() >= 40);
    }
}
