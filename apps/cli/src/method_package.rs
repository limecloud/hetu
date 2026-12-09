//! CLI 将 Core 返回的固定方法包写入调用者选择的本地目录。
use base64::{Engine as _, engine::general_purpose::STANDARD};
use hetu_core::{Error, Result};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{ErrorKind, Read, Write},
    path::Path,
};

pub const ACTION: &str = "hetu.work_changes.methods.plugin_package";
const FILES: [&str; 2] = ["backend.mjs", "plugin.json"];

pub fn export(package: &Value, directory: &Path) -> Result<()> {
    let invalid = || Error::new("hetu.integrity_failure", "方法包的清单或文件摘要不一致。");
    let entries = package["files"]
        .as_array()
        .filter(|entries| entries.len() == FILES.len())
        .ok_or_else(invalid)?;
    let verified = FILES.map(|name| -> Result<Vec<u8>> {
        let entry = entries
            .iter()
            .find(|entry| entry["path"] == name)
            .ok_or_else(invalid)?;
        let encoded = entry["base64"].as_str().ok_or_else(invalid)?;
        let bytes = STANDARD.decode(encoded).map_err(|_| invalid())?;
        if entry["sha256"] != format!("{:x}", Sha256::digest(&bytes)) {
            return Err(invalid());
        }
        Ok(bytes)
    });
    let [backend, manifest] = verified;
    let files = [backend?, manifest?];
    if serde_json::from_slice::<Value>(&files[1]).map_err(|_| invalid())? != package["manifest"] {
        return Err(invalid());
    }

    let (parent, name) = directory
        .parent()
        .zip(directory.file_name())
        .ok_or_else(|| Error::new("invalid_input", "请选择用于保存方法包的子目录。"))?;
    let directory = parent.join(name);
    if let Err(error) = fs::create_dir(&directory)
        && error.kind() != ErrorKind::AlreadyExists
    {
        return Err(error.into());
    }
    if !fs::symlink_metadata(&directory)?.is_dir() {
        return Err(conflict());
    }
    for entry in fs::read_dir(&directory)? {
        let name = entry?.file_name();
        if !FILES.iter().any(|allowed| name == *allowed) {
            return Err(conflict());
        }
    }
    let paths = FILES.map(|name| directory.join(name));
    let present = [
        matches_existing(&paths[0], &files[0])?,
        matches_existing(&paths[1], &files[1])?,
    ];
    for ((path, bytes), present) in paths.iter().zip(&files).zip(present) {
        if present {
            continue;
        }
        let mut staged = tempfile::NamedTempFile::new_in(parent)?;
        staged.write_all(bytes)?;
        staged.as_file().sync_all()?;
        match staged.persist_noclobber(path) {
            Ok(_) => {}
            Err(error) if error.error.kind() == ErrorKind::AlreadyExists => {
                if !matches_existing(path, bytes)? {
                    return Err(conflict());
                }
            }
            Err(error) => return Err(error.error.into()),
        }
    }
    Ok(())
}

fn matches_existing(path: &Path, expected: &[u8]) -> Result<bool> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    if !metadata.is_file() || metadata.len() != expected.len() as u64 {
        return Err(conflict());
    }
    let mut existing = Vec::new();
    File::open(path)?
        .take(expected.len() as u64 + 1)
        .read_to_end(&mut existing)?;
    if existing != expected {
        return Err(conflict());
    }
    Ok(true)
}

fn conflict() -> Error {
    Error::new(
        "revision_conflict",
        "输出目录或文件与此方法包不一致，请选择另一目录。",
    )
}
