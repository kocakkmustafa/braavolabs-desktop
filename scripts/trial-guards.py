"""Trial: takes one guard out of the Windows driver or its caller; `trial-guards.py NAME`, in the root."""
import sys
L, W, R = "src-tauri/src/lib.rs", "src-tauri/src/computer_windows.rs", "src-tauri/src/computer_review.rs"
HIT = (W, "    if id_of(hit) != win.id {\n", "    if false && id_of(hit) != win.id {\n")
LIST = ("src-tauri/src/computer.rs", "    check_not_covered(windows, frame.id, sx, sy)?;\n    Ok((sx, sy))", "    let _ = windows;\n    Ok((sx, sy))")
FRONT = (L, 'if host::frontmost().map_or(true, |(id, _)| id != target) { return Err(', 'if false { return Err(')
PASS = (L, 'if op_owned == "type" && host::focused_secure().unwrap_or(signed || !cfg!(target_os = "macos")) {', "if false {")
G = {
  "password-in-a-text": [PASS],
  "password-first-look": [(L, "if deliver.focused_is_secure() {", "if false {")],
  "password-field-of-a-step": [(W, "    if f.password == Some(true) {\n        return Err(PASSWORD);", "    if false {\n        return Err(PASSWORD);"), (L, "if deliver.focused_is_secure() {", "if false {"), PASS, (L, 'if op_owned == "key" && signed && host::focused_secure()', 'if false && host::focused_secure()')],
  "window-in-front": [FRONT],
  "place-between-parts": [(L, "no_method()?; current()?; in_front()?; same_place() });", "no_method()?; current()?; in_front()?; let _ = &same_place; Ok(()) });")],
  "place-before-a-key": [(L, "deliver.key(press, act.as_ref(), || { in_front()?; exact_place()?; still() }, go)?;", "deliver.key(press, act.as_ref(), || { in_front()?; still() }, go)?;")],
  "password-before-a-key": [(L, 'if op_owned == "key" && signed && host::focused_secure()', 'if false && host::focused_secure()')],
  "covered-by-the-hit": [HIT],
  "covered-by-the-list": [LIST],
  "covered-both": [HIT, LIST],
  "stop": [(L, "let actions = state.in_session(&session_id, |s| s.actions)?;", "let actions = state.in_session(&session_id, |s| s.actions).unwrap_or(1);"), (L, "                state.in_session(&session_id, |_| ())?;\n                #[cfg(target_os", "                #[cfg(target_os")],
  "held-key": [(W, "    if down { Err(HELD.into()) } else { Ok(()) }", "    let _ = down; Ok(())")],
  "pointer-moved": [(W, "        if !is_at(x, y) {\n", "        if false && !is_at(x, y) {\n"), (W, "    if !is_at(x, y) {\n", "    if false && !is_at(x, y) {\n")],
  "changed-picture": [(L, "                            same_picture()?;\n                            same_title()?;", "                            same_title()?;")],
  "wheel-setting": [(W, "    if wheel_route() != Some(2) {", "    if false {")],
  "allowed-apps": [(L, 'if !computer_allow(worker_app).contains(&target) { return Err("app no longer allowed".into()); }', "")],
  "hidden-from-captures": [(W, "    let win = info(hwnd(id)).filter(|w| w.sharing != 0)?;", "    let win = info(hwnd(id))?;"), (W, "sharing: i32::from(shared),", "sharing: { let _ = shared; 1 },")],
  "colours": [(W, "        p.swap(0, 2);\n", "")],
  "right-button": [(W, '(kind == "right_click") != swapped', '(kind == "none") != swapped')],
  "scroll-way": [(W, "[(MOUSEEVENTF_WHEEL, -dy)", "[(MOUSEEVENTF_WHEEL, dy)")],
  "held-modifiers": [(W, "press.held.iter().map(|vk| keyboard(*vk, 0, KEYBD_EVENT_FLAGS(0))).collect();", "press.held.iter().take(0).map(|vk| keyboard(*vk, 0, KEYBD_EVENT_FLAGS(0))).collect();")],
}
def apply(name):
    for path, a, b in G[name]:
        s = open(path, newline="").read().replace("\r\n", "\n")
        assert a in s, (name, path, a)
        open(path, "w", newline="").write(s.replace(a, b))
if __name__ == "__main__":
    print("\n".join(G)) if len(sys.argv) < 2 else apply(sys.argv[1])
