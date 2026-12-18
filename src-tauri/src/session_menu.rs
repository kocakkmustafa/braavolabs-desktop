//! Session-only tray. The renderer may show the menu, never select a menu action.
//! Minimize preserves the ordinary Dock/taskbar recovery path and close semantics.
use tauri::{AppHandle, State};

#[cfg(any(target_os = "macos", target_os = "windows", test))]
#[derive(Debug, PartialEq)]
enum Action {
    Restore,
    Background,
    Close,
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
fn action(ids: Option<&[String; 3]>, event: &str) -> Option<Action> {
    let ids = ids?;
    match ids.iter().position(|id| id == event)? {
        0 => Some(Action::Restore),
        1 => Some(Action::Background),
        2 => Some(Action::Close),
        _ => None,
    }
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod native {
    use super::*;
    use crate::native_presentation::message;
    use std::cell::RefCell;
    use tauri::Manager;
    use tray_icon::{
        menu::{Menu, MenuItem},
        Icon, TrayIcon, TrayIconBuilder,
    };

    // Muda and tray-icon must be created, used and dropped on the UI thread.
    struct SessionMenu {
        _icon: TrayIcon,
        ids: [String; 3],
    }

    thread_local! {
        static MENU: RefCell<Option<SessionMenu>> = const { RefCell::new(None) };
    }

    fn create(app: &AppHandle, locale: &str) -> Option<SessionMenu> {
        let image = app.default_window_icon()?;
        let icon = Icon::from_rgba(image.rgba().to_vec(), image.width(), image.height()).ok()?;
        // Menu events share a bus with the app menu. Avoid predictable
        // numeric IDs and discard events for a previously removed menu.
        use std::hash::{BuildHasher, RandomState};
        let scope = RandomState::new().hash_one("session-menu");
        let items = ["menu_restore", "menu_background", "menu_close"].map(|key| {
            MenuItem::with_id(format!("{scope:x}-{key}"), message(locale, key), true, None)
        });
        let ids = items.each_ref().map(|item| item.id().0.clone());
        let menu = Menu::with_items(&[&items[0], &items[1], &items[2]]).ok()?;
        // The crate otherwise queues every pointer move indefinitely. Tauri
        // routes actual menu selections separately via muda::MenuEvent.
        tray_icon::TrayIconEvent::set_event_handler(Some(|_: tray_icon::TrayIconEvent| {}));
        let tray = TrayIconBuilder::new()
            .with_tooltip("Braavolabs")
            .with_icon(icon)
            .with_menu(Box::new(menu))
            .with_menu_on_left_click(true)
            .build()
            .ok()?;
        Some(SessionMenu { _icon: tray, ids })
    }

    pub(super) fn configure(
        app: &AppHandle,
        enabled: Option<bool>,
        locale: &str,
    ) -> Result<bool, String> {
        MENU.with(|cell| {
            let mut menu = cell.borrow_mut();
            match enabled {
                Some(true) if menu.is_none() => {
                    *menu = Some(create(app, locale).ok_or("menu unavailable")?)
                }
                Some(false) => *menu = None,
                _ => {}
            }
            Ok(menu.is_some())
        })
    }

    pub fn dispatch(app: &AppHandle, event: &str) {
        let selected =
            MENU.with(|slot| action(slot.borrow().as_ref().map(|menu| &menu.ids), event));
        let Some(selected) = selected else { return };
        let Some(window) = app.get_webview_window(crate::MAIN_WINDOW_LABEL) else {
            return;
        };
        match selected {
            Action::Restore => {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            Action::Background => {
                let _ = window.minimize();
            }
            Action::Close => {
                let _ = window.close();
            }
        }
    }
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
pub use native::dispatch;

#[tauri::command]
pub(crate) async fn session_menu(
    app: AppHandle,
    window: tauri::WebviewWindow,
    gov: State<'_, crate::Governance>,
    enabled: Option<bool>,
) -> Result<bool, String> {
    if window.label() != crate::MAIN_WINDOW_LABEL {
        return Err("main window required".into());
    }
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        let locale = gov
            .0
            .lock()
            .map_err(|_| "gate unavailable")?
            .ui_locale
            .clone();
        let (tx, rx) = tokio::sync::oneshot::channel();
        let handle = app.clone();
        app.run_on_main_thread(move || {
            let _ = tx.send(native::configure(&handle, enabled, &locale));
        })
        .map_err(|_| "menu unavailable")?;
        rx.await.map_err(|_| "menu unavailable")?
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (app, gov, enabled);
        Err("menu unavailable".into())
    }
}

#[test]
fn session_menu_only_routes_current_native_items() {
    let ids = ["open", "minimize", "close"].map(String::from);
    assert_eq!(action(None, "minimize"), None);
    assert_eq!(action(Some(&ids), "stale"), None);
    assert_eq!(action(Some(&ids), "open"), Some(Action::Restore));
    assert_eq!(action(Some(&ids), "minimize"), Some(Action::Background));
    assert_eq!(action(Some(&ids), "close"), Some(Action::Close));
}
