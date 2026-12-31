import { apiFetch, captureSession, isCurrentSession } from "./client";
import type { Config } from "./config";
import { createLookReport, looksOn, type LookInvoke } from "./computer-look";
import { getLocale, makeT } from "./i18n";
import { openMemoryAsk, type MemoryAsk } from "./memory-ask";
import { ChatEditor, chatLabels, runChat } from "./run-chat";

/** Counts what is opened inside a dialog, so that Escape can end the newest first. */
export const nextOpening = (() => { let count = 0; return () => ++count; })();

export function chatPanel(host: HTMLElement, cfg: Config, save?: (c: Config) => void | Promise<void>) {
  const labels = chatLabels(getLocale());
  const owner = captureSession(cfg);
  let active: AbortController | undefined;
  let pictures: ReturnType<typeof createLookReport> | undefined;
  let memory: MemoryAsk | null = null;
  let closer: HTMLButtonElement | undefined;
  let openedAt = 0;
  function close() {
    active?.abort();
    pictures?.dispose();
    pictures = undefined;
    memory?.dispose();
    memory = null;
    host.nextElementSibling?.removeAttribute("hidden");
    active = undefined;
    host.replaceChildren();
  }
  function button(text: string, click: () => void, disabled = false) {
    const node = document.createElement("button");
    node.textContent = text;
    node.style.unicodeBidi = "plaintext"; // a message keeps the direction of its own words
    node.disabled = disabled;
    node.addEventListener("click", click);
    return node;
  }
  function open(id: string) {
    if (active || !cfg.token || !isCurrentSession(cfg, owner)) return;
    host.nextElementSibling?.setAttribute("hidden", "");
    openedAt = nextOpening();
    const controller = active = new AbortController();
    const editor = new ChatEditor(desktopRunChat(id, cfg, controller, owner, save), labels);
    // BIL-02: what an agent saw in this run. The pictures are on this computer only.
    const invoke = looksOn() ? (globalThis as { __TAURI__?: { core?: { invoke?: LookInvoke } } }).__TAURI__?.core?.invoke : undefined;
    if (invoke) {
      pictures = createLookReport({ t: makeT(getLocale()), invoke, runId: id });
      void pictures.refresh();
    }
    // SOH-06: whether this run may remember something. Null without its flag.
    memory = openMemoryAsk({ t: makeT(getLocale()), cfg, save, runId: id, leave: () => closer?.focus() });
    async function act(action: Parameters<ChatEditor["act"]>[0], shown?: ChatEditor["conflict"]) {
      const pending = editor.act(action, shown);
      render();
      await pending;
      render();
    }
    function render() {
      if (controller.signal.aborted) return;
      if (!isCurrentSession(cfg, owner)) return close();
      // Drawing takes the question out and puts it back: the keyboard stays where it was in it.
      const held = memory?.element.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
      closer = button(labels.close, close);
      host.replaceChildren(closer);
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
        input.dir = "auto";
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
      if (pictures) host.append(pictures.element);
      if (memory) host.append(memory.element); // last: it moves no button of a message
      held?.focus();
    }
    void act("page");
  }
  return { close, openedAt: () => active ? openedAt : 0, trigger: (id: string) => button(makeT(getLocale())("chat.myMessages"), () => { open(id); host.scrollIntoView?.(); }) };
}

export function desktopRunChat(id: string, cfg: Config, controller: AbortController,
  owner = captureSession(cfg), save?: (c: Config) => void | Promise<void>) {
  return runChat(id, (path, body) => {
      if (!isCurrentSession(cfg, owner)) throw new Error("session");
      return apiFetch(path, { cfg, save, body, method: body ? "PATCH" : "GET",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) });
    });
}
