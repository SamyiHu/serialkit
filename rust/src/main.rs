//! uartd — serial daemon.
//!
//! Two modes:
//!   uartd hub   [--host 127.0.0.1] [--port 8787]   HTTP + SSE hub for the console
//!   uartd stdio                                    MCP server on stdin/stdout
//!
//! The Hub speaks the same contract as the browser console and the DSH panel
//! already use, so swapping Node for Rust changes nothing on the UI side.

mod capture;
mod orchestrator;
mod orchestrator_engine;
mod orchestrator_sequence;
mod encoding;
mod framing;
mod hub;
mod mcp;
mod monitor;
mod mcp_extra;
mod model;
mod serial;
mod timeline;
mod util;

use clap::{Parser, Subcommand};

use crate::serial::SerialManager;

#[derive(Parser, Debug)]
#[command(name = "uartd", version, about = "SerialKit native daemon (Web Console + MCP server)")]
struct Cli {
    /// Subcommand to run. When omitted (e.g. double-clicking the binary),
    /// starts the Web Console on 127.0.0.1:8787 and opens your browser.
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand, Debug)]
enum Command {
    /// Serve the HTTP/SSE hub used by the console UI.
    Hub {
        #[arg(long, default_value = "127.0.0.1")]
        host: String,
        #[arg(long, default_value_t = 8787)]
        port: u16,
        /// Number of following ports to try when the preferred one is busy.
        #[arg(long, default_value_t = 30)]
        port_span: u16,
        /// Automatically open the Web Console in the default browser.
        #[arg(long)]
        open: bool,
    },
    /// Speak MCP over stdin/stdout.
    Stdio,
    /// Check serial ports, permissions, and environment health.
    Doctor,
}

fn format_bind_addr(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

fn is_loopback_host(host: &str) -> bool {
    let trimmed = host.trim().trim_matches(|c| c == '[' || c == ']').to_ascii_lowercase();
    matches!(trimmed.as_str(), "127.0.0.1" | "localhost" | "::1")
}

fn run_doctor() {
    println!("SerialKit daemon (uartd) v{}", env!("CARGO_PKG_VERSION"));
    println!("Platform: {}-{}", std::env::consts::OS, std::env::consts::ARCH);
    let ports = SerialManager::new().list_ports();
    println!("Serial ports detected: {}", ports.len());
    for p in &ports {
        let mut meta = Vec::new();
        if let Some(m) = &p.manufacturer {
            if !m.trim().is_empty() { meta.push(m.trim().to_string()); }
        }
        if let (Some(vid), Some(pid)) = (&p.vendor_id, &p.product_id) {
            meta.push(format!("VID:PID={vid}:{pid}"));
        }
        if meta.is_empty() {
            println!("  - {}", p.path);
        } else {
            println!("  - {} ({})", p.path, meta.join(", "));
        }
    }
    if ports.is_empty() {
        println!("  Tip: No serial devices found.");
        println!("       1) Make sure your USB cable supports data (not charge-only).");
        #[cfg(target_os = "windows")]
        println!("       2) On Windows, install USB-UART drivers if Device Manager shows a yellow triangle (CH340 / CP210x / FTDI).");
        #[cfg(target_os = "macos")]
        println!("       2) On macOS, check /dev/cu.* and install CH34x driver if using a CH340 adapter.");
        #[cfg(target_os = "linux")]
        println!("       2) On Linux, check 'dmesg | tail' after plugging in your USB-UART adapter.");
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(out) = std::process::Command::new("id").arg("-Gn").output() {
            let groups = String::from_utf8_lossy(&out.stdout);
            let ok = groups.split_whitespace().any(|g| matches!(g, "dialout" | "uucp" | "plugdev" | "root"));
            if ok {
                println!("Linux serial permission: OK (member of serial device group)");
            } else {
                println!("Linux serial permission: MISSING dialout group");
                println!("  Fix: sudo usermod -aG dialout $USER && newgrp dialout  (or log out and back in)");
            }
        }
    }
}

fn main() {
    let cli = Cli::parse();
    let command = cli.command.unwrap_or_else(|| {
        eprintln!("SerialKit Web Console starting (standalone mode — keep this window open, press Ctrl+C to stop).");
        Command::Hub {
            host: "127.0.0.1".into(),
            port: 8787,
            port_span: 30,
            open: true,
        }
    });
    match command {
        Command::Hub { host, port, port_span, open } => {
            let loopback_only = is_loopback_host(&host);
            let auth_token = std::env::var("UART_HUB_TOKEN")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            if !loopback_only && auth_token.is_none() {
                eprintln!(
                    "uartd: refusing to bind non-loopback host '{host}' without UART_HUB_TOKEN set"
                );
                std::process::exit(1);
            }
            let manager = SerialManager::new();
            let profiles_dir = util::resolve_profiles_dir();
            let state = hub::HubState::new_with_security(manager, &profiles_dir, loopback_only, auth_token);
            let mut last = None;
            for candidate in port..=port.saturating_add(port_span) {
                let addr = format_bind_addr(&host, candidate);
                match hub::serve(state.clone(), &addr, open) {
                    Ok(()) => return,
                    Err(err) => {
                        // Windows maps WSAEADDRINUSE (10048) to Other, so check
                        // the raw OS error as well as the portable ErrorKind.
                        let busy = err.kind() == std::io::ErrorKind::AddrInUse
                            || err.kind() == std::io::ErrorKind::PermissionDenied
                            || err.raw_os_error() == Some(10048);
                        if !busy {
                            eprintln!("uartd: cannot bind {addr}: {err}");
                            std::process::exit(1);
                        }
                        last = Some(err);
                    }
                }
            }
            eprintln!(
                "uartd: cannot bind any port in {port}..{}: {}",
                port.saturating_add(port_span),
                last.map(|e| e.to_string()).unwrap_or_default()
            );
            std::process::exit(1);
        }
        Command::Stdio => {
            let manager = SerialManager::new();
            if let Err(err) = mcp::serve(manager) {
                eprintln!("uartd: mcp loop failed: {err}");
                std::process::exit(1);
            }
        }
        Command::Doctor => {
            run_doctor();
        }
    }
}
