//! A native question with a sheet of its own, which goes away with its question and with no other.
//! For a request from outside this app and for one that can be taken back Deny comes first, so Return
//! never allows it. The dialog plugin cannot do that safely: with the buttons turned round it reports a
//! sheet that was taken off the screen as its second button.

use objc2_app_kit::{NSAlert, NSAlertFirstButtonReturn, NSAlertSecondButtonReturn, NSAlertStyle, NSModalResponse, NSWindow};
use objc2_foundation::{MainThreadMarker, NSString};
use std::{cell::RefCell, collections::HashMap, sync::atomic::{AtomicU64, Ordering::SeqCst}};
use tauri::Manager;
use tokio::sync::oneshot;

pub struct Words {
    pub title: String,
    pub text: String,
    pub allow: String,
    pub deny: String,
    /// Allow is the first button, as in the dialogs of the plugin. Not for a question that waits behind
    /// another sheet, see `behind`.
    pub allow_first: bool,
    /// What is said when an Allow crossed with the end of the question.
    pub late: String,
}

impl Words {
    /// A question that `waits` behind another sheet comes up when that one goes, and the Return meant for
    /// the first can reach it. So its default is Deny.
    fn behind(self, waits: bool) -> Self {
        Self { allow_first: self.allow_first && !waits, ..self }
    }

    /// The first button is the default.
    fn buttons(&self) -> [&str; 2] {
        if self.allow_first { [&self.allow, &self.deny] } else { [&self.deny, &self.allow] }
    }
}

/// The button that was pressed. A sheet that was ended from outside, by a Stop or by the time of
/// another question, is no answer: nobody chose it.
fn pressed(response: NSModalResponse, allow_first: bool) -> Option<bool> {
    match response {
        r if r == NSAlertFirstButtonReturn => Some(allow_first),
        r if r == NSAlertSecondButtonReturn => Some(!allow_first),
        _ => None,
    }
}

type End = Box<dyn Fn()>;
thread_local! {
    /// How to end each open question. Only the main thread has any.
    static OPEN: RefCell<HashMap<u64, End>> = RefCell::default();
}

/// The question on the screen, or waiting behind another one. It goes away with this value, and no
/// other sheet of the window does.
pub struct Question(tauri::WebviewWindow, u64);
impl Drop for Question {
    fn drop(&mut self) {
        let id = self.1;
        let _ = self.0.run_on_main_thread(move || {
            let end = OPEN.with_borrow_mut(|open| open.remove(&id)); // the end comes back to OPEN
            if let Some(end) = end {
                end();
            }
        });
    }
}

/// Take every question off the screen, also those that wait behind another one, and no other sheet of the
/// window: a file dialog stays. None of them is answered by it.
pub fn end_all(window: &tauri::WebviewWindow) {
    let _ = window.run_on_main_thread(|| {
        // Out of OPEN first: the end of a sheet comes back to it.
        let mut all: Vec<(u64, End)> = OPEN.with_borrow_mut(|open| open.drain().collect());
        // The newest waits at the back. From there, so that none comes up in between.
        all.sort_by_key(|(id, _)| std::cmp::Reverse(*id));
        for (_, end) in all {
            end();
        }
    });
}

/// When the question cannot be shown, or its sheet was ended without a press, `answer` is dropped.
pub fn show(window: &tauri::WebviewWindow, words: Words, answer: oneshot::Sender<bool>) -> Question {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let id = NEXT.fetch_add(1, SeqCst);
    let owned = window.clone();
    let _ = window.run_on_main_thread(move || {
        let (Some(mtm), Ok(ptr)) = (MainThreadMarker::new(), owned.ns_window()) else { return };
        // SAFETY: Tauri returns this window's live NSWindow; it is only touched here, on the main thread.
        let parent: &NSWindow = unsafe { &*ptr.cast() };
        let words = words.behind(!parent.sheets().is_empty());
        let alert = NSAlert::new(mtm);
        alert.setAlertStyle(NSAlertStyle::Warning);
        alert.setMessageText(&NSString::from_str(&words.title));
        alert.setInformativeText(&NSString::from_str(&words.text));
        for button in words.buttons() {
            alert.addButtonWithTitle(&NSString::from_str(button));
        }
        let answer = std::cell::Cell::new(Some(answer));
        let (allow_first, asked, late) = (words.allow_first, owned.clone(), words.late);
        let done = block2::RcBlock::new(move |response: NSModalResponse| {
            OPEN.with_borrow_mut(|open| open.remove(&id));
            if let (Some(answer), Some(yes)) = (answer.take(), pressed(response, allow_first)) {
                if crate::allowed_too_late(answer.send(yes)) {
                    crate::tell_allowed_late(asked.app_handle(), Some(&asked), &late);
                }
            }
        });
        alert.beginSheetModalForWindow_completionHandler(parent, Some(&done));
        let window = owned.clone();
        let end = move || {
            if let Ok(ptr) = window.ns_window() {
                // SAFETY: as above.
                let parent: &NSWindow = unsafe { &*ptr.cast() };
                parent.endSheet(&alert.window());
            }
        };
        OPEN.with_borrow_mut(|open| open.insert(id, Box::new(end)));
    });
    Question(window.clone(), id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2_app_kit::NSAlertThirdButtonReturn;

    #[test]
    fn deny_is_the_default_and_only_the_second_button_allows() {
        let words = |allow_first| Words { title: String::new(), text: String::new(), allow: "Allow".into(), deny: "Deny".into(), allow_first, late: String::new() };
        assert_eq!(words(false).buttons(), ["Deny", "Allow"]);
        assert_eq!(pressed(NSAlertSecondButtonReturn, false), Some(true));
        assert_eq!(pressed(NSAlertFirstButtonReturn, false), Some(false));
        // A website: the order of the plugin's dialogs.
        assert_eq!(words(true).buttons(), ["Allow", "Deny"]);
        assert_eq!(pressed(NSAlertFirstButtonReturn, true), Some(true));
        assert_eq!(pressed(NSAlertSecondButtonReturn, true), Some(false));
    }

    #[test]
    fn a_question_that_waits_behind_another_sheet_has_deny_as_its_default() {
        let words = |allow_first| Words { title: String::new(), text: String::new(), allow: "Allow".into(), deny: "Deny".into(), allow_first, late: String::new() };
        assert_eq!(words(true).behind(false).buttons(), ["Allow", "Deny"]);
        let waits = words(true).behind(true);
        assert_eq!(waits.buttons(), ["Deny", "Allow"]);
        assert_eq!(pressed(NSAlertFirstButtonReturn, waits.allow_first), Some(false), "the button and its meaning go together");
        for waits in [true, false] { assert_eq!(words(false).behind(waits).buttons(), ["Deny", "Allow"]); }
    }

    #[test]
    fn a_sheet_that_was_ended_from_outside_is_no_answer() {
        // 0, 1 and -1000 to -1002: cancel, OK, and a sheet that was stopped, aborted or continued.
        for other in [NSAlertThirdButtonReturn, 0, 1, -1000, -1001, -1002] {
            assert_eq!((pressed(other, false), pressed(other, true)), (None, None), "{other}");
        }
    }
}
