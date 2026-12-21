//! Jitteron Multiviewer desktop shell.
//!
//! The web client runs in the system WebView. What a browser can't do, the app
//! does natively so it needs no relay server:
//! - HTTP to the login server, simulator capabilities and the asset CDN without
//!   CORS or mixed-content limits: the Tauri HTTP plugin.
//! - The LLUDP circuits: one UDP socket per logged-in account, each with an id.
//!   Frames between the WebView and Rust use the relay's format,
//!   `[IPv4 4 bytes][port u16 BE][packet]`.
//! - The MCP endpoint for AI agents on 127.0.0.1 ([`mcp`]): the tools run in
//!   the page; this carries requests to it.
//! - Chat logs as text files in a folder the user picks ([`chatlog`]).
//! - Pictures and videos of the 3D view, in the same folder ([`gallery`]).

mod chatlog;
mod gallery;
mod mcp;

use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;

use tauri::async_runtime::JoinHandle;
use tauri::ipc::{Channel, InvokeBody, InvokeResponseBody, Request};
use tauri::{Manager, State};
use tokio::net::UdpSocket;
use tokio::sync::Mutex;

struct Socket {
    socket: Arc<UdpSocket>,
    reader: JoinHandle<()>,
}

/// The open sockets, one per session (account) in the page.
#[derive(Default)]
struct Udp {
    next: AtomicU32,
    sockets: Mutex<HashMap<u32, Socket>>,
}

impl Udp {
    async fn close(&self, id: u32) {
        if let Some(s) = self.sockets.lock().await.remove(&id) {
            s.reader.abort();
        }
    }
}

/// Open a UDP socket for one session; received packets stream to `on_packet`
/// as raw frames. Returns the socket's id for `udp_send` / `udp_close`.
#[tauri::command]
async fn udp_open(on_packet: Channel<InvokeResponseBody>, udp: State<'_, Udp>) -> Result<u32, String> {
    let socket = Arc::new(UdpSocket::bind("0.0.0.0:0").await.map_err(|e| e.to_string())?);
    let rx = socket.clone();
    let reader = tauri::async_runtime::spawn(async move {
        let mut buf = vec![0u8; 65536];
        loop {
            match rx.recv_from(&mut buf).await {
                Ok((n, SocketAddr::V4(from))) => {
                    let mut frame = Vec::with_capacity(n + 6);
                    frame.extend_from_slice(&from.ip().octets());
                    frame.extend_from_slice(&from.port().to_be_bytes());
                    frame.extend_from_slice(&buf[..n]);
                    if on_packet.send(InvokeResponseBody::Raw(frame)).is_err() {
                        break; // the page went away
                    }
                }
                Ok(_) => {} // simulators are IPv4
                // Windows reports an ICMP "port unreachable" from an earlier send as an
                // error on the next receive; the socket itself is fine.
                Err(e) if e.kind() == std::io::ErrorKind::ConnectionReset => continue,
                Err(e) => {
                    eprintln!("[udp] receive failed: {e}");
                    break;
                }
            }
        }
    });
    let id = udp.next.fetch_add(1, Ordering::Relaxed) + 1;
    udp.sockets.lock().await.insert(id, Socket { socket, reader });
    Ok(id)
}

/// Send one packet. The request body is a raw frame: `[IPv4][port u16 BE][packet]`;
/// the `x-udp-id` header names the session's socket.
#[tauri::command]
async fn udp_send(request: Request<'_>, udp: State<'_, Udp>) -> Result<(), String> {
    let InvokeBody::Raw(frame) = request.body() else {
        return Err("udp_send expects raw bytes".into());
    };
    if frame.len() < 7 {
        return Err("frame too short".into());
    }
    let id: u32 = request
        .headers()
        .get("x-udp-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok())
        .ok_or("udp_send needs an x-udp-id header")?;
    let to = SocketAddrV4::new(
        Ipv4Addr::new(frame[0], frame[1], frame[2], frame[3]),
        u16::from_be_bytes([frame[4], frame[5]]),
    );
    let socket = udp
        .sockets
        .lock()
        .await
        .get(&id)
        .map(|s| s.socket.clone())
        .ok_or("UDP socket is not open")?;
    socket.send_to(&frame[6..], to).await.map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
async fn udp_close(id: u32, udp: State<'_, Udp>) -> Result<(), String> {
    udp.close(id).await;
    Ok(())
}

/// Save a file the page made in the user's Downloads folder. The body is the
/// raw file; the `x-file-name` header has its (URI-encoded) name. Returns the
/// full path written.
#[tauri::command]
async fn save_download(app: tauri::AppHandle, request: Request<'_>) -> Result<String, String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("save_download expects raw bytes".into());
    };
    let raw = request
        .headers()
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("download.bin");
    let name = percent_decode(raw);
    // keep only a plain file name: no paths, no reserved characters
    let mut safe: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' ') { c } else { '_' })
        .collect();
    safe = safe.trim_matches(|c| c == '.' || c == ' ').to_string();
    if safe.is_empty() {
        safe = "download.bin".into();
    }
    let dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().home_dir())
        .map_err(|e| e.to_string())?;
    let (stem, ext) = match safe.rfind('.') {
        Some(i) => (safe[..i].to_string(), safe[i..].to_string()),
        None => (safe.clone(), String::new()),
    };
    let mut path = dir.join(&safe);
    let mut n = 1;
    while path.exists() {
        path = dir.join(format!("{stem} ({n}){ext}"));
        n += 1;
    }
    std::fs::write(&path, data).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_http::init())
        .manage(Udp::default())
        .manage(mcp::Mcp::default())
        .invoke_handler(tauri::generate_handler![
            udp_open, udp_send, udp_close, save_download, mcp::mcp_start, mcp::mcp_stop, mcp::mcp_reply,
            chatlog::chatlog_default_dir,
            chatlog::chatlog_append,
            chatlog::chatlog_list,
            chatlog::chatlog_read,
            chatlog::chatlog_search,
            chatlog::chatlog_reveal,
            gallery::media_write,
            gallery::media_list,
            gallery::media_read,
            gallery::media_delete,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Jitteron Multiviewer");
}
