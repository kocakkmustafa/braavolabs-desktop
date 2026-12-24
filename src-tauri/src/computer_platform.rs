//! BRA-459 BIL-10: what the computer-control driver can do on each OS, judged
//! per OS. Nothing here is inherited across platforms: macOS being proven says
//! nothing about Windows or Linux, and a Windows CI run only proves the Windows
//! build compiles. A capability is `Native` only when a driver for that OS exists
//! in this crate; `Refused` is a hard limit of the OS that the driver must never try to bypass.

use serde::Serialize;
use sha2::{Digest, Sha256};

/// Whether this build may control the computer it runs on. macOS: yes, as before. The Windows driver
/// stays off until it was tried on real machines: only a build made with `BRAAVO_BIL10_DRIVER=1` runs it.
pub fn enabled() -> bool {
    cfg!(target_os = "macos") || (option_env!("BRAAVO_BIL10_DRIVER") == Some("1") && driver_ready(current_os()))
}

/// (app id, name) of the program at `path`, for the systems that give an app no id of its own. The id
/// names the whole path: another program with the same file name is another app. It keeps to the
/// letters of a macOS bundle id, which is what the allowed apps and the server take.
#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
pub fn app_id(os: Os, path: &str) -> Option<(String, String)> {
    let windows = os == Os::Windows;
    let file = path.rsplit(|c| c == '/' || (windows && c == '\\')).next().filter(|f| !f.is_empty())?;
    let whole = if windows { path.to_lowercase() } else { path.to_string() };
    let hash: String = Sha256::digest(whole.as_bytes()).iter().take(12).map(|b| format!("{b:02x}")).collect();
    // The words of banks and wallets are looked for in the id too, so letters like ü keep their base.
    let base = |c: char| match c { 'ü' => 'u', 'ı' => 'i', 'ş' => 's', 'ç' => 'c', 'ö' => 'o', 'ğ' => 'g', c => c };
    let plain: String = file.to_lowercase().chars().map(base).take(80).map(|c| if c.is_ascii_alphanumeric() || "._-".contains(c) { c } else { '_' }).collect();
    let name = if windows { file.rsplit_once('.').map_or(file, |(name, _)| name) } else { file };
    Some((format!("{}{plain}.{hash}", if windows { "win." } else { "linux." }), name.to_string()))
}

/// Programs that are never controlled, by their file name in lower case without ".exe": system,
/// security, shells and whatever runs commands, installers, password managers, and this app.
pub const BLOCKED_PROGRAMS: &[&str] = &[
    // Windows
    "applicationframehost", "cmd", "conhost", "consent", "control", "credentialuibroker", "dllhost", "explorer", "lockapp", "logonui", "mmc", "msconfig", "mshta", "msiexec",
    "openconsole", "powershell", "powershell_ise", "pwsh", "regedit", "rundll32", "searchhost", "securityhealthsystray", "shellexperiencehost", "startmenuexperiencehost",
    "systemsettings", "taskmgr", "windowsterminal", "wscript", "cscript", "wt", "bash", "wsl", "java", "javaw", "node",
    "mintty", "git-bash", "conemu", "conemu64", "cmder", "putty", "kitty_portable", "mobaxterm", "securecrt", "ttermpro", "nu", "ubuntu", "debian", "regedt32", "mstsc", "vmconnect", "anydesk",
    "teamviewer", "rustdesk", "autohotkey", "autohotkey64", "autohotkey32", "autohotkeyu64", "procexp", "procexp64", "processhacker", "systeminformer",
    // Linux
    "rofi", "dmenu", "krunner", "xfce4-appfinder", "lxpolkit", "busybox", "remmina", "sh", "zsh", "fish", "dash", "xterm", "urxvt", "konsole", "gnome-terminal", "gnome-terminal-server", "ptyxis", "kgx", "gnome-console", "xfce4-terminal", "mate-terminal", "lxterminal",
    "qterminal", "terminator", "tilix", "guake", "yakuake", "foot", "st", "gnome-control-center", "gnome-shell", "plasmashell", "kwin_x11", "gnome-software", "plasma-discover",
    "synaptic", "seahorse", "kwalletmanager", "gnome-system-monitor", "plasma-systemmonitor", "gnome-disks", "gparted", "polkit-gnome-authentication-agent-1",
    "polkit-kde-authentication-agent-1", "pinentry", "pinentry-gtk-2", "pinentry-qt", "pinentry-gnome3", "gcr-prompter", "gjs", "gjs-console", "perl", "ruby",
    // both
    "alacritty", "kitty", "wezterm", "wezterm-gui", "ghostty", "hyper", "warp", "tabby", "1password", "bitwarden", "lastpass", "dashlane", "keepass", "keepassxc", "keeper", "keeperpasswordmanager", "nordpass", "enpass", "roboform", "protonpass", "proton_pass", "yubioath-desktop", "authenticator",
    "braavolabs", "braavolabs-desktop",
    // one program that runs many others: its path does not say which app it is
    "electron", "dotnet", "mono", "wine", "wine-preloader", "wine64", "wine64-preloader", "ssh", "sshd", "xpra", "sudo", "su", "pkexec", "tmux", "screen",
];

/// Web browsers by file name: web pages go through the Braavo browser instead.
pub const BROWSER_PROGRAMS: &[&str] = &[
    "chrome", "google-chrome", "chromium", "chromium-browser", "firefox", "firefox-bin", "firefox-esr", "msedge", "microsoft-edge", "iexplore", "brave", "brave-browser", "opera", "vivaldi",
    "vivaldi-bin", "zen", "zen-bin", "librewolf", "waterfox", "tor", "epiphany", "falkon", "arc", "browser", "yandex-browser", "duckduckgo", "floorp", "mullvadbrowser", "mullvad-browser", "seamonkey", "palemoon", "maxthon", "thorium", "thorium-browser",
];

/// Families whose names carry a version or a letter behind them ("python3.13t"): never controlled.
pub const BLOCKED_FAMILIES: &[&str] = &["python", "qemu-", "ld-linux", "ld-musl"];

/// The file name in an id of `app_id`, without ".exe".
fn program(id: &str) -> Option<&str> {
    let rest = id.strip_prefix("win.").or_else(|| id.strip_prefix("linux."))?;
    let file = rest.rsplit_once('.').map_or(rest, |(file, _)| file);
    Some(file.strip_suffix(".exe").unwrap_or(file))
}

/// `Some(true)`: an id of `app_id` that is a web browser. `Some(false)`: another program that is never
/// controlled. A version at the end of the name does not hide it ("python3.12").
pub fn never(id: &str) -> Option<bool> {
    let id = id.to_ascii_lowercase();
    let name = program(&id)?;
    let bare = name.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.' || c == '-');
    let in_list = |list: &[&str]| list.iter().any(|n| *n == name || *n == bare);
    if in_list(BROWSER_PROGRAMS) {
        return Some(true);
    }
    (in_list(BLOCKED_PROGRAMS) || BLOCKED_FAMILIES.iter().any(|f| name.starts_with(f))).then_some(false)
}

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
    cap("window-capture", State::Native, "PrintWindow on the window; a window that hides from captures and a picture of one colour are refused"),
    cap("pointer-and-keys", State::Native, "SendInput, after the rights of the target were compared; UIPI silently drops input to an elevated or higher-integrity target while still reporting success, so its return value is never proof"),
    cap("focus-check", State::Native, "GetForegroundWindow, process image and UI Automation focus; when the foreground lock refuses SetForegroundWindow the step is cancelled"),
    cap("secure-field-guard", State::Native, "UI Automation IsPassword; a field it does not name is refused"),
    cap("permission-prompts", State::Refused, "Windows has no per-app input grant; the app allow list is the only consent gate"),
    cap("background", State::Refused, "Windows keeps no keyboard focus for an app that is not in front"),
    cap("secure-desktop", State::Refused, "UAC, lock screen and Ctrl+Alt+Del run on a desktop SendInput cannot reach"),
];

const LINUX_X11: &[Capability] = &[
    cap("window-capture", State::Native, "GetImage on the window; without a compositor only while nothing lies on it, and a picture of one colour is refused"),
    cap("pointer-and-keys", State::Native, "XTEST with the server held for each step; refused while another program holds the keyboard or the pointer, which is how screens are locked"),
    cap("focus-check", State::Native, "_NET_ACTIVE_WINDOW, the input focus, and the process the server itself names (X-Resource); programs in a container of their own are not named and stay refused"),
    cap("secure-field-guard", State::Native, "AT-SPI password role; toolkits without accessibility name no field, so typing there is refused"),
    cap("permission-prompts", State::Refused, "X11 has no per-app input grant; the app allow list is the only consent gate"),
    cap("background", State::Refused, "keys go to the window in front only"),
];

const LINUX_WAYLAND: &[Capability] = &[
    cap("window-capture", State::Refused, "the portal gives a picture only after a question of its own, and never says which program or window it shows"),
    cap("pointer-and-keys", State::Refused, "the RemoteDesktop portal sends input after a question of its own, but to a place on a screen or to whatever has the keyboard: it cannot be bound to the approved window"),
    cap("focus-check", State::Refused, "Wayland tells a program neither which window is in front nor where one is, so an approval could not be held to its window"),
    cap("secure-field-guard", State::Refused, "AT-SPI names the field, but not surely the window that has the keyboard"),
    cap("permission-prompts", State::Refused, "nothing is asked for, because nothing could be done safely with it"),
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
        Os::Windows => "computer control is not switched on for Windows in this version; nothing was done".into(),
        Os::LinuxX11 => "computer control is not switched on for Linux in this version; nothing was done".into(),
        Os::LinuxWayland => "computer control does not work in a Wayland session, which does not say which window is in front; sign in with an X11 (Xorg) session; nothing was done".into(),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub os: Os,
    pub driver_ready: bool,
    /// This build can control this computer, but only from an X11 session.
    pub other_session: bool,
    pub capabilities: &'static [Capability],
}

pub fn report() -> Report {
    let os = current_os();
    Report { os, driver_ready: enabled(), other_session: os == Os::LinuxWayland && option_env!("BRAAVO_BIL10_DRIVER") == Some("1"), capabilities: capabilities(os) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_program_is_named_by_its_whole_path() {
        let id = |os, path| app_id(os, path).unwrap();
        let (notes, name) = id(Os::Windows, r"C:\Windows\System32\notepad.exe");
        assert_eq!(name, "notepad");
        assert!(notes.starts_with("win.notepad.exe.") && crate::computer::is_bundle_id(&notes));
        assert_eq!(id(Os::Windows, r"c:\windows\system32\NOTEPAD.EXE").0, notes, "Windows does not tell letter case apart");
        assert_ne!(id(Os::Windows, r"C:\Users\me\notepad.exe").0, notes, "the same name elsewhere is another app");
        assert_ne!(id(Os::LinuxX11, "/usr/bin/gedit").0, id(Os::LinuxX11, "/usr/bin/Gedit").0);
        assert!(crate::computer::is_bundle_id(&id(Os::LinuxX11, "/opt/Çok Uzun/Uygulama Adı").0));
        assert_eq!(app_id(Os::LinuxX11, "/usr/bin/"), None);
    }

    #[test]
    fn shells_system_tools_and_browsers_are_never_controlled() {
        let blocked = |os, path| crate::computer::blocked_reason(Some(&app_id(os, path).unwrap().0), None);
        for path in [r"C:\Windows\System32\cmd.exe", r"C:\x\PowerShell.exe", r"C:\Windows\regedit.exe", r"C:\p\1Password.exe", r"C:\py\python3.12.exe", r"C:\b\MyBank.exe", r"C:\b\Cüzdan.exe", r"C:\py\python3.13t.exe"] {
            assert!(blocked(Os::Windows, path).is_some(), "{path}");
        }
        for path in ["/usr/bin/xterm", "/usr/bin/python3.12", "/usr/libexec/gnome-terminal-server", "/usr/bin/keepassxc", "/usr/bin/bash"] {
            assert!(blocked(Os::LinuxX11, path).is_some(), "{path}");
        }
        assert!(blocked(Os::Windows, r"C:\Program Files\Google\Chrome\Application\chrome.exe").unwrap().contains("Braavo browser"));
        assert!(blocked(Os::LinuxX11, "/usr/lib/firefox/firefox").unwrap().contains("Braavo browser"));
        for (os, path) in [(Os::Windows, r"C:\Windows\notepad.exe"), (Os::LinuxX11, "/usr/bin/gedit")] {
            assert!(blocked(os, path).is_none(), "{path}");
        }
    }

    #[test]
    fn only_macos_is_on_without_the_build_switch() {
        let switched = option_env!("BRAAVO_BIL10_DRIVER") == Some("1");
        assert!(enabled() || !cfg!(target_os = "macos"));
        assert!(!enabled() || cfg!(target_os = "macos") || switched);
    }

    #[test]
    fn every_system_but_wayland_has_a_driver() {
        assert!(driver_ready(Os::Macos));
        assert!(driver_ready(Os::Windows));
        assert!(driver_ready(Os::LinuxX11));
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
        // Wayland inherits nothing from X11.
        assert!(capabilities(Os::LinuxWayland).iter().all(|c| c.state == State::Refused));
    }

    #[test]
    fn os_hard_limits_are_recorded_not_bypassed() {
        assert!(capabilities(Os::Windows).iter().any(|c| c.name == "secure-desktop" && c.state == State::Refused));
        let wayland = capabilities(Os::LinuxWayland).iter().find(|c| c.name == "pointer-and-keys").unwrap();
        assert_eq!(wayland.state, State::Refused);
        for os in [Os::Windows, Os::LinuxX11] {
            assert!(capabilities(os).iter().any(|c| c.name == "background" && c.state == State::Refused));
        }
    }

    #[test]
    fn refusal_text_names_the_real_os() {
        assert!(unsupported_message(Os::Windows).contains("Windows"));
        assert!(unsupported_message(Os::LinuxX11).contains("Linux"));
        assert!(unsupported_message(Os::LinuxWayland).contains("Wayland"));
        assert!(!unsupported_message(Os::LinuxX11).contains("macOS"));
    }

    #[test]
    fn current_os_matches_the_build_target() {
        let os = current_os();
        assert_eq!(os == Os::Macos, cfg!(target_os = "macos"));
        assert_eq!(os == Os::Windows, cfg!(target_os = "windows"));
        assert_eq!(report().driver_ready, enabled());
    }
}
