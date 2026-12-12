//! Chat logs on disk for the desktop app: one folder per account in the folder
//! the user chose (by default Documents/Jitteron Multiviewer/Chat logs), one
//! text file per conversation. The page formats the lines; this appends them,
//! lists and reads the files, searches them and shows the folder.

use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use tauri::Manager;

/// One path segment the page named (an account or a file): no separators, no
/// reserved characters, no "." or "..", so it stays inside the log folder.
fn segment(s: &str) -> Result<String, String> {
    let mut out: String = s
        .chars()
        .map(|c| if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') { '_' } else { c })
        .collect();
    out = out.trim_matches(|c: char| c == '.' || c.is_whitespace()).to_string();
    if out.chars().count() > 120 {
        out = out.chars().take(120).collect();
    }
    if out.is_empty() {
        return Err(format!("not a usable name: {s:?}"));
    }
    Ok(out)
}

fn root(dir: &str) -> Result<PathBuf, String> {
    let p = PathBuf::from(dir.trim());
    if dir.trim().is_empty() || !p.is_absolute() {
        return Err("The chat log folder must be a full path".into());
    }
    Ok(p)
}

fn modified_ms(p: &Path) -> u64 {
    fs::metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Documents/Jitteron Multiviewer/Chat logs (home when there is no Documents).
#[tauri::command]
pub fn chatlog_default_dir(app: tauri::AppHandle) -> Result<String, String> {
    let base = app.path().document_dir().or_else(|_| app.path().home_dir()).map_err(|e| e.to_string())?;
    Ok(base.join("Jitteron Multiviewer").join("Chat logs").to_string_lossy().into_owned())
}

/// Add text to the end of an account's conversation file, making what is missing.
#[tauri::command]
pub fn chatlog_append(dir: String, account: String, file: String, text: String) -> Result<(), String> {
    let folder = root(&dir)?.join(segment(&account)?);
    fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    let mut f = OpenOptions::new()
        .create(true)
        .append(true)
        .open(folder.join(segment(&file)?))
        .map_err(|e| e.to_string())?;
    f.write_all(text.as_bytes()).map_err(|e| e.to_string())
}

/// Every conversation file: [{ account, file, size, modified }].
#[tauri::command]
pub fn chatlog_list(dir: String) -> Result<Vec<Value>, String> {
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
            if !p.is_file() || p.extension().and_then(|e| e.to_str()) != Some("txt") {
                continue;
            }
            let size = f.metadata().map(|m| m.len()).unwrap_or(0);
            out.push(json!({ "account": account, "file": f.file_name().to_string_lossy(), "size": size, "modified": modified_ms(&p) }));
        }
    }
    Ok(out)
}

#[tauri::command]
pub fn chatlog_read(dir: String, account: String, file: String) -> Result<String, String> {
    let p = root(&dir)?.join(segment(&account)?).join(segment(&file)?);
    let bytes = fs::read(&p).map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// Lines containing the query (any case), newest files first: [{ account, file, line, text }].
#[tauri::command]
pub fn chatlog_search(dir: String, query: String, limit: Option<usize>) -> Result<Vec<Value>, String> {
    let needle = query.trim().to_lowercase();
    let limit = limit.unwrap_or(500);
    let mut out = Vec::new();
    if needle.is_empty() {
        return Ok(out);
    }
    let mut files = chatlog_list(dir.clone())?;
    files.sort_by(|a, b| b["modified"].as_u64().cmp(&a["modified"].as_u64()));
    let root = root(&dir)?;
    for f in files {
        let (Some(account), Some(file)) = (f["account"].as_str(), f["file"].as_str()) else { continue };
        let Ok(bytes) = fs::read(root.join(account).join(file)) else { continue };
        let text = String::from_utf8_lossy(&bytes);
        for (i, line) in text.lines().enumerate() {
            if line.to_lowercase().contains(&needle) {
                out.push(json!({ "account": account, "file": file, "line": i, "text": line }));
                if out.len() >= limit {
                    return Ok(out);
                }
            }
        }
    }
    Ok(out)
}

/// Show the log folder (or one account's) in the file manager, making it first.
#[tauri::command]
pub fn chatlog_reveal(dir: String, account: Option<String>) -> Result<(), String> {
    let mut p = root(&dir)?;
    if let Some(a) = account.filter(|a| !a.is_empty()) {
        p = p.join(segment(&a)?);
    }
    fs::create_dir_all(&p).map_err(|e| e.to_string())?;
    #[cfg(target_os = "windows")]
    let program = "explorer";
    #[cfg(target_os = "macos")]
    let program = "open";
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let program = "xdg-open";
    std::process::Command::new(program).arg(&p).spawn().map(|_| ()).map_err(|e| e.to_string())
}
