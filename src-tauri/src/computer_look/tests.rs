use super::*;
use crate::computer_executor::LookAsk;

/// Letters and digits nobody wrote down here.
fn random() -> String {
    use ring::rand::SecureRandom;
    let mut b = [0u8; 16];
    ring::rand::SystemRandom::new().fill(&mut b).unwrap();
    format!("a1{}", crate::computer_dispatch::hex(&b))
}

fn node(role: &str, text: &str, at: Option<Rect>) -> Node {
    Node { role: role.into(), subrole: String::new(), texts: vec![text.into()], at, ..Default::default() }
}
const FRAME: Rect = (100.0, 50.0, 400.0, 300.0);
const SECURE: &str = "AXSecureTextField";

#[test]
fn the_known_forms_of_a_secret_are_found_and_plain_text_is_not() {
    for prefix in ["sk-", "ghp_", "AKIA", "AIza", "github_pat_"] {
        assert!(holds_secret(&format!("use {prefix}{} here", random())), "{prefix}");
        // A character nobody sees does not hide it.
        assert!(holds_secret(&format!("{}\u{200b}{}{}", &prefix[..2], &prefix[2..], &random()[..12])), "{prefix}");
    }
    assert!(holds_secret(&random()));
    assert!(holds_secret("Card 4242 4242 4242 4242") && holds_secret("4242-4242-4242-4242") && holds_secret("4242424242424242"));
    assert!(holds_secret("DE89 3704 0044 0532 0130 00") && holds_secret("iban: GB82WEST12345698765432"));
    for plain in ["", "Shopping list", "4929 1111 2222 3302", "DE03 3704 0044 0532 0130 00", "0000 0000 0000 0000", "Call 0212 555 01 02 at 10:30", "https://example.com/a/long/address/without/numbers", "sk-short"] {
        assert!(!holds_secret(plain), "{plain}");
    }
}

#[test]
fn a_number_is_known_by_its_check_digits_also_inside_a_longer_one() {
    let chars = |text: &str| text.chars().collect::<Vec<_>>();
    let digits = |text: &str| text.chars().filter_map(|c| c.to_digit(10)).collect::<Vec<_>>();
    assert!(luhn(&digits("4242 4242 4242 4242")) && !luhn(&digits("4242 4242 4242 4241")));
    assert!(is_iban(&chars("DE89 3704 0044 0532 0130 00")) && !is_iban(&chars("DE88 3704 0044 0532 0130 00")));
    // A card that stands right beside other digits is found: with its security code, after a number.
    assert!(holds_secret("4242424242424242123") && holds_secret("No 7 4242 4242 4242 4242 12/29"));
    // The price: a longer number may hold a run whose check digit fits by chance, and is covered too. A
    // place too many that is black does less harm than a card that is seen.
    assert!(holds_secret("4242 4242 4242 4241") && holds_secret("DE88 3704 0044 0532 0130 00"));
}

#[test]
fn a_password_field_is_covered_with_a_margin_and_inside_the_window() {
    let nodes = [node("AXWindow", "Login", Some(FRAME)), node("AXButton", "OK", None), node(SECURE, "", Some((150.0, 100.0, 80.0, 20.0)))];
    let r = reading("Login", FRAME, &nodes).unwrap();
    assert_eq!(r, Reading { title: "Login".into(), hidden: vec![(44.0, 44.0, 92.0, 32.0)] });
    // Partly outside: cut at the edge. Wholly outside: not in the picture.
    let at = |rect| reading("Login", FRAME, &[nodes[0].clone(), nodes[1].clone(), node(SECURE, "", Some(rect))]).unwrap().hidden;
    assert_eq!(at((90.0, 40.0, 30.0, 30.0)), [(0.0, 0.0, 26.0, 26.0)]);
    let outside = node(SECURE, "", Some((900.0, 900.0, 30.0, 30.0)));
    let read = |field: Node| reading("Login", FRAME, &[nodes[0].clone(), nodes[1].clone(), field]);
    assert!(read(Node { scrolls: true, ..outside.clone() }).unwrap().hidden.is_empty());
    assert!(read(outside).is_err(), "nothing scrolls, so the place is wrong");
    // A field that only its subrole marks, and a text that holds a secret.
    let marked = Node { role: "AXTextField".into(), subrole: SECURE.into(), at: Some((150.0, 100.0, 80.0, 20.0)), ..Default::default() };
    assert_eq!(reading("Login", FRAME, &[nodes[0].clone(), marked]).unwrap().hidden.len(), 1);
    assert_eq!(reading("Login", FRAME, &[nodes[0].clone(), node("AXStaticText", &random(), Some((150.0, 100.0, 80.0, 20.0)))]).unwrap().hidden.len(), 1);
}

#[test]
fn a_window_nobody_can_be_certain_about_gives_no_reading() {
    let window = node("AXWindow", "Login", Some(FRAME));
    let ok = node("AXButton", "OK", None);
    let none = |nodes: &[Node]| assert!(reading("Login", FRAME, nodes).is_err());
    none(&[]);
    none(std::slice::from_ref(&window));
    none(&[window.clone(), node("AXGroup", "", None), node("AXStaticText", "Login", None)]);
    none(&[window.clone(), ok.clone(), node(SECURE, "", None)]);
    for rect in [(150.0, 100.0, 0.0, 20.0), (150.0, 100.0, f64::NAN, 20.0), (f64::INFINITY, 1.0, 1.0, 1.0), FRAME] {
        none(&[window.clone(), ok.clone(), node(SECURE, "", Some(rect))]);
    }
    let mut many = vec![window];
    many.resize(MAX_NODES + 1, ok);
    none(&many);
}

#[test]
fn one_button_does_not_make_an_unknown_surface_known() {
    let (window, ok) = (node("AXWindow", "Game", Some(FRAME)), node("AXButton", "OK", None));
    let with = |n: Node| reading("Game", FRAME, &[window.clone(), ok.clone(), n]).is_ok();
    let empty = |role: &str, text: &str, at| Node { empty: true, ..node(role, text, at) };
    let (all, small, away) = (Some(FRAME), Some((110.0, 60.0, 20.0, 20.0)), Some((900.0, 900.0, 200.0, 200.0)));
    for role in ["AXWebArea", "AXCanvas", "AXUnknown", ""] {
        assert!(!with(empty(role, "", all)) && !with(empty(role, "", small)) && !with(empty(role, "a name", all)) && !with(empty(role, "", None)), "{role}");
        assert!(with(node(role, "", all)) && with(empty(role, "", away)), "{role}: it has something in it, or is not in the window");
    }
    for role in ["AXGroup", "AXScrollArea", "AXLayoutArea", "AXSplitGroup"] {
        assert!(!with(empty(role, " ", all)) && !with(empty(role, "", None)), "{role}");
        assert!(with(empty(role, "", small)) && with(node(role, "", all)), "{role}: space between two things, or something in it");
    }
    // A button in the toolbar tells nothing about the window below it.
    assert!(reading("Game", FRAME, &[window.clone(), Node { bar: true, ..ok.clone() }]).is_err());
}

#[test]
fn bars_and_boxes_do_not_tell_what_is_drawn_between_them() {
    let of = |rows: &[(&str, &str, usize, bool)]| {
        let mut nodes: Vec<Node> = rows.iter().map(|(role, text, _, bar)| Node { bar: *bar, ..node(role, text, Some(FRAME)) }).collect();
        mark_empty(&mut nodes, &rows.iter().map(|r| r.2).collect::<Vec<_>>());
        nodes
    };
    let window = ("AXWindow", "Draw", 0, false);
    let save = ("AXButton", "Save", 0, false);
    // A drawing without a word in a scroll area with its bars, and a page that holds only a box.
    for rows in [vec![window, save, ("AXScrollArea", "", 0, false), ("AXScrollBar", "", 2, false), ("AXValueIndicator", "1", 3, true)], vec![window, save, ("AXWebArea", "", 0, false), ("AXGroup", "", 2, false)]] {
        let nodes = of(&rows);
        assert_eq!(nodes.iter().map(|n| n.empty).collect::<Vec<_>>()[..3], [false, true, true]);
        assert!(reading("Draw", FRAME, &nodes).is_err());
    }
    // The buttons of the title bar tell nothing about the box that holds them.
    let mut nodes = vec![node("AXWindow", "Draw", Some(FRAME)), node("AXGroup", "", Some(FRAME)), node("AXButton", "close", Some(FRAME))];
    nodes[2].subrole = "AXCloseButton".into();
    mark_empty(&mut nodes, &[0, 0, 1]);
    assert!(nodes[1].empty);
    // Deep down there is a text: then it is known what is in it.
    let nodes = of(&[window, ("AXScrollArea", "", 0, false), ("AXGroup", "", 1, false), ("AXStaticText", "Milk", 2, false)]);
    assert!(!nodes[1].empty && !nodes[2].empty && reading("Draw", FRAME, &nodes).is_ok());
}

#[test]
fn numbers_are_found_however_they_are_written() {
    let card = "4242424242424242";
    let from = |zero: u32| card.chars().map(|c| char::from_u32(zero + c.to_digit(10).unwrap()).unwrap()).collect::<String>();
    for zero in [0xFF10, 0x0660, 0x06F0, 0x0966, 0x1D7CE] {
        assert!(holds_secret(&from(zero)), "{zero:x}");
    }
    for gap in ["  ", "\n        ", "\u{2010}", "\u{2011}", "/", " - ", "\u{a0}", "\t"] {
        assert!(holds_secret(&["4242"; 4].join(gap)), "{gap:?}");
        assert!(holds_secret(&["DE89", "3704", "0044", "0532", "0130", "00"].join(gap)), "{gap:?}");
    }
    assert!(holds_secret("IBANNO9386011117947") && holds_secret("ibanNO93 8601 1117 947") && !holds_secret("IBANNO9386011117948"));
    assert!(!holds_secret(&["4242"; 4].join(" , ")) && !holds_secret(&["4242"; 4].join(&" ".repeat(GAP + 1))));
}

/// The work of this thread alone: other programs on the machine do not count.
#[cfg(unix)]
#[test]
fn a_long_text_is_read_in_the_time_there_is() {
    let spent = || {
        let mut t = libc::timespec { tv_sec: 0, tv_nsec: 0 };
        // SAFETY: the clock is written to a live value.
        assert_eq!(unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut t) }, 0);
        Duration::new(t.tv_sec as u64, t.tv_nsec as u32)
    };
    let began = spent();
    for text in ["-".repeat(MAX_TEXT), "a-".repeat(MAX_TEXT / 2), "eyJ-".repeat(MAX_TEXT / 4), "0".repeat(MAX_TEXT)] {
        assert!(!holds_secret(&text));
    }
    let took = spent() - began;
    assert!(took < Duration::from_secs(20), "{took:?}"); // a debug build
}

/// A picture of `w` x `h` where every pixel is the colour `of` gives.
fn png_of(w: u32, h: u32, of: impl Fn(u32, u32) -> [u8; 4]) -> Vec<u8> {
    let mut data = vec![];
    for y in 0..h {
        for x in 0..w {
            data.extend(of(x, y));
        }
    }
    let mut out = vec![];
    let mut e = png::Encoder::new(&mut out, w, h);
    e.set_color(png::ColorType::Rgba);
    e.set_depth(png::BitDepth::Eight);
    e.write_header().unwrap().write_image_data(&data).unwrap();
    out
}

pub(crate) fn pixels_of(png: &[u8]) -> (usize, Vec<u8>) {
    let mut d = png::Decoder::new(std::io::Cursor::new(png));
    d.set_transformations(png::Transformations::normalize_to_color8());
    let mut r = d.read_info().unwrap();
    assert_eq!(r.output_color_type().0, png::ColorType::Rgb);
    let (w, mut all) = (r.info().width as usize, vec![]);
    while let Some(row) = r.next_row().unwrap() {
        all.extend_from_slice(row.data());
    }
    (w, all)
}

#[test]
fn what_is_covered_is_black_before_the_picture_is_made_smaller() {
    // 3000 x 1500 pixels of 1500 x 750 points. Only the secret place is red: no trace of red may stay.
    let secret = |x: u32, y: u32| (400..800).contains(&x) && (200..300).contains(&y);
    let source = png_of(3000, 1500, |x, y| if secret(x, y) { [255, 0, 0, 255] } else { [0, 200, 200, 255] });
    let look = cover(&source, (1500.0, 750.0), &[(200.0, 100.0, 200.0, 50.0)]).unwrap();
    assert_eq!((look.width, look.height, look.points_width, look.points_height, look.hidden), (1024, 512, 1500, 750, 1));
    assert_eq!(look.sha256, crate::computer_dispatch::hex(&<sha2::Sha256 as sha2::Digest>::digest(&look.png)));
    let (w, rgb) = pixels_of(&look.png);
    assert!(rgb.chunks_exact(3).all(|p| p[0] == 0), "a rest of the secret");
    let at = |x: usize, y: usize| rgb[(y * w + x) * 3..][..3].to_vec();
    assert_eq!(at(200, 85), [0, 0, 0]);
    assert_eq!(at(10, 10), [0, 200, 200]);
    // Nothing of the bytes shows up in an error or a log.
    assert_eq!(format!("{look:?}"), "Look(1024 x 512, 1 hidden)");
}

#[test]
fn a_capture_that_is_not_surely_this_window_is_no_picture() {
    let source = png_of(200, 100, |_, _| [9, 9, 9, 255]);
    assert!(cover(&source, (100.0, 50.0), &[]).is_some());
    // One pixel is rounding, a strip that is missing is not.
    assert!(cover(&png_of(199, 100, |_, _| [9, 9, 9, 255]), (100.0, 50.0), &[]).is_some());
    assert!(cover(&png_of(1985, 1000, |_, _| [9, 9, 9, 255]), (1000.0, 500.0), &[]).is_none());
    for points in [(100.0, 60.0), (0.0, 0.0), (1000.0, 500.0), (10.0, 5.0)] {
        assert!(cover(&source, points, &[]).is_none(), "{points:?}");
    }
    assert!(cover(&source[..source.len() / 2], (100.0, 50.0), &[]).is_none());
    assert!(cover(b"no picture", (100.0, 50.0), &[]).is_none());
}

#[test]
fn a_picture_with_too_many_bytes_becomes_smaller_and_stays_covered() {
    use ring::rand::SecureRandom;
    let mut noise = vec![0u8; 1024 * 1024 * 3];
    ring::rand::SystemRandom::new().fill(&mut noise).unwrap();
    let source = png_of(1024, 1024, |x, y| {
        let i = ((y * 1024 + x) * 3) as usize;
        [noise[i], noise[i + 1], noise[i + 2], 255]
    });
    if let Some(look) = cover(&source, (1024.0, 1024.0), &[(0.0, 0.0, 1024.0, 768.0)]) {
        assert!(look.png.len() <= 512 * 1024 && look.width < 1024);
        let (w, rgb) = pixels_of(&look.png);
        assert!(rgb[..w * 3 * 100].iter().all(|v| *v == 0));
    }
}

fn who(pid: i32) -> Who<u8> {
    Who { run_id: "r".into(), attempt: "a".into(), step: "s".into(), app: "com.example.trial".into(), window: None, provider: "Anthropic".into(), pid, control_id: "1".into(), session: 1 }
}

#[test]
fn one_yes_is_for_twelve_pictures_of_exactly_this() {
    let (mut m, now, wall) = (Memory::default(), Instant::now(), 1_000_000);
    assert_eq!(m.take(&who(7), now, wall), None);
    m.allow(who(7), 60_000, now, wall);
    let x = || String::from("x");
    let others = [
        who(8), Who { run_id: x(), ..who(7) }, Who { attempt: x(), ..who(7) }, Who { step: x(), ..who(7) }, Who { app: x(), ..who(7) }, Who { window: Some(x()), ..who(7) },
        Who { provider: x(), ..who(7) }, Who { control_id: x(), ..who(7) }, Who { session: 2, ..who(7) },
    ];
    for other in &others {
        assert!(!m.holds(other, now, wall) && m.take(other, now, wall).is_none(), "{other:?}");
    }
    let taken: Vec<_> = (0..=MAX).map(|_| m.take(&who(7), now, wall)).collect();
    assert_eq!(taken, (1..=MAX).map(Some).chain([None]).collect::<Vec<_>>());
    assert!(m.holds(&who(7), now, wall), "the twelfth may still be sent");
    m.end();
    assert!(!m.holds(&who(7), now, wall));
}

#[test]
fn a_yes_ends_with_either_clock_and_never_holds_longer_than_the_limit() {
    let (mut m, now, wall) = (Memory::default(), Instant::now(), 1_000_000);
    m.allow(who(7), 60_000, now, wall);
    assert!(m.open(&who(7), now + Duration::from_secs(59), wall + 59_000));
    assert!(!m.open(&who(7), now + Duration::from_secs(61), wall));
    assert!(!m.open(&who(7), now, wall + 61_000), "the computer slept");
    m.allow(who(7), u64::MAX, now, wall);
    assert!(!m.open(&who(7), now + TIME, wall));
}

#[test]
fn a_no_stays_for_the_attempt_and_ends_its_yes() {
    let (mut m, now, wall) = (Memory::default(), Instant::now(), 1_000_000);
    m.allow(who(7), 60_000, now, wall);
    m.refuse(&Who { step: "other".into(), ..who(7) });
    assert!(m.holds(&who(7), now, wall), "the no of another step");
    m.refuse(&who(7));
    assert!(m.refused(&who(8)) && !m.refused(&Who { attempt: "b".into(), ..who(7) }) && !m.holds(&who(7), now, wall));
    m.end();
    assert!(m.refused(&who(7)), "Stop does not forget a no");
}

#[test]
fn the_question_names_everything_it_is_for_in_every_language() {
    use crate::native_presentation::{body, message};
    let ask = LookAsk { run_id: "r".into(), attempt: "a".into(), step: "Look at\nthe app".into(), app: "com.example.trial".into(), picture: Some((1, "Anthropic".into())), window: Some("Notes".into()) };
    let text = app::question(&ask, 9).unwrap();
    for line in ["App: com.example.trial", "Window: Notes", "Provider: Anthropic", "Pictures: 12", "Minutes: 9"] {
        assert!(text.lines().any(|l| l == line), "{line}");
    }
    assert_eq!(text.lines().count(), 8, "a step cannot add a line");
    // Without a named window the question says that it may be any of them, in every language.
    let any = app::question(&LookAsk { window: None, ..ask.clone() }, 9).unwrap();
    for locale in crate::native_presentation::LOCALES {
        assert!(body(locale, &any).lines().any(|l| l == message(locale, "look_any_window")), "{locale}");
    }
    for locale in ["tr", "ar", "ja", "zh-Hans"] {
        let shown = body(locale, &text);
        assert!(shown.starts_with(message(locale, "look_start")) && shown.ends_with(message(locale, "look_limits")));
        assert!(shown.contains(&format!("{}: 12", message(locale, "Pictures"))) && !shown.contains("Let an agent"));
    }
    // Words, because one run of 4000 letters would be shown as a covered key, which is short.
    assert_eq!(app::question(&LookAsk { step: "word ".repeat(800), ..ask.clone() }, 9), None);
    let run = "x".repeat(4000);
    assert!(app::question(&LookAsk { step: run.clone(), ..ask.clone() }, 9).is_some_and(|q| !q.contains(&run[..32]) && q.contains("redacted")));
    assert_eq!(app::question(&LookAsk { picture: None, ..ask }, 9), None);
}

#[test]
fn it_is_off_without_both_switches() {
    assert_eq!(on(), option_env!("BRAAVO_BIL02_LOOK") == Some("1") && option_env!("BRAAVO_BIL04_TRIAL") == Some("1"));
}

mod report {
    use super::super::kept::*;
    use crate::computer_executor::key::Owner;
    use std::time::{Duration, SystemTime};

    const ATTEMPT: &str = "2025-12-22T00:00:00.000Z";
    fn owner(user: &str) -> Owner {
        Owner { api: "https://api.example".into(), tenant_id: "tenant_1".into(), user_id: user.into() }
    }

    #[test]
    fn pictures_are_kept_per_account_and_run_and_go_when_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let (dir, me, other) = (dir.path(), owner("u1"), owner("u2"));
        save(dir, &me, "run_1", ATTEMPT, 2, b"two").unwrap();
        save(dir, &me, "run_1", ATTEMPT, 1, b"one").unwrap();
        save(dir, &me, "run_2", ATTEMPT, 1, b"else").unwrap();
        assert!(save(dir, &me, "run_1", ATTEMPT, 1, b"again").is_err(), "never over another one");
        let all = list(dir, &me, "run_1");
        assert_eq!(all.iter().map(|e| (e.number, e.attempt.as_str())).collect::<Vec<_>>(), [(1, ATTEMPT), (2, ATTEMPT)]);
        assert_eq!(read(dir, &me, "run_1", &all[0].id).unwrap(), b"one");
        assert!(list(dir, &other, "run_1").is_empty() && read(dir, &other, "run_1", &all[0].id).is_none());
        assert!(delete(dir, &me, "run_1") && list(dir, &me, "run_1").is_empty());
        assert_eq!(list(dir, &me, "run_2").len(), 1);
        assert!(forget(dir, &other) && forget(dir, &me) && list(dir, &me, "run_2").is_empty());
    }

    #[test]
    fn no_name_leads_out_of_the_folder() {
        let dir = tempfile::tempdir().unwrap();
        let (dir, me) = (dir.path(), owner("u1"));
        for run in ["..", "../x", "", "a/b"] {
            assert!(save(dir, &me, run, ATTEMPT, 1, b"x").is_err() && list(dir, &me, run).is_empty() && !delete(dir, &me, run), "{run}");
        }
        assert!(save(dir, &me, "run_1", "../../x", 1, b"x").is_err() && save(dir, &me, "run_1", ATTEMPT, 0, b"x").is_err());
        save(dir, &me, "run_1", ATTEMPT, 1, b"x").unwrap();
        for id in ["../../x", "", "1-1", "20251222000000000-1/..", "20251222000000000-1.png"] {
            assert!(read(dir, &me, "run_1", id).is_none(), "{id}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn only_this_user_can_read_them_and_a_link_is_not_followed() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let me = owner("u1");
        save(dir.path(), &me, "run_1", ATTEMPT, 1, b"x").unwrap();
        let mut at = dir.path().join("computer-looks");
        for _ in 0..3 {
            assert_eq!(std::fs::metadata(&at).unwrap().permissions().mode() & 0o777, 0o700);
            at = std::fs::read_dir(&at).unwrap().next().unwrap().unwrap().path();
        }
        assert_eq!(std::fs::metadata(&at).unwrap().permissions().mode() & 0o777, 0o600);
        symlink("/etc/hosts", at.with_file_name("20251222000000000-2.png")).unwrap();
        assert!(read(dir.path(), &me, "run_1", "20251222000000000-2").is_none());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn no_backup_takes_them() {
        let dir = tempfile::tempdir().unwrap();
        save(dir.path(), &owner("u1"), "run_1", ATTEMPT, 1, b"x").unwrap();
        let marks = std::process::Command::new("/usr/bin/xattr").arg(dir.path().join("computer-looks")).output().unwrap();
        assert!(String::from_utf8_lossy(&marks.stdout).contains("com_apple_backup_excludeItem"), "{marks:?}");
    }

    #[test]
    fn after_thirty_days_they_are_gone() {
        let dir = tempfile::tempdir().unwrap();
        let me = owner("u1");
        save(dir.path(), &me, "run_1", ATTEMPT, 1, b"x").unwrap();
        let days = |n: u64| SystemTime::now() + Duration::from_secs(n * 86_400);
        sweep(dir.path(), days(DAYS - 1));
        assert_eq!(list(dir.path(), &me, "run_1").len(), 1);
        sweep(dir.path(), days(DAYS) + Duration::from_secs(60));
        assert!(list(dir.path(), &me, "run_1").is_empty());
    }
}

#[test]
fn the_zoom_button_nobody_can_look_into_is_black_and_never_large() {
    let window = node("AXWindow", "Login", Some(FRAME));
    let ok = node("AXButton", "OK", Some((200.0, 200.0, 60.0, 20.0)));
    let zoom = |at| Node { subrole: "AXZoomButton".into(), shut: true, ..node("AXButton", "", at) };
    let read = |n: Node| reading("Login", FRAME, &[window.clone(), ok.clone(), n]);
    assert_eq!(read(zoom(Some((140.0, 60.0, 14.0, 16.0)))).unwrap().hidden, [(34.0, 4.0, 26.0, 28.0)]);
    for at in [None, Some((140.0, 60.0, 41.0, 16.0)), Some((140.0, 60.0, 14.0, 41.0)), Some((140.0, 60.0, 0.0, 16.0)), Some((900.0, 900.0, 14.0, 16.0)), Some((900.0, 60.0, 14.0, 16.0)), Some((140.0, 130.0, 14.0, 16.0)), Some((140.0, 40.0, 14.0, 16.0)), Some(FRAME)] {
        assert!(read(zoom(at)).is_err(), "{at:?}");
        assert!(read(Node { scrolls: true, ..zoom(at) }).is_err(), "{at:?}: never left out without a black place");
    }
    // It tells nothing about the window by itself.
    assert!(reading("Login", FRAME, &[window.clone(), zoom(Some((140.0, 60.0, 14.0, 16.0)))]).is_err());
}

#[test]
fn only_the_zoom_button_that_the_window_names_is_not_asked_for_its_parts() {
    for kind in ["AXZoomButton", "AXFullScreenButton"] {
        assert!(may_stay_shut(true, true, "AXButton", kind));
        assert!(!may_stay_shut(false, true, "AXButton", kind), "the window does not name it");
        assert!(!may_stay_shut(true, false, "AXButton", kind), "it lies deeper down");
        for role in ["AXGroup", "AXTextField", "AXSecureTextField", "AXWindow", ""] {
            assert!(!may_stay_shut(true, true, role, kind), "{role} is no button");
        }
    }
    for subrole in ["AXCloseButton", "AXMinimizeButton", "AXToolbarButton", "AXSecureTextField", "AXUnknown", ""] {
        assert!(!may_stay_shut(true, true, "AXButton", subrole), "{subrole} is another button");
    }
    // Nothing else is left out, it is decided before the parts are asked for, and no error decides it.
    let host = include_str!("host.rs").replace("\r\n", "\n");
    let read = host.split_once("\nfn read(").unwrap().1.split_once("\n}\n").unwrap().0;
    assert_eq!(read.matches("let shut = may_stay_shut(zoom.as_ref() == Some(&el), depth == 1, &role, &subrole);\n        let inside = if shut { vec![] } else { elements(&el, \"AXChildren\", pid).map_err(at)? };").count(), 1);
    assert_eq!((host.matches("shut = ").count(), host.matches("shut: ").count(), host.matches("Err(u) if").count(), host.matches("\"AXChildren\", pid").count()), (1, 0, 0, 1));
    assert!(read.contains("value(&ours[0], \"AXZoomButton\")"), "the window that is captured names it");
    // What it says itself and where it is are read like everything else.
    assert!(read.contains("..node(&el, role.clone(), subrole).map_err(at)?"));
}

#[test]
fn a_look_waits_only_for_an_app_that_does_not_name_its_window_yet() {
    use std::cell::{Cell, RefCell};
    let unread = |why: &str| Err(Why::Unread(why.into()));
    // Every question takes 7 ms here. The answers in their order, the last one again and again.
    let run = |answers: &[Result<u8, Why>], allowed: usize| {
        let (time, asked, allows) = (Cell::new(Duration::ZERO), Cell::new(0), Cell::new(0));
        let order = RefCell::new(String::new());
        let ask = || {
            order.borrow_mut().push('a');
            time.set(time.get() + Duration::from_millis(7));
            asked.set(asked.get() + 1);
            answers[(asked.get() - 1).min(answers.len() - 1)].clone()
        };
        let may = || {
            order.borrow_mut().push('m');
            allows.set(allows.get() + 1);
            if allows.get() > allowed { Err(Why::Ended) } else { Ok(()) }
        };
        let end = once_named(ask, may, || time.get(), |t| { order.borrow_mut().push('r'); time.set(time.get() + t); });
        (end, order.take(), time.get().as_millis())
    };
    assert_eq!(run(&[Ok(1)], 99), (Ok(1), "a".into(), 7), "nothing is waited for");
    assert_eq!(run(&[unread(UNNAMED), unread(UNNAMED), Ok(1)], 99), (Ok(1), "armarma".into(), 221), "it comes late");
    let (end, order, time) = run(&[unread(UNNAMED)], 99);
    assert_eq!((end, order.matches('a').count()), (unread(UNNAMED), 19), "it never comes");
    assert!((1800..2000).contains(&time), "{time}");
    // Whatever else is said, at first or later, ends it at once.
    for other in [unread("two windows at one place"), unread("AXWindow AXTitle -25202"), Err(Why::NoWindow), Err(Why::OtherWindow), Err(Why::Changed)] {
        assert_eq!(run(&[other.clone(), Ok(1)], 99), (other.clone(), "a".into(), 7));
        assert_eq!(run(&[unread(UNNAMED), other.clone(), Ok(1)], 99), (other, "arma".into(), 114), "it comes as something else");
    }
    // A Stop meanwhile is heard before the next question.
    assert_eq!(run(&[unread(UNNAMED)], 1), (Err(Why::Ended), "armarm".into(), 214));
    // The window, its title and its parts are found anew each time; the readings after the first wait for nothing.
    let host = include_str!("host.rs").replace("\r\n", "\n");
    let seen = host.split_once("fn seen(").unwrap().1.split_once("\n}\n").unwrap().0;
    let first = seen.split_once("let first = || {").unwrap().1.split_once("\n    };\n").unwrap().0;
    assert!(["let win = window()?;", "window_title(win.id)", "n != title", "read(&win, &title)?"].iter().all(|s| first.contains(s)));
    assert!(seen.contains("once_named(first, || wanted().and_then(|()| calm()),") && host.matches("once_named(").count() == 1);
    assert_eq!(host.matches("{ UNNAMED }").count(), 1, "said at one place");
}

#[test]
fn every_reason_has_its_own_word_and_the_server_hears_one() {
    let all = [Why::Permission, Why::Password, Why::NoWindow, Why::OtherWindow, Why::Unread("AXButton AXChildren -25200".into()), Why::Changed, Why::NotCaptured, Why::Ended, Why::TooLong, Why::NoAnswer];
    let words: std::collections::HashSet<_> = all.iter().map(Why::word).collect();
    assert_eq!(words.len(), all.len());
    let page = include_str!("../../../src/computer-look.ts");
    for why in all {
        assert!(page.contains(why.word()), "{why:?}");
        let sight = Sight::NoPicture(why);
        assert_eq!((sight.word(), sight.told().starts_with("no_picture_")), ("no_picture", true));
    }
    assert_eq!(Why::Unread("AXButton AXChildren -25200".into()).note(), "unread: AXButton AXChildren -25200");
    assert_eq!(Why::Password.note(), "password");
    // A reason is a fixed sentence: none holds a text of the window.
    let made_up = random();
    let window = node("AXWindow", &made_up, Some(FRAME));
    for nodes in [vec![], vec![window.clone()], vec![window.clone(), node("AXCanvas", &made_up, Some(FRAME))], vec![window.clone(), node("AXButton", &made_up, None)]] {
        assert!(!reading(&made_up, FRAME, &nodes).unwrap_err().contains(&made_up));
    }
}

#[cfg(target_os = "macos")]
mod live;
#[cfg(target_os = "macos")]
mod runner;
