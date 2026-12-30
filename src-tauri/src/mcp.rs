//! The MCP endpoint of the desktop app (docs/mcp.md). The tools run in the
//! page, where the accounts are; this listens on 127.0.0.1 and carries each
//! request to it, as the relay server does in the browser version
//! (server/mcp.js).
//!
//!   POST /mcp                       JSON-RPC, `Authorization: Bearer <token>`
//!   PUT  /mcp/upload/<route>/<id>   a file for an upload begun with upload_begin
//!   GET  /mcp/file/<route>/<id>     a file the page made for the agent (speech_create with output "file")
//!   GET  /mcp                       what this is (no token needed)
//!
//! A request goes to the page as an `mcp-request` event
//! (`{ id, kind: "rpc", body }`, `{ id, kind: "upload", upload, data64 }` or
//! `{ id, kind: "file", file }`);
//! the page answers with the `mcp_reply` command. The page starts and stops
//! the listener (`mcp_start`, `mcp_stop`) as accounts get MCP switched on and off.

use std::collections::HashMap;
use std::io::Read;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Emitter, State};

const MAX_RPC: usize = 8 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(180);

struct Reply {
    status: u16,
    content_type: String,
    body: Vec<u8>,
}

struct Running {
    server: Arc<tiny_http::Server>,
}

#[derive(Default)]
pub struct Mcp {
    running: Mutex<Option<Running>>,
    pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Reply>>>>,
    next: Arc<AtomicU64>,
}

impl Mcp {
    fn stop(&self) {
        if let Some(r) = self.running.lock().unwrap().take() {
            r.server.unblock();
        }
    }
}

/// Listen on 127.0.0.1:`port` for agents holding `token`. Replaces a listener
/// already running (a new token or port).
#[tauri::command]
pub fn mcp_start(app: AppHandle, token: String, port: u16, route: String, mcp: State<'_, Mcp>) -> Result<(), String> {
    if token.len() < 32 {
        return Err("the MCP token is too short".into());
    }
    mcp.stop();
    let server = tiny_http::Server::http(("127.0.0.1", port))
        .map_err(|e| format!("Could not listen on 127.0.0.1:{port} ({e}). Another program may use that port: choose another in Settings → AI agents."))?;
    let server = Arc::new(server);
    let pending = mcp.pending.clone();
    let next = mcp.next.clone();
    let srv = server.clone();
    std::thread::spawn(move || {
        for request in srv.incoming_requests() {
            let (app, token, route, pending, next) = (app.clone(), token.clone(), route.clone(), pending.clone(), next.clone());
            std::thread::spawn(move || handle(request, &app, &token, &route, &pending, &next, port));
        }
    });
    *mcp.running.lock().unwrap() = Some(Running { server });
    Ok(())
}

#[tauri::command]
pub fn mcp_stop(mcp: State<'_, Mcp>) {
    mcp.stop();
}

/// The page's answer to a request. Body: the response bytes; headers
/// `x-mcp-id`, `x-mcp-status`, `x-mcp-type`.
#[tauri::command]
pub fn mcp_reply(request: Request<'_>, mcp: State<'_, Mcp>) -> Result<(), String> {
    let header = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_string);
    let id: u64 = header("x-mcp-id").and_then(|v| v.parse().ok()).ok_or("mcp_reply needs x-mcp-id")?;
    let status: u16 = header("x-mcp-status").and_then(|v| v.parse().ok()).unwrap_or(200);
    let content_type = header("x-mcp-type").unwrap_or_else(|| "application/json".into());
    let body = match request.body() {
        InvokeBody::Raw(b) => b.clone(),
        InvokeBody::Json(v) => v.to_string().into_bytes(),
    };
    if let Some(tx) = mcp.pending.lock().unwrap().remove(&id) {
        let _ = tx.send(Reply { status, content_type, body });
    }
    Ok(())
}

fn header_value(req: &tiny_http::Request, name: &'static str) -> Option<String> {
    req.headers().iter().find(|h| h.field.equiv(name)).map(|h| h.value.as_str().to_string())
}

fn respond(req: tiny_http::Request, status: u16, content_type: &str, body: Vec<u8>) {
    let mut res = tiny_http::Response::from_data(body).with_status_code(status);
    for (k, v) in [
        ("Content-Type", content_type),
        ("Cache-Control", "no-store"),
        ("Access-Control-Allow-Origin", "*"),
        ("Access-Control-Expose-Headers", "WWW-Authenticate"),
    ] {
        if let Ok(h) = tiny_http::Header::from_bytes(k.as_bytes(), v.as_bytes()) {
            res.add_header(h);
        }
    }
    let _ = req.respond(res);
}

fn json(req: tiny_http::Request, status: u16, v: serde_json::Value) {
    respond(req, status, "application/json", v.to_string().into_bytes());
}

fn rpc_error(message: &str) -> serde_json::Value {
    serde_json::json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32001, "message": message } })
}

fn read_body(req: &mut tiny_http::Request, limit: usize) -> Option<Vec<u8>> {
    let mut buf = Vec::new();
    let n = req.as_reader().take(limit as u64 + 1).read_to_end(&mut buf).ok()?;
    (n <= limit).then_some(buf)
}

fn handle(
    mut req: tiny_http::Request,
    app: &AppHandle,
    token: &str,
    route: &str,
    pending: &Arc<Mutex<HashMap<u64, mpsc::Sender<Reply>>>>,
    next: &AtomicU64,
    port: u16,
) {
    let path = req.url().split('?').next().unwrap_or("").trim_end_matches('/').to_string();
    let method = req.method().clone();
    if !(path == "/mcp" || path.starts_with("/mcp/")) {
        return json(req, 404, serde_json::json!({ "error": "not found" }));
    }
    if method == tiny_http::Method::Options {
        let mut res = tiny_http::Response::empty(204);
        for (k, v) in [
            ("Access-Control-Allow-Origin", "*"),
            ("Access-Control-Allow-Methods", "GET, POST, PUT"),
            ("Access-Control-Allow-Headers", "Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id"),
        ] {
            if let Ok(h) = tiny_http::Header::from_bytes(k.as_bytes(), v.as_bytes()) {
                res.add_header(h);
            }
        }
        let _ = req.respond(res);
        return;
    }
    let ask = |payload: serde_json::Value| -> Reply {
        let id = next.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = mpsc::channel();
        pending.lock().unwrap().insert(id, tx);
        let mut payload = payload;
        payload["id"] = serde_json::json!(id);
        if app.emit("mcp-request", payload).is_err() {
            pending.lock().unwrap().remove(&id);
            return Reply { status: 503, content_type: "application/json".into(), body: rpc_error("The multiviewer window is not open.").to_string().into_bytes() };
        }
        match rx.recv_timeout(TIMEOUT) {
            Ok(r) => r,
            Err(_) => {
                pending.lock().unwrap().remove(&id);
                Reply { status: 504, content_type: "application/json".into(), body: rpc_error("The multiviewer did not answer in time.").to_string().into_bytes() }
            }
        }
    };

    if path == "/mcp" {
        let auth = header_value(&req, "Authorization").unwrap_or_default();
        let given = auth.strip_prefix("Bearer ").or_else(|| auth.strip_prefix("bearer ")).unwrap_or("").trim().to_string();
        if method == tiny_http::Method::Get && given.is_empty() {
            return json(req, 200, serde_json::json!({
                "name": "Jitteron Multiviewer: MCP interface",
                "what": "A Model Context Protocol server: AI agents drive the Second Life accounts logged in to this multiviewer that have MCP switched on. Connect with the token shown in Settings → AI agents as a Bearer token.",
                "url": format!("http://127.0.0.1:{port}/mcp"),
                "transport": "streamable-http",
            }));
        }
        if method != tiny_http::Method::Post {
            return respond(req, 405, "text/plain", b"This endpoint takes POST (JSON-RPC).".to_vec());
        }
        if !constant_eq(given.as_bytes(), token.as_bytes()) {
            let mut res = tiny_http::Response::from_data(rpc_error("Connect with the token the multiviewer shows (Settings → AI agents) as a Bearer token.").to_string().into_bytes()).with_status_code(401);
            for (k, v) in [("Content-Type", "application/json"), ("WWW-Authenticate", "Bearer realm=\"jitteron-multiviewer\"")] {
                if let Ok(h) = tiny_http::Header::from_bytes(k.as_bytes(), v.as_bytes()) {
                    res.add_header(h);
                }
            }
            let _ = req.respond(res);
            return;
        }
        let Some(body) = read_body(&mut req, MAX_RPC) else {
            return json(req, 413, rpc_error("The request is too large."));
        };
        let r = ask(serde_json::json!({ "kind": "rpc", "body": String::from_utf8_lossy(&body) }));
        return respond(req, r.status, &r.content_type, r.body);
    }

    if let Some(rest) = path.strip_prefix("/mcp/upload/") {
        let mut parts = rest.split('/');
        let (r, id) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        let hex = |s: &str, n: usize| s.len() == n && s.bytes().all(|b| b.is_ascii_hexdigit());
        if parts.next().is_some() || r != route || !hex(id, 48) {
            return json(req, 404, serde_json::json!({ "ok": false, "error": "There is no such upload: ask for a new URL with upload_begin." }));
        }
        if method != tiny_http::Method::Put && method != tiny_http::Method::Post {
            return json(req, 405, serde_json::json!({ "ok": false, "error": "Send the file with PUT or POST." }));
        }
        // no size cap on uploads
        let mut data = Vec::new();
        if req.as_reader().read_to_end(&mut data).is_err() {
            return json(req, 400, serde_json::json!({ "ok": false, "error": "The file could not be read." }));
        }
        let data64 = base64::engine::general_purpose::STANDARD.encode(&data);
        let rep = ask(serde_json::json!({ "kind": "upload", "upload": id, "data64": data64 }));
        return respond(req, rep.status, &rep.content_type, rep.body);
    }
    if let Some(rest) = path.strip_prefix("/mcp/file/") {
        let mut parts = rest.split('/');
        let (r, id) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        let hex = id.len() == 48 && id.bytes().all(|b| b.is_ascii_hexdigit());
        if parts.next().is_some() || r != route || !hex {
            return json(req, 404, serde_json::json!({ "ok": false, "error": "There is no such file." }));
        }
        if method != tiny_http::Method::Get {
            return json(req, 405, serde_json::json!({ "ok": false, "error": "Fetch the file with GET." }));
        }
        let rep = ask(serde_json::json!({ "kind": "file", "file": id }));
        return respond(req, rep.status, &rep.content_type, rep.body);
    }
    json(req, 404, serde_json::json!({ "error": "not found" }))
}

fn constant_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}
