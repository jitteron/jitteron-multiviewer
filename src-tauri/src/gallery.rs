//! Pictures and videos of the 3D view for the desktop app: saved in the chat
//! log folder, in the account's folder beside its chat logs. The page makes
//! the files (a canvas picture, a MediaRecorder video); this writes, lists,
//! reads and deletes them.
//!
//! As with the chat logs, the folder is a setting the page passes in, so only
//! files that are ours are touched: named "Snapshot …" (.jpg, .png) or
//! "Video …" (.webm, .mp4) and starting with the bytes such a file starts
//! with. A new file never replaces one that is there.

use crate::chatlog::{modified_ms, root, segment};
use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::Path;
use tauri::ipc::{InvokeBody, Request, Response};

/// The extension of a file named as ours are, in lower case; None for any other name.
fn expects(name: &str) -> Option<&'static str> {
    let lower = name.to_ascii_lowercase();
    let (picture, video) = (name.starts_with("Snapshot "), name.starts_with("Video "));
    match lower.rsplit_once('.')?.1 {
        "jpg" | "jpeg" if picture => Some("jpg"),
        "png" if picture => Some("png"),
        "webm" if video => Some("webm"),
        "mp4" if video => Some("mp4"),
        _ => None,
    }
}

/// Whether `head` is how a file of this kind starts.
fn has_magic(ext: &str, head: &[u8]) -> bool {
    match ext {
        "jpg" => head.starts_with(&[0xFF, 0xD8, 0xFF]),
        "png" => head.starts_with(b"\x89PNG\r\n\x1a\n"),
        "webm" => head.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]),
        "mp4" => head.len() >= 8 && &head[4..8] == b"ftyp",
        _ => false,
    }
}

/// A picture or video file name: a plain segment named as ours are.
fn media_file(s: &str) -> Result<String, String> {
    let name = segment(s)?;
    if expects(&name).is_none() {
        return Err(format!("not a picture or video of this viewer: {s:?}"));
    }
    Ok(name)
}

/// Whether a file is one of ours: named so, and starting as its kind does.
fn is_media(p: &Path) -> bool {
    let Some(ext) = p.file_name().and_then(|n| n.to_str()).and_then(expects) else { return false };
    if !p.is_file() {
        return false;
    }
    let Ok(mut f) = fs::File::open(p) else { return false };
    let mut head = [0u8; 12];
    let mut n = 0;
    while n < head.len() {
        match f.read(&mut head[n..]) {
            Ok(0) => break,
            Ok(k) => n += k,
            Err(_) => return false,
        }
    }
    has_magic(ext, &head[..n])
}

/// Write a picture or video, or the next piece of one. The body is the raw
/// bytes; the headers (URI-encoded) say where: `x-dir` (the chat log folder),
/// `x-account`, `x-file`, and `x-append: 1` for a piece after the first.
#[tauri::command]
pub async fn media_write(request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("media_write expects raw bytes".into());
    };
    let header = |k: &str| {
        request
            .headers()
            .get(k)
            .and_then(|v| v.to_str().ok())
            .map(crate::percent_decode)
            .ok_or_else(|| format!("media_write needs an {k} header"))
    };
    let folder = root(&header("x-dir")?)?.join(segment(&header("x-account")?)?);
    let name = media_file(&header("x-file")?)?;
    let path = folder.join(&name);
    let mut f = if header("x-append").ok().as_deref() == Some("1") {
        if !is_media(&path) {
            return Err(format!("{} is not a picture or video of this viewer: not writing to it", path.to_string_lossy()));
        }
        OpenOptions::new().append(true).open(&path).map_err(|e| e.to_string())?
    } else {
        if !expects(&name).is_some_and(|ext| has_magic(ext, data)) {
            return Err(format!("{name} is not what its name says"));
        }
        fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
        OpenOptions::new().write(true).create_new(true).open(&path).map_err(|e| e.to_string())?
    };
    f.write_all(data).map_err(|e| e.to_string())
}

/// Every picture and video: [{ account, file, size, modified }].
#[tauri::command]
pub async fn media_list(dir: String) -> Result<Vec<Value>, String> {
    let root = root(&dir)?;
    let mut out = Vec::new();
    let Ok(accounts) = fs::read_dir(&root) else { return Ok(out) };
    for a in accounts.flatten() {
        if !a.path().is_dir() {
            continue;
        }
        let account = a.file_name().to_string_lossy().into_owned();
        let Ok(files) = fs::read_dir(a.path()) else { continue };
        for f in files.flatten() {
            let p = f.path();
            if !is_media(&p) {
                continue;
            }
            let size = f.metadata().map(|m| m.len()).unwrap_or(0);
            out.push(json!({ "account": account, "file": f.file_name().to_string_lossy(), "size": size, "modified": modified_ms(&p) }));
        }
    }
    Ok(out)
}

/// One picture or video, as raw bytes.
#[tauri::command]
pub async fn media_read(dir: String, account: String, file: String) -> Result<Response, String> {
    let p = root(&dir)?.join(segment(&account)?).join(media_file(&file)?);
    if !is_media(&p) {
        return Err("not a picture or video of this viewer".into());
    }
    fs::read(&p).map(Response::new).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn media_delete(dir: String, account: String, file: String) -> Result<(), String> {
    let p = root(&dir)?.join(segment(&account)?).join(media_file(&file)?);
    if !is_media(&p) {
        return Err("not a picture or video of this viewer".into());
    }
    fs::remove_file(&p).map_err(|e| e.to_string())
}
