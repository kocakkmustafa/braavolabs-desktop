//! The native question for a request from outside this app. The same words as `native_confirm`, but
//! Deny comes first, so Return never allows it. The dialog plugin cannot do that safely: with the
//! buttons turned round it reports a sheet that was taken off the screen as its second button.

use objc2_app_kit::{NSAlert, NSAlertSecondButtonReturn, NSAlertStyle, NSModalResponse, NSWindow};
use objc2_foundation::{MainThreadMarker, NSString};
use std::{cell::RefCell, collections::HashMap, sync::atomic::{AtomicU64, Ordering::SeqCst}};
use tokio::sync::oneshot;

pub struct Words {
    pub title: String,
    pub text: String,
    pub allow: String,
    pub deny: String,
}

impl Words {
    /// The first button is the default.
    fn buttons(&self) -> [&str; 2] {
        [&self.deny, &self.allow]
    }
}

/// Only a press on the second button. A sheet that was ended from outside, or anything else, is no.
fn allowed(response: NSModalResponse) -> bool {
    response == NSAlertSecondButtonReturn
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

/// When the question cannot be shown, `answer` is dropped, and that is a no.
pub fn show(window: &tauri::WebviewWindow, words: Words, answer: oneshot::Sender<bool>) -> Question {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let id = NEXT.fetch_add(1, SeqCst);
    let owned = window.clone();
    let _ = window.run_on_main_thread(move || {
        let (Some(mtm), Ok(ptr)) = (MainThreadMarker::new(), owned.ns_window()) else { return };
        // SAFETY: Tauri returns this window's live NSWindow; it is only touched here, on the main thread.
        let parent: &NSWindow = unsafe { &*ptr.cast() };
        let alert = NSAlert::new(mtm);
        alert.setAlertStyle(NSAlertStyle::Warning);
        alert.setMessageText(&NSString::from_str(&words.title));
        alert.setInformativeText(&NSString::from_str(&words.text));
        for button in words.buttons() {
            alert.addButtonWithTitle(&NSString::from_str(button));
        }
        let answer = std::cell::Cell::new(Some(answer));
        let done = block2::RcBlock::new(move |response: NSModalResponse| {
            OPEN.with_borrow_mut(|open| open.remove(&id));
            if let Some(answer) = answer.take() {
                let _ = answer.send(allowed(response));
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
    use objc2_app_kit::{NSAlertFirstButtonReturn, NSAlertThirdButtonReturn};

    #[test]
    fn deny_is_the_default_and_only_the_second_button_allows() {
        let words = Words { title: String::new(), text: String::new(), allow: "Allow".into(), deny: "Deny".into() };
        assert_eq!(words.buttons(), ["Deny", "Allow"]);
        assert!(allowed(NSAlertSecondButtonReturn));
        // 0, 1 and -1000 to -1002: cancel, OK, and a sheet that was stopped, aborted or continued.
        for other in [NSAlertFirstButtonReturn, NSAlertThirdButtonReturn, 0, 1, -1000, -1001, -1002] {
            assert!(!allowed(other), "{other}");
        }
    }
}
