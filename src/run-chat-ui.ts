import { apiFetch, captureSession, isCurrentSession } from "./client";
import type { Config } from "./config";
import { getLocale, makeT } from "./i18n";
import { ChatEditor, chatLabels, runChat } from "./run-chat";

export function chatPanel(host: HTMLElement, cfg: Config, save?: (c: Config) => void | Promise<void>) {
  const labels = chatLabels(getLocale());
  const owner = captureSession(cfg);
  let active: AbortController | undefined;
  function close() {
    active?.abort();
    host.nextElementSibling?.removeAttribute("hidden");
    active = undefined;
    host.replaceChildren();
  }
  function button(text: string, click: () => void, disabled = false) {
    const node = document.createElement("button");
    node.textContent = text;
    node.disabled = disabled;
    node.addEventListener("click", click);
    return node;
  }
  function open(id: string) {
    if (active || !cfg.token || !isCurrentSession(cfg, owner)) return;
    host.nextElementSibling?.setAttribute("hidden", "");
    const controller = active = new AbortController();
    const editor = new ChatEditor(desktopRunChat(id, cfg, controller, owner, save), labels);
    async function act(action: Parameters<ChatEditor["act"]>[0], shown?: ChatEditor["conflict"]) {
      const pending = editor.act(action, shown);
      render();
      await pending;
      render();
    }
    function render() {
      if (controller.signal.aborted) return;
      if (!isCurrentSession(cfg, owner)) return close();
      host.replaceChildren(button(labels.close, close));
      function line(text: string) {
        const p = document.createElement("p");
        p.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere";
        p.textContent = text;
        host.append(p);
      }
      line(id + " · " + labels.note);
      if (editor.status) line(editor.status);
      if (editor.busy) line("…");
      if (editor.original) {
        if (editor.conflict !== undefined) line(labels.conflict);
        if (editor.conflict) line("v" + editor.conflict.revision + " · " + editor.conflict.content);
        const input = document.createElement("textarea");
        input.value = editor.draft;
        input.setAttribute("aria-label", labels.draft);
        input.spellcheck = false;
        input.disabled = editor.busy;
        input.style.cssText = "width:100%;min-height:6em";
        input.addEventListener("input", () => { editor.draft = input.value; });
        host.append(input, button(labels.cancel, () => { editor.select(); render(); }, editor.busy));
        const action = editor.conflict === null ? "reload" : editor.conflict ? "replace" : "save";
        const shown = editor.conflict;
        host.append(button(labels[action], () => act(action, shown), editor.busy));
      } else if (!editor.busy) {
        if (!editor.rows.length) line(labels.empty);
        for (const row of editor.rows) host.append(button("v" + row.revision + " · " + row.content, () => { editor.select(row); render(); }));
        if (editor.next || editor.status === labels.failed) host.append(button(labels.next, () => act("page")));
      }
    }
    void act("page");
  }
  return { close, trigger: (id: string) => button(makeT(getLocale())("chat.myMessages"), () => { open(id); host.scrollIntoView?.(); }) };
}

export function desktopRunChat(id: string, cfg: Config, controller: AbortController,
  owner = captureSession(cfg), save?: (c: Config) => void | Promise<void>) {
  return runChat(id, (path, body) => {
      if (!isCurrentSession(cfg, owner)) throw new Error("session");
      return apiFetch(path, { cfg, save, body, method: body ? "PATCH" : "GET",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) });
    });
}
