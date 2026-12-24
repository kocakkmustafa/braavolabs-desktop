//! BIL-10: what the accessibility tree of a Linux desktop (AT-SPI, over D-Bus) says about the keyboard: the
//! focused field of one process, and whether it is a password field. Toolkits that do not fill the tree
//! are answered with "unknown", and unknown is refused by the callers. Reads only; the tree is never
//! switched on for a program that keeps it off.

use crate::computer_review::{Element, MOVED, NO_FIELD, PASSWORD};
use gio::glib::{ToVariant, Variant, VariantTy};
use gio::prelude::*;
use gio::{BusType, Cancellable, DBusCallFlags, DBusConnection, DBusConnectionFlags};
use std::time::{Duration, Instant};

const ACCESSIBLE: &str = "org.a11y.atspi.Accessible";
const DBUS: &str = "org.freedesktop.DBus";
// atspi-constants.h
const ACTIVE: u32 = 1;
const FOCUSED: u32 = 12;
const SHOWING: u32 = 25;
const DIALOG: u32 = 16;
const FRAME: u32 = 23;
const PASSWORD_TEXT: u32 = 40;
const WINDOW: u32 = 69;
const LABELLED_BY: u32 = 2;

/// More than this is not searched: then nobody knows the focus.
const NODES: usize = 4_000;
const TIME: Duration = Duration::from_secs(2);

pub struct Focused {
    pub element: Element,
    pub password: bool,
    /// The window itself has the focus, not a field in it.
    pub window: bool,
    pub role: String,
    pub label: String,
}

/// An object of the tree: the connection it lives on, and its path there.
#[derive(Clone, PartialEq)]
struct Node(String, String);

struct Tree {
    bus: DBusConnection,
    until: Instant,
}

fn call(bus: &DBusConnection, to: &Node, interface: &str, method: &str, with: Option<&Variant>, answer: &str, until: Instant) -> Option<Variant> {
    // An answer of another type is an error here, so no program can send one that breaks the reading.
    let answer = VariantTy::new(answer).ok()?;
    let left = until.checked_duration_since(Instant::now())?.as_millis().clamp(1, 1_000) as i32;
    bus.call_sync(Some(&to.0), &to.1, interface, method, with, Some(answer), DBusCallFlags::NONE, left, None::<&Cancellable>).ok()
}

/// Ends what has no time limit of its own, the connecting, after TIME.
struct Limit(Cancellable, #[allow(dead_code)] std::sync::mpsc::Sender<()>); // dropped: the timer ends
impl Limit {
    fn start() -> Limit {
        let (keep, gone) = std::sync::mpsc::channel::<()>();
        let stop = Cancellable::new();
        let timer = stop.clone();
        std::thread::spawn(move || {
            if gone.recv_timeout(TIME) == Err(std::sync::mpsc::RecvTimeoutError::Timeout) {
                timer.cancel();
            }
        });
        Limit(stop, keep)
    }
}

/// False when the login service says that this session is locked or not the one on the screen: a lock on
/// another terminal holds nothing in this X server. A computer without that service has no such answer.
pub fn session_here() -> bool {
    let until = Instant::now() + TIME;
    let limit = Limit::start();
    let Ok(system) = gio::bus_get_sync(BusType::System, Some(&limit.0)) else {
        return Instant::now() < until; // no such bus: nothing there could lock. Too late: unknown, so no
    };
    // The end of that bus must not end this app, which is what a shared connection does by default.
    system.set_exit_on_close(false);
    let daemon = Node("org.freedesktop.DBus".into(), "/org/freedesktop/DBus".into());
    let name = ("org.freedesktop.login1",).to_variant();
    match call(&system, &daemon, "org.freedesktop.DBus", "NameHasOwner", Some(&name), "(b)", until).and_then(|a| a.get::<(bool,)>()) {
        Some((true,)) => {}
        Some((false,)) => return true,
        None => return false,
    }
    let session = Node("org.freedesktop.login1".into(), "/org/freedesktop/login1/session/auto".into());
    // A process that belongs to no session there (a service, an older logind) is not locked by it. Every other fault, a late answer too, counts as locked.
    let says = |name: &str, wanted: bool| -> bool {
        let with = ("org.freedesktop.login1.Session", name).to_variant();
        let left = until.saturating_duration_since(Instant::now()).as_millis().clamp(1, 1_000) as i32;
        match system.call_sync(Some(&session.0), &session.1, "org.freedesktop.DBus.Properties", "Get", Some(&with), VariantTy::new("(v)").ok(), DBusCallFlags::NONE, left, None::<&Cancellable>) {
            Ok(answer) => answer.try_child_value(0).and_then(|v| v.as_variant()).and_then(|v| v.get::<bool>()) == Some(wanted),
            Err(fault) => no_session(fault.message()),
        }
    };
    says("Active", true) && says("LockedHint", false)
}

/// What logind answers a process that is in no session of its own.
fn no_session(fault: &str) -> bool {
    ["org.freedesktop.login1.NoSessionForPID", "org.freedesktop.DBus.Error.UnknownObject"].iter().any(|name| fault.contains(name))
}

fn node(pair: &Variant) -> Option<Node> {
    let part = |i| (pair.n_children() == 2).then(|| pair.child_value(i).str().map(str::to_string)).flatten();
    Some(Node(part(0)?, part(1)?)).filter(|n| !n.0.is_empty() && !n.1.ends_with("/null"))
}

impl Tree {
    fn open() -> Option<Tree> {
        let until = Instant::now() + TIME;
        let limit = Limit::start();
        let session = gio::bus_get_sync(BusType::Session, Some(&limit.0)).ok()?;
        let address = call(&session, &Node("org.a11y.Bus".into(), "/org/a11y/bus".into()), "org.a11y.Bus", "GetAddress", None, "(s)", until)?.get::<(String,)>()?.0;
        let flags = DBusConnectionFlags::AUTHENTICATION_CLIENT | DBusConnectionFlags::MESSAGE_BUS_CONNECTION;
        let bus = DBusConnection::for_address_sync(&address, flags, None, Some(&limit.0)).ok()?;
        Some(Tree { bus, until })
    }
    fn ask(&self, of: &Node, method: &str, answer: &str) -> Option<Variant> {
        call(&self.bus, of, ACCESSIBLE, method, None, answer, self.until)
    }
    fn role(&self, of: &Node) -> Option<u32> {
        self.ask(of, "GetRole", "(u)")?.get::<(u32,)>().map(|(role,)| role)
    }
    fn word(&self, of: &Node, method: &str) -> Option<String> {
        self.ask(of, method, "(s)")?.get::<(String,)>().map(|(w,)| w).filter(|w| !w.trim().is_empty())
    }
    fn name(&self, of: &Node) -> Option<String> {
        let with = (ACCESSIBLE, "Name").to_variant();
        let value = call(&self.bus, of, "org.freedesktop.DBus.Properties", "Get", Some(&with), "(v)", self.until)?.try_child_value(0)?;
        value.as_variant()?.str().map(str::to_string).filter(|n| !n.trim().is_empty())
    }
    /// Its own name, or the one of the text that stands beside it.
    fn label(&self, of: &Node) -> String {
        let beside = || {
            let set = self.ask(of, "GetRelationSet", "(a(ua(so)))")?.try_child_value(0)?;
            let relation = set.iter().find(|r| r.child_value(0).get::<u32>() == Some(LABELLED_BY))?;
            let target = relation.child_value(1).iter().next()?;
            self.name(&node(&target)?)
        };
        self.name(of).or_else(beside).unwrap_or_default()
    }
    fn pid(&self, of: &Node) -> Option<u32> {
        let bus = Node(DBUS.into(), "/org/freedesktop/DBus".into());
        call(&self.bus, &bus, DBUS, "GetConnectionUnixProcessID", Some(&(of.0.as_str(),).to_variant()), "(u)", self.until)?.get::<(u32,)>().map(|(pid,)| pid)
    }
}

/// What the search needs to know of a tree; the tests bring their own.
trait Look {
    type Node: Clone;
    fn states(&self, of: &Self::Node) -> Option<u64>;
    fn children(&self, of: &Self::Node) -> Option<Vec<Self::Node>>;
}
impl Look for Tree {
    type Node = Node;
    fn states(&self, of: &Node) -> Option<u64> {
        let (words,) = self.ask(of, "GetState", "(au)")?.get::<(Vec<u32>,)>()?;
        Some(u64::from(*words.first()?) | u64::from(words.get(1).copied().unwrap_or(0)) << 32)
    }
    fn children(&self, of: &Node) -> Option<Vec<Node>> {
        let all = self.ask(of, "GetChildren", "(a(so))")?.try_child_value(0)?;
        Some(all.iter().filter_map(|pair| node(&pair)).collect())
    }
}

/// The innermost focused object below `from`. None when there is none, when two parts of the window say
/// they have the focus, or when the tree does not answer or is too large: then nobody knows.
fn innermost<L: Look>(tree: &L, from: L::Node) -> Option<L::Node> {
    let on = |states: u64, bit: u32| states >> bit & 1 != 0;
    let mut found: Option<(L::Node, usize)> = None;
    // Each entry carries how many focused objects lie around it.
    let mut open = vec![(from, 0usize)];
    let mut seen = 0;
    while let Some((node, mut around)) = open.pop() {
        seen += 1;
        if seen > NODES {
            return None;
        }
        let states = tree.states(&node)?;
        if on(states, FOCUSED) {
            // Only one chain of objects, each inside the one before, may have it.
            if found.as_ref().is_some_and(|(_, depth)| *depth != around) {
                return None;
            }
            around += 1;
            found = Some((node.clone(), around));
        }
        // What is not on the screen has no keyboard; long lists hold most of their lines there.
        if seen == 1 || on(states, SHOWING) {
            open.extend(tree.children(&node)?.into_iter().map(|child| (child, around)));
        }
    }
    found.map(|(node, _)| node)
}

/// The active window of process `pid`, and the element in it with the keyboard.
fn find(tree: &Tree, pid: u32) -> Option<(Node, Node)> {
    let desktop = Node("org.a11y.atspi.Registry".into(), "/org/a11y/atspi/accessible/root".into());
    // One process can be there twice; all its windows count.
    let apps: Vec<Node> = tree.children(&desktop)?.into_iter().filter(|app| tree.pid(app) == Some(pid)).collect();
    let mut active = Vec::new();
    for app in &apps {
        for window in tree.children(app)? {
            if tree.states(&window)? >> ACTIVE & 1 != 0 {
                active.push(window);
            }
        }
    }
    let [window] = &active[..] else { return None };
    Some((window.clone(), innermost(tree, window.clone())?))
}

fn is_window(role: u32) -> bool {
    matches!(role, DIALOG | FRAME | WINDOW)
}

/// One field while a text is typed into it. The whole window is searched only once. The field itself is
/// asked before every character, and what lies inside it too; where that takes long (an editor with
/// hundreds of parts), the inside is asked once for every part of the text.
pub struct Watch {
    tree: Tree,
    at: Node,
    /// Ask about the inside with the next question.
    inside: bool,
}
/// Longer than this for a field and all in it, and the inside is not asked for every character.
const SHORT: Duration = Duration::from_millis(50);
impl Watch {
    /// The field of process `pid` that has the keyboard now.
    pub fn on(pid: u32) -> Result<Watch, &'static str> {
        let tree = Tree::open().ok_or(NO_FIELD)?;
        let (window, at) = find(&tree, pid).ok_or(NO_FIELD)?;
        if at == window || tree.role(&at).map_or(true, is_window) {
            return Err(NO_FIELD);
        }
        let mut watch = Watch { tree, at, inside: true };
        watch.still()?;
        Ok(watch)
    }
    /// It still has the keyboard, and is no password field.
    pub fn still(&mut self) -> Result<(), &'static str> {
        let began = Instant::now();
        self.tree.until = began + TIME;
        same_field(&self.tree, &self.at, self.inside, |at| self.tree.role(at))?;
        if self.inside {
            self.inside = began.elapsed() <= SHORT;
        }
        Ok(())
    }
    pub fn next_part(&mut self) {
        self.inside = true;
    }
}

/// `at` has the focus, no part inside it took it, and it is no password field. No answer is a no. The focus
/// is the last question: the others can take a while.
fn same_field<L: Look>(tree: &L, at: &L::Node, inside: bool, role: impl Fn(&L::Node) -> Option<u32>) -> Result<(), &'static str>
where
    L::Node: PartialEq,
{
    let inner = if inside { innermost(tree, at.clone()) } else { Some(at.clone()) };
    let role = role(at);
    if tree.states(at).ok_or(NO_FIELD)? >> FOCUSED & 1 == 0 || inner.as_ref().is_some_and(|inner| inner != at) {
        return Err(MOVED);
    }
    if role.ok_or(NO_FIELD)? == PASSWORD_TEXT {
        return Err(PASSWORD);
    }
    inner.map(|_| ()).ok_or(NO_FIELD)
}

/// The element with the keyboard in the active window of process `pid`.
pub fn focused(pid: u32) -> Option<Focused> {
    let tree = Tree::open()?;
    let (window, at) = find(&tree, pid)?;
    let role = tree.role(&at)?;
    Some(Focused {
        element: Element(format!("{} {}", at.0, at.1)),
        password: role == PASSWORD_TEXT,
        window: at == window || is_window(role),
        role: tree.word(&at, "GetLocalizedRoleName").or_else(|| tree.word(&at, "GetRoleName")).unwrap_or_default(),
        label: tree.label(&at),
    })
}

/// No input method stands between the keys and the app. The usual two are asked by name; another one that
/// the session was set up with counts as active.
pub fn plain_layout() -> bool {
    let until = Instant::now() + TIME;
    let limit = Limit::start();
    let Ok(session) = gio::bus_get_sync(BusType::Session, Some(&limit.0)) else { return false };
    let runs = |name: &str| {
        let bus = Node(DBUS.into(), "/org/freedesktop/DBus".into());
        call(&session, &bus, DBUS, "NameHasOwner", Some(&(name,).to_variant()), "(b)", until).and_then(|r| r.get::<(bool,)>()).map_or(true, |(on,)| on)
    };
    if runs("org.fcitx.Fcitx5") {
        let fcitx = Node("org.fcitx.Fcitx5".into(), "/controller".into());
        let now = call(&session, &fcitx, "org.fcitx.Fcitx.Controller1", "CurrentInputMethod", None, "(s)", until).and_then(|r| r.get::<(String,)>());
        return now.is_some_and(|(name,)| name.starts_with("keyboard-"));
    }
    if runs("org.fcitx.Fcitx") || runs("org.fcitx.Fcitx-0") {
        return false; // the older one is not asked
    }
    if runs("org.freedesktop.portal.IBus") || runs("org.freedesktop.IBus") {
        return ibus_engine(until).is_some_and(|name| name.starts_with("xkb:"));
    }
    let set = std::env::var("XMODIFIERS").unwrap_or_default();
    matches!(set.strip_prefix("@im=").unwrap_or(""), "" | "none" | "ibus" | "fcitx")
}

/// The engine IBus uses now, from its own tool: its bus has an address only that tool knows how to find.
fn ibus_engine(until: Instant) -> Option<String> {
    use std::process::{Command, Stdio};
    let mut asked = Command::new("/usr/bin/ibus").arg("engine").env_remove("LD_LIBRARY_PATH").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    loop {
        match asked.try_wait() {
            Ok(Some(end)) => {
                let mut said = String::new();
                std::io::Read::read_to_string(&mut asked.stdout.take()?, &mut said).ok()?;
                return end.success().then(|| said.trim().to_string());
            }
            Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = asked.kill();
                let _ = asked.wait();
                return None;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each object: its states and its children.
    struct Made(Vec<(u64, Vec<usize>)>);
    impl Look for Made {
        type Node = usize;
        fn states(&self, of: &usize) -> Option<u64> {
            self.0.get(*of).map(|n| n.0)
        }
        fn children(&self, of: &usize) -> Option<Vec<usize>> {
            self.0.get(*of).map(|n| n.1.clone())
        }
    }
    const SHOWN: u64 = 1 << SHOWING;
    const HAS: u64 = SHOWN | 1 << FOCUSED;

    #[test]
    fn the_innermost_focused_object_is_the_field_or_nobody_is() {
        assert_eq!(innermost(&Made(vec![(SHOWN, vec![1, 2]), (SHOWN, vec![]), (SHOWN, vec![3]), (HAS, vec![])]), 0), Some(3));
        assert_eq!(innermost(&Made(vec![(HAS, vec![1]), (HAS, vec![2, 3]), (SHOWN, vec![]), (HAS, vec![])]), 0), Some(3), "one inside the other");
        assert_eq!(innermost(&Made(vec![(SHOWN, vec![1, 2]), (HAS, vec![]), (HAS, vec![])]), 0), None, "two say so");
        assert_eq!(innermost(&Made(vec![(SHOWN, vec![1]), (SHOWN, vec![])]), 0), None);
        assert_eq!(innermost(&Made(vec![(SHOWN, vec![1, 7]), (HAS, vec![])]), 0), None, "a part that does not answer");
        assert_eq!(innermost(&Made(vec![(SHOWN, vec![1]), (0, vec![2]), (HAS, vec![])]), 0), None, "not on the screen");
        assert_eq!(innermost(&Made(vec![(0, vec![1]), (HAS, vec![])]), 0), Some(1), "the window itself was named active");
        assert_eq!(innermost(&Made(vec![(SHOWN, vec![0])]), 0), None, "a tree without an end");
    }

    #[test]
    fn a_field_is_asked_again_for_the_focus_and_for_a_password() {
        const TEXT: u32 = 61;
        let asked = |at: u64, inside: u64, role: Option<u32>| same_field(&Made(vec![(at, vec![1]), (inside, vec![])]), &0, true, |_| role);
        assert_eq!(asked(HAS, SHOWN, Some(TEXT)), Ok(()));
        assert_eq!(asked(SHOWN, SHOWN, Some(TEXT)), Err(MOVED));
        assert_eq!(asked(HAS, HAS, Some(TEXT)), Err(MOVED), "a part of it took the focus");
        assert_eq!(asked(HAS, SHOWN, Some(PASSWORD_TEXT)), Err(PASSWORD), "it became one");
        assert_eq!(asked(HAS, SHOWN, None), Err(NO_FIELD));
        assert_eq!(same_field(&Made(vec![]), &0, true, |_| Some(TEXT)), Err(NO_FIELD), "it is gone");
        let part_gone = Made(vec![(HAS, vec![1, 7]), (SHOWN, vec![])]);
        assert_eq!(same_field(&part_gone, &0, true, |_| Some(TEXT)), Err(NO_FIELD), "a part does not answer");
        assert_eq!(same_field(&part_gone, &0, false, |_| Some(TEXT)), Ok(()), "only the field itself is asked");
        assert_eq!(same_field(&Made(vec![(SHOWN, vec![])]), &0, false, |_| Some(TEXT)), Err(MOVED));
    }

    /// The focus leaves between two questions.
    struct Leaving(std::cell::Cell<u32>);
    impl Look for Leaving {
        type Node = usize;
        fn states(&self, _: &usize) -> Option<u64> {
            self.0.set(self.0.get() + 1);
            Some(if self.0.get() == 1 { HAS } else { SHOWN })
        }
        fn children(&self, _: &usize) -> Option<Vec<usize>> {
            Some(vec![])
        }
    }

    #[test]
    fn the_focus_is_the_last_question() {
        assert_eq!(same_field(&Leaving(Default::default()), &0, true, |_| Some(61)), Err(MOVED));
    }
}
