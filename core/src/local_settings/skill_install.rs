use crate::domain::{Error, Result};
use serde_json::Value;
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
use std::path::Path;

#[cfg(any(target_os = "macos", target_os = "linux", windows))]
struct Placement<'a> {
    directory: &'a Path,
    staging: &'a str,
    previous_bucket: bool,
    skill: &'a str,
    alias: bool,
    retire: bool,
}

#[cfg(any(target_os = "macos", target_os = "linux", windows))]
fn placement(input: &Value) -> Result<Placement<'_>> {
    use super::closed;
    use crate::domain::ensure;

    closed(input, &["directory", "directory_identity", "staging", "staging_identity", "staging_bucket", "skill", "skill_identity", "replace_identity", "retire", "alias", "provider_copy"])?;
    let invalid = || Error::new("invalid_input", "技能安装位置无效。");
    let alias = input.get("alias").map(|value| value.as_bool().ok_or_else(invalid)).transpose()?.unwrap_or(false);
    let provider_copy = input.get("provider_copy").map(|value| value.as_bool().ok_or_else(invalid)).transpose()?.unwrap_or(false);
    ensure(!alias || !provider_copy, "invalid_input", "技能放置方式冲突。")?;
    let directory = input["directory"].as_str().map(Path::new)
        .filter(|path| path.is_absolute() && !path.components().any(|item| item == std::path::Component::ParentDir)
            && path.ends_with(if alias || provider_copy { "skills" } else { ".agents/skills" }))
        .ok_or_else(invalid)?;
    let staging = input["staging"].as_str().filter(|value| {
        value.strip_prefix(".hetu-install-").is_some_and(|id| {
            uuid::Uuid::parse_str(id).is_ok_and(|uuid| uuid.get_version_num() == 4 && uuid.to_string() == id)
        })
    }).ok_or_else(invalid)?;
    let skill = input["skill"].as_str().filter(|value| {
        value.len() <= 64 && value.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            && value.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    }).ok_or_else(invalid)?;
    let previous_bucket = match input.get("staging_bucket") {
        None => false,
        Some(value) if value.as_str() == Some("previous") => true,
        _ => return Err(invalid()),
    };
    let retire = input.get("retire").map(|value| value.as_bool().ok_or_else(invalid)).transpose()?.unwrap_or(false);
    ensure(!(retire || alias || previous_bucket) || input.get("replace_identity").is_none(), "invalid_input", "技能安装操作无效。")?;
    Ok(Placement { directory, staging, previous_bucket, skill, alias, retire })
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(super) fn publish(input: &Value) -> Result<Value> {
    use crate::domain::ensure;
    use rustix::{fs, io::Errno};
    use serde_json::json;

    let Placement { directory, staging, previous_bucket, skill, alias, retire } = placement(input)?;

    let flags = fs::OFlags::RDONLY | fs::OFlags::DIRECTORY | fs::OFlags::NOFOLLOW | fs::OFlags::CLOEXEC;
    let parent = fs::open(directory.parent().ok_or_else(|| Error::new("invalid_input", "技能安装位置无效。"))?, flags, fs::Mode::empty())?;
    let destination = fs::openat(&parent, "skills", flags, fs::Mode::empty())?;
    let staged = fs::openat(&parent, staging, flags, fs::Mode::empty())?;
    let staged = if previous_bucket { fs::openat(&staged, ".previous", flags, fs::Mode::empty())? } else { staged };
    let (from, to) = if retire { (&destination, &staged) } else { (&staged, &destination) };
    for (file, key) in [(&destination, "directory_identity"), (&staged, "staging_identity")] {
        let stat = fs::fstat(file)?;
        ensure(input[key].as_str() == Some(&format!("{}:{}", stat.st_dev, stat.st_ino)),
            "revision_conflict", "技能安装目录已变化。")?;
    }
    let source = fs::statat(from, skill, fs::AtFlags::SYMLINK_NOFOLLOW)?;
    let expected_type = if alias { fs::FileType::Symlink } else { fs::FileType::Directory };
    ensure(fs::FileType::from_raw_mode(source.st_mode) == expected_type
        && input["skill_identity"].as_str() == Some(&format!("{}:{}", source.st_dev, source.st_ino)),
        "revision_conflict", "技能目录或链接已变化。")?;
    let result = if let Some(replace_identity) = input.get("replace_identity") {
        let expected = replace_identity.as_str().ok_or_else(|| Error::new("invalid_input", "技能替换位置无效。"))?;
        let previous = match fs::openat(&destination, skill, flags, fs::Mode::empty()) {
            Ok(value) => value,
            Err(Errno::NOENT | Errno::NOTDIR | Errno::LOOP) => return Ok(json!({"published":false})),
            Err(error) => return Err(error.into()),
        };
        let stat = fs::fstat(&previous)?;
        if expected != format!("{}:{}", stat.st_dev, stat.st_ino) {
            return Ok(json!({"published":false}));
        }
        fs::renameat_with(&staged, skill, &destination, skill, fs::RenameFlags::EXCHANGE)
    } else {
        fs::renameat_with(from, skill, to, skill, fs::RenameFlags::NOREPLACE)
    };
    match result {
        Ok(()) => {
            if alias {
                let moved = fs::statat(to, skill, fs::AtFlags::SYMLINK_NOFOLLOW)?;
                if moved.st_dev != source.st_dev || moved.st_ino != source.st_ino {
                    fs::renameat_with(to, skill, from, skill, fs::RenameFlags::NOREPLACE)?;
                    fs::fsync(from)?;
                    fs::fsync(to)?;
                    return Ok(json!({"published":false}));
                }
            }
            fs::fsync(&destination)?;
            fs::fsync(&staged)?;
            Ok(json!({"published":true}))
        }
        Err(Errno::EXIST | Errno::NOTEMPTY) => Ok(json!({"published":false})),
        Err(error) => Err(error.into()),
    }
}

#[cfg(windows)]
pub(super) fn publish(input: &Value) -> Result<Value> {
    use crate::domain::ensure;
    use crate::infrastructure::platform::{fs, metadata, FileMetadataExt};
    use serde_json::json;

    let Placement { directory, staging, previous_bucket, skill, alias, retire } = placement(input)?;
    ensure(input.get("replace_identity").is_none(), "invalid_input", "此平台使用分步替换原技能目录。")?;
    let flags = fs::OFlags::RDONLY | fs::OFlags::DIRECTORY | fs::OFlags::NOFOLLOW;
    let parent = fs::open(directory.parent().ok_or_else(|| Error::new("invalid_input", "技能安装位置无效。"))?, flags, fs::Mode::empty())?;
    let destination = fs::openat(&parent, "skills", flags, fs::Mode::empty())?;
    let staging = fs::openat(&parent, staging, flags, fs::Mode::empty())?;
    let staging = if previous_bucket { fs::openat(&staging, ".previous", flags, fs::Mode::empty())? } else { staging };
    for (file, key) in [(&destination, "directory_identity"), (&staging, "staging_identity")] {
        let identity = metadata(file)?;
        ensure(input[key].as_str() == Some(&format!("{}:{}", identity.dev(), identity.ino())),
            "revision_conflict", "技能安装目录已变化。")?;
    }
    let (from, to) = if retire { (&destination, &staging) } else { (&staging, &destination) };
    let published = fs::rename_verified_no_replace(from, to, skill, input["skill_identity"].as_str().unwrap_or(""), alias)?;
    Ok(json!({"published":published}))
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
pub(super) fn publish(_input: &Value) -> Result<Value> {
    Err(Error::new("hetu.capability_unavailable", "当前系统暂不支持安装共享技能。"))
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::publish;
    use crate::infrastructure::platform::identity;
    use serde_json::json;
    use std::{fs, path::Path};

    fn key(path: &Path) -> String {
        let (device, inode) = identity(path).unwrap();
        format!("{device}:{inode}")
    }

    #[test]
    fn moves_the_verified_directory_without_overwriting_a_concurrent_target() {
        let temp = tempfile::tempdir().unwrap();
        let parent = temp.path().canonicalize().unwrap().join(".agents");
        let destination = parent.join("skills");
        let staging = parent.join(".hetu-install-66cdf4dc-f352-49d4-8d44-d0d903397800");
        let retired = staging.join(".previous");
        let target = destination.join("managed-skill");
        let incoming = staging.join("managed-skill");
        fs::create_dir_all(&target).unwrap();
        fs::create_dir_all(&incoming).unwrap();
        fs::create_dir(&retired).unwrap();
        fs::write(target.join("SKILL.md"), "previous").unwrap();
        fs::write(incoming.join("SKILL.md"), "next").unwrap();
        let mut request = json!({"directory":destination,"directory_identity":key(&destination),
            "staging":staging.file_name().unwrap().to_str().unwrap(),"staging_identity":key(&staging),
            "skill":"managed-skill","skill_identity":key(&incoming)});
        assert_eq!(publish(&request).unwrap()["published"], false);
        assert_eq!(fs::read_to_string(target.join("SKILL.md")).unwrap(), "previous");

        let mut backup = request.clone();
        backup["staging_bucket"] = json!("previous");
        backup["staging_identity"] = json!(key(&retired));
        backup["skill_identity"] = json!(key(&target));
        backup["retire"] = json!(true);
        assert_eq!(publish(&backup).unwrap()["published"], true);
        assert_eq!(publish(&request).unwrap()["published"], true);
        assert_eq!(fs::read_to_string(target.join("SKILL.md")).unwrap(), "next");
        assert_eq!(fs::read_to_string(retired.join("managed-skill/SKILL.md")).unwrap(), "previous");

        request["skill_identity"] = json!("0:0");
        request["retire"] = json!(true);
        assert_eq!(publish(&request).unwrap()["published"], false);
        assert_eq!(fs::read_to_string(target.join("SKILL.md")).unwrap(), "next");
    }
}
