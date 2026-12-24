import { rememberHistoryIdentity } from "../sessions";
import { randomUUID } from "node:crypto";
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
const functions = ["renderLogin", "plainDigits", "renderSecondStep", "mapLoginErrorText"].map(name => {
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
  replaceChildren(...children: Element[]) { this.children = children; }
  focus() { Element.focused = this; }
  static focused: Element | undefined;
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
  const secondStep = vi.fn(); const dropSecondStep = vi.fn(async () => {}); const logout = vi.fn(async () => {});
  const accountStore = vi.fn(); const cfg: Config = { apiUrl: "https://api.braavolabs.com/api/v1" };
  const ui = runInNewContext(`let readDraft=null, keptDraft=null;\n${compiled}\n({renderLogin,mapLoginErrorText});`, {
    ...clientModule, ...sessionModule, el, document: { createTextNode: (text: string) => el("text", "", text) },
    rememberHistoryIdentity, runWorkspaceTeardown() {}, initReducedMotion() {}, languageSelector: () => el("select"), themeSelector: () => el("select"), login, logout, secondStep, dropSecondStep, saveApiUrl, AbortController,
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
  return { ...ui, deps, nodes, form, button, error, field, submit, login, logout, secondStep, dropSecondStep, saveApiUrl, persist, renderWorkspace, cfg, accountStore };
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

describe("the code at sign-in", () => {
  /** The form after a right password on a server that asks for a code. */
  async function asked(locale: Locale = "en") {
    const f = fixture(locale); const t = makeT(locale);
    f.login.mockRejectedValue(new ApiError(403, "server sentence", "SECOND_STEP_REQUIRED"));
    f.field("login-email").value = "a@example.invalid";
    f.field("login-password").value = randomUUID();
    f.submit();
    await vi.waitFor(() => expect(f.nodes.some(node => node.id === "login-code")).toBe(true));
    await vi.waitFor(() => expect(f.button.disabled).toBe(false));
    const wrap = f.nodes.find(node => node.className === "login-wrap")!;
    const input = f.field("login-code"), error = f.field("login-code-error");
    const form = wrap.children[0];
    const part = (cls: string) => form.children.find(node => node.className === cls)!;
    const send = part("login-btn"), [other, back] = part("login-more").children;
    const label = part("field").children[0];
    const enter = async (value: string) => {
      input.value = value; form.fire("submit");
      await vi.waitFor(() => expect(send.disabled).toBe(false));
    };
    return { ...f, t, wrap, input, stepError: error, step: form, send, other, back, label, enter };
  }
  const refused = (status: number, code?: string) => new ApiError(status, "PRIVATE_RAW_SERVER_DETAIL", code);

  it("asks in one field that the keyboard and a password manager understand, with the focus in it", async () => {
    const f = await asked();
    expect(f.wrap.children).toEqual([f.step]);
    expect(f.input).toMatchObject({ type: "text", inputMode: "numeric", autocomplete: "one-time-code", dir: "ltr" });
    expect(f.label).toMatchObject({ htmlFor: "login-code", textContent: "6-digit code" });
    expect(f.input.attributes["aria-describedby"]).toContain("login-code-error");
    // Nothing on the way may change what was typed.
    expect(f.input).toMatchObject({ spellcheck: false, attributes: { autocorrect: "off", autocapitalize: "off" } });
    expect(f.stepError.attributes.role).toBe("alert");
    expect(Element.focused).toBe(f.input);
    expect(f.field("login-password").value).toBe("");
    expect(f.cfg.token).toBeUndefined(); expect(f.persist).not.toHaveBeenCalled(); expect(f.renderWorkspace).not.toHaveBeenCalled();
  });

  it("sends the six digits once and signs in only with the session of the server", async () => {
    const f = await asked(), response = delayed<{ token: string; refreshToken: string }>();
    f.secondStep.mockReturnValue(response.promise);
    f.input.value = "123 456"; f.step.fire("submit"); f.step.fire("submit");
    expect(f.secondStep).toHaveBeenCalledExactlyOnceWith(f.cfg, "123456", expect.anything());
    expect(f.send.disabled && f.other.disabled).toBe(true); expect(f.back.disabled).toBe(false);
    expect(f.cfg.token).toBeUndefined();
    const session = { token: randomUUID(), refreshToken: randomUUID() };
    response.resolve(session);
    await vi.waitFor(() => expect(f.renderWorkspace).toHaveBeenCalledOnce());
    expect(f.cfg).toMatchObject(session);
    expect(f.persist).toHaveBeenCalledExactlyOnceWith(f.cfg);
    expect(f.input.value).toBe(""); expect(f.accountStore).not.toHaveBeenCalled();
  });

  it.each(["١٢٣٤٥٦", "۱۲۳۴۵۶", "१२३४५६", "１２３４５６", "123-456"])("reads %s as six digits", async typed => {
    const f = await asked(); f.secondStep.mockRejectedValue(refused(400, "SECOND_STEP_WRONG"));
    await f.enter(typed);
    expect(f.secondStep.mock.calls[0][1]).toBe("123456");
  });

  it("does not send fewer digits or nothing", async () => {
    const f = await asked();
    for (const typed of ["", "12345", "1234567", "abcdef"]) {
      await f.enter(typed);
      expect(f.stepError.textContent).toBe(f.t("login.needCode")); expect(f.input.attributes["aria-invalid"]).toBe("true");
    }
    f.input.fire("input");
    expect(f.stepError.style.display).toBe("none"); expect(f.input.attributes["aria-invalid"]).toBe("false");
    f.other.fire("click"); await f.enter("  ");
    expect(f.stepError.textContent).toBe(f.t("login.needRecovery"));
    expect(f.secondStep).not.toHaveBeenCalled();
  });

  it("takes a recovery code as text, and goes back to six digits", async () => {
    const f = await asked(); f.secondStep.mockRejectedValue(refused(400, "SECOND_STEP_WRONG"));
    f.input.value = "12"; f.other.fire("click");
    expect(f.input).toMatchObject({ inputMode: "text", autocomplete: "off", value: "" });
    expect([f.label.textContent, f.other.textContent]).toEqual(["Recovery code", "Use the 6-digit code"]);
    expect(Element.focused).toBe(f.input);
    const code = randomUUID(); await f.enter(` ${code} `);
    expect(f.secondStep.mock.calls[0][1]).toBe(code);
    f.other.fire("click");
    expect(f.input).toMatchObject({ inputMode: "numeric", autocomplete: "one-time-code" });
  });

  it("a wrong code is said, cleared and asked again", async () => {
    const f = await asked(); f.secondStep.mockRejectedValue(refused(400, "SECOND_STEP_WRONG"));
    Element.focused = undefined; await f.enter("123456");
    expect(f.stepError).toMatchObject({ textContent: f.t("login.codeWrong"), style: { display: "block" } });
    expect(f.input.value).toBe(""); expect(f.input.attributes["aria-invalid"]).toBe("true"); expect(Element.focused).toBe(f.input);
    expect(f.dropSecondStep).not.toHaveBeenCalled();
  });

  it.each([["SECOND_STEP_EXPIRED", 400, "login.codeExpired"], ["ACCOUNT_CLOSED", 403, "login.errClosed"]] as const)("%s goes back to the start with a sentence", async (code, status, key) => {
    const f = await asked(); f.secondStep.mockRejectedValue(refused(status, code));
    await f.enter("123456");
    expect(f.wrap.children).toEqual([f.form]);
    expect(f.error).toMatchObject({ textContent: f.t(key), style: { display: "block" } });
    expect(f.field("login-email").value).toBe("a@example.invalid");
    expect(f.dropSecondStep).toHaveBeenCalledOnce();
    expect(f.cfg.token).toBeUndefined();
  });

  it("too many tries from this address: only wait, no recovery code, and what was typed stays", async () => {
    const f = await asked(); f.secondStep.mockRejectedValue(refused(429));
    await f.enter("123456");
    expect(f.stepError.textContent).toBe(f.t("login.errRateLimited"));
    expect(Element.focused).toBe(f.input); expect(f.input.value).toBe("123456");
    for (const locale of LOCALES) expect(makeT(locale)("login.errRateLimited")).not.toBe(makeT(locale)("login.codeTooMany"));
  });

  it("too many codes for this sign-in offers the recovery code", async () => {
    const f = await asked(); f.secondStep.mockRejectedValue(refused(429, "SECOND_STEP_TOO_MANY"));
    await f.enter("123456");
    expect(f.stepError.textContent).toBe(f.t("login.codeTooMany")); expect(Element.focused).toBe(f.other);
    f.other.fire("click"); await f.enter(randomUUID());
    expect(f.stepError.textContent).toBe(f.t("login.errRateLimited"));
    expect(f.wrap.children).toEqual([f.step]);
  });

  it.each([
    [new TypeError("PRIVATE_RAW_NETWORK_DETAIL"), "login.errNetwork"], [refused(503), "login.errUnavailable"],
    [refused(400), "login.errUnknown"], [refused(401), "login.errUnknown"],
  ])("without an answer about the code (%s) the question and the typed code stay", async (failure, key) => {
    const f = await asked(); f.secondStep.mockRejectedValue(failure);
    await f.enter("123456");
    expect(f.stepError.textContent).toBe(f.t(key)); expect(f.stepError.textContent).not.toContain("PRIVATE_RAW");
    expect(f.input.value).toBe("123456"); expect(f.wrap.children).toEqual([f.step]);
    expect(f.input.attributes["aria-invalid"]).toBe("false");
  });

  it("back returns to the start, ends the question and lets the person sign in again", async () => {
    const f = await asked(); f.back.fire("click");
    expect(f.wrap.children).toEqual([f.form]); expect(f.dropSecondStep).toHaveBeenCalledOnce();
    expect(f.error.style.display).toBe("none"); expect(Element.focused).toBe(f.field("login-password"));
    f.login.mockResolvedValue({ token: randomUUID() }); f.submit();
    await vi.waitFor(() => expect(f.renderWorkspace).toHaveBeenCalledOnce());
  });

  it("back works while a code is on its way: the request stops, a late refusal is not shown, a new sign-in works", async () => {
    const f = await asked(); let signal!: AbortSignal;
    f.secondStep.mockImplementation((_cfg, _code, o) => new Promise((_done, fail) => {
      signal = o.signal; signal.addEventListener("abort", () => fail(refused(400, "SECOND_STEP_EXPIRED")));
    }));
    f.input.value = "123456"; f.step.fire("submit"); f.back.fire("click");
    expect(signal.aborted).toBe(true); expect(f.dropSecondStep).toHaveBeenCalledOnce();
    expect(f.wrap.children).toEqual([f.form]);
    await vi.waitFor(() => expect(f.send.disabled).toBe(false));
    expect(f.error.style.display).toBe("none"); expect(Element.focused).toBe(f.field("login-password"));
    f.login.mockResolvedValue({ token: randomUUID() }); f.submit();
    await vi.waitFor(() => expect(f.renderWorkspace).toHaveBeenCalledOnce());
    expect(f.logout).not.toHaveBeenCalled();
  });

  it("a session that came just before back is taken out again, and the next sign-in waits for that", async () => {
    const f = await asked(), response = delayed<object>(), out = delayed<void>();
    f.secondStep.mockReturnValue(response.promise); f.logout.mockReturnValue(out.promise);
    f.input.value = "123456"; f.step.fire("submit"); f.back.fire("click");
    const session = { token: randomUUID(), refreshToken: randomUUID() };
    response.resolve(session);
    await vi.waitFor(() => expect(f.logout).toHaveBeenCalledExactlyOnceWith({ apiUrl: f.cfg.apiUrl, ...session }));
    expect(f.cfg.token).toBeUndefined(); expect(f.persist).not.toHaveBeenCalled(); expect(f.renderWorkspace).not.toHaveBeenCalled();
    f.login.mockClear(); f.submit(); expect(f.login).not.toHaveBeenCalled();
    out.resolve(); await vi.waitFor(() => expect(f.send.disabled).toBe(false));
    f.submit(); expect(f.login).toHaveBeenCalledOnce();
  });

  it("back rests once the server has given the session", async () => {
    const f = await asked(), stored = delayed<void>();
    f.secondStep.mockResolvedValue({ token: randomUUID() }); f.persist.mockReturnValue(stored.promise);
    f.input.value = "123456"; f.step.fire("submit");
    await vi.waitFor(() => expect(f.persist).toHaveBeenCalledOnce());
    expect(f.back.disabled).toBe(true);
    stored.resolve(); await vi.waitFor(() => expect(f.renderWorkspace).toHaveBeenCalledOnce());
  });

  it("an answer without a session, or one that cannot be stored, is no sign-in", async () => {
    for (const broken of [true, false]) {
      const f = await asked();
      f.secondStep.mockResolvedValue(broken ? {} : { token: randomUUID() });
      if (!broken) f.persist.mockRejectedValue(new Error("private detail"));
      await f.enter("123456");
      expect(f.wrap.children).toEqual([f.form]); expect(f.error.textContent).toBe(f.t("login.errUnavailable"));
      expect(f.cfg.token).toBeUndefined(); expect(f.renderWorkspace).not.toHaveBeenCalled();
    }
  });

  it("a late answer after another sign-in changes nothing", async () => {
    const f = await asked(), response = delayed<{ token: string }>();
    f.secondStep.mockReturnValue(response.promise);
    f.input.value = "123456"; f.step.fire("submit");
    const other = randomUUID(); f.cfg.token = other;
    response.resolve({ token: randomUUID() });
    await vi.waitFor(() => expect(f.send.disabled).toBe(false));
    expect(f.cfg.token).toBe(other); expect(f.persist).not.toHaveBeenCalled(); expect(f.renderWorkspace).not.toHaveBeenCalled();
  });

  it("a server without the second step never shows it", async () => {
    const f = fixture(); f.login.mockResolvedValue({ token: randomUUID() }); f.submit();
    await vi.waitFor(() => expect(f.renderWorkspace).toHaveBeenCalledOnce());
    expect(f.nodes.some(node => node.id === "login-code")).toBe(false);
    expect(f.secondStep).not.toHaveBeenCalled(); expect(f.dropSecondStep).not.toHaveBeenCalled();
  });

  it.each(LOCALES)("%s has its own words for every sentence", locale => {
    const t = makeT(locale), en = makeT("en");
    for (const key of ["codeHint", "codeLabel", "recoveryLabel", "useRecovery", "useCode", "needCode", "needRecovery", "codeWrong", "codeTooMany", "codeExpired", "errEnded"]) {
      expect(t(`login.${key}`)).not.toBe(`login.${key}`);
      if (locale !== "en") expect(t(`login.${key}`), key).not.toBe(en(`login.${key}`));
    }
  });
});

describe("a session that ended elsewhere", () => {
  it("says so on the sign-in view", () => {
    const f = fixture(); const before = f.nodes.length;
    f.renderLogin(f.deps, "ended");
    const shown = f.nodes.slice(before).find(node => node.className === "login-error")!;
    expect(shown).toMatchObject({ textContent: makeT("en")("login.errEnded"), style: { display: "block" } });
  });

  /** The two real pieces of ui.ts that keep the text and give it back, around one shared variable. */
  function drafts() {
    const workspace = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "mountWorkspace") as ts.FunctionDeclaration;
    const giveBack = workspace.body!.statements.filter(node => node.getText(source).includes("keptDraft")).map(node => node.getText(source)).join("\n");
    const keep = functions.split("\n").find(line => line.includes("keptDraft ="))!;
    const code = ts.transpileModule(`let keptDraft = null;
      ({ leave: (reason, readDraft) => { ${keep} }, open: (draftOwner) => { const ta = { value: "", dispatchEvent() {} }; ${giveBack}; return ta.value; } });`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    return runInNewContext(code, { Event }) as { leave(reason: string | undefined, read: () => unknown): void; open(owner: string | null): string };
  }

  it("gives the written text back to the same account once, and never to another", () => {
    const written = () => ({ owner: "A", text: "half a sentence" });
    const same = drafts(); same.leave("ended", written);
    expect(same.open("A")).toBe("half a sentence"); expect(same.open("A")).toBe("");
    const other = drafts(); other.leave("ended", written);
    expect(other.open("B")).toBe(""); expect(other.open("A")).toBe("");
    const unknown = drafts(); unknown.leave("ended", () => null);
    expect(unknown.open(null)).toBe("");
    for (const reason of [undefined, "closed"]) {
      const left = drafts(); left.leave(reason, written);
      expect(left.open("A")).toBe("");
    }
  });
});
