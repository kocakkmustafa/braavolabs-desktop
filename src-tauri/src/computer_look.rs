//! BIL-02 with BIL-04: the agent's own look at an app its owner started as a trial. OFF: a build without
//! `BRAAVO_BIL02_LOOK=1` (and `BRAAVO_BIL04_TRIAL=1`) lists no look, asks nothing and takes no picture.
//! Design: platform `docs/computer-look.md`. macOS only.
//!
//! One picture of one window of the trial's own process, made in memory. What must not leave is blacked
//! out on the pixels before anything is made smaller, encoded, hashed or sent; where that cannot be done
//! surely there is no picture. The person says yes here, once, for at most [`MAX`] pictures. The count and
//! the time are kept here: nothing the server says makes them larger.

use std::time::{Duration, Instant};

use crate::computer_dispatch::Deadline;

pub mod app;
#[cfg(target_os = "macos")]
pub mod host;
/// The pictures of a report, on this computer only.
pub mod kept;
pub mod words;

/// Pictures for one yes, and how long it holds at most.
pub const MAX: u32 = 12;
pub const TIME: Duration = Duration::from_secs(10 * 60);

pub fn on() -> bool {
    option_env!("BRAAVO_BIL02_LOOK") == Some("1") && crate::trial::on()
}

/// A rectangle in points: x, y, width, height.
pub type Rect = (f64, f64, f64, f64);

/// The redacted picture. Its bytes never reach the page, a log or an error.
#[derive(Clone, PartialEq)]
pub struct Look {
    pub png: Vec<u8>,
    pub sha256: String,
    pub width: u32,
    pub height: u32,
    pub points_width: u32,
    pub points_height: u32,
    /// How many places were blacked out.
    pub hidden: u32,
}

impl std::fmt::Debug for Look {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Look({} x {}, {} hidden)", self.width, self.height, self.hidden)
    }
}

/// How a look, or the wish to have an app opened, ended on this computer.
#[derive(Clone, Debug, PartialEq)]
pub enum Sight {
    #[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))] // only a Mac takes a picture or asks for one
    Picture(Look),
    Opened,
    /// The person said no. It ends looking for the attempt that asked.
    #[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))] // only a Mac takes a picture or asks for one
    Declined,
    /// This app may not be seen here now: it does not run as a trial, or that trial has the network on.
    NotShown,
    /// There is no picture, and why.
    NoPicture(Why),
}

/// Why there is no picture. For this computer only: the server hears that there is none and nothing else.
#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))]
pub enum Why {
    /// macOS does not let this app read or capture windows.
    Permission,
    /// A password field has the keyboard, in whatever app.
    Password,
    NoWindow,
    /// The window in front is not the one the step names.
    OtherWindow,
    /// It is not certain what is in the window. What could not be read, for the log: never a text of it.
    Unread(String),
    /// The window did not stay the same around the capture.
    Changed,
    /// macOS gave no capture, or one that cannot be covered and sent.
    NotCaptured,
    /// The yes, the trial or the step ended first, or no question could be asked.
    Ended,
    /// The question could not have been shown whole.
    TooLong,
    /// Nobody answered the question.
    NoAnswer,
}

impl Why {
    /// For the person at this computer (`SIGHT_ENDS` in computer-look.ts).
    pub fn word(&self) -> &'static str {
        match self {
            Why::Permission => "no_picture_permission",
            Why::Password => "no_picture_password",
            Why::NoWindow => "no_picture_window",
            Why::OtherWindow => "no_picture_other_window",
            Why::Unread(_) => "no_picture_unread",
            Why::Changed => "no_picture_changed",
            Why::NotCaptured => "no_picture_capture",
            Why::Ended => "no_picture_ended",
            Why::TooLong => "no_picture_too_long",
            Why::NoAnswer => "no_picture_no_answer",
        }
    }
    /// For the log of this computer.
    #[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))]
    pub fn note(&self) -> String {
        let word = &self.word()["no_picture_".len()..];
        match self {
            Why::Unread(what) => format!("{word}: {what}"),
            _ => word.into(),
        }
    }
}

impl Sight {
    /// What the server hears.
    pub fn word(&self) -> &'static str {
        match self {
            Sight::Picture(_) => "picture",
            Sight::Opened => "opened",
            Sight::Declined => "declined",
            Sight::NotShown => "not_shown",
            Sight::NoPicture(_) => "no_picture",
        }
    }
    /// What the page of this app hears.
    pub fn told(&self) -> &'static str {
        match self {
            Sight::NoPicture(why) => why.word(),
            other => other.word(),
        }
    }
}

// ── the yes ─────────────────────────────────────────────────────────────────

/// Everything one yes is for. Another value anywhere needs another question.
#[derive(Clone, Debug, PartialEq)]
pub struct Who<S> {
    /// The run and attempt of the step that asks.
    pub run_id: String,
    pub attempt: String,
    pub step: String,
    pub app: String,
    pub window: Option<String>,
    pub provider: String,
    /// The process of the trial.
    pub pid: i32,
    pub control_id: String,
    pub session: S,
}

#[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))]
impl<S> Who<S> {
    /// The attempt of the step that asks. Two steps of a run can begin in the same millisecond.
    fn asker(&self) -> [String; 3] {
        [self.run_id.clone(), self.attempt.clone(), self.step.clone()]
    }
}

struct Yes<S> {
    who: Who<S>,
    until: Deadline,
    used: u32,
}

/// The one yes that counts, and the attempts that were refused. In memory only.
pub struct Memory<S> {
    yes: Option<Yes<S>>,
    no: Vec<[String; 3]>,
}

impl<S> Default for Memory<S> {
    fn default() -> Self {
        Memory { yes: None, no: vec![] }
    }
}

#[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))]
impl<S: PartialEq> Memory<S> {
    pub fn refused(&self, who: &Who<S>) -> bool {
        self.no.iter().any(|no| *no == who.asker())
    }
    pub fn refuse(&mut self, who: &Who<S>) {
        if self.yes.as_ref().is_some_and(|y| y.who.asker() == who.asker()) {
            self.yes = None;
        }
        if !self.refused(who) {
            if self.no.len() >= 256 {
                self.no.remove(0);
            }
            self.no.push(who.asker());
        }
    }
    pub fn allow(&mut self, who: Who<S>, for_ms: u64, now: Instant, wall_ms: u64) {
        self.yes = Some(Yes { who, until: Deadline::after(now, wall_ms, for_ms.min(TIME.as_millis() as u64)), used: 0 });
    }
    /// The yes still holds for exactly this. It says nothing about the number.
    pub fn holds(&self, who: &Who<S>, now: Instant, wall_ms: u64) -> bool {
        self.yes.as_ref().is_some_and(|y| y.who == *who && y.until.left_ms(now, wall_ms) > 0)
    }
    /// Whether another picture may be taken without a question.
    pub fn open(&self, who: &Who<S>, now: Instant, wall_ms: u64) -> bool {
        self.holds(who, now, wall_ms) && self.yes.as_ref().is_some_and(|y| y.used < MAX)
    }
    /// Use one picture up, before the capture. The number of this picture under this yes.
    pub fn take(&mut self, who: &Who<S>, now: Instant, wall_ms: u64) -> Option<u32> {
        if !self.open(who, now, wall_ms) {
            return None;
        }
        self.yes.as_mut().map(|y| {
            y.used += 1;
            y.used
        })
    }
    /// Stop, the end of the control session, another person.
    pub fn end(&mut self) {
        self.yes = None;
    }
}

// ── what has to be blacked out ──────────────────────────────────────────────

/// Whether a text the app shows holds one of the forms of a secret we know. Everything else is not
/// recognised, and the question says so.
#[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))]
pub fn holds_secret(text: &str) -> bool {
    let text: String = text.chars().filter(|c| !crate::unseen(*c)).map(plain).collect();
    if text.contains("-----BEGIN") && text.contains("PRIVATE KEY") {
        return true;
    }
    let chars: Vec<char> = text.chars().collect();
    let part = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.');
    let starts = |at: usize| at == 0 || !chars[at - 1].is_ascii_alphanumeric();
    // An IBAN can stand right behind its own name.
    let named = |at: usize| at >= 4 && chars[at - 4..at].iter().collect::<String>().eq_ignore_ascii_case("IBAN");
    // The dots from each character to the end of its run, counted once from behind.
    let mut dots = vec![0usize; chars.len() + 1];
    for at in (0..chars.len()).rev() {
        dots[at] = if part(chars[at]) { dots[at + 1] + usize::from(chars[at] == '.') } else { 0 };
    }
    for at in 0..chars.len() {
        if !starts(at) {
            if named(at) && is_iban(&chars[at..]) {
                return true;
            }
            continue;
        }
        // Only as far as the longest prefix and what must follow it: a long text is read once.
        let near: String = chars[at..].iter().take(24).take_while(|c| part(**c)).collect();
        let long = |prefix: &str| near.strip_prefix(prefix).is_some_and(|r| r.len() >= 8);
        if ["sk-", "sk_", "rk_", "ghp_", "gho_", "ghs_", "ghu_", "github_pat_", "AKIA", "ASIA", "xox", "AIza", "glpat-"].iter().any(|p| long(p))
            || (near.starts_with("eyJ") && dots[at] >= 2)
            || is_iban(&chars[at..])
        {
            return true;
        }
    }
    text.split_whitespace().any(|word| {
        let count = |f: fn(&char) -> bool| word.chars().filter(f).count();
        let (letters, digits) = (count(|c| c.is_alphabetic()), count(|c| c.is_numeric()));
        letters > 0 && digits > 0 && letters + digits >= 24
    }) || has_card(&chars)
}

/// The digits of every script and the wide letters of East Asian text as their plain forms.
fn plain(c: char) -> char {
    const ZEROS: [u32; 18] = [0x0660, 0x06F0, 0x07C0, 0x0966, 0x09E6, 0x0A66, 0x0AE6, 0x0B66, 0x0BE6, 0x0C66, 0x0CE6, 0x0D66, 0x0E50, 0x0ED0, 0x0F20, 0x1040, 0x17E0, 0x1810];
    let n = c as u32;
    let to = match n {
        0xFF01..=0xFF5E => n - 0xFEE0,
        0x1D7CE..=0x1D7FF => 0x30 + (n - 0x1D7CE) % 10,
        _ => ZEROS.iter().find(|z| (**z..**z + 10).contains(&n)).map_or(n, |z| 0x30 + n - z),
    };
    char::from_u32(to).unwrap_or(c)
}

/// What people put between the groups of a number.
fn between(c: char) -> bool {
    c.is_whitespace() || matches!(c, '-' | '.' | '/' | '\u{2010}'..='\u{2015}' | '\u{2212}' | '·')
}
/// So many of them in a row, a line break with the space before the next line among them.
const GAP: usize = 16;

/// 13 to 19 digits, with at most [`GAP`] spaces, dashes, dots or slashes between two of them, whose check digit fits.
/// Also inside a longer number: a card beside its security code counts, and so does a run that fits by chance.
fn has_card(chars: &[char]) -> bool {
    let mut digits: Vec<u32> = vec![];
    let mut gap = 0;
    for c in chars.iter().copied().chain(['x']) {
        if let Some(d) = c.to_digit(10) {
            digits.push(d);
            gap = 0;
        } else if between(c) && gap < GAP && !digits.is_empty() {
            gap += 1;
        } else {
            if (13..=19).any(|n| digits.windows(n).any(|w| luhn(w) && w.iter().any(|d| *d != 0))) {
                return true;
            }
            digits.clear();
            gap = 0;
        }
    }
    false
}

fn luhn(digits: &[u32]) -> bool {
    let sum: u32 = digits.iter().rev().enumerate().map(|(i, d)| if i % 2 == 0 { *d } else { d * 2 / 10 + d * 2 % 10 }).sum();
    sum % 10 == 0
}

fn is_iban(chars: &[char]) -> bool {
    if !chars.first().is_some_and(char::is_ascii_alphabetic) {
        return false;
    }
    let mut all: Vec<char> = vec![];
    let mut gap = 0;
    for c in chars.iter().copied() {
        if c.is_ascii_alphanumeric() && all.len() < 34 {
            all.push(c.to_ascii_uppercase());
            gap = 0;
        } else if between(c) && gap < GAP {
            gap += 1;
        } else {
            break;
        }
    }
    if all.len() < 15 || !all[..2].iter().all(char::is_ascii_alphabetic) || !all[2..4].iter().all(char::is_ascii_digit) {
        return false;
    }
    (15..=all.len()).any(|n| {
        all[4..n].iter().chain(&all[..4]).fold(0u32, |rest, c| {
            let v = c.to_digit(36).unwrap_or(0);
            (rest * if v > 9 { 100 } else { 10 } + v) % 97
        }) == 1
    })
}

// ── what the app says about its window ──────────────────────────────────────

/// One element as the app describes it. Reading it failed when it is no `Node`.
#[derive(Clone, Debug, Default)]
pub struct Node {
    pub role: String,
    pub subrole: String,
    pub texts: Vec<String>,
    /// On the screen. `None`: it names no place.
    pub at: Option<Rect>,
    /// Nothing in it tells what is drawn there, see [`mark_empty`].
    pub empty: bool,
    /// It is part of the window's toolbar or of a scroll bar.
    pub bar: bool,
    /// It is inside something that scrolls, so it can lie outside the window.
    pub scrolls: bool,
    /// macOS' own zoom button of this window, whose parts were not read, see [`may_stay_shut`]. Its place is blacked out.
    pub shut: bool,
}

/// What two readings must agree on.
#[derive(Clone, Debug, PartialEq)]
pub struct Reading {
    pub title: String,
    /// The places to black out, inside the window, in points.
    pub hidden: Vec<Rect>,
}

pub const MAX_NODES: usize = 3000;
/// Bytes of all texts of a window. More is not read in the time there is.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))] // read only where a window is read; its one test needs a unix clock
pub const MAX_TEXT: usize = 200_000;
/// Wider than the element on every side.
const MARGIN: f64 = 6.0;
/// No button of a title bar is larger, in points.
const TITLE_BUTTON: f64 = 40.0;
/// And none ends lower below the upper edge of its window, also beside a high toolbar.
const TITLE_BAR: f64 = 80.0;

/// The one thing a look waits for: macOS shows a window of an app that has just started a moment before the app
/// itself names it.
#[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))]
pub const UNNAMED: &str = "the app does not name this window";
#[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))]
const NAMED_IN: Duration = Duration::from_secs(2);
#[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))]
const ASK_AGAIN: Duration = Duration::from_millis(100);

/// Asks anew while the app names no window that fits, two seconds at most. Every other answer counts at once.
/// `ask` finds the window and its title anew each time; `may` comes right before it: the yes, the process, no
/// password being typed. `past`: since the first question.
#[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))]
pub fn once_named<T>(ask: impl Fn() -> Result<T, Why>, may: impl Fn() -> Result<(), Why>, past: impl Fn() -> Duration, rest: impl Fn(Duration)) -> Result<T, Why> {
    loop {
        match ask() {
            Err(Why::Unread(why)) if why == UNNAMED && past() + ASK_AGAIN < NAMED_IN => {
                rest(ASK_AGAIN);
                may()?;
            }
            other => return other,
        }
    }
}

/// macOS' own zoom button is not asked for its parts. In an app on trial it makes them anew at nearly every
/// question and they are gone within milliseconds, so they can never be read; in this process the question
/// itself fails. What it would say about them is not known then,
/// and an app that puts a field in there keeps it to itself, as it can with any part it does not name.
/// Only that one element is taken as it is: the one the window itself names as its zoom button,
/// which lies in the window directly and is a button of that kind. Its place is then black in the picture.
#[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))]
pub fn may_stay_shut(named: bool, in_window: bool, role: &str, subrole: &str) -> bool {
    named && in_window && role == "AXButton" && matches!(subrole, "AXZoomButton" | "AXFullScreenButton")
}

// Buttons of the title bar, the title itself and empty boxes tell nothing about what is drawn.
const BARE: &[&str] = &["", "AXWindow", "AXGroup", "AXUnknown", "AXLayoutArea", "AXSplitGroup", "AXSplitter", "AXScrollArea", "AXScrollBar", "AXWebArea", "AXToolbar", "AXCanvas"];
const BAR: &[&str] = &["AXCloseButton", "AXMinimizeButton", "AXZoomButton", "AXFullScreenButton", "AXToolbarButton"];

/// Which elements hold nothing but bars and boxes. `parents`: where in `nodes` the parent of each stands,
/// always before it.
#[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))]
pub fn mark_empty(nodes: &mut [Node], parents: &[usize]) {
    let mut told = vec![false; nodes.len()];
    for at in (0..nodes.len()).rev() {
        nodes[at].empty = !told[at];
        let n = &nodes[at];
        let named = matches!(n.role.as_str(), "AXGroup" | "AXLayoutArea") && n.texts.iter().any(|t| !t.trim().is_empty());
        if told[at] || (!n.bar && !BAR.contains(&n.subrole.as_str()) && (named || !BARE.contains(&n.role.as_str()))) {
            told[parents[at]] = true;
        }
    }
}

/// A part of the window that draws something without saying what.
fn unknown(n: &Node, frame: Rect) -> bool {
    let surface = matches!(n.role.as_str(), "" | "AXUnknown" | "AXWebArea" | "AXCanvas");
    let holder = matches!(n.role.as_str(), "AXGroup" | "AXLayoutArea" | "AXScrollArea" | "AXSplitGroup") && n.texts.iter().all(|t| t.trim().is_empty());
    if !n.empty || !(surface || holder) {
        return false;
    }
    let Some((x, y, w, h)) = n.at else { return true };
    if ![x, y, w, h].iter().all(|v| v.is_finite()) {
        return true;
    }
    let seen = |from: f64, long: f64, low: f64, all: f64| ((from + long).min(low + all) - from.max(low)).max(0.0);
    let area = seen(x, w, frame.0, frame.2) * seen(y, h, frame.1, frame.3);
    // An empty holder is often only space between two things. A large one is not taken for that.
    area > if surface { 0.0 } else { frame.2 * frame.3 / 20.0 }
}

/// An error: it is not certain what is in this window, and why, without a text of it. `nodes`: the window first, then everything in it.
#[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))]
pub fn reading(title: &str, frame: Rect, nodes: &[Node]) -> Result<Reading, &'static str> {
    if nodes.is_empty() || nodes.len() > MAX_NODES {
        return Err("too many parts, or none");
    }
    let says = |n: &Node| !n.bar && !BARE.contains(&n.role.as_str()) && !BAR.contains(&n.subrole.as_str()) && !(n.role == "AXStaticText" && n.texts.iter().any(|t| t == title));
    if !nodes[1..].iter().any(says) {
        return Err("no part says what it is");
    }
    // One button beside a surface the app tells nothing about does not make that surface known.
    if nodes[1..].iter().any(|n| unknown(n, frame)) {
        return Err("a part draws something without saying what");
    }
    const NO_PLACE: &str = "a part to hide names no place in the window";
    let mut hidden: Vec<Rect> = vec![];
    for n in nodes {
        let secret = n.role == "AXSecureTextField" || n.subrole == "AXSecureTextField" || n.texts.iter().any(|t| holds_secret(t));
        if !secret && !n.shut {
            continue;
        }
        let (x, y, w, h) = n.at.ok_or(NO_PLACE)?;
        if ![x, y, w, h].iter().all(|v| v.is_finite()) || w <= 0.0 || h <= 0.0 {
            return Err(NO_PLACE);
        }
        if n.shut && (w > TITLE_BUTTON || h > TITLE_BUTTON || y < frame.1 || y + h > frame.1 + TITLE_BAR) {
            return Err("a button of the title bar is too large for one, or not there");
        }
        let (left, top) = ((x - MARGIN - frame.0).max(0.0), (y - MARGIN - frame.1).max(0.0));
        let (right, bottom) = ((x + w + MARGIN - frame.0).min(frame.2), (y + h + MARGIN - frame.1).min(frame.3));
        if right <= left || bottom <= top {
            if n.scrolls && !n.shut {
                continue; // scrolled out of the window
            }
            return Err(NO_PLACE); // a wrong place: it may be drawn anywhere
        }
        if right - left >= frame.2 && bottom - top >= frame.3 {
            return Err("nothing would be left"); // all of it is to be hidden
        }
        hidden.push((left, top, right - left, bottom - top));
    }
    hidden.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    hidden.dedup();
    Ok(Reading { title: title.into(), hidden })
}

// ── the pixels ──────────────────────────────────────────────────────────────

#[cfg(any(test, target_os = "macos"))]
pub use pixels::cover;

#[cfg(any(test, target_os = "macos"))]
mod pixels {
    use super::{Look, Rect};
    use crate::computer_frame::{encode_smooth, LONG_EDGE, MAX_SOURCE_PIXELS};
    use sha2::{Digest, Sha256};

    /// The capture `source` (a PNG of the window alone) of `points`, black at `hidden`, at most
    /// [`LONG_EDGE`] on a side. `None`: it cannot be made, and then nothing is sent.
    pub fn cover(source: &[u8], points: (f64, f64), hidden: &[Rect]) -> Option<Look> {
        // Smaller again when it is too many bytes. Never anything but the covered picture.
        for side in [LONG_EDGE, 800, 640, 512] {
            if let Some(look) = draw(source, points, hidden, side)? {
                return Some(look);
            }
        }
        None
    }

    /// `Some(None)`: too many bytes at this size. `None`: no picture at any size.
    fn draw(source: &[u8], points: (f64, f64), hidden: &[Rect], side: usize) -> Option<Option<Look>> {
        let mut decoder = png::Decoder::new(std::io::Cursor::new(source));
        decoder.set_transformations(png::Transformations::normalize_to_color8());
        let mut reader = decoder.read_info().ok()?;
        let (w, h, interlaced) = { let i = reader.info(); (i.width as usize, i.height as usize, i.interlaced) };
        if w == 0 || h == 0 || interlaced || w.checked_mul(h)? > MAX_SOURCE_PIXELS {
            return None;
        }
        // The places are in points of the window: the capture must be that window and nothing around it.
        let (sx, sy) = (w as f64 / points.0, h as f64 / points.1);
        // Two pixels for rounding. A cut capture would move the black places.
        let off = |have: usize, of: f64, scale: f64| (have as f64 - of * scale).abs() > 2.0;
        if !(0.5..=8.0).contains(&sx) || !(0.5..=8.0).contains(&sy) || off(w, points.0, sy) || off(h, points.1, sx) {
            return None;
        }
        let boxes: Vec<[usize; 4]> = hidden.iter().map(|(x, y, bw, bh)| {
            let low = |v: f64, s: f64| (v * s).floor().max(0.0) as usize;
            let high = |v: f64, s: f64, of: usize| ((v * s).ceil().max(0.0) as usize).min(of);
            [low(*x, sx), low(*y, sy), high(x + bw, sx, w), high(y + bh, sy, h)]
        }).collect();
        let long = w.max(h);
        let small = |n: usize| if long <= side { n } else { ((n * side) as f64 / long as f64).round().max(1.0) as usize };
        let (width, height) = (small(w), small(h));
        let samples = reader.output_color_type().0.samples();
        let mut out = Vec::with_capacity(width * height * 3);
        let mut sums = vec![[0u64; 4]; width];
        let mut row = 0;
        let flush = |sums: &mut Vec<[u64; 4]>, out: &mut Vec<u8>| {
            for s in sums.iter_mut() {
                out.extend(s[..3].iter().map(|v| (v / s[3].max(1)) as u8));
                *s = [0; 4];
            }
        };
        for y in 0..h {
            let line = reader.next_row().ok()??;
            let line = line.data();
            if line.len() != w * samples {
                return None;
            }
            if y * height / h != row {
                flush(&mut sums, &mut out);
                row += 1;
            }
            let black: Vec<&[usize; 4]> = boxes.iter().filter(|b| (b[1]..b[3]).contains(&y)).collect();
            for (x, p) in line.chunks_exact(samples).enumerate() {
                let sum = &mut sums[x * width / w];
                sum[3] += 1;
                if black.iter().any(|b| (b[0]..b[2]).contains(&x)) {
                    continue;
                }
                let (rgb, alpha) = match samples {
                    1 => ([p[0]; 3], 255),
                    2 => ([p[0]; 3], p[1]),
                    3 => ([p[0], p[1], p[2]], 255),
                    _ => ([p[0], p[1], p[2]], p[3]),
                };
                for (to, v) in sum.iter_mut().zip(rgb) {
                    *to += u64::from(v) * u64::from(alpha) / 255;
                }
            }
        }
        flush(&mut sums, &mut out);
        // A cut or damaged capture is no capture.
        reader.finish().ok()?;
        if out.len() != width * height * 3 {
            return None;
        }
        Some(encode_smooth(width as u32, height as u32, &out).map(|png| Look {
            sha256: crate::computer_dispatch::hex(&Sha256::digest(&png)),
            png, width: width as u32, height: height as u32,
            points_width: points.0.round() as u32, points_height: points.1.round() as u32, hidden: hidden.len() as u32,
        }))
    }
}

#[cfg(test)]
pub(crate) mod tests;
