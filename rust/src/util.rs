//! Small helpers shared by the modules.

use std::path::{Component, Path, PathBuf};

use chrono::Utc;

/// ISO-8601 UTC timestamp, same shape the Node build emitted.
pub fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Monotonic counter helper for request ids.
pub fn json_error(message: impl Into<String>) -> serde_json::Value {
    serde_json::json!({ "ok": false, "error": message.into() })
}

#[allow(dead_code)]
pub fn json_ok() -> serde_json::Value {
    serde_json::json!({ "ok": true })
}

/// Resolve the directory holding shipped orchestrator profiles.
/// Shared by both `uartd hub` and `uartd stdio` so prebuilt npm binaries always
/// locate profiles relative to the working directory or executable.
pub fn resolve_profiles_dir() -> PathBuf {
    for key in ["UART_ORCHESTRATOR_PROFILES", "UART_Orchestrator_PROFILES"] {
        if let Some(val) = std::env::var_os(key) {
            let p = PathBuf::from(val);
            if p.is_dir() {
                return p;
            }
        }
    }
    let mut candidates = vec![
        PathBuf::from("dist/orchestrator/profiles"),
        PathBuf::from("src/orchestrator/profiles"),
    ];
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("orchestrator/profiles"));
            candidates.push(dir.join("../../dist/orchestrator/profiles"));
            candidates.push(dir.join("../../src/orchestrator/profiles"));
            // Installed as optional platform package next to host serialkit package:
            // node_modules/serialkit-uartd-<os>-<arch>/uartd
            candidates.push(dir.join("../serialkit/dist/orchestrator/profiles"));
        }
    }
    candidates.push(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("src")
            .join("orchestrator")
            .join("profiles"),
    );
    candidates
        .into_iter()
        .find(|p| p.is_dir())
        .unwrap_or_else(|| PathBuf::from("dist/orchestrator/profiles"))
}

fn default_output_root(subdir: &str) -> PathBuf {
    if let Some(val) = std::env::var_os("UART_OUTPUT_DIR") {
        if !val.is_empty() {
            return PathBuf::from(val).join(subdir);
        }
    }
    if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
        if !home.is_empty() {
            return PathBuf::from(home).join(".mcp-uart").join(subdir);
        }
    }
    std::env::temp_dir().join("mcp-uart").join(subdir)
}

/// Resolve and confine an output file path (HTML reports, monitor logs) to an
/// allowed directory (the `~/.mcp-uart/<subdir>` root, `UART_OUTPUT_DIR`, or
/// the OS temp directory) with a whitelisted extension. Rejects `..` traversal,
/// NUL bytes, and symlinks escaping the allowed roots.
pub fn safe_output_path(
    requested: Option<&str>,
    subdir: &str,
    default_name: &str,
    allowed_exts: &[&str],
) -> Result<PathBuf, String> {
    let root = default_output_root(subdir);
    std::fs::create_dir_all(&root)
        .map_err(|e| format!("cannot create output directory {}: {e}", root.display()))?;
    let canon_root = std::fs::canonicalize(&root).unwrap_or_else(|_| root.clone());

    let Some(raw) = requested.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(canon_root.join(default_name));
    };
    if raw.contains('\0') {
        return Err("invalid output path: contains NUL byte".into());
    }

    let req = Path::new(raw);
    for comp in req.components() {
        if matches!(comp, Component::ParentDir) {
            return Err("invalid output path: '..' traversal is not allowed".into());
        }
    }

    let file_name = req
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty() && *s != "." && *s != "..")
        .ok_or_else(|| "invalid output path: missing file name".to_string())?;

    let ext = Path::new(file_name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    if !allowed_exts.iter().any(|allowed| *allowed == ext) {
        return Err(format!(
            "invalid output extension '.{ext}': expected one of {}",
            allowed_exts.join(", ")
        ));
    }

    // Bare filename (no directory separators) always goes inside the confined root.
    let target = if req.parent().map(|p| p.as_os_str().is_empty()).unwrap_or(true) {
        canon_root.join(file_name)
    } else {
        let abs = if req.is_absolute() {
            req.to_path_buf()
        } else {
            canon_root.join(req)
        };
        let parent = abs
            .parent()
            .ok_or_else(|| "invalid output path: missing parent directory".to_string())?;
        let canon_parent = std::fs::canonicalize(parent)
            .map_err(|_| "invalid output path: parent directory does not exist".to_string())?;

        let mut allowed_roots = vec![canon_root.clone()];
        if let Ok(canon_tmp) = std::fs::canonicalize(std::env::temp_dir()) {
            allowed_roots.push(canon_tmp);
        }
        if let Some(val) = std::env::var_os("UART_OUTPUT_DIR") {
            if let Ok(canon_env) = std::fs::canonicalize(PathBuf::from(val)) {
                allowed_roots.push(canon_env);
            }
        }
        if !allowed_roots.iter().any(|r| canon_parent.starts_with(r)) {
            return Err(format!(
                "output path must stay inside {} or the system temp directory",
                canon_root.display()
            ));
        }
        canon_parent.join(file_name)
    };

    // If the target already exists (e.g. a symlink), verify its canonical target stays allowed.
    if target.exists() {
        let canon_target = std::fs::canonicalize(&target)
            .map_err(|e| format!("cannot resolve target path: {e}"))?;
        let mut allowed_roots = vec![canon_root];
        if let Ok(canon_tmp) = std::fs::canonicalize(std::env::temp_dir()) {
            allowed_roots.push(canon_tmp);
        }
        if let Some(val) = std::env::var_os("UART_OUTPUT_DIR") {
            if let Ok(canon_env) = std::fs::canonicalize(PathBuf::from(val)) {
                allowed_roots.push(canon_env);
            }
        }
        if !allowed_roots.iter().any(|r| canon_target.starts_with(r)) {
            return Err("output path symlink escapes allowed output directory".into());
        }
    }

    Ok(target)
}

/// Best-effort open a local loopback URL in the system default browser.
/// Spawns asynchronously and ignores launch errors (e.g. headless SSH sessions).
pub fn open_in_browser(url: &str) {
    let trimmed = url.trim();
    if !(trimmed.starts_with("http://127.0.0.1")
        || trimmed.starts_with("http://localhost")
        || trimmed.starts_with("http://[::1]"))
    {
        return;
    }
    #[cfg(target_os = "windows")]
    {
        let _ = std::process::Command::new("cmd")
            .args(["/C", "start", "", trimmed])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open")
            .arg(trimmed)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = std::process::Command::new("xdg-open")
            .arg(trimmed)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
    }
}

/// Resolve the discovery file (`~/.mcp-uart/hub.json`) unless disabled via
/// `UART_HUB_FILE=none` or `UART_NO_HUB_FILE=1`.
fn resolve_hub_file() -> Option<PathBuf> {
    if let Ok(v) = std::env::var("UART_NO_HUB_FILE") {
        let low = v.trim().to_ascii_lowercase();
        if matches!(low.as_str(), "1" | "true" | "yes") {
            return None;
        }
    }
    if let Ok(val) = std::env::var("UART_HUB_FILE") {
        let trimmed = val.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("none") {
            return None;
        }
        return Some(PathBuf::from(trimmed));
    }
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
    if home.is_empty() {
        return None;
    }
    Some(PathBuf::from(home).join(".mcp-uart").join("hub.json"))
}

/// RAII guard that advertises a running local Hub in `~/.mcp-uart/hub.json`
/// and removes it on drop only if the file still belongs to this process PID.
pub struct HubAdGuard {
    path: Option<PathBuf>,
    pid: u32,
}

impl HubAdGuard {
    pub fn none() -> Self {
        Self { path: None, pid: std::process::id() }
    }

    pub fn advertise(url: &str, port: u16, hub_kind: &str) -> Self {
        let pid = std::process::id();
        let Some(path) = resolve_hub_file() else {
            return Self { path: None, pid };
        };
        if let Some(parent) = path.parent() {
            if std::fs::create_dir_all(parent).is_err() {
                return Self { path: None, pid };
            }
        }
        let payload = serde_json::json!({
            "url": url,
            "port": port,
            "pid": pid,
            "startedAt": now_iso(),
            "hub": hub_kind,
        });
        let tmp = path.with_extension(format!("json.{pid}.tmp"));
        if let Ok(body) = serde_json::to_string_pretty(&payload) {
            if std::fs::write(&tmp, format!("{body}\n")).is_ok() {
                // On Windows, rename fails if target exists; remove first or fallback to direct write.
                if std::fs::rename(&tmp, &path).is_err() {
                    let _ = std::fs::write(&path, format!("{body}\n"));
                    let _ = std::fs::remove_file(&tmp);
                }
                return Self { path: Some(path), pid };
            }
            let _ = std::fs::remove_file(&tmp);
        }
        Self { path: None, pid }
    }
}

impl Drop for HubAdGuard {
    fn drop(&mut self) {
        let Some(ref path) = self.path else { return; };
        let Ok(text) = std::fs::read_to_string(path) else { return; };
        let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&text) else { return; };
        if parsed.get("pid").and_then(|v| v.as_u64()) == Some(self.pid as u64) {
            let _ = std::fs::remove_file(path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_output_path_confines_writes() {
        let bare = safe_output_path(Some("report.html"), "reports", "default.html", &["html"]).unwrap();
        assert_eq!(bare.file_name().unwrap(), "report.html");

        assert!(safe_output_path(Some("../escape.html"), "reports", "d.html", &["html"]).is_err());
        assert!(safe_output_path(Some("evil.sh"), "reports", "d.html", &["html"]).is_err());

        let tmp_file = std::env::temp_dir().join("uartd_safe_test.html");
        let ok_tmp = safe_output_path(tmp_file.to_str(), "reports", "d.html", &["html"]);
        assert!(ok_tmp.is_ok(), "temp dir output must be allowed: {ok_tmp:?}");
    }
}
