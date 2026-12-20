//! BRA-459 BIL-10: what the computer-control driver can do on each OS, judged
//! per OS. Nothing here is inherited across platforms: macOS being proven says
//! nothing about Windows or Linux, and a Windows CI run only proves the Windows
//! build compiles. A capability is `Native` only when a driver for that OS exists
//! in this crate; `Planned` carries the OS fact that gates it; `Refused` is a
//! hard limit of the OS that the driver must never try to bypass.

use serde::Serialize;

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Os {
    Macos,
    Windows,
    LinuxX11,
    LinuxWayland,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum State {
    /// A driver for this OS exists in this crate.
    Native,
    /// No driver yet; the note names what the OS needs.
    Planned,
    /// The OS forbids it for a normal user process, or offers no mechanism; never attempted.
    Refused,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Capability {
    pub name: &'static str,
    pub state: State,
    pub note: &'static str,
}

const fn cap(name: &'static str, state: State, note: &'static str) -> Capability {
    Capability { name, state, note }
}

const MACOS: &[Capability] = &[
    cap("window-capture", State::Native, "CGWindowList, Screen Recording permission"),
    cap("pointer-and-keys", State::Native, "CGEvent, Accessibility permission"),
    cap("focus-check", State::Native, "frontmost app and AXUIElement"),
    cap("secure-field-guard", State::Native, "secure event input / AX secure text field"),
    cap("permission-prompts", State::Native, "system privacy panes"),
];

const WINDOWS: &[Capability] = &[
    cap("window-capture", State::Planned, "PrintWindow / Windows.Graphics.Capture on the HWND; protected (DRM) windows capture black and must not count as proof"),
    cap("pointer-and-keys", State::Planned, "SendInput; UIPI silently drops input to an elevated or higher-integrity target while still reporting success, so its return value is never proof"),
    cap("focus-check", State::Planned, "GetForegroundWindow and process image; foreground lock can refuse SetForegroundWindow"),
    cap("secure-field-guard", State::Planned, "UI Automation IsPassword; no equivalent for custom-drawn fields, so typing there stays refused"),
    cap("permission-prompts", State::Refused, "Windows has no per-app input grant; the app allow list is the only consent gate"),
    cap("secure-desktop", State::Refused, "UAC, lock screen and Ctrl+Alt+Del run on a desktop SendInput cannot reach"),
];

const LINUX_X11: &[Capability] = &[
    cap("window-capture", State::Planned, "XGetImage / XComposite on the window; an obscured or composited window can read blank, so a blank frame is never proof"),
    cap("pointer-and-keys", State::Planned, "XTEST; reaches X clients only (XWayland windows of a Wayland session belong to the Wayland entry)"),
    cap("focus-check", State::Planned, "_NET_ACTIVE_WINDOW and _NET_WM_PID"),
    cap("secure-field-guard", State::Planned, "AT-SPI password role; absent for toolkits without accessibility, so typing there stays refused"),
    cap("permission-prompts", State::Refused, "X11 has no per-app input grant; the app allow list is the only consent gate"),
];

const LINUX_WAYLAND: &[Capability] = &[
    cap("window-capture", State::Planned, "xdg-desktop-portal Screenshot/ScreenCast with a user prompt; no silent capture"),
    cap("pointer-and-keys", State::Refused, "no synthetic input for ordinary Wayland clients; libei/portal RemoteDesktop only with a user prompt, not built"),
    cap("focus-check", State::Refused, "Wayland exposes no global focus query to clients"),
    cap("secure-field-guard", State::Planned, "AT-SPI password role; absent for toolkits without accessibility, so typing there stays refused"),
    cap("permission-prompts", State::Planned, "portal consent dialogs"),
];

pub fn capabilities(os: Os) -> &'static [Capability] {
    match os {
        Os::Macos => MACOS,
        Os::Windows => WINDOWS,
        Os::LinuxX11 => LINUX_X11,
        Os::LinuxWayland => LINUX_WAYLAND,
    }
}

pub fn current_os() -> Os {
    if cfg!(target_os = "macos") {
        Os::Macos
    } else if cfg!(target_os = "windows") {
        Os::Windows
    } else if std::env::var_os("WAYLAND_DISPLAY").is_some() || std::env::var("XDG_SESSION_TYPE").is_ok_and(|v| v == "wayland") {
        Os::LinuxWayland
    } else {
        Os::LinuxX11
    }
}

/// True only when every action the loop needs (capture, input, focus check, secure-field guard) is Native.
pub fn driver_ready(os: Os) -> bool {
    ["window-capture", "pointer-and-keys", "focus-check", "secure-field-guard"]
        .iter()
        .all(|n| capabilities(os).iter().any(|c| c.name == *n && c.state == State::Native))
}

/// The honest refusal text for an OS whose driver is missing (never "macOS only" for an OS that has a plan).
#[cfg_attr(target_os = "macos", allow(dead_code))] // called only by the non-macOS refusal branches
pub fn unsupported_message(os: Os) -> String {
    match os {
        Os::Macos => "computer control is available on this Mac".into(),
        Os::Windows => "computer control has no Windows driver yet (capture, SendInput and the focus check are not built); nothing was done".into(),
        Os::LinuxX11 => "computer control has no Linux X11 driver yet (XTEST capture and input are not built); nothing was done".into(),
        Os::LinuxWayland => "computer control has no Linux Wayland driver yet and Wayland gives clients no silent input or focus query; nothing was done".into(),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub os: Os,
    pub driver_ready: bool,
    pub capabilities: &'static [Capability],
}

pub fn report() -> Report {
    let os = current_os();
    Report { os, driver_ready: driver_ready(os), capabilities: capabilities(os) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_macos_has_a_ready_driver() {
        assert!(driver_ready(Os::Macos));
        assert!(!driver_ready(Os::Windows));
        assert!(!driver_ready(Os::LinuxX11));
        assert!(!driver_ready(Os::LinuxWayland));
    }

    #[test]
    fn each_os_is_judged_on_its_own_capability_list() {
        for os in [Os::Macos, Os::Windows, Os::LinuxX11, Os::LinuxWayland] {
            let caps = capabilities(os);
            for need in ["window-capture", "pointer-and-keys", "focus-check", "secure-field-guard", "permission-prompts"] {
                assert!(caps.iter().any(|c| c.name == need), "{os:?} lacks {need}");
            }
            assert!(caps.iter().all(|c| !c.note.is_empty()));
        }
        // Windows and Linux never inherit macOS "Native".
        for os in [Os::Windows, Os::LinuxX11, Os::LinuxWayland] {
            assert!(capabilities(os).iter().all(|c| c.state != State::Native));
        }
    }

    #[test]
    fn os_hard_limits_are_recorded_not_bypassed() {
        assert!(capabilities(Os::Windows).iter().any(|c| c.name == "secure-desktop" && c.state == State::Refused));
        let wayland = capabilities(Os::LinuxWayland).iter().find(|c| c.name == "pointer-and-keys").unwrap();
        assert_eq!(wayland.state, State::Refused);
        let x11 = capabilities(Os::LinuxX11).iter().find(|c| c.name == "pointer-and-keys").unwrap();
        assert_eq!(x11.state, State::Planned);
    }

    #[test]
    fn refusal_text_names_the_real_os() {
        assert!(unsupported_message(Os::Windows).contains("Windows"));
        assert!(unsupported_message(Os::LinuxX11).contains("X11"));
        assert!(unsupported_message(Os::LinuxWayland).contains("Wayland"));
        assert!(!unsupported_message(Os::LinuxX11).contains("macOS"));
    }

    #[test]
    fn current_os_matches_the_build_target() {
        let os = current_os();
        assert_eq!(os == Os::Macos, cfg!(target_os = "macos"));
        assert_eq!(os == Os::Windows, cfg!(target_os = "windows"));
        assert_eq!(report().driver_ready, driver_ready(os));
    }
}
