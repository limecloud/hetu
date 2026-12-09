use super::platform::{
    self, FileMetadata, FileMetadataExt,
    fs::{self, AtFlags, Mode, OFlags},
};
use super::store::Store;
use crate::domain::{Result, digest, ensure, id, media};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    path::Path,
    sync::{Mutex, OnceLock},
};

fn checked_file(file: &File) -> Result<FileMetadata> {
    let metadata = platform::metadata(file)?;
    ensure(
        metadata.is_file() && metadata.nlink() == 1 && metadata.mode() & 0o111 == 0,
        "hetu.unsafe_path",
        "素材必须是非可执行的独立普通文件，不能使用链接、目录或设备。",
    )?;
    ensure(
        metadata.len() > 0 && metadata.len() <= media::FILE_LIMIT,
        "hetu.budget_exceeded",
        "媒体文件必须非空且不超过 2 GiB。",
    )?;
    Ok(metadata)
}

pub struct VerifiedImage {
    pub scan: Value,
    pub decoded: image::DynamicImage,
}

/// 封面与图片候选共用同一解码限额；文件签名本身不足以接受图片。
pub fn decode_image(file: &mut File) -> Result<VerifiedImage> {
    const LIMIT: u64 = 32 * 1024 * 1024;
    let scan = scan(file, None)?;
    ensure(
        scan["size_bytes"]
            .as_u64()
            .is_some_and(|size| size <= LIMIT),
        "hetu.budget_exceeded",
        "图片不能超过 32 MiB。",
    )?;
    let format = match scan["media_type"].as_str() {
        Some("image/png") => image::ImageFormat::Png,
        Some("image/jpeg") => image::ImageFormat::Jpeg,
        Some("image/webp") => image::ImageFormat::WebP,
        _ => {
            return Err(crate::domain::Error::new(
                "hetu.unsupported_media",
                "封面只支持 PNG、JPEG 和 WebP。",
            ));
        }
    };
    file.seek(SeekFrom::Start(0))?;
    let mut raw = Vec::new();
    (&mut *file).take(LIMIT + 1).read_to_end(&mut raw)?;
    ensure(
        raw.len() as u64 <= LIMIT && scan["sha256"] == digest(&raw),
        "revision_conflict",
        "图片读取期间发生变化。",
    )?;
    decode_image_content(&raw, scan, format)
}

/// 网络取得的图片与本地文件共用完整解码和内存限额。
pub fn decode_image_bytes(raw: &[u8]) -> Result<VerifiedImage> {
    ensure(
        !raw.is_empty() && raw.len() <= 32 * 1024 * 1024,
        "hetu.budget_exceeded",
        "图片为空或超过 32 MiB。",
    )?;
    let format = image::guess_format(raw)
        .map_err(|_| crate::domain::Error::new("hetu.unsupported_media", "无法识别图片类型。"))?;
    let (media_type, extension) = match format {
        image::ImageFormat::Png => ("image/png", "png"),
        image::ImageFormat::Jpeg => ("image/jpeg", "jpg"),
        image::ImageFormat::WebP => ("image/webp", "webp"),
        _ => {
            return Err(crate::domain::Error::new(
                "hetu.unsupported_media",
                "只支持 PNG、JPEG 和 WebP 图片。",
            ));
        }
    };
    decode_image_content(
        raw,
        json!({"media_type":media_type,"extension":extension,"sha256":digest(raw),"size_bytes":raw.len()}),
        format,
    )
}

fn decode_image_content(
    raw: &[u8],
    scan: Value,
    format: image::ImageFormat,
) -> Result<VerifiedImage> {
    let (width, height) = image::ImageReader::with_format(std::io::Cursor::new(&raw), format)
        .into_dimensions()
        .map_err(|_| crate::domain::Error::new("hetu.unsupported_media", "图片头部或尺寸无效。"))?;
    ensure(
        (64..=8192).contains(&width)
            && (64..=8192).contains(&height)
            && u64::from(width) * u64::from(height) <= 64_000_000,
        "hetu.budget_exceeded",
        "图片宽高须为 64～8192，像素总量不超过 6400 万。",
    )?;
    let mut reader = image::ImageReader::with_format(std::io::Cursor::new(&raw), format);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(512 * 1024 * 1024);
    reader.limits(limits);
    let decoded = reader
        .decode()
        .map_err(|_| crate::domain::Error::new("hetu.unsupported_media", "图片无法完整解码。"))?;
    Ok(VerifiedImage { scan, decoded })
}

pub fn image_preview(source: &image::DynamicImage) -> Result<Value> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let rgba = source
        .thumbnail(source.width().min(512), source.height().min(512))
        .to_rgba8();
    let image = image::RgbImage::from_fn(rgba.width(), rgba.height(), |x, y| {
        let pixel = rgba.get_pixel(x, y);
        let alpha = u32::from(pixel[3]);
        image::Rgb([0, 1, 2].map(|channel| {
            ((u32::from(pixel[channel]) * alpha + 255 * (255 - alpha) + 127) / 255) as u8
        }))
    });
    let mut bytes = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 75)
        .encode_image(&image)
        .map_err(|_| crate::domain::Error::new("hetu.unsupported_media", "无法生成封面预览。"))?;
    ensure(
        bytes.len() <= 256 * 1024,
        "hetu.budget_exceeded",
        "封面预览超出传输预算。",
    )?;
    Ok(
        json!({"media_type":"image/jpeg","base64":STANDARD.encode(bytes),"width":image.width(),"height":image.height()}),
    )
}

/// 缓存只保存已解码的缩略图；每次命中前仍读取当前受管文件并核验完整摘要。
/// 授权和任务归属由调用方先检查，缓存不能赋予图片访问权。
pub fn verified_image_preview(file: &mut File, expected: &Value) -> Result<Value> {
    static PREVIEWS: OnceLock<Mutex<VecDeque<(String, Value)>>> = OnceLock::new();
    let scan = scan(file, None)?;
    ensure(
        scan["sha256"] == expected["sha256"]
            && scan["size_bytes"] == expected["size_bytes"]
            && scan["media_type"] == expected["media_type"],
        "hetu.integrity_failure",
        "候选图片字节已变化。",
    )?;
    let key = scan["sha256"].as_str().unwrap().to_owned();
    let cache = PREVIEWS.get_or_init(|| Mutex::new(VecDeque::new()));
    if let Some(preview) = cache
        .lock()
        .unwrap()
        .iter()
        .find(|(sha, _)| sha == &key)
        .map(|(_, preview)| preview.clone())
    {
        return Ok(preview);
    }
    // 解码和缩放不持有全局锁，不阻塞其他作品已缓存图片的读取。
    let image = decode_image(file)?;
    ensure(
        image.scan == scan,
        "revision_conflict",
        "图片候选读取期间发生变化。",
    )?;
    let preview = image_preview(&image.decoded)?;
    let mut cache = cache.lock().unwrap();
    if !cache.iter().any(|(sha, _)| sha == &key) {
        // 每张预览至多 256 KiB，32 项限制了常驻内存，原图不进入缓存。
        if cache.len() == 32 {
            cache.pop_front();
        }
        cache.push_back((key, preview.clone()));
    }
    Ok(preview)
}

pub fn selected_file(path: &Path) -> Result<File> {
    ensure(
        path.is_absolute(),
        "hetu.unsafe_path",
        "导入文件必须由作者选择绝对路径。",
    )?;
    ensure(
        path.file_name().is_some(),
        "hetu.unsafe_path",
        "文件名称无效。",
    )?;
    // 文件选择器授予所选文件的访问权；不额外以可读目录方式打开其父目录。
    // 最终路径不跟随链接，随后始终通过同一文件描述符核验类型、身份和摘要。
    let fd = fs::open(
        path,
        OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK,
        Mode::empty(),
    )?;
    let file = File::from(fd);
    checked_file(&file)?;
    Ok(file)
}

pub fn scan(file: &mut File, target: Option<&mut File>) -> Result<Value> {
    scan_cancellable(file, target, &|| false)
}

pub(crate) fn scan_cancellable(
    file: &mut File,
    mut target: Option<&mut File>,
    cancelled: &dyn Fn() -> bool,
) -> Result<Value> {
    let before = checked_file(file)?;
    file.seek(SeekFrom::Start(0))?;
    let mut hasher = Sha256::new();
    let mut prefix = Vec::new();
    // 有界保留文本候选以核验完整UTF-8；大媒体仍以流式摘要处理。
    let mut caption_bytes = Vec::new();
    let mut count = 0u64;
    let mut buffer = vec![0u8; 256 * 1024];
    loop {
        ensure(!cancelled(), "cancelled", "媒体文件校验已取消。")?;
        let size = file.read(&mut buffer)?;
        if size == 0 {
            break;
        }
        count += size as u64;
        ensure(
            count <= media::FILE_LIMIT,
            "hetu.budget_exceeded",
            "导入过程中素材超过 2 GiB。",
        )?;
        if prefix.len() < 64 {
            prefix.extend_from_slice(&buffer[..size.min(64 - prefix.len())]);
        }
        if caption_bytes.len() <= media::CAPTION_LIMIT {
            let remaining = media::CAPTION_LIMIT + 1 - caption_bytes.len();
            caption_bytes.extend_from_slice(&buffer[..size.min(remaining)]);
        }
        hasher.update(&buffer[..size]);
        if let Some(target) = &mut target {
            target.write_all(&buffer[..size])?;
        }
    }
    let after = checked_file(file)?;
    ensure(
        before.dev() == after.dev()
            && before.ino() == after.ino()
            && before.len() == count
            && after.len() == count
            && before.mtime() == after.mtime()
            && before.mtime_nsec() == after.mtime_nsec()
            && before.ctime() == after.ctime()
            && before.ctime_nsec() == after.ctime_nsec(),
        "revision_conflict",
        "读取过程中原素材发生变化，请重新选择并核对。",
    )?;
    let mut result = media::signature(&prefix)?;
    if result["kind"] == "caption" {
        result = media::inspect_content(&caption_bytes)?;
    }
    result["size_bytes"] = json!(count);
    result["sha256"] = json!(format!("{:x}", hasher.finalize()));
    Ok(result)
}

impl Store {
    // 调用方持有作品写锁。若进程在回执提交前中断，按原偏移核对已经写入的字节。
    pub(crate) fn append_media_upload(&self, path: &str, offset: u64, content: &[u8]) -> Result<()> {
        let (parent, leaf) = self.parent(path, false)?;
        let flags = OFlags::RDWR | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK;
        let flags = if offset == 0 {
            flags | OFlags::CREATE
        } else {
            flags
        };
        let mut file = File::from(fs::openat(&parent, leaf, flags, Mode::from_raw_mode(0o600))?);
        let metadata = platform::metadata(&file)?;
        ensure(
            metadata.is_file() && metadata.nlink() == 1 && metadata.mode() & 0o111 == 0,
            "hetu.unsafe_path",
            "媒体暂存须使用独立普通文件。",
        )?;
        let end = offset + content.len() as u64;
        ensure(
            (offset..=end).contains(&metadata.len()),
            "hetu.integrity_failure",
            "媒体暂存长度与已确认偏移不一致。",
        )?;
        file.seek(SeekFrom::Start(offset))?;
        let mut present = vec![0; (metadata.len() - offset) as usize];
        file.read_exact(&mut present)?;
        ensure(
            content.starts_with(&present),
            "idempotency_conflict",
            "部分分块已经落盘，请沿原字节和偏移恢复。",
        )?;
        file.write_all(&content[present.len()..])?;
        file.sync_all()?;
        fs::fsync(&parent)?;
        Ok(())
    }

    pub(crate) fn discard_media_upload(&self, path: &str) -> Result<()> {
        let (parent, leaf) = self.parent(path, false)?;
        match fs::statat(&parent, &leaf, AtFlags::SYMLINK_NOFOLLOW) {
            Err(platform::Errno::NOENT) => {
                fs::fsync(&parent)?;
                return Ok(());
            }
            Err(error) => return Err(error.into()),
            Ok(stat) => ensure(
                fs::FileType::from_raw_mode(stat.st_mode) == fs::FileType::RegularFile
                    && stat.st_nlink == 1,
                "hetu.unsafe_path",
                "媒体暂存须使用独立普通文件。",
            )?,
        }
        fs::unlinkat(&parent, &leaf, AtFlags::empty())?;
        fs::fsync(&parent)?;
        Ok(())
    }

    pub fn managed_media(&self, path: &str) -> Result<File> {
        let (parent, leaf) = self.parent(path, false)?;
        let file = File::from(fs::openat(
            &parent,
            leaf,
            OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK,
            Mode::empty(),
        )?);
        checked_file(&file)?;
        Ok(file)
    }

    pub fn import_media(&self, path: &str, source: &mut File, expected: &Value) -> Result<()> {
        self.import_media_with(path, expected, |target| scan(source, Some(target)))
    }
    pub fn import_media_bytes(&self, path: &str, content: &[u8], expected: &Value) -> Result<()> {
        self.import_media_with(path, expected, |target| {
            target.write_all(content)?;
            Ok(json!({"sha256":digest(content),"size_bytes":content.len()}))
        })
    }
    fn import_media_with(
        &self,
        path: &str,
        expected: &Value,
        write: impl FnOnce(&mut File) -> Result<Value>,
    ) -> Result<()> {
        let (parent, leaf) = self.parent(path, true)?;
        ensure(
            !self.exists(path)?,
            "hetu.integrity_failure",
            "素材文件已存在，不能覆盖。",
        )?;
        let temporary = format!(".{}", id("media-import"));
        let fd = fs::openat(
            &parent,
            &temporary,
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC | OFlags::NOFOLLOW,
            Mode::from_raw_mode(0o600),
        )?;
        let mut target = File::from(fd);
        let imported = (|| {
            let actual = write(&mut target)?;
            ensure(
                actual["sha256"] == expected["sha256"]
                    && actual["size_bytes"] == expected["size_bytes"],
                "revision_conflict",
                "素材与作者预览的文件摘要不同，请重新检查。",
            )?;
            target.sync_all()?;
            // 原子独占安装，不覆盖并发出现的目标；解除临时硬链接后才登记元数据。
            fs::linkat(&parent, &temporary, &parent, &leaf, AtFlags::empty())?;
            fs::unlinkat(&parent, &temporary, AtFlags::empty())?;
            fs::fsync(&parent)?;
            Ok(())
        })();
        if imported.is_err() {
            let _ = fs::unlinkat(&parent, &temporary, AtFlags::empty());
        }
        imported
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interrupted_upload_keeps_written_prefix_and_resumes_original_bytes() {
        let directory = tempfile::tempdir().unwrap();
        let store = Store::open(directory.path()).unwrap();
        store.directory("staging").unwrap();
        let path = "staging/payload";
        store.install(path, b"fixedpartial", true).unwrap();
        let offset = b"fixed".len() as u64;
        assert_eq!(
            store.append_media_upload(path, offset, b"replaced").unwrap_err().code,
            "idempotency_conflict"
        );
        store.append_media_upload(path, offset, b"partial block").unwrap();
        store.append_media_upload(path, offset, b"partial block").unwrap();
        assert_eq!(store.read(path).unwrap(), b"fixedpartial block");
    }
}
