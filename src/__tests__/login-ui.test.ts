import { rememberHistoryIdentity } from "../sessions";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../client";
import * as sessionModule from "../session";
import * as clientModule from "../client";
import type { Config } from "../config";
import { toLoginError } from "../render";
import { makeT, LOCALES, type Locale } from "../i18n";

const source = ts.createSourceFile("ui.ts", readFileSync(new URL("../ui.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const functions = ["renderLogin", "mapLoginErrorText"].map(name => {
  const node = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!node) throw Error(`Missing real UI function ${name}`);
  return node.getText(source).replace(/^export\s+/, "");
}).join("\n");
const compiled = ts.transpileModule(functions, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

class Element {
  id = ""; type = ""; value = ""; required = false; disabled = false;
  textContent = ""; innerHTML = ""; autocomplete = "";
  style: Record<string, string> = {};
  attributes: Record<string, string> = {};
  children: Element[] = [];
  handlers = new Map<string, (event: { preventDefault(): void }) => void>();
  reportValidity = vi.fn(() => true);
  // The browser owns these flags; tests supply states, not a second email policy.
  validity = { valueMissing: false, typeMismatch: false, customError: false };
  validationMessage = "";
  setCustomValidity = vi.fn((message: string) => {
    this.validationMessage = message;
    this.validity.customError = message !== "";
  });
  constructor(readonly tagName: string, readonly className = "") {}
  append(...children: Element[]) { this.children.push(...children); }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  addEventListener(name: string, handler: (event: { preventDefault(): void }) => void) { this.handlers.set(name, handler); }
  fire(name: string) {
    const event = { preventDefault: vi.fn() };
    const handler = this.handlers.get(name);
    expect(handler, `actual input owns the ${name} handler`).toBeDefined();
    handler!(event);
    return event;
  }
}

function fixture(locale: Locale = "en", beforeRender?: (cfg: Config) => void) {
  const nodes: Element[] = [];
  const el = (tag: string, cls = "", text = "") => {
    const node = new Element(tag.toUpperCase(), cls); node.textContent = text; nodes.push(node); return node;
  };
  const login = vi.fn().mockRejectedValue(new TypeError("PRIVATE_RAW_NETWORK_DETAIL"));
  const saveApiUrl = vi.fn(); const persist = vi.fn(); const renderWorkspace = vi.fn();
  const accountStore = vi.fn(); const cfg: Config = { apiUrl: "https://api.braavolabs.com/api/v1" };
  const ui = runInNewContext(`${compiled}\n({renderLogin,mapLoginErrorText});`, {
    ...clientModule, ...sessionModule, el, document: { createTextNode: (text: string) => el("text", "", text) },
    rememberHistoryIdentity, runWorkspaceTeardown() {}, initReducedMotion() {}, languageSelector: () => el("select"), themeSelector: () => el("select"), login, saveApiUrl,
    ApiError, toLoginError, renderWorkspace, localStorage: { setItem: accountStore },
  }) as { renderLogin(deps: unknown, reason?: string): void; mapLoginErrorText: (t: ReturnType<typeof makeT>, view: ReturnType<typeof toLoginError>) => string };
  const deps = { root: el("div"), cfg, t: makeT(locale), persist };
  beforeRender?.(cfg);
  ui.renderLogin(deps);
  const field = (id: string) => nodes.find(node => node.id === id)!;
  const form = nodes.find(node => node.className === "login-card")!;
  const button = nodes.find(node => node.className === "login-btn")!;
  const error = nodes.find(node => node.className === "login-error")!;
  const submit = () => {
    const event = { preventDefault: vi.fn() };
    const handler = form.handlers.get("submit");
    expect(handler, "actual form owns the submit handler").toBeDefined();
    handler!(event); expect(event.preventDefault).toHaveBeenCalledOnce();
  };
  return { ...ui, deps, nodes, form, button, error, field, submit, login, saveApiUrl, persist, renderWorkspace, cfg, accountStore };
}

function delayed<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("actual login UI session owner", () => {
  it("discards an old login result after another account signs in", async () => {
    const f = fixture(); const response = delayed<{ token: string; refreshToken: string }>();
    f.login.mockImplementation(async () => response.promise);
    f.submit(); f.cfg.token = "B-token"; f.cfg.refreshToken = "B-refresh";
    response.resolve({ token: "A-token", refreshToken: "A-refresh" });
    await vi.waitFor(() => expect(f.button.disabled).toBe(false));
    expect(f.cfg.token).toBe("B-token"); expect(f.cfg.refreshToken).toBe("B-refresh");
    expect(f.persist).not.toHaveBeenCalled(); expect(f.renderWorkspace).not.toHaveBeenCalled();
    expect(f.accountStore).not.toHaveBeenCalled();
  });

  it("does not enter the workspace or store old identity after session changes during persistence", async () => {
    const f = fixture(); const persistence = delayed<void>();
    f.login.mockResolvedValue({ token: "A-token", refreshToken: "A-refresh" });
    f.persist.mockImplementation(async () => persistence.promise);
    f.submit(); await vi.waitFor(() => expect(f.persist).toHaveBeenCalledOnce());
    f.cfg.token = "B-token"; f.cfg.refreshToken = "B-refresh"; persistence.resolve();
    await vi.waitFor(() => expect(f.button.disabled).toBe(false));
    expect(f.cfg.token).toBe("B-token"); expect(f.renderWorkspace).not.toHaveBeenCalled();
    expect(f.accountStore).not.toHaveBeenCalled();
  });

  it("cancels the pending login when its view is mounted again", async () => {
    const f = fixture(); const response = delayed<{ token: string; refreshToken: string }>();
    f.login.mockImplementation(async () => response.promise); f.submit();
    f.renderLogin(f.deps);
    response.resolve({ token: "A-token", refreshToken: "A-refresh" });
    await vi.waitFor(() => expect(f.button.disabled).toBe(false));
    expect(f.cfg.token).toBeUndefined(); expect(f.persist).not.toHaveBeenCalled();
    expect(f.renderWorkspace).not.toHaveBeenCalled();
  });
});

describe("actual desktop login UI source functions", () => {
  it("uses native form validation, a submit button and an accessible error region", () => {
    const f = fixture();
    expect(f.form.tagName).toBe("FORM"); expect(f.button.type).toBe("submit");
    expect(f.field("login-email")).toMatchObject({ type: "email", required: true, autocomplete: "username" });
    expect(f.field("login-password")).toMatchObject({ type: "password", required: true, autocomplete: "current-password" });
    expect(f.error.attributes.role).toBe("alert");
    expect(f.button.handlers.has("click")).toBe(false);
    expect(f.field("login-password").handlers.has("keydown")).toBe(false);
    expect(f.form.attributes).not.toHaveProperty("novalidate");
    expect(f.form).not.toHaveProperty("noValidate", true);
    expect(f.button).not.toHaveProperty("formNoValidate", true);
  });

  it("does not create a custom error before native validation", () => {
    const f = fixture();
    expect(f.field("login-email").setCustomValidity).not.toHaveBeenCalled();
    expect(f.field("login-password").setCustomValidity).not.toHaveBeenCalled();
  });

  for (const [locale, requiredEmail, requiredPassword, invalidEmail] of [
    ["en", "Enter your email address.", "Enter your password.", "Enter a valid email address."],
    ["tr", "E-posta adresinizi girin.", "Parolanızı girin.", "Geçerli bir e-posta adresi girin."],
  ] as const) {
    it(`${locale} provides all three localized native validation messages`, () => {
      const t = makeT(locale);
      expect(t("login.requiredEmail")).toBe(requiredEmail);
      expect(t("login.requiredPassword")).toBe(requiredPassword);
      expect(t("login.invalidEmail")).toBe(invalidEmail);
    });

    it.each([
      ["login-email", "valueMissing", "requiredEmail", requiredEmail],
      ["login-password", "valueMissing", "requiredPassword", requiredPassword],
      ["login-email", "typeMismatch", "invalidEmail", invalidEmail],
    ] as const)(`${locale} localizes native %s %s before a submit event`, (id, flag, key, message) => {
      const f = fixture(locale); const input = f.field(id);
      input.validity[flag] = true;
      const event = input.fire("invalid");
      expect(input.validationMessage).toBe(message);
      expect(makeT(locale)(`login.${key}`)).toBe(message);
      expect(input.validity.customError).toBe(true);
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(f.form.reportValidity).not.toHaveBeenCalled();
      expect(f.login).not.toHaveBeenCalled(); expect(f.saveApiUrl).not.toHaveBeenCalled();
    });

    for (const id of ["login-email", "login-password"]) {
      it.each(["input", "change"])(`${locale} clears stale ${id} custom error on %s without revalidating`, eventName => {
        const f = fixture(locale); const input = f.field(id);
        input.validity.valueMissing = true;
        input.fire("invalid");
        expect(input.validity.customError).toBe(true);
        // Even while the native missing-value flag remains true, typing/change
        // only clears the old message. A later invalid event chooses a new one.
        input.fire(eventName);
        expect(input.validationMessage).toBe("");
        expect(input.validity.customError).toBe(false);
        expect(f.form.reportValidity).not.toHaveBeenCalled();
        expect(f.login).not.toHaveBeenCalled(); expect(f.saveApiUrl).not.toHaveBeenCalled();
        input.fire("invalid");
        expect(input.validationMessage).toBe(id === "login-email" ? requiredEmail : requiredPassword);
        input.validity.valueMissing = false;
        input.fire(eventName);
        expect(input.validity.customError).toBe(false);
        expect(input.validationMessage).toBe("");
      });
    }

    it(`${locale} derives each email message from current native flags and clears a corrected value`, () => {
      const f = fixture(locale); const input = f.field("login-email");
      input.validity.valueMissing = true; input.fire("invalid");
      expect(input.validationMessage).toBe(requiredEmail);
      input.validity.valueMissing = false; input.validity.typeMismatch = true;
      input.fire("input"); input.fire("invalid");
      expect(input.validationMessage).toBe(invalidEmail);
      input.validity.typeMismatch = false; input.fire("change");
      expect(input.validationMessage).toBe("");
      expect(input.validity.customError).toBe(false);
      f.submit();
      expect(f.form.reportValidity).toHaveBeenCalledOnce();
      expect(f.login).toHaveBeenCalledOnce();
    });

    it(`${locale} does not invent constraints or retain an obsolete custom error`, () => {
      const f = fixture(locale); const email = f.field("login-email");
      email.setCustomValidity("STALE_MESSAGE");
      email.fire("invalid");
      expect(email.validationMessage).toBe("");
      const password = f.field("login-password");
      password.validity.typeMismatch = true;
      password.fire("invalid");
      expect(password.validationMessage).toBe("");
      expect(f.login).not.toHaveBeenCalled(); expect(f.saveApiUrl).not.toHaveBeenCalled();
    });
  }

  it("does not dispatch or save API preferences when validity fails", () => {
    const f = fixture(); f.form.reportValidity.mockReturnValue(false); f.submit();
    expect(f.form.reportValidity).toHaveBeenCalledOnce();
    expect(f.login).not.toHaveBeenCalled(); expect(f.saveApiUrl).not.toHaveBeenCalled();
    expect(f.button.disabled).toBe(false);
  });

  it("serializes submits and preserves the success persistence contract", async () => {
    const f = fixture(); let finish!: (value: unknown) => void;
    f.login.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    f.field("login-email").value = " review@example.invalid ";
    f.field("login-password").value = "secret-for-test";
    f.submit(); f.submit();
    expect(f.login).toHaveBeenCalledTimes(1);
    expect(f.login.mock.calls[0][1]).toEqual({ email: "review@example.invalid", password: "secret-for-test" });
    expect(f.persist).not.toHaveBeenCalled();
    finish({ token: "test-token", refreshToken: "test-refresh" });
    await vi.waitFor(() => expect(f.renderWorkspace).toHaveBeenCalledOnce());
    expect(f.cfg).toMatchObject({ token: "test-token", refreshToken: "test-refresh" });
    expect(f.persist).toHaveBeenCalledExactlyOnceWith(f.cfg);
    expect(f.accountStore).not.toHaveBeenCalled();
    expect(f.button.disabled).toBe(false);
  });

  it.each(["en", "tr"] as const)("localizes rejected network errors without raw details in %s", async locale => {
    const f = fixture(locale); f.submit();
    await vi.waitFor(() => expect(f.error.style.display).toBe("block"));
    expect(f.error.textContent).toBe(makeT(locale)("login.errNetwork"));
    expect(f.error.textContent).not.toContain("PRIVATE_RAW");
    expect(f.error.textContent).not.toBe("login.errNetwork");
    expect(f.persist).not.toHaveBeenCalled(); expect(f.button.disabled).toBe(false);
  });

  for (const locale of ["en", "tr"] as const) {
    it.each([
      [0, "network", "errNetwork"], [401, "invalid", "errInvalid"],
      [429, "rate_limited", "errRateLimited"], [500, "unavailable", "errUnavailable"],
      [502, "unavailable", "errUnavailable"], [503, "unavailable", "errUnavailable"],
      [599, "unavailable", "errUnavailable"], [400, "unknown", "errUnknown"],
      [403, "unknown", "errUnknown"], [600, "unknown", "errUnknown"],
    ])(`${locale} maps status %s safely`, (status, kind, key) => {
      const f = fixture(locale); const t = makeT(locale);
      const view = toLoginError({ status: Number(status), body: { error: "PRIVATE_RAW_SERVER_DETAIL" } });
      expect(view?.kind).toBe(kind);
      expect(f.mapLoginErrorText(t, view)).toBe(t(`login.${key}`));
      expect(f.mapLoginErrorText(t, view)).not.toContain("PRIVATE_RAW");
    });
  }
});

for (const locale of LOCALES.filter(value => value !== "en" && value !== "tr")) {
  it(`${locale} wires each native validation flag to the correct localized input message`, () => {
    for (const [id, flag, key] of [["login-email", "valueMissing", "requiredEmail"], ["login-password", "valueMissing", "requiredPassword"], ["login-email", "typeMismatch", "invalidEmail"]] as const) {
      const f = fixture(locale), field = f.field(id); field.validity[flag] = true; field.fire("invalid");
      expect(field.validationMessage).toBe(makeT(locale)(`login.${key}`));
      expect(field.validationMessage).not.toBe(makeT("en")(`login.${key}`));
      expect(f.login).not.toHaveBeenCalled();
    }
  });
}

it("keeps a new host login behind revoke and local clear, including a changed API address", async () => {
  const revoke = delayed<void>(), clear = delayed<void>();
  const f = fixture("en", cfg => {
    cfg.token = "old";
    sessionModule.performSignOut(cfg, { persist: () => clear.promise, onSignedOut: () => {} }, () => revoke.promise);
  });
  f.field("login-apiUrl").value = "https://new.invalid/api";
  f.field("login-email").value = "new@example.invalid";
  f.login.mockResolvedValue({ token: "new" });
  f.submit();
  expect(f.login).not.toHaveBeenCalled();
  f.field("login-email").value = "edited@example.invalid";
  revoke.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(f.login).not.toHaveBeenCalled();
  clear.resolve();
  await vi.waitFor(() => expect(f.renderWorkspace).toHaveBeenCalledOnce());
  expect(f.login.mock.calls[0][1].email).toBe("new@example.invalid");
  expect(f.cfg.apiUrl).toBe("https://new.invalid/api");
  expect(f.accountStore).not.toHaveBeenCalled();
});

it("does not send a retained sign-in form after another login view replaces it", () => {
  const f = fixture();
  f.renderLogin(f.deps);
  f.submit();
  expect(f.login).not.toHaveBeenCalled();
});

it("waits for retry cleanup and refuses another clear during login", async () => {
  const f = fixture(), clear = delayed<void>(), response = delayed<{ token: string }>();
  const persist = vi.fn(() => clear.promise);
  const retry = sessionModule.retrySignOutClear(f.cfg, persist);
  f.login.mockReturnValue(response.promise);
  f.submit();
  expect(f.login).not.toHaveBeenCalled();
  clear.resolve();
  expect(await retry).toBe(true);
  await vi.waitFor(() => expect(f.login).toHaveBeenCalledOnce());
  expect(await sessionModule.retrySignOutClear(f.cfg, persist)).toBe(false);
  expect(persist).toHaveBeenCalledOnce();
  response.resolve({ token: "new" });
  await vi.waitFor(() => expect(f.renderWorkspace).toHaveBeenCalledOnce());
});

it("returns control without sending credentials when storage cleanup hangs", async () => {
  vi.useFakeTimers();
  try {
    const f = fixture("en", cfg => {
      sessionModule.performSignOut(cfg, { persist: () => new Promise<void>(() => {}), onSignedOut: () => {} });
    });
    f.submit();
    await vi.advanceTimersByTimeAsync(12001);
    expect(f.login).not.toHaveBeenCalled();
    expect(f.button.disabled).toBe(false);
    expect(f.error.textContent).toBe(makeT("en")("common.signOutWarning"));
  } finally { vi.useRealTimers(); }
});

it("ignores the sign-out button retained by a disposed workspace", () => {
  const workspace = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "mountWorkspace") as ts.FunctionDeclaration;
  const listener = workspace.body!.statements.find(node => node.getText(source).startsWith("signOutBtn.addEventListener"))!;
  const signOutBtn = new Element("BUTTON");
  const performSignOut = vi.fn();
  const ctx = { signOutBtn, performSignOut, cfg: {}, deps: {}, workspaceDisposed: false };
  runInNewContext(listener.getText(source), ctx);
  signOutBtn.fire("click");
  expect(performSignOut).toHaveBeenCalledOnce();
  ctx.workspaceDisposed = true;
  signOutBtn.fire("click");
  expect(performSignOut).toHaveBeenCalledOnce();
});

it("shows a sanitized storage failure and accepts a fresh sign-in", async () => {
  const f = fixture();
  f.login.mockResolvedValue({ token: "fixture" });
  f.persist.mockRejectedValueOnce(new Error("private detail"));
  f.submit();
  await vi.waitFor(() => expect(f.button.disabled).toBe(false));
  expect(f.renderWorkspace).not.toHaveBeenCalled();
  expect(f.error.textContent).toBe(makeT("en")("login.errUnavailable"));
  f.submit();
  await vi.waitFor(() => expect(f.renderWorkspace).toHaveBeenCalledOnce());
});

for (const locale of LOCALES) it(`${locale} states the 18-and-over rule and tells a closed account what stays open`, async () => {
  const f = fixture(locale); const t = makeT(locale);
  expect(f.nodes.find(node => node.className === "login-rule")?.textContent).toBe(t("login.adultsOnly"));
  f.login.mockRejectedValue(new ApiError(403, "server sentence", "ACCOUNT_CLOSED"));
  f.submit();
  await vi.waitFor(() => expect(f.button.disabled).toBe(false));
  expect(f.error.textContent).toBe(t("login.errClosed"));
  expect(f.error.textContent).toContain("app.braavolabs.com");
  for (const key of ["login.adultsOnly", "login.errClosed"]) {
    expect(t(key)).toContain("18");
    if (locale !== "en") expect(t(key)).not.toBe(makeT("en")(key));
  }
  expect(f.cfg.token).toBeUndefined(); expect(f.persist).not.toHaveBeenCalled(); expect(f.renderWorkspace).not.toHaveBeenCalled();
});

it("the sign-in view says why when the account was closed during the session, and nothing otherwise", () => {
  const f = fixture(); const before = f.nodes.length;
  expect(f.error.style.display).toBe("none");
  f.renderLogin(f.deps, "closed");
  const shown = f.nodes.slice(before).find(node => node.className === "login-error")!;
  expect(shown.textContent).toBe(makeT("en")("login.errClosed")); expect(shown.style.display).toBe("block");
});

it("another refusal of a sign-in keeps the general message", async () => {
  const f = fixture();
  f.login.mockRejectedValue(new ApiError(403, "server sentence", "OTHER"));
  f.submit();
  await vi.waitFor(() => expect(f.button.disabled).toBe(false));
  expect(f.error.textContent).toBe(makeT("en")("login.errUnknown"));
});
