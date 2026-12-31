//! BIL-08: what was done on the screen in a computer-control session, step by step, for the person at this
//! computer. OFF: nothing is recorded before the page asks for the trail, and it asks only behind its flag.
//!
//! The record is made here, by whoever hands an action to native, so it holds the actions and not what a page
//! says about them. In memory only: no file, no log, no server. A typed text never gets in, only its length.
//! The trail takes no picture itself. When the person asks for it, the pictures the session takes anyway stay
//! with their steps. All of it is gone [`KEEP`] after the last step, with the next session, when the person
//! deletes it, when the account goes, and with the app.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, State, WebviewWindow};

use crate::computer_dispatch::{wall_ms, Deadline};
use crate::{ComputerOut, ComputerState, MAIN_WINDOW_LABEL};

/// The person is told "at the latest one hour": the time until somebody looks is in it, see [`LOOK`].
pub const KEEP: Duration = Duration::from_secs(59 * 60);
/// More than a session of 15 minutes and 50 actions can have, handing over by hand among them.
const MAX_STEPS: usize = 2000;
/// Of all pictures together, as text. The oldest ones go first.
const MAX_BYTES: usize = 64 * 1024 * 1024;
/// How often it is looked whether the time is over.
const LOOK: Duration = Duration::from_secs(30);
/// Something changed. It carries nothing: the page asks for the rest.
pub const EVENT: &str = "computer-trail";

/// Who asked for a step.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum By {
    /// The person, in the pane.
    Pane,
    /// A task, approved on the phone.
    Run,
    Program { name: String },
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum End {
    Running,
    /// Done, and where something was to change, that was read back.
    Done,
    /// The input went out, and nobody looked what the app made of it.
    Sent,
    NotDone,
    Unknown,
}

impl End {
    /// `outcome`: what `computer_dispatch::outcome` says of the attempt.
    pub fn of(outcome: &str, read_back: bool) -> End {
        match outcome {
            "applied" if read_back => End::Done,
            "applied" => End::Sent,
            "failed" | "denied" => End::NotDone,
            _ => End::Unknown,
        }
    }
}

/// An action as it is handed to native.
pub struct Act<'a> {
    pub op: &'a str,
    pub app: &'a str,
    pub by: By,
    pub background: bool,
    pub at: (Option<i64>, Option<i64>),
    /// Read only for what may be told of it: the length of a text, a combination that is no text.
    pub value: Option<&'a str>,
    /// The capture it was chosen on.
    pub revision: Option<&'a str>,
}

struct Step {
    id: u64,
    wall_ms: u64,
    op: String,
    app: Option<String>,
    by: Option<By>,
    background: bool,
    at: Option<(i64, i64)>,
    chars: Option<usize>,
    keys: Option<String>,
    end: End,
    /// Of a capture: the number a click names it by, and the window's size in points.
    revision: Option<u64>,
    size: Option<(f64, f64)>,
    /// The step whose capture this one was chosen on.
    chosen_on: Option<u64>,
    png: Option<Arc<str>>,
    /// It was kept once.
    had: bool,
}

impl Step {
    fn lost(&self) -> bool {
        self.had && self.png.is_none()
    }
}

/// One step for the page. Never a picture.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub id: u64,
    /// Milliseconds since 1970.
    pub at: u64,
    pub op: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub by: Option<By>,
    pub background: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub point: Option<(i64, i64)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chars: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keys: Option<String>,
    pub end: End,
    /// The step that has the picture: this one, or the one it was chosen on.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub picture: Option<u64>,
    /// The size in points of what that picture shows.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<(f64, f64)>,
    /// That picture was here and is not kept any more.
    pub gone: bool,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct View {
    pub pictures: bool,
    pub steps: Vec<Row>,
}

type Tell = Arc<dyn Fn() + Send + Sync>;

#[derive(Default)]
struct Inner {
    /// Set once the page asks for the trail. Before that nothing is recorded.
    tell: Option<Tell>,
    pictures: bool,
    ends: Option<Deadline>,
    /// Somebody looks at the time.
    watched: bool,
    /// Another time than [`LOOK`], for a test.
    every: Option<Duration>,
    /// Never set back: a step that was deleted is not found again by its number.
    last: u64,
    steps: VecDeque<Step>,
}

impl Inner {
    fn clear(&mut self) {
        self.steps.clear();
        self.pictures = false;
        self.ends = None;
    }
    fn touch(&mut self) {
        self.ends = Some(Deadline::after(Instant::now(), wall_ms(), KEEP.as_millis() as u64));
    }
    /// The time is over. Whether something went.
    fn expire(&mut self, now: Instant, wall: u64) -> bool {
        let over = self.ends.is_some_and(|e| e.left_ms(now, wall) == 0);
        if over { self.clear(); }
        over
    }
    fn push(&mut self, step: impl FnOnce(u64) -> Step) -> u64 {
        self.last += 1;
        self.steps.push_back(step(self.last));
        while self.steps.len() > MAX_STEPS { self.steps.pop_front(); }
        self.touch();
        self.last
    }
    fn fit(&mut self) {
        let mut all: usize = self.steps.iter().filter_map(|s| s.png.as_ref()).map(|p| p.len()).sum();
        for step in self.steps.iter_mut() {
            if all <= MAX_BYTES { return; }
            all -= step.png.take().map_or(0, |p| p.len());
        }
    }
    fn view(&self) -> View {
        let has = |id: u64| self.steps.iter().find(|s| s.id == id && s.png.is_some());
        let steps = self.steps.iter().map(|s| {
            let shown = has(s.id).or_else(|| s.chosen_on.and_then(has));
            let lost = s.lost() || s.chosen_on.is_some_and(|on| self.steps.iter().any(|c| c.id == on && c.lost()));
            Row {
                id: s.id, at: s.wall_ms, op: s.op.clone(), app: s.app.clone(), by: s.by.clone(), background: s.background, point: s.at,
                chars: s.chars, keys: s.keys.clone(), end: s.end, picture: shown.map(|p| p.id), size: shown.and_then(|p| p.size), gone: lost,
            }
        }).collect();
        View { pictures: self.pictures, steps }
    }
}

/// A combination that says nothing of a text. A character or the space key by itself, or with `shift` or `alt`, is text.
fn telling(value: &str) -> Option<String> {
    let keys = crate::computer_keys::spelling(value)?;
    let held = |name: &str| keys.split('+').any(|part| part == name);
    let named = keys.rsplit('+').next().is_some_and(|key| key.chars().count() > 1 && key != "space");
    (named || ((held("cmd") || held("ctrl")) && !held("alt"))).then_some(keys)
}

#[derive(Clone, Default)]
pub struct Trail(Arc<Mutex<Inner>>);

impl Trail {
    fn inner(&self) -> MutexGuard<'_, Inner> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
    /// Change it, then say so. Nothing happens while nobody asked for a trail.
    fn change<T>(&self, work: impl FnOnce(&mut Inner) -> T) -> Option<T> {
        let mut inner = self.inner();
        let tell = inner.tell.clone()?;
        // Nobody may have looked at the time yet, for example right after the computer slept. A new step gives the
        // old ones no further hour.
        inner.expire(Instant::now(), wall_ms());
        let out = work(&mut inner);
        let watch = !inner.steps.is_empty() && !std::mem::replace(&mut inner.watched, true);
        let every = inner.every.unwrap_or(LOOK);
        drop(inner);
        if watch { self.watch(every); }
        tell(); // never under the lock
        Some(out)
    }
    fn watch(&self, every: Duration) {
        let trail = self.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(every);
            if !trail.look(Instant::now(), wall_ms()) { return; }
        });
    }
    /// Drop what is too old. `false`: nothing is left to look after.
    fn look(&self, now: Instant, wall: u64) -> bool {
        let mut inner = self.inner();
        let tell = inner.expire(now, wall).then(|| inner.tell.clone()).flatten();
        inner.watched = !inner.steps.is_empty();
        let goes_on = inner.watched;
        drop(inner);
        if let Some(tell) = tell { tell(); }
        goes_on
    }

    /// The page wants the trail: from now on there is one.
    fn open(&self, tell: Tell) -> View {
        let mut inner = self.inner();
        inner.tell = Some(tell);
        inner.expire(Instant::now(), wall_ms());
        inner.view()
    }
    /// Keep the pictures of this session, or drop those that are here.
    fn keep_pictures(&self, on: bool) {
        self.change(|t| {
            t.pictures = on;
            if !on { t.steps.iter_mut().for_each(|s| s.png = None); }
        });
    }
    fn picture(&self, id: u64) -> Option<String> {
        self.look(Instant::now(), wall_ms()); // says so when the time is over: the page still lists the steps
        let inner = self.inner();
        inner.steps.iter().find(|s| s.id == id)?.png.as_deref().map(String::from)
    }

    /// Everything goes, and pictures are asked for anew: a new session, another account, the person's "Delete".
    pub fn clear(&self) {
        self.change(Inner::clear);
    }

    /// Something about the session itself, such as that the person took over.
    pub fn mark(&self, what: &str) {
        self.change(|t| {
            // A limit is nothing anybody did: its line gives the steps and pictures no further time.
            let ends = t.ends.filter(|_| what == "ended");
            t.push(|id| Step {
                id, wall_ms: wall_ms(), op: what.into(), app: None, by: None, background: false, at: None, chars: None, keys: None, end: End::Done,
                revision: None, size: None, chosen_on: None, png: None, had: false,
            });
            t.ends = ends.or(t.ends);
        });
    }

    /// An action goes to native now.
    pub fn begin(&self, act: Act<'_>) -> Ticket {
        let id = self.change(|t| {
            let named = act.revision.and_then(|r| r.parse::<u64>().ok());
            let chosen_on = named.and_then(|r| t.steps.iter().rev().find(|s| s.revision == Some(r)).map(|s| s.id));
            t.push(|id| Step {
                id, wall_ms: wall_ms(), op: act.op.into(), app: Some(act.app.into()), by: Some(act.by), background: act.background,
                at: act.at.0.zip(act.at.1),
                chars: act.value.filter(|_| act.op == "type").map(|v| v.chars().count()),
                keys: act.value.filter(|_| act.op == "key").and_then(telling),
                end: End::Running, revision: None, size: None, chosen_on, png: None, had: false,
            })
        });
        Ticket { trail: self.clone(), id }
    }
}

/// A step that is under way. Whoever drops it without an end does not know how it ended.
pub struct Ticket {
    trail: Trail,
    /// `None`: there is no trail.
    id: Option<u64>,
}

impl Ticket {
    fn settle(&mut self, work: impl FnOnce(&mut Step, bool)) {
        let Some(id) = self.id.take() else { return };
        self.trail.change(|t| {
            let pictures = t.pictures;
            // It was deleted meanwhile: then nothing of it comes back.
            let Some(step) = t.steps.iter_mut().find(|s| s.id == id) else { return };
            work(step, pictures);
            t.fit();
            t.touch();
        });
    }
    pub fn end(mut self, end: End) {
        self.settle(|step, _| step.end = end);
    }
    /// A capture ended: with the picture, where the person wants to keep it.
    pub fn captured<E>(mut self, out: &Result<ComputerOut, E>) {
        self.settle(|step, pictures| {
            let Ok(out) = out else { step.end = End::NotDone; return };
            step.end = End::Done;
            step.revision = out.revision;
            step.size = out.points_width.zip(out.points_height);
            step.png = out.png.as_deref().filter(|_| pictures).map(Arc::from);
            step.had = step.png.is_some();
        });
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        self.settle(|step, _| step.end = End::Unknown);
    }
}

fn main_only(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == MAIN_WINDOW_LABEL { Ok(()) } else { Err("Main window required".into()) }
}

/// The steps so far. Asking for them is what turns the trail on. `pictures`: keep them from now on, or drop them.
#[tauri::command]
pub fn computer_trail(app: AppHandle, window: WebviewWindow, state: State<'_, ComputerState>, pictures: Option<bool>) -> Result<View, String> {
    main_only(&window)?;
    let (trail, tell) = (state.trail(), move || { let _ = app.emit_to(MAIN_WINDOW_LABEL, EVENT, ()); });
    let view = trail.open(Arc::new(tell));
    let Some(on) = pictures.filter(|on| *on != view.pictures) else { return Ok(view) };
    trail.keep_pictures(on);
    Ok(trail.inner().view())
}

/// One picture, because the person opened its step.
#[tauri::command]
pub fn computer_trail_picture(window: WebviewWindow, state: State<'_, ComputerState>, id: u64) -> Result<Option<String>, String> {
    main_only(&window)?;
    Ok(state.trail().picture(id))
}

/// The steps and their pictures. The security log keeps its lines.
#[tauri::command]
pub fn computer_trail_delete(window: WebviewWindow, state: State<'_, ComputerState>) -> Result<(), String> {
    main_only(&window)?;
    state.trail().clear();
    Ok(())
}

#[cfg(test)]
mod tests;
