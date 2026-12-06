//! 独立会话宿主从自己固定的应用资源启动。
use crate::{Error, Result, domain::ensure, infrastructure::platform};
use std::{
    fs,
    path::{Path, PathBuf},
};
use uuid::Uuid;

pub(super) struct Runtime {
    path: PathBuf,
    handed_off: bool,
}

impl Runtime {
    pub(super) fn path(&self) -> &Path {
        &self.path
    }
    pub(super) fn node(&self) -> PathBuf {
        self.bin()
            .join(if cfg!(windows) { "node.exe" } else { "node" })
    }
    pub(super) fn script(&self) -> PathBuf {
        self.path.join("app/dist/agent-machine-service.mjs")
    }
    pub(super) fn bin(&self) -> PathBuf {
        self.path.join("bin")
    }
    pub(super) fn handoff(mut self) -> Self {
        self.handed_off = true;
        self
    }
    fn publish(&mut self, id: Uuid) -> Result<()> {
        let published = self.path.with_file_name(format!("runtime-{id}"));
        fs::rename(&self.path, &published)?;
        self.path = published;
        Ok(())
    }
    pub(super) fn record_broker(&self, pid: u32) -> Result<()> {
        let store = crate::infrastructure::store::Store::open(&self.path)?;
        let receipt = serde_json::json!({"version": 1, "pid": pid, "idle": true});
        store.install("broker-owner.json", &serde_json::to_vec(&receipt)?, false)
    }
}

impl Drop for Runtime {
    fn drop(&mut self) {
        if !self.handed_off {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

fn copy(source: &Path, target: &Path) -> Result<()> {
    let metadata = fs::symlink_metadata(source)?;
    if metadata.is_file() {
        fs::copy(source, target)?;
    } else if metadata.is_dir() {
        fs::create_dir(target)?;
        for item in fs::read_dir(source)? {
            let item = item?;
            let name = item.file_name();
            copy(&item.path(), &target.join(name))?;
        }
    } else {
        return Err(Error::new(
            "hetu.unsafe_path",
            "随包会话资源包含无法固定的文件。",
        ));
    }
    Ok(())
}

pub(super) fn stage(owner: &Path, resources: &Path, node: &Path) -> Result<Runtime> {
    let id = Uuid::new_v4();
    let pid = std::process::id();
    let mut runtime = stage_named(owner, resources, node, &format!("staging-{pid}-{id}"))?;
    runtime.record_broker(pid)?;
    runtime.publish(id)?;
    Ok(runtime)
}

fn stage_named(owner: &Path, resources: &Path, node: &Path, name: &str) -> Result<Runtime> {
    let resources = resources.canonicalize()?;
    let owner = owner.canonicalize()?;
    ensure(
        !owner.starts_with(&resources),
        "hetu.unsafe_path",
        "会话宿主目录必须位于安装资源之外。",
    )?;
    if cfg!(windows) {
        remove_stopped(&owner);
    }
    let original = platform::identity(&resources)?;
    let path = owner.join(name);
    super::private_dir(&path)?;
    let runtime = Runtime {
        path,
        handed_off: false,
    };
    copy(&resources.join("bin"), &runtime.bin())?;
    fs::create_dir(runtime.path.join("app"))?;
    for relative in [
        "app/dist",
        "app/node_modules",
        "app/package.json",
        "integrations",
    ] {
        copy(&resources.join(relative), &runtime.path.join(relative))?;
    }
    let target_node = runtime.node();
    let bundled_node = resources.join("bin").join(target_node.file_name().unwrap());
    if node.canonicalize()? != bundled_node {
        fs::copy(node, &target_node)?;
    }
    ensure(
        platform::identity(&resources)? == original,
        "hetu.runtime_unavailable",
        "安装资源在会话宿主启动期间已替换，请重试原操作。",
    )?;
    Ok(runtime)
}

/// 私有 App Server 入口。源资源固定为当前安装，目标限定在本次桌面配置目录下。
pub fn stage_desktop_terminal_runtime(profile: &Path, runtime_owner: &str, pid: i32) -> Result<String> {
    ensure(
        matches!(runtime_owner, "pty" | "codex") && pid >= 2,
        "invalid_input",
        "桌面运行时归属无效。",
    )?;
    super::private_dir(profile)?;
    let sessions = profile.join("agent-sessions");
    super::private_dir(&sessions)?;
    let owner = sessions.join("pty-hosts");
    super::private_dir(&owner)?;
    let executable = std::env::current_exe()?;
    let bin = executable.parent().filter(|path| path.ends_with("bin"))
        .ok_or_else(|| Error::new("hetu.runtime_unavailable", "桌面运行时须从正式安装资源启动。"))?;
    let resources = bin.parent().unwrap();
    let node = bin.join(if cfg!(windows) { "node.exe" } else { "node" });
    let id = Uuid::new_v4();
    let name = format!("runtime-{id}");
    #[cfg(unix)]
    let runtime = {
        use std::io::Write;

        ensure(
            rustix::process::getppid().is_some_and(|parent| parent.as_raw_pid() == pid),
            "invalid_input",
            "桌面运行时调用进程已变化。",
        )?;
        let staging = format!("staging-{}-{id}", std::process::id());
        let mut runtime = stage_named(&owner, resources, &node, &staging)?;
        let receipt_path = runtime.path.join(format!("{runtime_owner}-owner.json"));
        let mut receipt = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(receipt_path)?;
        let owner_record = serde_json::json!({"version": 1, "pid": pid, "pending": 0, "groups": []});
        write!(receipt, "{owner_record}")?;
        receipt.sync_all()?;
        runtime.publish(id)?;
        runtime
    };
    #[cfg(not(unix))]
    let runtime = stage_named(&owner, resources, &node, &name)?;
    runtime.handoff();
    Ok(name)
}

pub(super) fn remove_abandoned_staging(owner: &Path) {
    let Ok(entries) = fs::read_dir(owner) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some((pid, id)) = name.to_str().and_then(|name| {
            name.strip_prefix("staging-")?.split_once('-')
        }) else {
            continue;
        };
        if id.len() != 36 || Uuid::parse_str(id).is_err()
            || !entry.file_type().is_ok_and(|kind| kind.is_dir())
        {
            continue;
        }
        if let Ok(pid) = pid.parse::<u32>()
            && pid >= 2
            && process_exited(pid)
        {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

#[cfg(unix)]
pub(super) fn process_exited(pid: u32) -> bool {
    use rustix::process::{Pid, test_kill_process};
    i32::try_from(pid).ok()
        .and_then(Pid::from_raw)
        .is_some_and(|pid| test_kill_process(pid) == Err(rustix::io::Errno::SRCH))
}

#[cfg(windows)]
pub(super) fn process_exited(pid: u32) -> bool {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, ERROR_INVALID_PARAMETER, WAIT_OBJECT_0},
        System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject},
    };
    // SAFETY: 只查询指定进程的退出状态，成功取得的句柄在本次检查结束时关闭。
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            return std::io::Error::last_os_error().raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32);
        }
        let exited = WaitForSingleObject(handle, 0) == WAIT_OBJECT_0;
        CloseHandle(handle);
        exited
    }
}

fn remove_stopped(owner: &Path) {
    let Ok(entries) = fs::read_dir(owner) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if !name
            .to_str()
            .and_then(|name| name.strip_prefix("runtime-"))
            .is_some_and(|suffix| Uuid::parse_str(suffix).is_ok())
            || !entry.file_type().is_ok_and(|kind| kind.is_dir())
        {
            continue;
        }
        let path = entry.path();
        if fs::symlink_metadata(path.join("stopped")).is_ok_and(|value| value.is_file()) {
            let _ = fs::remove_dir_all(path);
        }
    }
}
