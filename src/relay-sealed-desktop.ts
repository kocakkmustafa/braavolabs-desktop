/**
 * ONY-15: sealed companion sessions on the desktop. OFF unless the build has
 * VITE_BRAAVO_SEALED_RELAY=1 (and the host BRAAVO_SEALED_RELAY=1).
 *
 * The identity key stays in the native host: the webview can only have an
 * agreement statement for a session signed. Which phones may read is decided
 * by the owner in the panel here, never by the server.
 */
import { apiFetch, ApiError } from "./client";
import type { Config } from "./config";
import { createEnrollCode, notConnected } from "./enroll-code";
import type { RelayTransport, SessionGone } from "./relay-bridge";
import type { SessionEventInput, SessionRegistration } from "./relay-protocol";
import { fingerprint, isPhoneKid, isPublicKey, isSealedPayload, type SealedPeer } from "./relay-sealed-core";
import { SealedHost, type SealedApprovals } from "./relay-sealed-host";
import { nobleSealedCrypto } from "./relay-sealed-noble";
import { sealedTexts } from "./relay-sealed-texts";
import type { Locale } from "./i18n";

export type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
type Store = Pick<Storage, "getItem" | "setItem">;
type Fetch = NonNullable<Parameters<typeof apiFetch>[1]>["fetchImpl"];
export interface SealedComputer { computerId: string; keyId: string; publicKey: string }
export type PhoneRow = SealedPeer & { state: "asking" | "allowed" };

const TIMEOUT_MS = 10_000;
const MAX_ROWS = 64;

export const desktopSealedCrypto = nobleSealedCrypto({
  random: length => globalThis.crypto.getRandomValues(new Uint8Array(length)),
  encode: text => new TextEncoder().encode(text),
  decode: bytes => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
});
export const markOf = (row: { publicKey: string }): string => fingerprint(desktopSealedCrypto, row.publicKey);

/** The phones allowed on this computer. The computer id is derived from workspace, user and key, so another account has another list. Entries of paired keys (`device.…`) from before the lasting key count for nothing. */
export class DesktopPhones {
  private readonly at: string;
  constructor(private readonly store: Store, computerId: string, private readonly changed: () => void = () => {}) {
    this.at = `bv.relay.phones.${computerId}`;
  }
  /** An unreadable list allows nobody. */
  list(): PhoneRow[] {
    try {
      const rows: unknown = JSON.parse(this.store.getItem(this.at) ?? "[]");
      return Array.isArray(rows)
        ? rows.filter((r): r is PhoneRow => isPhoneKid(r?.kid) && isPublicKey(r.publicKey) && (r.state === "asking" || r.state === "allowed")) : [];
    } catch { return []; }
  }
  private save(rows: PhoneRow[]) { this.store.setItem(this.at, JSON.stringify(rows)); this.changed(); }
  allowed(kid: string): string | undefined { return this.list().find(r => r.kid === kid && r.state === "allowed")?.publicKey; }
  /** A new key of a known phone asks again; the allowed key stays as it was. */
  ask(peer: SealedPeer, live: ReadonlySet<string> = new Set()): void {
    if (!isPhoneKid(peer.kid)) return;
    const rows = this.list();
    if (rows.some(r => r.kid === peer.kid && r.publicKey === peer.publicKey)) return;
    // The oldest question goes first, then the oldest phone, never one that is in use (the server names at most eight):
    // every new sign-in of a phone is a new entry, and a dropped one asks again.
    while (rows.length >= MAX_ROWS) {
      const question = rows.findIndex(r => r.state === "asking" && !live.has(r.kid));
      rows.splice(Math.max(0, question >= 0 ? question : rows.findIndex(r => !live.has(r.kid))), 1);
    }
    this.save([...rows, { kid: peer.kid, publicKey: peer.publicKey, state: "asking" }]);
  }
  allow(row: SealedPeer): void { this.save([...this.list().filter(r => r.kid !== row.kid), { kid: row.kid, publicKey: row.publicKey, state: "allowed" }]); }
  remove(row: SealedPeer): void { this.save(this.list().filter(r => !(r.kid === row.kid && r.publicKey === row.publicKey))); }
}

export interface SealedTransportOptions {
  cfg: Config;
  computer: SealedComputer;
  sign(input: { sessionId: string; agreementPub: string; epoch: number }): Promise<string>;
  phones: Pick<DesktopPhones, "allowed" | "ask">;
  /** The server does not know the lasting keys of phones yet, so no phone can join. Told once. */
  onOldServer?(): void;
  /** Relay commands v2: the host answers for messages it drops, and the receipt of the Stop that ends a session is still sealed. Default off. */
  receipts?: boolean;
  fetchImpl?: Fetch;
}

/** With receipts on, how long an ended session can still seal what is on its way (the receipt of the Stop). It takes no command. */
export const LAST_WORDS_MS = 10_000;
const START_RETRY_MS = 1_000;
const START_RETRY_MAX_MS = 60_000;

/**
 * A RelayTransport whose content the relay cannot read. It wraps the plain
 * transport (built with `sealed: true`), which keeps doing requests, streams
 * and login. There is no way back to a readable session: when a session cannot
 * be sealed, starting it fails.
 */
export function sealTransport(plain: RelayTransport, o: SealedTransportOptions): RelayTransport {
  const hosts = new Map<string, SealedHost>();
  /** The open questions outlive a new listener of the same session. */
  const questions = new Map<string, SealedApprovals>();
  /** One listener per session: listening again ends the one before. */
  const listeners = new Map<string, () => void>();
  let toldOld = false;
  const { computerId, keyId } = o.computer;
  const kid = `executor.${computerId}.${keyId}`;
  const api = (path: string, init: { method?: string; body?: unknown } = {}) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      apiFetch(path, { ...init, cfg: o.cfg, fetchImpl: o.fetchImpl }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("relay request timed out")), TIMEOUT_MS); }),
    ]).finally(() => clearTimeout(timer));
  };
  const path = (id: string, end: string) => `/relay/sessions/${encodeURIComponent(id)}/${end}`;

  const subscribeCommands: RelayTransport["subscribeCommands"] = (sessionId, onCmd, options = {}) => {
    listeners.get(sessionId)?.();
    for (const id of questions.keys()) if (id !== sessionId) questions.delete(id);
    const approvals: SealedApprovals = questions.get(sessionId) ?? new Map();
    questions.set(sessionId, approvals);
    let over = false;
    let detach = () => {};
    let retry: ReturnType<typeof setTimeout> | undefined;
    let lastWords: ReturnType<typeof setTimeout> | undefined;
    /** Named by the server with every list of phones; NaN from one that does not name it. */
    let serverTime: number | undefined;
    const deaf = () => {
      over = true;
      clearTimeout(retry);
      detach();
    };
    const close = () => {
      deaf();
      clearTimeout(lastWords);
      host.stop();
      if (listeners.get(sessionId) === close) listeners.delete(sessionId);
      if (hosts.get(sessionId) === host) hosts.delete(sessionId);
    };
    const finish = (why: SessionGone) => {
      if (over) return;
      if (o.receipts && why === "done") {
        deaf();
        lastWords = setTimeout(close, LAST_WORDS_MS);
        (lastWords as { unref?: () => void }).unref?.();
      } else close();
      options.onGone?.(why);
    };
    const host: SealedHost = new SealedHost({
      sessionId, crypto: desktopSealedCrypto,
      identity: {
        kid,
        // The host builds and signs the statement itself; the text built here only says what to name in it.
        sign(statement) {
          const [, , agreementPub, session, epoch] = statement.split("\n");
          return o.sign({ sessionId: session, agreementPub, epoch: Number(epoch) });
        },
      },
      allowed: id => o.phones.allowed(id),
      onUnknownPhone: (peer, live) => o.phones.ask(peer, live),
      async post(frame) { await api(path(sessionId, "events"), { method: "POST", body: frame }); },
      async peers() {
        const res = await api(path(sessionId, "sealed-peers"));
        serverTime = Date.parse(String(res?.now));
        if (res?.host?.kid !== kid || !Array.isArray(res.phones)) throw new ApiError(404, "Invalid sealed session");
        if (Object.hasOwn(res, "you")) return res.phones as SealedPeer[];
        if (!toldOld) { toldOld = true; o.onOldServer?.(); }
        return [];
      },
      serverTime: () => serverTime,
      onCommand: onCmd,
      receipts: o.receipts,
      approvals,
      // The computer's key no longer counts: nothing more is sealed, but a Stop or a No must still arrive.
      onEnd: () => { if (!over) options.onGone?.("auth"); },
    });
    hosts.set(sessionId, host);
    listeners.set(sessionId, close);
    // Listen at once: a Stop must arrive even while the first key frame has not.
    detach = plain.subscribeCommands(sessionId, raw => {
      if (isSealedPayload(raw)) void host.receive(raw);
      else host.readable(raw as Record<string, unknown>);
    }, { ...options, onGone: finish });
    if (over) detach();
    // Only the command stream says that the session is over. Sealing that cannot start, for example because the
    // server switched it off, is tried again and never costs the owner the Stop.
    const begin = (delayMs: number) => {
      host.start().catch(() => {
        if (over) return;
        retry = setTimeout(() => begin(Math.min(delayMs * 2, START_RETRY_MAX_MS)), delayMs);
        (retry as { unref?: () => void }).unref?.();
      });
    };
    begin(START_RETRY_MS);
    return close;
  };

  return {
    ...plain,
    async register(reg: SessionRegistration) {
      // No label and no folder: they would be readable.
      const res = await api("/relay/sessions", { method: "POST", body: { surface: reg.surface, sealed: { computerId, keyId } } });
      if (typeof res?.sessionId !== "string" || !res.sessionId.trim()) throw new ApiError(502, "Invalid relay registration response");
      if (res.sealed !== true) {
        try { await plain.postEvent(res.sessionId, { type: "status", state: "ended" }); } catch { /* it expires by itself */ }
        throw new ApiError(501, "This server cannot seal relay sessions");
      }
      return { sessionId: res.sessionId };
    },
    async postEvent(sessionId: string, ev: SessionEventInput) {
      if (ev.type === "status") return plain.postEvent(sessionId, ev);
      const host = hosts.get(sessionId);
      if (!host) throw new Error("sealed session is not open");
      if (ev.type === "approval-request") return plain.postEvent(sessionId, await host.approval(ev.actionId, ev.kind, ev.dialogText) as SessionEventInput);
      return host.event(ev);
    },
    subscribeCommands,
  };
}

/**
 * Settings part: this computer's letters, the phones that ask, and the way to forget this computer. `forgotten`: its key
 * signs nothing any more, so a running session has to end.
 */
export function mountSealedRelay(invoke: Invoke, locale: () => Locale, store: Store, alive: () => boolean, t: Parameters<typeof createEnrollCode>[0]["t"], forgotten: () => void) {
  const element = document.createElement("div");
  element.className = "sealed-relay";
  const line = (text: string) => {
    const p = document.createElement("div");
    p.className = "set-sub";
    p.textContent = text;
    element.append(p);
    return p;
  };
  let shown: { computer: SealedComputer; phones: DesktopPhones } | undefined;
  /** Connecting this computer: there while a start needs it, and gone with the next start. */
  let code: ReturnType<typeof createEnrollCode> | undefined;
  let connected = true;
  /** The right code came after the start had ended: Companion starts only with a new press, so the screen says so. */
  let pressAgain = false;
  /** The server of the running session is too old to let a phone in. */
  let oldServer = false;
  let starting = false;
  let forgetting = false;
  /** What became of the last wish to forget this computer. */
  let said = "";
  const forget = document.createElement("button");
  forget.type = "button";
  forget.className = "set-btn";
  forget.textContent = t("computer.work.forget");
  forget.addEventListener("click", () => void forgetHere());
  const draw = () => {
    if (!alive()) return;
    const text = sealedTexts(locale());
    element.replaceChildren();
    line(text.on);
    if (!connected) line(t("callerGrants.hereNot")).setAttribute("role", "status");
    if (code) element.append(code.element);
    if (pressAgain) line(text.again).setAttribute("role", "status");
    if (said) line(said).setAttribute("role", "status");
    if (oldServer) line(text.old).setAttribute("role", "status");
    phoneRows(text);
    if (connected) element.append(forget); // without a key there is nothing to forget
  };
  const phoneRows = (text: ReturnType<typeof sealedTexts>) => {
    if (!shown) return;
    line(`${text.computer}: ${markOf(shown.computer)}`);
    const { phones } = shown;
    for (const row of phones.list()) {
      const p = line(`${row.state === "asking" ? text.asks : text.may}: ${markOf(row)} `);
      const button = (label: string, act: () => void) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "set-btn";
        b.textContent = label;
        b.setAttribute("aria-label", `${label}: ${markOf(row)}`);
        b.addEventListener("click", act);
        p.append(b);
      };
      if (row.state === "asking") button(text.allow, () => phones.allow(row));
      button(text.remove, () => phones.remove(row));
    }
    if (phones.list().some(r => r.state === "asking")) line(text.compare);
  };
  draw();
  /** Asks natively. Not while a start or a code is on its way: that could make the key again. */
  async function forgetHere() {
    if (forgetting || starting || code?.busy() || !alive()) return;
    forgetting = forget.disabled = true;
    let left: unknown;
    try { left = await invoke("computer_executor_forget", { ts: Date.now() }); }
    catch (e) { left = /in progress/.test(String(e)) ? "busy" : "failed"; }
    forgetting = forget.disabled = false;
    if (left === null || !alive()) return; // null: the user said no
    said = t(`computer.work.${{ removed: "forgotten", nothing: "noKey", unconfirmed: "forgetLater", busy: "busy" }[String(left)] ?? "forgetFailed"}`);
    if (left === "removed" || left === "nothing" || left === "unconfirmed") {
      code?.dispose();
      code = shown = undefined;
      pressAgain = false;
      connected = left === "unconfirmed"; // asking again finishes it, so the button stays
      forgotten();
    }
    draw();
  }
  /** This computer's key, or null while it is not connected. */
  const identity = async () => {
    try { return { got: await invoke("relay_sealed_identity") as SealedComputer | null }; }
    catch (e) { if (notConnected(e)) return null; throw e; }
  };
  /** Connects only by a yes to the native question. False: nothing was connected, or the server wants the code first. */
  const connect = async () => {
    let yes = false;
    let late = false;
    shown = undefined; // the key of before no longer counts
    connected = false;
    code = createEnrollCode({ t, invoke, now: Date.now, connected: () => { yes = connected = true; pressAgain = late; draw(); } });
    draw();
    await code.connect();
    late = true;
    return yes;
  };
  async function begin(plain: RelayTransport, cfg: Config, current: () => boolean, receipts: boolean): Promise<RelayTransport | null> {
    code?.dispose();
    code = undefined;
    pressAgain = oldServer = false;
    said = "";
    draw();
    let found = await identity();
    if (!found) {
      if (!current() || !await connect() || !current()) return null;
      found = await identity();
      if (!found) return null;
    }
    connected = true;
    const { got } = found;
    if (!got || !isPublicKey(got.publicKey)) throw new Error("this computer has no key");
    const phones = new DesktopPhones(store, got.computerId, draw);
    shown = { computer: got, phones };
    draw();
    return sealTransport(plain, {
      cfg, computer: got, phones, receipts,
      onOldServer: () => { if (current()) { oldServer = true; draw(); } },
      sign: async input => await invoke("relay_sealed_sign", { computerId: got.computerId, ...input }) as string,
    });
  }
  return {
    element,
    /**
     * Seals `plain`. A computer that is not connected is never connected silently: the native question comes first,
     * and null means that nothing was started. `current` ends with the window, the account that asked or a Stop.
     */
    async seal(plain: RelayTransport, cfg: Config, current: () => boolean, receipts = false): Promise<RelayTransport | null> {
      if (forgetting || code?.busy()) return null; // an answer is still on the way
      starting = true;
      try { return await begin(plain, cfg, current, receipts); } finally { starting = false; }
    },
  };
}
