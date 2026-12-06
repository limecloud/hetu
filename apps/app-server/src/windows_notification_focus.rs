use std::ffi::c_void;
use std::ptr::null;
use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
use windows_sys::core::{GUID, w};

type QueryState = unsafe extern "system" fn(
    *const u64,
    *const GUID,
    *const c_void,
    *mut u32,
    *mut c_void,
    *mut u32,
) -> i32;

// Windows Shell 发布的当前 Quiet Hours 配置。接口和状态数据格式未公开。
const QUIET_HOURS_ACTIVE_PROFILE: u64 = 0x0D83063EA3BF1C75;

pub fn active() -> bool {
    let mut profile = 0_u32;
    let mut size = size_of::<u32>() as u32;
    let mut stamp = 0;
    // SAFETY: 只查询系统已加载的模块，符号签名与 Windows ABI 一致。
    // 查询用固定状态名及有效的输出缓冲区，缺少符号时不调用。
    let status = unsafe {
        let module = GetModuleHandleW(w!("ntdll.dll"));
        if module.is_null() {
            return false;
        }
        let Some(symbol) = GetProcAddress(module, c"NtQueryWnfStateData".as_ptr().cast()) else {
            return false;
        };
        let query = std::mem::transmute::<_, QueryState>(symbol);
        query(
            &QUIET_HOURS_ACTIVE_PROFILE,
            null(),
            null(),
            &mut stamp,
            (&mut profile as *mut u32).cast(),
            &mut size,
        )
    };
    status >= 0 && size == size_of::<u32>() as u32 && matches!(profile, 1 | 2)
}
