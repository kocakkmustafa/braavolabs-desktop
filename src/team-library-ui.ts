import { inspectTeamFile, teamFileLimit } from "./team-file";
import { getLocale, type Translator } from "./i18n";
import type { Config } from "./config";
import { openLibrary, type LibraryInput } from "./team-library";

type FullLibrary = Awaited<ReturnType<typeof openLibrary>>;
type Files = "exportFile" | "importFile";
type Library = Omit<FullLibrary, Files> & Partial<Pick<FullLibrary, Files>>;

// One foreground interaction at a time. Removing a view invalidates its
// callbacks, including detached controls and late host responses.
export function mountTeamLibrary(
  t: Translator,
  cfg: Config,
  current: () => boolean,
  open: (...args: Parameters<typeof openLibrary>) => Promise<Library> = openLibrary,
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
  let importing = false;
  const unknownResult = () => importing
    ? (getLocale() === "tr" ? "Yeniden denemeden önce şirket taslaklarını kontrol edin." :
      "Check company drafts before retrying.")
    : t("library.unknown");
  let writing = false;
  let busy = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function clear() {
    for (const f of body.querySelectorAll("input")) f.value = "";
    body.replaceChildren();
  }
  function button(key: string, action: () => void, label?: string) {
    const b = document.createElement("button");
    b.className = "set-btn";
    b.type = "button";
    b.textContent = label ?? t(key);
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
    importing = writing = busy = false;
    clear();
    cancel.hidden = true;
    status.textContent = message;
    button("library.title", start);
  }
  function abort() {
    reset(writing ? unknownResult() : "");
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
        reset(writing ? unknownResult() : t("library.failed"));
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
  function files(lib: Library) {
    const { exportFile, importFile } = lib;
    if (!exportFile || !importFile) return;
    const tr = getLocale() === "tr";
    button("library.publish", () => {
      void run(lib.companies, (rows) => {
        if (!rows.length) return reset(t("library.failed"));
        note(lib.tenant);
        const source = select("panel.company", rows.map(c => [c.id, c.name + " · " + c.id]));
        button("publish.confirm", () => {
          const id = source.value;
          void run(() => exportFile(id), (file) => {
            const url = URL.createObjectURL(new Blob([file], { type: "application/json" }));
            try {
              const link = document.createElement("a");
              link.href = url;
              link.download = "braavo-team.json";
              link.click();
            } finally {
              setTimeout(() => URL.revokeObjectURL(url), 30000);
            }
            reset();
          });
        });
      });
    }, tr ? "Ekip dosyasını dışa aktar" : "Export team file");
    button("library.install", () => {
      clear();
      note(lib.tenant);
      const picker = document.createElement("input");
      picker.type = "file";
      picker.accept = ".json";
      picker.setAttribute("aria-label", tr ? "Ekip dosyası" : "Team file");
      body.append(picker);
      button("library.review", () => {
        const file = picker.files?.[0];
        if (!file || file.size > teamFileLimit) return reset(t("library.failed"));
        void run(async () => inspectTeamFile(new TextDecoder("utf8", {
          fatal: true, ignoreBOM: true,
        }).decode(await file.arrayBuffer())), (bytes) => {
          note(lib.tenant);
          note(tr ? "Dosya sunucuya gönderilecek. Zamanlamalar kapalı kalır." :
            "This file will be sent to the server. Schedules stay disabled.");
          const preview = document.createElement("pre");
          preview.textContent = JSON.stringify(JSON.parse(bytes).snapshot, null, 2);
          body.append(preview);
          button("publish.confirm", () => {
            importing = writing = true;
            void run(() => importFile(bytes), () => reset(t("library.draft")));
          });
        });
      }, tr ? "Önizle" : "Preview");
    }, tr ? "Ekip dosyasını içe aktar" : "Import team file");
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
      files(lib);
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
