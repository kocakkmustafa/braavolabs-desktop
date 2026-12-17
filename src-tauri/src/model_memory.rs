// Only free physical bytes leave the host. Unavailable measurements stay unknown.
#[tauri::command]
pub fn model_free_bytes(window: tauri::WebviewWindow) -> Option<u64> {
    if window.label() != super::MAIN_WINDOW_LABEL {
        return None;
    }
    free_bytes()
}

#[cfg(any(target_os = "macos", test))]
fn mac_pages(report: &str) -> Option<u64> {
    let mut lines = report.lines();
    let (_, page) = lines.next()?.split_once("page size of ")?;
    let size: u64 = page.strip_suffix(" bytes)")?.parse().ok()?;
    let free: u64 = lines
        .find_map(|l| l.strip_prefix("Pages free:"))?
        .trim()
        .trim_end_matches('.')
        .parse()
        .ok()?;
    size.is_power_of_two().then_some(size)?.checked_mul(free)
}

#[cfg(target_os = "macos")]
fn free_bytes() -> Option<u64> {
    let output = std::process::Command::new("/usr/bin/vm_stat")
        .env_clear()
        .env("LC_ALL", "C")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    mac_pages(std::str::from_utf8(&output.stdout).ok()?)
}

#[cfg(any(target_os = "linux", test))]
fn linux_available(report: &str) -> Option<u64> {
    report
        .lines()
        .find_map(|l| l.strip_prefix("MemAvailable:"))?
        .trim()
        .strip_suffix(" kB")?
        .parse::<u64>()
        .ok()?
        .checked_mul(1024)
}

#[cfg(target_os = "linux")]
fn free_bytes() -> Option<u64> {
    linux_available(&std::fs::read_to_string("/proc/meminfo").ok()?)
}

#[cfg(windows)]
fn free_bytes() -> Option<u64> {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    // SAFETY: integer-only structure, initialized length, valid exclusive pointer.
    unsafe {
        let mut status: MEMORYSTATUSEX = std::mem::zeroed();
        status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
        (GlobalMemoryStatusEx(&mut status) != 0).then_some(status.ullAvailPhys)
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
fn free_bytes() -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_units_and_missing_data() {
        assert_eq!(mac_pages("Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:  2.\nPages inactive: 8."), Some(32768));
        assert_eq!(mac_pages("unknown\nPages free: 3."), None);
        assert_eq!(
            linux_available("MemTotal: 50 kB\nMemAvailable:  3 kB"),
            Some(3072)
        );
        assert_eq!(
            linux_available("MemAvailable: 18446744073709551615 kB"),
            None
        );
        assert_eq!(linux_available("MemFree: 10 kB"), None);
    }
}
