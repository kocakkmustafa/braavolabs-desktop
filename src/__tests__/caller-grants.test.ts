import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { newGrant } from "../caller-grants";
import { mountCallerGrants } from "../caller-grants-view";
import { CONNECT_PROBLEMS } from "../enroll-code";
import { makeT } from "../i18n";

const cfg = () => ({ apiUrl: "https://braavolabs.com/api/v1", token: "tok", refreshToken: "r" }) as never;
const T0 = "2026-12-23T08:00:00.000Z";
const digits = (n: number) => Array.from({ length: n }, (_, i) => (i * 7 + 3) % 10).join("");
const t = makeT("en");

/** A small stand-in for the platform: two connected apps, one of them with a model. */
function server() {
  const log: { method: string; path: string; body: any }[] = [];
  const apps: any[] = [
    { applicationId: "app-mac", app: "desktop", name: "Studio", enrolledAt: T0 },
    { applicationId: "app-cli", app: "cli", name: null, enrolledAt: T0 },
  ];
  const grants: any[] = [{ id: "g1", applicationId: "app-mac", provider: "FAL", model: "fal/one", voice: null, grantedAt: T0 }];
  type Answer = { status: number; body: any } | "throw";
  const answer: { list?: Answer; change?: Answer; catalog?: Answer; hold?: Promise<void>; changeHold?: Promise<void> } = {};
  const reply = (status: number, body: unknown) => ({ status, ok: status < 400, statusText: "", json: async () => body, headers: { get: () => null } });
  const say = (a: Answer) => { if (a === "throw") throw new Error("offline"); return reply(a.status, a.body); };
  const fetchImpl = vi.fn(async (url: string, init: any): Promise<any> => {
    const path = new URL(url).pathname.replace("/api/v1", "");
    const body = init.body ? JSON.parse(init.body) : undefined;
    log.push({ method: init.method, path, body });
    if (path === "/media/catalog") return say(answer.catalog ?? { status: 200, body: { models: { image: [{ model: "fal/one" }, { model: "fal/two" }] } } });
    if (init.method === "GET") {
      await answer.hold;
      return say(answer.list ?? { status: 200, body: path.endsWith("/installations") ? { installations: [...apps] } : { grants: [...grants] } });
    }
    await answer.changeHold;
    if (answer.change) return say(answer.change);
    if (init.method === "DELETE") { grants.splice(grants.findIndex(g => path.endsWith(`/${g.id}`)), 1); return reply(204, null); }
    const made = { id: `g${log.length}`, voice: null, ...body, grantedAt: T0 };
    grants.push(made);
    return reply(201, { grant: made });
  });
  return { fetchImpl, log, apps, grants, answer, changes: () => log.filter(l => l.method !== "GET") };
}

class El {
  children: any[] = []; text = ""; value = ""; hidden = false; disabled = false; type = ""; placeholder = ""; maxLength = 0;
  listeners: Record<string, ((e: any) => void)[]> = {}; attrs: Record<string, string> = {}; className = "";
  constructor(public tag: string) {}
  set textContent(v: string) { this.text = v; }
  get textContent(): string { return this.hidden ? "" : this.text + this.children.map(c => c.textContent).join(" "); }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  focus() { if (!this.disabled) (document as any).activeElement = this; }
  contains(n: any): boolean { return n === this || this.children.some(c => c.contains(n)); }
  append(...n: any[]) { this.children.push(...n); }
  replaceChildren(...n: any[]) { this.children = n; }
  addEventListener(k: string, f: (e: any) => void) { (this.listeners[k] ??= []).push(f); }
  fire(k: string, e: any = {}) { if (this.disabled) return; for (const f of this.listeners[k] ?? []) f(e); }
  /** Only what is on screen. */
  find(tag: string): El[] { return this.hidden ? [] : this.children.flatMap(c => c.hidden ? [] : [...(c.tag === tag ? [c] : []), ...c.find(tag)]); }
}

beforeEach(() => vi.stubGlobal("document", { createElement: (tag: string) => new El(tag) }));
afterEach(() => vi.unstubAllGlobals());

const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); await new Promise(r => setTimeout(r, 0)); };
type Native = Record<string, (args?: any) => unknown>;
async function view(o: { s?: ReturnType<typeof server>; native?: Native; current?: () => boolean; wait?: boolean; forgotten?: () => void } = {}) {
  const s = o.s ?? server();
  const native: Native = { computer_executor_caller: () => ({ applicationId: "app-mac" }), ...o.native };
  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => native[cmd]?.(args));
  const v = mountCallerGrants({ t, cfg: cfg(), invoke, current: o.current ?? (() => true), forgotten: o.forgotten, now: () => 7, fetchImpl: s.fetchImpl as never });
  const root = v.root as unknown as El;
  v.open();
  if (o.wait !== false) await settle();
  const button = (label: string, nth = 0) => root.find("button").filter(b => b.text === label)[nth];
  const field = (label: string) => [...root.find("input"), ...root.find("select")].find(n => n.attrs["aria-label"] === label)!;
  return {
    ...s, native, invoke, v, root, button, field,
    click: async (label: string, nth = 0) => { button(label, nth).fire("click"); await settle(); },
    pick: async (label: string, value: string) => { const f = field(label); f.value = value; f.fire("change"); await settle(); },
  };
}

it("is mounted beside the other rules, and only native code can switch it on", async () => {
  const ui = readFileSync(new URL("../ui.ts", import.meta.url), "utf8");
  expect(ui).toContain("const callerGrants = cfg.token && tauriInvoke");
  expect(ui).toContain("...(callerGrants ? [callerGrants.root] : [])");
  expect(ui).toContain('if (settingsOpen && currentPage === "approvals") callerGrants?.open(); else callerGrants?.close();');
  const x = await view({ native: { computer_executor_caller: () => null } });
  expect(x.root.hidden).toBe(true);
  expect(x.log).toEqual([]); // with the switch off nothing is sent
});

it("every refusal it explains is a text of native code", () => {
  const native = ["computer_executor.rs", "computer_executor/key.rs", "computer_dispatch.rs"].map(f => readFileSync(new URL(`../../src-tauri/src/${f}`, import.meta.url), "utf8")).join("\n");
  for (const [words, problem] of CONNECT_PROBLEMS) {
    expect(native, words).toContain(`"${words}"`);
    expect(t(`enroll.${problem}`)).not.toBe(`enroll.${problem}`);
  }
});

it("lists the connected apps and what each may use", async () => {
  const x = await view();
  expect(x.root.textContent).toContain("This computer is connected.");
  expect(x.root.textContent).toMatch(/fal\.ai · fal\/one Desktop app · Studio · this computer, since Dec 23, 2026/);
  expect(x.root.textContent).toMatch(/Command line No models yet\. Connected since Dec 23, 2026/);
  expect(x.button("Revoke").attrs["aria-label"]).toBe("Revoke: fal.ai · fal/one, Desktop app · Studio · this computer");
  expect(x.root.find("select").concat(x.root.find("input")).every(n => n.attrs["aria-label"])).toBe(true);
});

it("shows loading, no app and no model as different things", async () => {
  const s = server(); let go!: () => void;
  s.answer.hold = new Promise<void>(r => { go = r; });
  const x = await view({ s });
  expect(x.root.textContent).toContain("Reading the apps and their models");
  go(); await settle();
  expect(x.root.textContent).not.toContain("Reading the apps");
  s.grants.length = 0; await x.click("Load again");
  expect(x.root.textContent).toContain("No app may use a model yet.");
  s.apps.length = 0; await x.click("Load again");
  expect(x.root.textContent).toContain("No app is connected yet.");
  expect(x.button("Add model")).toBeUndefined();
});

it.each([["throw" as const], [{ status: 500, body: {} }], [{ status: 200, body: {} }], [{ status: 200, body: { installations: [{ applicationId: "a" }], grants: [{ id: "g" }] } }]])(
  "an unreadable list %j is unknown, never empty", async (list) => {
    const s = server(); s.answer.list = list;
    const x = await view({ s });
    expect(x.root.textContent).toContain("This does not mean that there are none.");
    expect(x.root.textContent).not.toContain("No app is connected yet.");
    expect(x.button("Add model")).toBeUndefined();
    s.answer.list = undefined; await x.click("Load again");
    expect(x.root.textContent).toContain("fal/one");
  });

it("404 means that this server does not have it", async () => {
  const s = server(); s.answer.list = { status: 404, body: { error: "Not found" } };
  const x = await view({ s });
  expect(x.root.textContent).toContain("This is not available on this server.");
  expect(x.button("Add model")).toBeUndefined();
});

it("adds an image model from the catalog, and a voice by its typed name", async () => {
  const x = await view();
  await x.pick("App", "app-cli"); await x.pick("Model", "fal/two"); await x.click("Add model");
  expect(x.changes()[0]).toEqual({ method: "POST", path: "/media/caller-grants", body: { applicationId: "app-cli", provider: "FAL", model: "fal/two", operation: "media.generate" } });
  expect(x.root.textContent).toContain("The model is added.");
  await x.pick("Kind of model", "ELEVENLABS");
  await x.click("Add model");
  expect(x.root.textContent).toContain("Choose an app and fill in the model");
  expect(x.changes()).toHaveLength(1);
  x.field("Model").value = "eleven_v9"; x.field("Voice").value = "Anna";
  await x.click("Add model");
  expect(x.changes()[1].body).toEqual({ applicationId: "app-cli", provider: "ELEVENLABS", model: "eleven_v9", voice: "Anna", operation: "media.generate" });
  await x.pick("Kind of model", "GOOGLE_TTS");
  expect(x.field("Model")).toBeUndefined(); // for Google the voice is the model
  x.field("Voice").value = "de-DE-One"; await x.click("Add model");
  expect(x.changes()[2].body).toEqual({ applicationId: "app-cli", provider: "GOOGLE_TTS", model: "de-DE-One", voice: "de-DE-One", operation: "media.generate" });
});

it("takes only names the server can take", () => {
  expect(newGrant("", "FAL", "m", "")).toBeNull();
  expect(newGrant("a", "FAL", "", "")).toBeNull();
  expect(newGrant("a", "ELEVENLABS", "Big Model", "v")).toBeNull();
  expect(newGrant("a", "ELEVENLABS", "m", "")).toBeNull();
  expect(newGrant("a", "GOOGLE_TTS", "", "a b")).toBeNull();
});

it("says that the image models are missing when the catalog cannot be read; the rest stays usable", async () => {
  const s = server(); s.answer.catalog = "throw";
  const x = await view({ s });
  expect(x.root.textContent).toContain("The list of image models from fal.ai could not be read.");
  expect(x.root.textContent).toContain("fal/one");
  await x.click("Add model");
  expect(x.changes()).toEqual([]);
});

it.each([
  [{ status: 409, body: { code: "CALLER_GRANT_EXISTS" } }, "already has this model"],
  [{ status: 409, body: { code: "CALLER_GRANT_LIMIT" } }, "largest number of models"],
  [{ status: 404, body: {} }, "no longer exists"],
  [{ status: 400, body: {} }, "The server refused this."],
  [{ status: 500, body: {} }, "No clear answer"],
  ["throw" as const, "No clear answer"],
])("says what became of a change: %j", async (change, words) => {
  const x = await view(); x.answer.change = change;
  await x.click("Add model");
  expect(x.root.textContent).toContain(words);
  expect(x.root.textContent).not.toContain("The model is added.");
  expect(x.changes()).toHaveLength(1);
});

it("revokes only after a question that says it is final; the safe answer has the focus", async () => {
  const x = await view();
  await x.click("Revoke");
  expect(x.root.textContent).toContain("Take away fal.ai · fal/one from Desktop app · Studio · this computer?");
  expect(x.root.textContent).toContain("This is final.");
  expect((document as any).activeElement.text).toBe("Cancel");
  await x.click("Cancel");
  expect((document as any).activeElement.attrs["aria-label"]).toContain("Revoke: ");
  expect(x.changes()).toEqual([]);
  await x.click("Revoke");
  root(x).find("button").find(b => b.className === "kill-btn")!.fire("click"); await settle();
  expect(x.changes()).toEqual([{ method: "DELETE", path: "/media/caller-grants/g1", body: undefined }]);
  expect(x.root.textContent).toContain("The model is revoked.");
  expect(x.root.textContent).toContain("No app may use a model yet.");
});
const root = (x: { root: El }) => x.root;

it("connects this computer with the code from the e-mail", async () => {
  let id: string | null = null;
  const code = digits(8);
  const x = await view({ native: {
    computer_executor_caller: () => ({ applicationId: id }),
    computer_executor_connect: (a: any) => {
      if (!a.code) throw "the server asks for the code from the e-mail";
      if (a.code !== code) throw "the code is wrong or has expired";
      id = "app-mac"; return undefined;
    },
    computer_executor_code: () => undefined,
  } });
  expect(x.root.textContent).toContain("This computer is not connected yet.");
  expect(x.button("Forget this Mac")).toBeUndefined();
  await x.click("Connect this computer");
  expect(x.root.textContent).toContain("Ask for the code, then type it here.");
  await x.click("Send the code");
  expect(x.root.textContent).toContain("The code is on its way");
  const entry = x.field("Eight digits from the e-mail");
  expect((document as any).activeElement).toBe(entry);
  const calls = () => x.invoke.mock.calls.filter(c => c[0] === "computer_executor_connect").map(c => c[1]);
  entry.value = digits(5); await x.click("Connect");
  expect(x.root.textContent).toContain("Type the eight digits");
  expect(calls()).toEqual([{ ts: 7 }]);
  entry.value = [...code].reverse().join(""); await x.click("Connect");
  expect(x.root.textContent).toContain("The code is wrong or has expired.");
  expect(entry.value).toBe("");
  entry.value = `${code.slice(0, 4)} ${code.slice(4)}`; entry.fire("keydown", { key: "Enter" }); await settle();
  expect(calls().at(-1)).toEqual({ ts: 7, code });
  expect(x.root.textContent).toContain("This computer is connected.");
  expect(x.field("Eight digits from the e-mail")).toBeUndefined();
  expect(JSON.stringify(x.log)).not.toContain(code); // only native code sends it
});

it("a lost answer can be tried again, and an unknown text is not guessed", async () => {
  let words = "the enrollment result is unknown";
  const x = await view({ native: { computer_executor_caller: () => ({ applicationId: null }), computer_executor_connect: () => { throw words; } } });
  await x.click("Connect this computer");
  expect(x.root.textContent).toContain("There was no clear answer from the server.");
  words = "something new"; await x.click("Connect this computer");
  expect(x.root.textContent).toContain("This computer could not be connected.");
});

it("claims no connection when the user said no to the native question", async () => {
  const x = await view({ native: { computer_executor_caller: () => ({ applicationId: null }), computer_executor_connect: () => false } });
  await x.click("Connect this computer");
  expect(x.root.textContent).toContain("This computer is not connected yet.");
  expect(x.root.textContent).not.toContain("This computer is connected.");
  expect(x.root.textContent).not.toContain("could not be connected");
  expect(x.button("Connect this computer")).toBeDefined();
});

it("tells whoever else signs with the key once it is gone, and only then", async () => {
  for (const [left, told] of [["removed", 1], ["nothing", 1], ["unconfirmed", 1], [null, 0]] as const) {
    const forgotten = vi.fn();
    const x = await view({ forgotten, native: { computer_executor_forget: () => left } });
    await x.click("Forget this Mac");
    expect(forgotten, String(left)).toHaveBeenCalledTimes(told);
  }
});

it("forgets this computer, and says nothing when the user declined", async () => {
  let left: string | null = null; let id: string | null = "app-mac";
  const x = await view({ native: { computer_executor_caller: () => ({ applicationId: id }), computer_executor_forget: () => { if (left) id = null; return left; } } });
  await x.click("Forget this Mac");
  expect(x.root.textContent).toContain("This computer is connected.");
  left = "removed"; await x.click("Forget this Mac");
  expect(x.root.textContent).toContain("The key is removed from this Mac.");
  expect(x.button("Connect this computer")).toBeDefined();
});

it("keeps the button while the key is not certainly gone", async () => {
  let left = "failed"; let mine = { applicationId: "app-mac" as string | null, unfinished: false };
  const x = await view({ native: { computer_executor_caller: () => mine, computer_executor_forget: () => {
    mine = { applicationId: null, unfinished: left !== "removed" };
    if (left === "failed") throw "the store is locked";
    return left;
  } } });
  await x.click("Forget this Mac");
  expect(x.root.textContent).toContain("Try again.");
  expect(x.button("Forget this Mac")).toBeDefined(); // also after a failure at the first attempt
  left = "unconfirmed"; await x.click("Forget this Mac");
  expect(x.root.textContent).toContain("closed on the server and removed here. Try again");
  x.v.close(); x.v.open(); await settle(); // native knows it, not the open page
  expect(x.root.textContent).toContain("This computer is not connected yet.");
  left = "removed"; await x.click("Forget this Mac");
  expect(x.root.textContent).toContain("The key is removed from this Mac.");
  expect(x.button("Forget this Mac")).toBeUndefined();
});

it("writes nothing after it is closed or the session is over", async () => {
  const s = server(); let go!: () => void;
  s.answer.hold = new Promise<void>(r => { go = r; });
  const x = await view({ s });
  x.v.close(); go(); await settle();
  expect(x.root.hidden).toBe(true);
  expect(x.root.children).toEqual([]);
  let current = true;
  const y = await view({ current: () => current });
  current = false; y.log.length = 0;
  await y.click("Add model");
  expect(y.log).toEqual([]);
});

it("after a connection that failed, the button to forget says what is really there", async () => {
  let mine = { applicationId: null as string | null, unfinished: false };
  let after = { ...mine, unfinished: true };
  const x = await view({ native: { computer_executor_caller: () => mine, computer_executor_connect: () => { mine = after; throw "the enrollment result is unknown"; } } });
  expect(x.button("Forget this Mac")).toBeUndefined();
  await x.click("Connect this computer");
  expect(x.button("Forget this Mac")).toBeDefined(); // the reply was lost: a key may count
  after = { ...mine, unfinished: false };
  await x.click("Connect this computer");
  expect(x.button("Forget this Mac")).toBeUndefined();
  expect(x.root.textContent).toContain("There was no clear answer from the server.");
});

it("a try without a clear answer that connected all the same is told as connected", async () => {
  let id: string | null = null;
  const x = await view({ native: { computer_executor_caller: () => ({ applicationId: id }), computer_executor_connect: () => { id = "app-mac"; throw "the enrollment result is unknown"; } } });
  x.button("Connect this computer").focus();
  await x.click("Connect this computer");
  expect(x.root.textContent).toContain("This computer is connected.");
  expect(x.root.textContent).not.toContain("There was no clear answer");
  expect(x.button("Connect this computer")).toBeUndefined();
  expect((document as any).activeElement).toBe(x.button("Load again"));
});

const noProof = { status: 403, body: { code: "CALLER_IDENTITY_REQUIRED", error: "Caller identity required" } };
const asks = {
  add: async (x: Awaited<ReturnType<typeof view>>) => { await x.click("Add model"); },
  revoke: async (x: Awaited<ReturnType<typeof view>>) => {
    await x.click("Revoke");
    (x.root.find("button").find(b => b.className === "kill-btn")!).fire("click"); await settle();
  },
};

it.each(["add", "revoke"] as const)("%s without a connected computer says to connect it", async (ask) => {
  const x = await view({ native: { computer_executor_caller: () => ({ applicationId: null }) } });
  x.answer.change = noProof;
  await asks[ask](x);
  expect(x.root.textContent).toContain("Nothing was changed: the server accepts this only from a connected computer. Choose “Connect this computer”, then try again.");
  expect(x.root.textContent).not.toContain("The server refused this.");
  expect(x.changes()).toHaveLength(1);
});

it("brings the whole answer into view, and leaves the page alone when the person has moved on", async () => {
  const seen: string[] = [];
  vi.stubGlobal("document", { createElement: (tag: string) => Object.assign(new El(tag), { scrollIntoView(this: El, o: unknown) { seen.push(`${this.attrs.role} ${JSON.stringify(o)}`); } }) });
  const x = await view(); x.answer.change = noProof;
  await x.click("Add model");
  expect(seen).toEqual(['status {"block":"nearest"}']);
  x.button("Add model").fire("click");
  (document as any).activeElement = new El("input");
  await settle();
  expect(seen).toHaveLength(1);
});

it.each(["add", "revoke"] as const)("%s from a connected computer that the server does not accept says what to try", async (ask) => {
  const x = await view(); x.answer.change = noProof;
  await asks[ask](x);
  expect(x.root.textContent).toContain("Nothing was changed: the server did not accept the proof from this computer. Check its date and time and try again. If that does not help, choose “Forget this Mac” and connect again.");
  expect(x.root.textContent).not.toContain("The server refused this.");
  expect(x.changes()).toHaveLength(1);
});

it.each([["gone", { applicationId: null }, "Choose “Connect this computer”"], ["unknown", "throw", "Choose “Connect this computer”"]] as const)(
  "asks native again after such a refusal: the key is %s", async (_, later, words) => {
    let now: any = { applicationId: "app-mac" };
    const x = await view({ native: { computer_executor_caller: () => { if (now === "throw") throw new Error("store"); return now; } } });
    now = later; x.answer.change = noProof;
    await x.click("Add model");
    expect(x.root.textContent).toContain(words);
    expect(x.button("Connect this computer")).toBeDefined();
  });

it.each([[{ status: 403, body: {} }], [{ status: 403, body: { code: "OTHER" } }], [{ status: 409, body: { code: "CALLER_GRANTS_OFF" } }], [{ status: 400, body: { code: "CALLER_IDENTITY_REQUIRED" } }]])(
  "every other refusal stays as it was: %j", async (change) => {
    const x = await view(); x.answer.change = change;
    await x.click("Add model");
    expect(x.root.textContent).toContain("The server refused this. Nothing was changed.");
  });

it("has these words in every language", () => {
  const dir = new URL("../locales/", import.meta.url);
  const files = readdirSync(dir).filter(f => f.endsWith(".json"));
  expect(files).toHaveLength(14);
  for (const f of files) {
    const words = JSON.parse(readFileSync(new URL(f, dir), "utf8"));
    expect(words["callerGrants.noKey"], f).toContain("{button}");
    expect(words["callerGrants.notProved"], f).toContain("{forget}");
    if (f !== "en.json") for (const k of ["noKey", "notProved"]) expect(words[`callerGrants.${k}`], f).not.toBe(JSON.parse(readFileSync(new URL("en.json", dir), "utf8"))[`callerGrants.${k}`]);
  }
});

it.each([["connects", false], ["connects without a clear answer", true]] as const)(
  "the words asking to connect go once this computer %s", async (_, unclear) => {
    let id: string | null = null;
    const x = await view({ native: {
      computer_executor_caller: () => ({ applicationId: id }),
      computer_executor_connect: () => { id = "app-mac"; if (unclear) throw "the enrollment result is unknown"; return undefined; },
    } });
    x.answer.change = noProof;
    await x.click("Add model");
    expect(x.root.textContent).toContain("Choose “Connect this computer”");
    await x.click("Connect this computer");
    expect(x.root.textContent).toContain("This computer is connected.");
    expect(x.root.textContent).not.toContain("Nothing was changed");
  });

// The connection was started before the change and ends while the change is still being dealt with.
it.each((["add", "revoke"] as const).flatMap(ask => (["changeHold", "hold"] as const).flatMap(held =>
  [false, true].map(unclear => ({ ask, held, unclear })))))(
  "never asks to connect a computer that connected meanwhile: %o", async ({ ask, held, unclear }) => {
    let id: string | null = null;
    let connected!: () => void;
    const connecting = new Promise<void>(r => { connected = r; });
    const x = await view({ native: {
      computer_executor_caller: () => ({ applicationId: id }),
      computer_executor_connect: async () => { await connecting; id = "app-mac"; if (unclear) throw "the enrollment result is unknown"; },
    } });
    await x.click("Connect this computer");
    let go!: () => void;
    x.answer.change = noProof; x.answer[held] = new Promise<void>(r => { go = r; });
    await asks[ask](x);
    connected(); await settle();
    go(); await settle();
    expect(x.root.textContent).toContain("This computer is connected.");
    expect(x.root.textContent).not.toContain("connected computer");
    expect(x.root.textContent).not.toContain("the proof from this computer");
    expect(x.root.textContent).toContain("The server refused this. Nothing was changed.");
    x.answer.change = noProof; x.answer.changeHold = x.answer.hold = undefined;
    await x.click("Add model"); // a change sent after the connection is explained as usual
    expect(x.root.textContent).toContain("the proof from this computer");
  });
