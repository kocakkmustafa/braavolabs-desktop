import { ltrText } from "./bidi";
import { createLibraryFetch, hostHoldsCredentials } from "./host-api";
import { advanceBuilder, type Draft, type Transport } from "./company-builder";
import { getLocale, type Translator } from "./i18n";
import { scheduleDisclosure } from "./scheduleDisclosure";

export function mountBuilder(host: HTMLElement, t: Translator, transport: Transport,
  active: () => boolean, reload: () => void) {
  let operation: AbortController | undefined;
  let pinned: ReturnType<typeof createLibraryFetch> | undefined;
  let revision = 0;
  function reset(notice = "") {
    operation?.abort();
    operation = undefined;
    pinned = undefined;
    render(undefined, false, notice);
  }

  function render(draft?: Draft, open = true, notice = "") {
    const version = ++revision;
    host.replaceChildren();
    function add<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text: string) {
      const node = document.createElement(tag);
      node.className = cls;
      node.textContent = text;
      host.append(node);
      return node;
    }
    function button(text: string, action: () => void) {
      const btn = add("button", "set-btn", text);
      btn.type = "button";
      btn.addEventListener("click", event => {
        if (event.isTrusted && version === revision && active()) return action();
      });
      return btn;
    }
    const noticeLine = add("div", "company-name", notice);
    noticeLine.setAttribute("role", "status");
    if (!open) {
      button(t("builder.start"), () => {
        if (hostHoldsCredentials()) pinned = createLibraryFetch(transport.cfg.apiUrl).catch(() => null);
        render();
      });
      return;
    }

    const ready = draft?.status === "ready";
    let input: HTMLTextAreaElement | undefined;
    if (ready) {
      const spec = draft.companySpec;
      add("h3", "company-name", spec.name);
      add("p", "company-name", spec.description).dir = "auto";
      for (const agent of spec.agents) {
        add("div", "company-name", [agent.name, agent.role, ...agent.tools].join(" · "));
        add("p", "set-sub", agent.systemPrompt).dir = "auto";
      }
      for (const pipeline of spec.pipelines) {
        add("h4", "company-name", pipeline.name + " · " + pipeline.trigger);
        const schedule = pipeline.schedulePreview;
        if (schedule) {
          // The pattern and the times read from left to right in every language.
          const data = [ltrText(schedule.pattern), schedule.timeZone, t("builder.next"), ltrText(schedule.nextFireLocal), ltrText(schedule.nextFireAt)];
          add("div", "company-name", data.join(" · "));
          add("p", "set-sub", scheduleDisclosure(getLocale()));
        }
        for (const step of [...pipeline.steps].sort((a, b) => a.order - b.order)) {
          add("div", "company-name", [step.order, step.name, step.agentRole].join(" · "));
        }
      }
    } else {
      const prompt = draft?.message ?? t("builder.prompt");
      add("p", "company-name", prompt).dir = "auto";
      input = add("textarea", "company-input", "");
      input.style.cssText = "display:block;width:100%;border-radius:8px;margin-bottom:8px";
      input.setAttribute("aria-label", prompt);
      input.focus();
    }
    const submit = button(t(ready ? "builder.confirm" : draft ? "builder.answer" : "builder.preview"), async () => {
      if (operation || submit.disabled) return;
      const controller = operation = new AbortController();
      const current = () => operation === controller && active();
      submit.disabled = true;
      discard.disabled = ready;
      if (input) input.disabled = true;
      submit.textContent = t("company.loading");
      let result;
      try {
        const fetchImpl = pinned ? await pinned : transport.fetchImpl;
        if (fetchImpl === null) throw new Error("Missing native session");
        result = await advanceBuilder({ ...transport, fetchImpl }, controller.signal, current, input?.value ?? "", draft);
      } catch {
        if (!current()) return;
        if (!draft && input) {
          operation = undefined;
          input.disabled = submit.disabled = false;
          submit.textContent = t("builder.preview");
          noticeLine.textContent = t("builder.retry");
          input.focus();
        } else reset(t("builder.retry"));
        return;
      }
      if (!current()) return;
      operation = undefined;
      if (result.status !== "created") render(result);
      else {
        reset(t("builder.created") + (result.dropped.length ? " · " + t("builder.dropped") + " · " + result.dropped.join(", ") : ""));
        reload();
      }
    });
    if (input) {
      submit.disabled = true;
      input.addEventListener("input", () => {
        submit.disabled = (input?.value.trim().length ?? 0) < (draft ? 1 : 10);
      });
    }
    const discard = button(t(ready ? "inbox.reject" : "panel.cancel"), () => {
      if (ready && !operation) render();
      else if (!ready) reset();
    });
  }
  reset();
  return { reset };
}
