import type { Translator } from "./i18n";
import type { Config } from "./config";
import { openLibrary, type LibraryInput } from "./team-library";

type Library = Awaited<ReturnType<typeof openLibrary>>;

// One foreground interaction at a time. Removing a view invalidates its
// callbacks, including detached controls and late host responses.
export function mountTeamLibrary(
  t: Translator,
  cfg: Config,
  current: () => boolean,
  open = openLibrary,
) {
  const root = document.createElement("section");
  root.className = "team-library";
  const body = document.createElement("div");
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "set-btn";
  cancel.textContent = t("panel.cancel");
  root.append(status, body, cancel);
  let controller: AbortController | undefined;
  let writing = false;
  let busy = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function clear() {
    for (const f of body.querySelectorAll("input")) f.value = "";
    body.replaceChildren();
  }
  function button(key: string, action: () => void) {
    const b = document.createElement("button");
    b.className = "set-btn";
    b.type = "button";
    b.textContent = t(key);
    b.addEventListener("click", (e) => {
      if (!e.isTrusted || busy || !body.contains(b)) return;
      if (!current()) {
        reset();
        return;
      }
      action();
    });
    body.append(b);
  }
  function reset(message = "") {
    const pending = controller;
    controller = undefined;
    pending?.abort();
    clearTimeout(timer);
    writing = busy = false;
    clear();
    cancel.hidden = true;
    status.textContent = message;
    button("library.title", start);
  }
  function abort() {
    reset(writing ? t("library.unknown") : "");
  }
  cancel.addEventListener("click", (e) => {
    if (e.isTrusted) abort();
  });
  function input(key: string, max: number) {
    const field = document.createElement("input");
    field.className = "key-input";
    field.autocomplete = "off";
    field.maxLength = max;
    field.placeholder = t(key);
    field.setAttribute("aria-label", t(key));
    body.append(field);
    return field;
  }
  function note(s: string) {
    const p = document.createElement("p");
    p.textContent = s;
    p.dir = "auto";
    body.append(p);
  }
  function select(key: string, options: [string, string][]) {
    const field = document.createElement("select");
    field.setAttribute("aria-label", t(key));
    for (const [value, name] of options) {
      const opt = document.createElement("option");
      opt.textContent = name;
      opt.value = value;
      field.append(opt);
    }
    body.append(field);
    return field;
  }
  async function run<T>(task: () => Promise<T>, render: (data: T) => void) {
    const owner = controller;
    if (!owner || busy || owner.signal.aborted) return;
    busy = true;
    clear();
    status.textContent = t("panel.running");
    try {
      const result = await task();
      if (owner !== controller) return;
      if (!current()) return abort();
      busy = false;
      status.textContent = "";
      render(result);
    } catch {
      if (owner === controller)
        reset(t(writing ? "library.unknown" : "library.failed"));
    }
  }
  function prepare(lib: Library, spec: LibraryInput) {
    void run(
      () => lib.prepare(spec),
      (action) => {
        note(lib.tenant + " · " + t("library." + spec.op));
        if (spec.op === "publish") note(t("library.replace"));
        if (spec.op === "install") note(t("library.setup"));
        const data = document.createElement("pre");
        data.dir = "ltr";
        data.tabIndex = 0;
        data.textContent = action.preview;
        body.append(data);
        button(
          spec.op === "review" ? "inbox.approve" : "publish.confirm",
          () => {
            writing = true;
            void run(action.confirm, (result) => reset(t("library." + result)));
          },
        );
      },
    );
  }
  function publish(lib: Library) {
    void run(lib.companies, (companies) => {
      if (!companies.length) return reset(t("library.failed"));
      note(lib.tenant + " · " + t("library.replace"));
      const source = select(
        "panel.company",
        companies.map((c) => [c.id, c.name + " · " + c.id]),
      );
      const slug = input("library.slug", 62);
      const name = input("mcp.name", 120);
      const vendor = input("library.vendor", 120);
      const description = input("library.description", 4000);
      const version = input("about.version", 48);
      const visibility = select("library.publish", [
        ["PRIVATE", t("library.team")],
        ["PUBLIC", t("library.public")],
      ]);
      button("library.publish", () =>
        prepare(lib, {
          op: "publish",
          sourceCompanyId: source.value,
          slug: slug.value,
          name: name.value,
          vendor: vendor.value,
          description: description.value,
          version: version.value,
          visibility: visibility.value === "PUBLIC" ? "PUBLIC" : "PRIVATE",
        }),
      );
    });
  }
  function home(lib: Library) {
    note(lib.tenant);
    if (!lib.manage) note(t("library.role"));
    if (lib.manage) {
      button(
        "library.history",
        () =>
          void run(lib.history, (rows) => {
            note(
              lib.tenant + " · " + t("library.history") + " · " + rows.length,
            );
            for (const row of rows)
              note(
                [
                  row.template.name,
                  row.template.vendor,
                  row.template.slug,
                  row.createdAt,
                  row.installedCompanyId,
                ]
                  .filter(Boolean)
                  .join(" · "),
              );
          }),
      );
      button("library.publish", () => publish(lib));
    }
    if (!lib.manage && !lib.verified) return;
    const slug = input("library.slug", 62);
    if (lib.manage) {
      button("library.install", () =>
        prepare(lib, { op: "install", slug: slug.value }),
      );
      const rating = select(
        "library.rate",
        ["1", "2", "3", "4", "5"].map((v) => [v, v + " / 5"]),
      );
      const review = input("library.comment", 2000);
      button("library.rate", () =>
        prepare(lib, {
          op: "rate",
          slug: slug.value,
          rating: Number(rating.value),
          review: review.value || undefined,
        }),
      );
    }
    if (lib.verified)
      button("library.review", () =>
        prepare(lib, { op: "review", slug: slug.value }),
      );
  }
  function start() {
    const owner = (controller = new AbortController());
    cancel.hidden = false;
    timer = setTimeout(() => {
      if (owner === controller) abort();
    }, 180000);
    void run(() => open(cfg, owner.signal, current), home);
  }
  reset();
  return { root, abort };
}
