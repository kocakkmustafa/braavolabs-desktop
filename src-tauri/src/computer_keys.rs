//! BIL-02 f: the key to press for a combination a person approved. `computer::key_code` knows the
//! places of the American keyboard only: on a French one the place of "a" holds "q", so an approved
//! cmd+a would quit the app. Here the place comes from the keyboard layout that is active right now,
//! and nothing is pressed when no key of it gives the shown character.

use crate::computer::{is_signed_combo, key_blocked, parse_combo};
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
    pub board: Option<u8>,
}

#[cfg(target_os = "macos")]
impl Press {
    /// By the American places, as the token path has always done.
    pub fn american(combo: &str) -> Option<Press> {
        parse_combo(combo).map(|(flags, code)| Press { flags, code, board: None })
    }
}

/// The key for a signed combination. `gives` says which character a place gives with these modifiers
/// in the active layout (`None`: none, or only an accent that waits for the next letter).
pub fn find(combo: &str, gives: impl Fn(u16, u64) -> Option<String>) -> Result<(u64, u16), &'static str> {
    if !is_signed_combo(combo) {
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
            [0, CMD, SHIFT, CMD | SHIFT].iter().filter_map(|with| gives(*code, *with)).all(|other| !key_blocked(&format!("{modifiers}+{other}")))
        })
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

/// Looks the key up on the main thread: macOS answers questions about the layout only there.
#[cfg(target_os = "macos")]
pub fn look_up(app: &tauri::AppHandle, combo: &str) -> Result<Press, String> {
    let (answer, found) = std::sync::mpsc::sync_channel(1);
    let combo = combo.to_string();
    app.run_on_main_thread(move || {
        let _ = answer.try_send(mac::active(&combo));
    })
    .map_err(|_| NO_KEY)?;
    Ok(found.recv_timeout(std::time::Duration::from_secs(2)).map_err(|_| NO_KEY)??)
}

#[cfg(target_os = "macos")]
pub mod mac {
    use super::{find, needs_plain_layout, Press};
    use crate::computer_review::NO_KEY;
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
    pub fn active(combo: &str) -> Result<Press, &'static str> {
        // SAFETY: a Copy result is owned once; a Get result is retained while it is used.
        unsafe {
            if needs_plain_layout(combo) && !plain_layout() {
                return Err(NO_KEY);
            }
            let source = TISCopyCurrentKeyboardLayoutInputSource();
            if source.is_null() {
                return Err(NO_KEY);
            }
            let source = CFType::wrap_under_create_rule(source);
            in_layout(combo, source.as_CFTypeRef(), LMGetKbdType())
        }
    }

    /// The person types with a keyboard layout itself, not with an input method on top of one.
    unsafe fn plain_layout() -> bool {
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
    pub unsafe fn in_layout(combo: &str, source: CFTypeRef, board: u8) -> Result<Press, &'static str> {
        let data = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData);
        if data.is_null() {
            return Err(NO_KEY);
        }
        let layout = CFData::wrap_under_get_rule(data as CFDataRef);
        let (flags, code) = find(combo, |code, flags| gives(&layout, board, code, flags))?;
        Ok(Press { flags, code, board: Some(board) })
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
            assert_eq!(find(combo, board(&[])).ok(), parse_combo(combo), "American: {combo}");
        }
        let on = |layout, combo: &str| find(combo, board(layout));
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
        assert_eq!(find("cmd+a", other), Ok((CMD, 0)));
        assert_eq!(find("a", other), Err(NO_KEY), "without cmd it would be another letter");
    }

    #[test]
    fn an_accent_that_waits_and_an_input_method_are_no_key() {
        // As on an American keyboard: alt+e is an accent for the next letter, alt+a is a letter.
        let accent = |code: u16, flags: u64| if flags & ALT != 0 && code == key_code("e").unwrap() { None } else { board(&[])(code, flags) };
        assert_eq!(find("alt+e", accent), Err(NO_KEY));
        assert_eq!(find("alt+shift+e", accent), Err(NO_KEY));
        assert_eq!(find("alt+a", accent), Ok((ALT, 0)));
        // As on U.S. International: "6" is a digit, and with shift an accent.
        let caret = |code: u16, flags: u64| if flags == SHIFT && code == key_code("6").unwrap() { None } else { board(&[])(code, flags) };
        assert_eq!(find("shift+6", caret), Err(NO_KEY));
        assert_eq!(find("6", caret).ok(), parse_combo("6"));
        assert_eq!(find("cmd+alt+e", accent).ok(), parse_combo("cmd+alt+e"), "a shortcut, no letter");
        for (combo, plain) in [("a", true), ("shift+a", true), ("alt+a", true), ("cmd+a", false), ("ctrl+a", true), ("space", true), ("return", false), ("shift+tab", false)] {
            assert_eq!(needs_plain_layout(combo), plain, "{combo}");
        }
    }

    #[test]
    fn what_is_forbidden_stays_forbidden_after_the_look_up() {
        for combo in ["cmd+shift+q", "cmd+ctrl+q", "cmd+alt+shift+q", "cmd+space", "ctrl+space", "cmd+alt+escape"] {
            for layout in [&[][..], FRENCH, TURKISH] {
                assert_eq!(find(combo, board(layout)), Err(NO_KEY), "{combo}");
            }
        }
        // The place that gives "x" with cmd gives "q" without: log out in the other reading.
        let two = |code: u16, flags: u64| if flags & CMD == 0 && code == 7 { Some("q".into()) } else { board(&[])(code, flags) };
        assert_eq!(find("cmd+shift+x", two), Err(NO_KEY));
        assert_eq!(find("cmd+x", two), Ok((CMD, 7)), "cmd+q alone is no forbidden one");
        // And on a French keyboard, select all is neither quit nor log out.
        assert_eq!(find("cmd+alt+shift+a", board(FRENCH)).unwrap().1, key_code("q").unwrap());
    }

    /// Pressing needs a real keyboard, so the order is pinned in the source.
    #[test]
    fn the_place_is_read_after_the_look_up_and_right_before_the_press() {
        let lib = include_str!("lib.rs").replace("\r\n", "\n");
        let key = lib.split_once("\nfn native_action(").unwrap().1.split_once("\"key\" => {").unwrap().1.split_once("deliver.key(press)").unwrap().0;
        let order = ["computer_keys::look_up(worker_app, combo)?", "exact_place()?;", "current()?;", "in_front()?;", "begun.store(true"].map(|s| key.rfind(s).expect(s));
        assert!(order.windows(2).all(|two| two[0] < two[1]), "{order:?}");
        assert!(key.contains("if signed { computer_keys::look_up"));
    }
}
