import type { Translator } from "./i18n";

type Outcome = "shown" | "missing" | "clicked" | "unconfirmed" | "taken" | "returned" | "unchanged";

/** Local review of fixed outcome codes only. No driver, audit or persistence port.
 * Recording requires a new opt-in after each session change. */
export function createComputerReview(t: Translator) {
  const root = document.createElement("section");
  root.className = "cc-review";
  const note = document.createElement("p");
  note.className = "cp-hint";
  note.textContent = t("review.note");
  const result = document.createElement("div");
  result.setAttribute("role", "status");
  result.className = "cp-sub";
  const actions = document.createElement("div");
  actions.className = "cp-inline";
  const button = (key: string, click: () => void) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "set-btn";
    b.textContent = t(key);
    b.addEventListener("click", () => {
      if (active && !b.disabled && !b.hidden) click();
    });
    actions.append(b);
    return b;
  };
  const rows: Array<Outcome | "hidden"> = [];
  let active = false;
  let enabled = false;
  let generation = 0;
  let index = 0;
  const optIn = button("review.start", () => { enabled = true; render(); });
  const prev = button("review.prev", () => { index--; render(); });
  const next = button("review.next", () => { index++; render(); });
  const redact = button("review.redact", () => { rows[index] = "hidden"; render(); });
  const erase = button("review.erase", reset);
  root.append(note, result, actions);

  function render() {
    root.hidden = !active;
    optIn.hidden = enabled;
    erase.hidden = !enabled;
    prev.hidden = next.hidden = redact.hidden = !enabled || !rows.length;
    prev.disabled = index <= 0;
    next.disabled = index >= rows.length - 1;
    redact.disabled = !rows.length || rows[index] === "hidden";
    result.textContent = !active || !enabled ? "" : rows.length
      ? t("review.step", { n: index + 1, count: rows.length, result: t("review." + rows[index]) })
      : t("review.empty");
  }
  function reset() {
    generation++;
    enabled = false;
    rows.length = 0;
    index = 0;
    render();
  }
  render();
  return {
    element: root,
    suspend() {
      active = false;
      generation++;
      render();
    },
    setActive(value: boolean) {
      active = value;
      if (!active) reset();
      else render();
    },
    reset,
    begin() {
      if (!active || !enabled) return;
      const ticket = generation;
      let recorded = false;
      return (outcome: Outcome) => {
        if (recorded || !active || !enabled || ticket !== generation) return;
        recorded = true;
        rows.push(outcome);
        if (rows.length > 20) rows.shift();
        index = rows.length - 1;
        render();
      };
    },
  };
}
