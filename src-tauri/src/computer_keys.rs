//! BIL-02 f: the key to press for a combination a person approved. `computer::key_code` knows the
//! places of the American keyboard only: on a French one the place of "a" holds "q", so an approved
//! cmd+a would quit the app. Here the place comes from the keyboard layout that is active right now,
//! and nothing is pressed when no key of it gives the shown character. BIL-02 g: so do the keys a
//! person approved at this computer, and a signed text is not typed into an active input method.

use crate::computer::{is_signed_combo, key_blocked, parse_combo};
use crate::computer_focus::{background_key_refused, place_moves_focus};
#[cfg(native_computer)]
use crate::computer_review::INPUT_METHOD;
use crate::computer_review::NO_KEY;

const CMD: u64 = 0x0010_0000;
const SHIFT: u64 = 0x0002_0000;
const CTRL: u64 = 0x0004_0000;
const ALT: u64 = 0x0008_0000;

/// What is sent: modifiers, the place on the keyboard, and the kind of keyboard it was looked up for.
#[cfg(target_os = "macos")]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Press {
    pub flags: u64,
    pub code: u16,
    pub board: u8,
}

/// The same combination in the one spelling `find` takes: an approval given here allows any order.
pub fn spelling(combo: &str) -> Option<String> {
    let (flags, _) = parse_combo(combo)?;
    let name = combo.split('+').find(|part| !["cmd", "ctrl", "alt", "shift"].contains(part))?;
    let held = [("cmd+", CMD), ("ctrl+", CTRL), ("alt+", ALT), ("shift+", SHIFT)];
    Some(held.iter().filter(|(_, bit)| flags & bit != 0).map(|(name, _)| *name).chain([name]).collect())
}

/// Forbidden everywhere, or in background mode because it moves the focus.
fn forbidden(combo: &str, background: bool) -> bool {
    key_blocked(combo) || background && parse_combo(&combo.to_ascii_lowercase()).is_some() && background_key_refused(combo).is_some()
}

/// The key for an approved combination. `gives` says which character a place gives with these modifiers
/// in the active layout (`None`: none, or only an accent that waits for the next letter).
#[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))]
pub fn find(combo: &str, background: bool, gives: impl Fn(u16, u64) -> Option<String>) -> Result<(u64, u16), &'static str> {
    if !is_signed_combo(combo) || forbidden(combo, background) {
        return Err(NO_KEY);
    }
    let (flags, named) = parse_combo(combo).ok_or(NO_KEY)?;
    let (modifiers, name) = combo.rsplit_once('+').unwrap_or(("", combo));
    if name.chars().count() != 1 {
        return Ok((flags, named)); // Return, arrows, F keys: the same place on every layout
    }
    // Some layouts give other letters while cmd is held, and an app compares the letter it gets then.
    let held = flags & CMD;
    // 0 to 50 are the keys with a character; Return, Tab and Space are among them and have names.
    (0..=50u16)
        .filter(|code| ![36, 48, 49].contains(code))
        .filter(|code| gives(*code, held).as_deref() == Some(name))
        // The same place must not be a forbidden combination in another reading of it.
        .find(|code| {
            [0, CMD, SHIFT, CMD | SHIFT].iter().filter_map(|with| gives(*code, *with)).all(|other| !forbidden(&format!("{modifiers}+{other}"), background))
        })
        // macOS changes spaces and windows by the place, whatever character the layout has there.
        .filter(|code| !background || !place_moves_focus(flags, *code))
        // With alt or shift a key can be an accent that waits: it would change the letter after it.
        .filter(|code| flags & (CMD | CTRL) != 0 || gives(*code, flags & (ALT | SHIFT)).is_some())
        .map(|code| (flags, code))
        .ok_or(NO_KEY)
}

/// A plain letter goes to the input method (Korean, Japanese, Chinese) when one is active, which makes
/// something else of it, and so do Space and ctrl with a letter. With cmd it is a shortcut.
pub fn needs_plain_layout(combo: &str) -> bool {
    let name = combo.rsplit_once('+').map_or(combo, |(_, name)| name);
    (name.chars().count() == 1 || name == "space") && !parse_combo(combo).is_some_and(|(flags, _)| flags & CMD != 0)
}

/// The checks before each part of a text but the first, which has its own, stricter ones just before.
pub fn between_parts(check: impl Fn() -> Result<(), String>) -> impl Fn() -> Result<(), String> {
    let first = std::cell::Cell::new(true);
    move || if first.take() { Ok(()) } else { check() }
}

/// What is sent on Windows, as virtual keys: the ones held, and the one pressed.
#[cfg(any(test, target_os = "windows"))]
#[derive(Clone, Debug, PartialEq)]
pub struct Strokes {
    pub held: Vec<u16>,
    pub vk: u16,
    /// The key of the block between letters and numbers, not its twin on the number pad.
    pub extended: bool,
}
#[cfg(target_os = "windows")]
pub type Press = Strokes;

/// The keys for an approved combination on Windows; `gives` finds the key that gives a character alone
/// in the active layout. Refused there, because it would do another thing than the words say:
/// cmd (the Windows key belongs to the system), "delete" (backspace on a Mac, another key here), ctrl
/// with alt (AltGr: a character on many keyboards), and what Windows takes for itself.
#[cfg(any(test, target_os = "windows"))]
pub fn strokes(combo: &str, gives: impl Fn(char) -> Option<u16>) -> Result<Strokes, &'static str> {
    if !is_signed_combo(combo) {
        return Err(NO_KEY);
    }
    let (flags, _) = parse_combo(combo).ok_or(NO_KEY)?;
    let name = combo.rsplit_once('+').map_or(combo, |(_, name)| name);
    let (ctrl, alt) = (flags & CTRL != 0, flags & ALT != 0);
    if flags & CMD != 0 || name == "delete" || ctrl && alt || alt && matches!(name, "tab" | "escape" | "space") || ctrl && name == "escape" {
        return Err(NO_KEY);
    }
    let named = [("return", 0x0D, false), ("tab", 0x09, false), ("space", 0x20, false), ("backspace", 0x08, false), ("escape", 0x1B, false), ("forwarddelete", 0x2E, true),
        ("home", 0x24, true), ("end", 0x23, true), ("pageup", 0x21, true), ("pagedown", 0x22, true), ("left", 0x25, true), ("right", 0x27, true), ("down", 0x28, true), ("up", 0x26, true),
        ("f1", 0x70, false), ("f2", 0x71, false), ("f3", 0x72, false), ("f4", 0x73, false), ("f5", 0x74, false), ("f6", 0x75, false), ("f7", 0x76, false), ("f8", 0x77, false)];
    let (vk, extended) = match named.iter().find(|(n, ..)| *n == name) {
        Some((_, vk, extended)) => (*vk, *extended),
        None => {
            let mut chars = name.chars();
            let (Some(c), None) = (chars.next(), chars.next()) else { return Err(NO_KEY) };
            (gives(c).ok_or(NO_KEY)?, false)
        }
    };
    let held = [(CTRL, 0x11), (ALT, 0x12), (SHIFT, 0x10)].iter().filter(|(bit, _)| flags & bit != 0).map(|(_, vk)| *vk).collect();
    Ok(Strokes { held, vk, extended })
}

/// A key of an approved combination on Linux: by its X name, or by the character it gives.
#[cfg(any(test, target_os = "linux"))]
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Name {
    Sym(u32),
    Char(char),
}
#[cfg(any(test, target_os = "linux"))]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Wanted {
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
    pub key: Name,
}
#[cfg(target_os = "linux")]
pub type Press = Wanted;

/// What an approved combination means on Linux. Refused there, because the desktop takes it for itself or
/// it means another thing than on the keyboard of the words: cmd (the Super key), "delete" (backspace on a
/// Mac), ctrl with alt (a terminal, another desktop, the end of the session), alt with Tab, Escape or
/// Space, alt with ` (another window) or forward delete (removes a workspace), alt with an F key but F4
/// (alt+F2 starts programs), ctrl+Escape, ctrl with an F key (workspaces, overviews), and what opens an
/// emoji or character input in a field, which would change the text after it: ctrl+. ctrl+; ctrl+shift+u.
#[cfg(any(test, target_os = "linux"))]
pub fn wanted(combo: &str) -> Result<Wanted, &'static str> {
    if !is_signed_combo(combo) {
        return Err(NO_KEY);
    }
    let (flags, _) = parse_combo(combo).ok_or(NO_KEY)?;
    let name = combo.rsplit_once('+').map_or(combo, |(_, name)| name);
    let (ctrl, alt, shift) = (flags & CTRL != 0, flags & ALT != 0, flags & SHIFT != 0);
    let f = name.strip_prefix('f').and_then(|n| n.parse::<u32>().ok());
    if flags & CMD != 0
        || name == "delete"
        || ctrl && alt
        || alt && (matches!(name, "tab" | "escape" | "space" | "`" | "forwarddelete") || f.is_some_and(|n| n != 4))
        || ctrl && (matches!(name, "escape" | "." | ";") || shift && name == "u" || f.is_some())
    {
        return Err(NO_KEY);
    }
    let named = [("return", 0xff0d), ("tab", 0xff09), ("space", 0x20), ("backspace", 0xff08), ("escape", 0xff1b), ("forwarddelete", 0xffff), ("home", 0xff50), ("end", 0xff57),
        ("pageup", 0xff55), ("pagedown", 0xff56), ("left", 0xff51), ("up", 0xff52), ("right", 0xff53), ("down", 0xff54)];
    let sym = named.iter().find(|(n, _)| *n == name).map(|(_, sym)| *sym).or(f.map(|n| 0xffbd + n));
    let mut chars = name.chars();
    let key = match (sym, chars.next(), chars.next()) {
        (Some(sym), ..) => Name::Sym(sym),
        (None, Some(c), None) => Name::Char(c),
        _ => return Err(NO_KEY),
    };
    Ok(Wanted { ctrl, alt, shift, key })
}

#[cfg(target_os = "linux")]
pub fn look_up(_app: &tauri::AppHandle, combo: &str, _background: bool) -> Result<Press, String> {
    use crate::computer::host;
    if needs_plain_layout(combo) && !host::plain_layout() {
        return Err(INPUT_METHOD.into());
    }
    let wanted = wanted(combo)?;
    if host::has_keys(&wanted) { Ok(wanted) } else { Err(NO_KEY.into()) }
}

#[cfg(target_os = "windows")]
pub fn look_up(_app: &tauri::AppHandle, combo: &str, _background: bool) -> Result<Press, String> {
    use crate::computer::host;
    if needs_plain_layout(combo) && !host::plain_layout() {
        return Err(INPUT_METHOD.into());
    }
    Ok(strokes(combo, host::key_for)?)
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
pub fn no_input_method(_app: &tauri::AppHandle) -> Result<(), String> {
    if crate::computer::host::plain_layout() { Ok(()) } else { Err(INPUT_METHOD.into()) }
}

/// macOS answers questions about the layout only on the main thread. `None`: no answer in time.
#[cfg(target_os = "macos")]
fn on_main<T: Send + 'static>(app: &tauri::AppHandle, ask: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let (answer, found) = std::sync::mpsc::sync_channel(1);
    app.run_on_main_thread(move || {
        let _ = answer.try_send(ask());
    })
    .ok()?;
    found.recv_timeout(std::time::Duration::from_secs(2)).ok()
}

/// The key for `combo` in the layout that is active now.
#[cfg(target_os = "macos")]
pub fn look_up(app: &tauri::AppHandle, combo: &str, background: bool) -> Result<Press, String> {
    let combo = combo.to_string();
    Ok(on_main(app, move || mac::active(&combo, background)).ok_or(NO_KEY)??)
}

/// Refuses while an input method is active: it could make something else of an approved text.
#[cfg(target_os = "macos")]
pub fn no_input_method(app: &tauri::AppHandle) -> Result<(), String> {
    // SAFETY: `on_main` runs it on the main thread.
    if on_main(app, || unsafe { mac::plain_layout() }) == Some(true) { Ok(()) } else { Err(INPUT_METHOD.into()) }
}

#[cfg(target_os = "macos")]
pub mod mac {
    use super::{find, needs_plain_layout, Press};
    use crate::computer_review::{INPUT_METHOD, NO_KEY};
    use core_foundation::base::{CFType, CFTypeRef, TCFType};
    use core_foundation::data::{CFData, CFDataRef};
    use core_foundation::string::{CFString, CFStringRef};

    #[link(name = "Carbon", kind = "framework")]
    extern "C" {
        static kTISPropertyUnicodeKeyLayoutData: CFStringRef;
        static kTISPropertyInputSourceType: CFStringRef;
        static kTISTypeKeyboardLayout: CFStringRef;
        fn TISCopyCurrentKeyboardInputSource() -> CFTypeRef;
        fn TISCopyCurrentKeyboardLayoutInputSource() -> CFTypeRef;
        fn TISGetInputSourceProperty(source: CFTypeRef, key: CFStringRef) -> CFTypeRef;
        fn LMGetKbdType() -> u8;
        fn UCKeyTranslate(layout: *const u8, code: u16, action: u16, modifiers: u32, board: u32, options: u32,
            dead: *mut u32, max: usize, len: *mut usize, out: *mut u16) -> i32;
    }

    /// Only on the main thread.
    pub fn active(combo: &str, background: bool) -> Result<Press, &'static str> {
        // SAFETY: a Copy result is owned once; a Get result is retained while it is used.
        unsafe {
            if needs_plain_layout(combo) && !plain_layout() {
                return Err(INPUT_METHOD);
            }
            let source = TISCopyCurrentKeyboardLayoutInputSource();
            if source.is_null() {
                return Err(NO_KEY);
            }
            let source = CFType::wrap_under_create_rule(source);
            in_layout(combo, background, source.as_CFTypeRef(), LMGetKbdType())
        }
    }

    /// The person types with a keyboard layout itself, not with an input method on top of one.
    ///
    /// # Safety
    /// Only on the main thread.
    pub unsafe fn plain_layout() -> bool {
        let source = TISCopyCurrentKeyboardInputSource();
        if source.is_null() {
            return false;
        }
        let source = CFType::wrap_under_create_rule(source);
        let kind = TISGetInputSourceProperty(source.as_CFTypeRef(), kTISPropertyInputSourceType);
        !kind.is_null() && CFString::wrap_under_get_rule(kind as CFStringRef) == CFString::wrap_under_get_rule(kTISTypeKeyboardLayout)
    }

    /// # Safety
    /// `source` is a live TISInputSource, and this is the main thread.
    pub unsafe fn in_layout(combo: &str, background: bool, source: CFTypeRef, board: u8) -> Result<Press, &'static str> {
        let data = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData);
        if data.is_null() {
            return Err(NO_KEY);
        }
        let layout = CFData::wrap_under_get_rule(data as CFDataRef);
        let (flags, code) = find(combo, background, |code, flags| gives(&layout, board, code, flags))?;
        Ok(Press { flags, code, board })
    }

    unsafe fn gives(layout: &CFData, board: u8, code: u16, flags: u64) -> Option<String> {
        // Carbon's modifier bits: cmd 1, shift 2, option 8.
        let held = u32::from(flags & super::CMD != 0) | u32::from(flags & super::SHIFT != 0) << 1 | u32::from(flags & super::ALT != 0) << 3;
        let (mut dead, mut len, mut out) = (0u32, 0usize, [0u16; 8]);
        // Key down (0) with no options, so an accent that waits for a letter gives nothing.
        let err = UCKeyTranslate(layout.bytes().as_ptr(), code, 0, held, u32::from(board), 0, &mut dead, out.len(), &mut len, out.as_mut_ptr());
        (err == 0 && dead == 0 && len > 0).then(|| String::from_utf16(out.get(..len)?).ok()).flatten()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::computer::key_code;

    #[test]
    fn windows_gets_the_keys_of_the_words_or_none() {
        let us = |c: char| c.is_ascii_alphanumeric().then(|| c.to_ascii_uppercase() as u16);
        let keys = |held: &[u16], vk, extended| Ok(Strokes { held: held.to_vec(), vk, extended });
        assert_eq!(strokes("ctrl+s", us), keys(&[0x11], 0x53, false));
        assert_eq!(strokes("ctrl+shift+left", us), keys(&[0x11, 0x10], 0x25, true));
        assert_eq!(strokes("alt+f4", us), keys(&[0x12], 0x73, false));
        assert_eq!(strokes("return", us), keys(&[], 0x0D, false));
        assert_eq!(strokes("ctrl+a", |_| Some(0x51)), keys(&[0x11], 0x51, false), "by the character, not by the place");
        for combo in ["cmd+s", "cmd+space", "delete", "ctrl+delete", "ctrl+alt+e", "ctrl+alt+forwarddelete", "alt+tab", "alt+shift+tab", "alt+escape", "alt+space", "ctrl+escape",
            "ctrl+shift+escape", "ctrl+space", "ctrl+.", "shift+ctrl+a", "", "ctrl", "é"] {
            assert_eq!(strokes(combo, us), Err(NO_KEY), "{combo}");
        }
    }

    #[test]
    fn linux_gets_the_keys_of_the_words_or_none() {
        let want = |ctrl, alt, shift, key| Ok(Wanted { ctrl, alt, shift, key });
        assert_eq!(wanted("ctrl+s"), want(true, false, false, Name::Char('s')));
        assert_eq!(wanted("ctrl+shift+left"), want(true, false, true, Name::Sym(0xff51)));
        assert_eq!(wanted("alt+f4"), want(false, true, false, Name::Sym(0xffc1)));
        assert_eq!(wanted("f"), want(false, false, false, Name::Char('f')));
        assert_eq!(wanted("."), want(false, false, false, Name::Char('.')));
        assert_eq!(wanted("ctrl+u"), want(true, false, false, Name::Char('u')));
        assert_eq!(wanted("return"), want(false, false, false, Name::Sym(0xff0d)));
        for combo in ["cmd+s", "delete", "ctrl+delete", "ctrl+alt+e", "ctrl+alt+left", "alt+tab", "alt+shift+tab", "alt+escape", "alt+space", "alt+`", "alt+forwarddelete", "alt+f2", "ctrl+escape", "ctrl+f1", "ctrl+f8", "ctrl+space",
            "ctrl+.", "ctrl+;", "ctrl+shift+u", "shift+ctrl+a", "", "ctrl"] {
            assert_eq!(wanted(combo), Err(NO_KEY), "{combo}");
        }
    }

    /// Which character each place gives, with and without cmd. Made up from the American places.
    fn board(changed: &'static [(&'static str, &'static str)]) -> impl Fn(u16, u64) -> Option<String> {
        move |code, flags| {
            let us = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z",
                "0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "=", "-", "]", "[", "'", ";", "\\", ",", "/", ".", "`"]
                .into_iter().find(|n| key_code(n) == Some(code))?;
            let own = changed.iter().find(|(at, _)| *at == us).map_or(us, |(_, own)| *own);
            let own = if flags & SHIFT != 0 { own.to_uppercase() } else { own.to_string() };
            (!own.is_empty()).then_some(own)
        }
    }
    const FRENCH: &[(&str, &str)] = &[("q", "a"), ("a", "q"), ("w", "z"), ("z", "w"), (";", "m"), ("m", ","), (",", ";"), (".", ":"), ("/", "="),
        ("1", "&"), ("2", "é"), ("3", "\""), ("4", "'"), ("5", "("), ("6", "§"), ("7", "è"), ("8", "!"), ("9", "ç"), ("0", "à"), ("-", ")"), ("[", ""), ("]", "$"), ("=", "-")];
    const TURKISH: &[(&str, &str)] = &[("i", "ı"), ("'", "i"), (";", "ş"), ("[", "ğ"), ("]", "ü"), (",", "ö"), (".", "ç"), ("/", "."), ("\\", ","), ("`", "<")];

    #[test]
    fn the_key_that_gives_the_shown_character_is_pressed() {
        let at = |n: &str| key_code(n).unwrap();
        for combo in ["cmd+a", "cmd+shift+s", "i", "cmd+alt+shift+a", "return", "cmd+left"] {
            assert_eq!(find(combo, false, board(&[])).ok(), parse_combo(combo), "American: {combo}");
        }
        let on = |layout, combo: &str| find(combo, false, board(layout));
        assert_eq!(on(FRENCH, "cmd+a"), Ok((CMD, at("q"))));
        assert_ne!(on(FRENCH, "cmd+a").unwrap().1, at("a"), "the American place of a is q here");
        assert_eq!(on(FRENCH, "cmd+q"), Ok((CMD, at("a"))));
        assert_eq!(on(FRENCH, "m"), Ok((0, at(";"))));
        assert_eq!(on(TURKISH, "i"), Ok((0, at("'"))));
        assert_eq!(on(TURKISH, "cmd+."), Ok((CMD, at("/"))));
        for layout in [FRENCH, TURKISH] {
            for combo in ["return", "cmd+space+", "cmd+shift+left", "f5", "tab", "space"] {
                assert_eq!(on(layout, combo).ok(), parse_combo(combo).filter(|_| is_signed_combo(combo)), "{combo}");
            }
        }
        // Digits need shift on a French keyboard, and "[" waits for a letter: no key gives them alone.
        for combo in ["cmd+1", "1", "cmd+[", "`x", "é", ""] {
            assert_eq!(on(FRENCH, combo), Err(NO_KEY), "{combo}");
        }
        assert_eq!(on(TURKISH, "'"), Err(NO_KEY));
    }

    #[test]
    fn a_layout_that_changes_while_cmd_is_held_is_read_that_way() {
        // Letters of another script, Latin ones while cmd is held.
        let other = |code: u16, flags: u64| if flags & CMD != 0 { board(&[])(code, flags) } else { Some("ф".into()) };
        assert_eq!(find("cmd+a", false, other), Ok((CMD, 0)));
        assert_eq!(find("a", false, other), Err(NO_KEY), "without cmd it would be another letter");
    }

    #[test]
    fn an_accent_that_waits_and_an_input_method_are_no_key() {
        // As on an American keyboard: alt+e is an accent for the next letter, alt+a is a letter.
        let accent = |code: u16, flags: u64| if flags & ALT != 0 && code == key_code("e").unwrap() { None } else { board(&[])(code, flags) };
        assert_eq!(find("alt+e", false, accent), Err(NO_KEY));
        assert_eq!(find("alt+shift+e", false, accent), Err(NO_KEY));
        assert_eq!(find("alt+a", false, accent), Ok((ALT, 0)));
        // As on U.S. International: "6" is a digit, and with shift an accent.
        let caret = |code: u16, flags: u64| if flags == SHIFT && code == key_code("6").unwrap() { None } else { board(&[])(code, flags) };
        assert_eq!(find("shift+6", false, caret), Err(NO_KEY));
        assert_eq!(find("6", false, caret).ok(), parse_combo("6"));
        assert_eq!(find("cmd+alt+e", false, accent).ok(), parse_combo("cmd+alt+e"), "a shortcut, no letter");
        for (combo, plain) in [("a", true), ("shift+a", true), ("alt+a", true), ("cmd+a", false), ("ctrl+a", true), ("space", true), ("return", false), ("shift+tab", false)] {
            assert_eq!(needs_plain_layout(combo), plain, "{combo}");
        }
    }

    #[test]
    fn what_is_forbidden_stays_forbidden_after_the_look_up() {
        for combo in ["cmd+shift+q", "cmd+ctrl+q", "cmd+alt+shift+q", "cmd+space", "ctrl+space", "cmd+alt+escape"] {
            for layout in [&[][..], FRENCH, TURKISH] {
                assert_eq!(find(combo, false, board(layout)), Err(NO_KEY), "{combo}");
            }
        }
        // The place that gives "x" with cmd gives "q" without: log out in the other reading.
        let two = |code: u16, flags: u64| if flags & CMD == 0 && code == 7 { Some("q".into()) } else { board(&[])(code, flags) };
        assert_eq!(find("cmd+shift+x", false, two), Err(NO_KEY));
        assert_eq!(find("cmd+x", false, two), Ok((CMD, 7)), "cmd+q alone is no forbidden one");
        // And on a French keyboard, select all is neither quit nor log out.
        assert_eq!(find("cmd+alt+shift+a", false, board(FRENCH)).unwrap().1, key_code("q").unwrap());
    }

    /// Pressing needs a real keyboard, so the order is pinned in the source.
    #[test]
    fn the_place_is_read_after_the_look_up_and_right_before_the_press() {
        let lib = include_str!("lib.rs").replace("\r\n", "\n");
        let native = lib.split_once("\nfn native_action(").unwrap().1.split_once("\nasync fn computer_dispatch(").unwrap().0;
        let key = native.split_once("deliver.key(press, act.as_ref(), || { in_front()?; exact_place()?; still() }, go)?;").unwrap().0;
        let order = ["host::bring_forward(", "computer_keys::look_up(worker_app, &combo, background)?", "exact_place()?;", "current()?;", "in_front()?;", "may_begin()?;"].map(|s| key.rfind(s).expect(s));
        assert!(order.windows(2).all(|two| two[0] < two[1]), "{order:?}");
        // One way for every approval: no place of a key comes from anywhere else.
        let key = key.split_once("\"key\" => {").unwrap().1;
        assert!(!key.contains("if signed") && !key.contains("key_code") && !key.contains("parse_combo"));
        assert_eq!(native.matches("deliver.key(").count(), 1);
    }

    #[test]
    fn an_approval_given_here_may_name_the_modifiers_in_any_order() {
        for (said, one) in [("shift+cmd+a", "cmd+shift+a"), ("alt+ctrl+cmd+left", "cmd+ctrl+alt+left"), ("a+cmd", "cmd+a"), ("cmd+cmd+s", "cmd+s"), ("return", "return"), ("i", "i")] {
            assert_eq!(spelling(said).as_deref(), Some(one));
            assert_eq!(parse_combo(said), parse_combo(one));
        }
        for unknown in ["", "cmd", "cmd+", "CMD+a", "cmd+a+s", "cmd+é"] {
            assert_eq!(spelling(unknown), None, "{unknown}");
        }
        for (layout, place) in [(&[][..], "a"), (FRENCH, "q"), (TURKISH, "a")] {
            assert_eq!(find(&spelling("shift+cmd+a").unwrap(), false, board(layout)), Ok((CMD | SHIFT, key_code(place).unwrap())));
            assert_eq!(find(&spelling("q+shift+cmd").unwrap(), false, board(layout)), Err(NO_KEY), "log out");
        }
    }

    #[test]
    fn what_moves_the_focus_stays_refused_in_background_after_the_look_up() {
        for layout in [&[][..], FRENCH, TURKISH] {
            for combo in ["cmd+q", "cmd+h", "cmd+m", "cmd+`", "cmd+tab", "ctrl+left", "ctrl+1", "alt+space"] {
                assert_eq!(find(combo, true, board(layout)), Err(NO_KEY), "{combo}");
            }
            assert!(find("cmd+a", true, board(layout)).is_ok() && find("return", true, board(layout)).is_ok());
        }
        // On a French keyboard "'" is where macOS looks for ctrl+4, the fourth space.
        assert_eq!(find("ctrl+'", false, board(FRENCH)), Ok((CTRL, key_code("4").unwrap())));
        assert_eq!(find("ctrl+'", true, board(FRENCH)), Err(NO_KEY));
        assert!(find("ctrl+'", true, board(&[])).is_ok());
        // Some layouts have a letter where macOS looks for cmd+`, the next window.
        let window = |code: u16, _: u64| match code { 50 => Some("w".to_string()), 13 => Some("g".into()), _ => None };
        assert_eq!(find("cmd+w", false, window), Ok((CMD, 50)));
        assert_eq!(find("cmd+w", true, window), Err(NO_KEY));
        assert!(find("cmd+g", true, window).is_ok());
        // A place that gives "x" with cmd and "q" without.
        let two = |code: u16, flags: u64| if flags & CMD == 0 && code == 7 { Some("q".into()) } else { board(&[])(code, flags) };
        assert_eq!(find("cmd+x", true, two), Err(NO_KEY));
    }

    #[test]
    fn a_text_stops_at_the_part_where_an_input_method_becomes_active() {
        for (active_from, typed) in [(0, 0), (1, 1), (2, 2), (9, 3)] {
            let sent = std::cell::Cell::new(0);
            let plain = || if sent.get() >= active_from { Err("method".to_string()) } else { Ok(()) };
            // As in `native_action`: once before anything has begun, then before every further part.
            let out = plain().and_then(|()| crate::computer::type_chunks("one\ttwo", between_parts(plain), |_| { sent.set(sent.get() + 1); Ok(()) }));
            assert_eq!((out.is_ok(), sent.get()), (typed == 3, typed));
        }
    }

    #[test]
    fn a_signed_text_asks_for_an_input_method_before_it_begins_and_between_the_parts() {
        let lib = include_str!("lib.rs").replace("\r\n", "\n");
        let native = lib.split_once("\nfn native_action(").unwrap().1;
        assert!(native.contains("let no_method = || if signed { computer_keys::no_input_method(worker_app) } else { Ok(()) };"));
        let (before, parts) = native.split_once("\"type\" => {").unwrap().1.split_once("deliver.type_text(").unwrap();
        // It may wait for the main thread, so everything else is read after it.
        let order = ["no_method()?;", "exact_place()?;", "current()?;", "in_front()?;", "in_time(until)?;", "may_begin()?;"].map(|s| before.find(s).expect(s));
        assert!(order.windows(2).all(|two| two[0] < two[1]), "{order:?}");
        assert!(parts.split_once(";\n").unwrap().0.contains("|| { first_again()?; between() }, go"));
        assert!(native.contains("computer_keys::between_parts(|| { no_method()?; current()?; in_front()?; same_place() })"));
        assert!(native.contains("if cfg!(target_os = \"macos\") || !first.take() { return Ok(()); }\n                no_method()?; exact_place()?; current()?; in_front()?;\n                computer_dispatch::in_time(until)?;"));
    }
}
