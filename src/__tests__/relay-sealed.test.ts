/**
 * ONY-15: the desktop's sealed companion session (noble primitives) against the
 * fixed vectors of the platform contract and against a stand-in relay that keeps
 * the server's contract. The phone is the phone app's own engine. The same path
 * with the real server is the platform's relay-sealed-cli.db.test.ts: the CLI
 * and the desktop share core and host byte for byte.
 */
import { createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../config";
import { LOCALES } from "../i18n";
import { RelayBridge, type BridgeHandlers } from "../relay-bridge";
import {
  commandContext, derive, eventAuthContext, eventDigest, eventMac, fromB64u, open,
  parseSealed, seal, toB64u, verifyBinding, wrapContext, wrapFor, type SealedFrame, type SealedKeyFrame, type SealedPeer,
} from "../relay-sealed-core";
import { DesktopPhones, desktopSealedCrypto as c, markOf, sealTransport } from "../relay-sealed-desktop";
import { sealedTexts } from "../relay-sealed-texts";
import { createRelayTransport } from "../relay-transport";
import { SealedPhone, type ShownEvent } from "./relay-sealed-phone";

const vectors = JSON.parse(readFileSync(join(__dirname, "fixtures/sealed-v1.json"), "utf8"));

function identity(kid: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = publicKey.export({ format: "jwk" });
  return {
    kid, publicKey: "04" + Buffer.from(x!, "base64url").toString("hex") + Buffer.from(y!, "base64url").toString("hex"),
    sign: vi.fn(async (s: string) => sign("sha256", Buffer.from(s), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")),
  };
}
type Identity = ReturnType<typeof identity>;

const COMPUTER = randomUUID();
const phoneKid = () => `phone.${randomUUID()}.${randomUUID()}`;
const wait = async (ok: () => boolean) => { await vi.waitFor(() => { if (!ok()) throw new Error("not yet"); }, { timeout: 3000, interval: 5 }); };

/** The relay: stores and forwards. `events` is what a curious operator can read. */
class Relay {
  sessionId = `sess_${randomUUID()}`;
  events: any[] = [];
  commands: any[] = [];
  phones: SealedPeer[] = [];
  registered: any[] = [];
  sealing = true;
  peersStatus = 200;
  failEvents = 0;
  /** A server from before the lasting key answers without `you`. */
  old = false;
  /** How many of the next posts are refused because a reader is gone. */
  readersChanged = 0;
  onEvent: ((e: any) => void) | undefined;
  private readers = new Set<(chunk: string) => void>();
  constructor(readonly hostKid: string) {}

  fetch = async (url: string, init: any = {}): Promise<any> => {
    const json = (status: number, body: unknown) => ({ status, ok: status < 300, statusText: String(status), headers: new Headers(), json: async () => body });
    const at = new URL(url);
    if (init.method === "POST" && at.pathname.endsWith("/relay/sessions")) {
      this.registered.push(JSON.parse(init.body));
      return json(201, { sessionId: this.sessionId, ...(this.sealing ? { sealed: true } : {}) });
    }
    if (at.pathname.endsWith("/sealed-peers")) return json(this.peersStatus, { host: { kid: this.hostKid }, phones: this.phones, ...(this.old ? {} : { you: null }), now: new Date().toISOString() });
    if (at.pathname.endsWith("/events") && this.readersChanged > 0) { this.readersChanged--; return json(409, { error: "refused", code: "SEALED_READERS_CHANGED" }); }
    if (at.pathname.endsWith("/events") && this.failEvents > 0) { this.failEvents--; return json(503, { error: "busy" }); }
    if (at.pathname.endsWith("/events")) { this.push(JSON.parse(init.body)); return json(202, { success: true }); }
    if (at.pathname.endsWith("/commands") && !init.method?.match(/POST/)) {
      expect(at.searchParams.get("include")).toBe("sealed");
      const relay = this;
      let send!: (s: string) => void;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          send = s => controller.enqueue(new TextEncoder().encode(s));
          relay.readers.add(send);
          for (const cmd of relay.commands) send(relay.frame(cmd));
          init.signal?.addEventListener("abort", () => { relay.readers.delete(send); try { controller.close(); } catch { /* closed */ } });
        },
      });
      return { status: 200, ok: true, headers: new Headers(), body };
    }
    throw new Error("unexpected request " + url);
  };
  push(e: any) {
    const stored = { ...e, sessionId: this.sessionId, seq: this.events.length + 1, ts: new Date().toISOString() };
    this.events.push(stored);
    this.onEvent?.(stored);
  }
  private frame = (cmd: any) => `id: ${cmd.seq}\ndata: ${JSON.stringify(cmd)}\n\n`;
  command(cmd: any) {
    const stored = { ...cmd, sessionId: this.sessionId, seq: this.commands.length + 1, ts: new Date().toISOString() };
    this.commands.push(stored);
    for (const send of this.readers) send(this.frame(stored));
  }
}

function phoneOn(relay: Relay, me: Identity, host: SealedPeer) {
  const shown: ShownEvent[] = [];
  const phone = new SealedPhone({ sessionId: relay.sessionId, crypto: c, me, host, onEvents: e => { shown.push(...e); }, post: async f => relay.command(f) });
  const read = async (events = relay.events) => { for (const e of events) await phone.receive(e); };
  return { phone, shown, read, texts: () => shown.map(s => s.event.summary ?? s.event.dialogText) };
}

describe("fixed vectors of the platform contract", () => {
  const pair = (seedHex: string) => {
    const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), Buffer.from(seedHex, "hex")]), format: "der", type: "pkcs8" });
    const pub = createPublicKey(privateKey).export({ format: "jwk" }).x!;
    return { pub, shared: (theirs: string) => new Uint8Array(diffieHellman({ privateKey, publicKey: createPublicKey({ key: { kty: "OKP", crv: "X25519", x: theirs }, format: "jwk" }) })) };
  };
  const host = pair(vectors.hostAgreementSeedHex);
  const phone = pair(vectors.phoneAgreementSeedHex);
  const { sessionId: S, epoch: E, hostKeyId: H, phoneKeyId: P } = vectors;
  const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
  const content = Buffer.from(vectors.contentKeyHex, "hex");

  it("derives the same keys and seals the same bytes", () => {
    const shared = host.shared(phone.pub);
    expect(shared).toEqual(phone.shared(host.pub));
    const kek = derive(c, shared, S, wrapContext(E, H, P));
    expect(hex(kek)).toBe(vectors.kekHex);
    expect(hex(derive(c, shared, S, commandContext(E, P, H)))).toBe(vectors.commandKdfHex);
    expect(wrapFor(c, kek, content, E, H, P, Buffer.alloc(12, 4))).toEqual(vectors.hostKeyFrame.wraps[0]);
    expect(seal(c, Buffer.from(vectors.commandKdfHex, "hex"), S, "commands", E, P, 1, vectors.command, Buffer.alloc(12, 6))).toEqual(vectors.commandFrame);
    const v = vectors.authenticatedEvent;
    const auth = derive(c, shared, S, eventAuthContext(E, H, P));
    expect(hex(auth)).toBe(v.eventMacHkdfHex);
    const p = JSON.stringify(v.inner);
    const digest = eventDigest(c, S, E, H, 2, p);
    expect(toB64u(digest)).toBe(v.digest);
    expect(eventMac(c, auth, digest)).toBe(v.mac);
    expect(seal(c, content, S, "events", E, H, 2, { p, m: { [P]: v.mac } }, Buffer.alloc(12, 7))).toEqual(v.frame);
    expect(open(c, content, S, "events", v.frame as SealedFrame)).toEqual({ p, m: { [P]: v.mac } });
  });

  it("verifies both bindings and refuses anything else", () => {
    expect(verifyBinding(c, vectors.hostIdentityHex, vectors.hostKeyFrame as SealedKeyFrame, S)).toBe(true);
    expect(verifyBinding(c, vectors.hostIdentityHex, vectors.hostKeyFrame as SealedKeyFrame, S + "x")).toBe(false);
    expect(verifyBinding(c, vectors.hostIdentityHex, vectors.phoneKeyFrame as SealedKeyFrame, S)).toBe(false);
    expect(parseSealed({ ...vectors.eventFrame, sessionId: S, seq: 1, ts: "x" })).toEqual(vectors.eventFrame);
    for (const bad of [{ summary: "x" }, { v: 2 }, { ctr: 0 }, { nonce: "AAAA" }]) expect(parseSealed({ ...vectors.eventFrame, ...bad })).toBeNull();
    expect(() => fromB64u("AB")).toThrow(); // not canonical
  });
});

describe("a sealed session of the desktop", () => {
  let host: Identity, phone: Identity, relay: Relay, phones: DesktopPhones, bridge: RelayBridge;
  const changed = vi.fn();
  const oldServer = vi.fn();
  let handlers: { onSteer: ReturnType<typeof vi.fn>; onApprove: ReturnType<typeof vi.fn>; onReject: ReturnType<typeof vi.fn>; onKill: ReturnType<typeof vi.fn> };
  beforeEach(() => {
    host = identity(`executor.${COMPUTER}.hk1`);
    phone = identity(phoneKid());
    relay = new Relay(host.kid);
    relay.phones = [{ kid: phone.kid, publicKey: phone.publicKey }];
    const stored = new Map<string, string>();
    changed.mockClear();
    oldServer.mockClear();
    phones = new DesktopPhones({ getItem: k => stored.get(k) ?? null, setItem: (k, v) => { stored.set(k, v); } }, COMPUTER, changed);
    handlers = { onSteer: vi.fn(), onApprove: vi.fn(async () => {}), onReject: vi.fn(async () => {}), onKill: vi.fn(async () => {}) };
    const cfg: Config = { apiUrl: "https://braavolabs.com/api/v1", token: randomUUID() };
    bridge = new RelayBridge(sealTransport(createRelayTransport({ cfg, fetchImpl: relay.fetch, sealed: true }), {
      cfg, fetchImpl: relay.fetch, phones, onOldServer: oldServer, computer: { computerId: COMPUTER, keyId: "hk1", publicKey: host.publicKey },
      // The native host builds the text from these three parts and its own key id (relay_sealed.rs).
      sign: ({ sessionId, agreementPub, epoch }) => host.sign(["braavo.relay.agreement.v1", host.kid, agreementPub, sessionId, epoch].join("\n")),
    }), handlers as unknown as BridgeHandlers);
  });
  afterEach(async () => { await bridge.stop(); });

  it("whole path: the owner allows the phone here; text, approval and message pass; the relay sees none of it", async () => {
    phones.ask(phone);
    phones.allow(phones.list()[0]);
    await bridge.start({ surface: "desktop", label: "Private label" });
    await wait(() => relay.events.length > 0);
    const p = phoneOn(relay, phone, host);
    await p.read();
    await wait(() => relay.events.some(e => e.type === "sealed-key" && e.wraps.length === 1));
    await p.read();
    relay.onEvent = e => { void p.phone.receive(e); };
    await bridge.emitAgentTurn("Private plan alpha");
    await bridge.emitApprovalRequest("act-1", "shell.exec", "Private: run it?");
    await wait(() => p.shown.length === 2);
    expect(p.texts()).toEqual(["Private plan alpha", "Private: run it?"]);
    expect(p.phone.dialog(relay.events.at(-1))).toBe("Private: run it?");
    await p.phone.steer({ message: "Private answer beta" });
    await wait(() => handlers.onSteer.mock.calls.length === 1);
    relay.command({ type: "approve", actionId: "act-1" }); // the server's record alone is not a yes
    relay.command({ type: "reject", actionId: "act-0" });
    await wait(() => handlers.onReject.mock.calls.length === 1);
    expect(handlers.onApprove).not.toHaveBeenCalled();
    await p.phone.approve("act-1");
    await wait(() => handlers.onApprove.mock.calls.length === 1);
    relay.command({ type: "kill" });
    await wait(() => handlers.onKill.mock.calls.length === 1);
    expect(JSON.stringify([relay.registered, relay.events, relay.commands])).not.toContain("Private");
    expect(relay.registered).toEqual([{ surface: "desktop", sealed: { computerId: COMPUTER, keyId: "hk1" } }]);
  });

  it("a paired phone that was not allowed here is listed, and gets nothing", async () => {
    await bridge.start({ surface: "desktop" });
    await wait(() => phones.list().length === 1);
    expect(phones.list()[0].state).toBe("asking");
    expect(changed).toHaveBeenCalledOnce();
    await phoneOn(relay, phone, host).read();
    await bridge.emitAgentTurn("not for this phone");
    expect(relay.events.filter(e => e.type === "sealed-key").every(e => e.wraps.length === 0)).toBe(true);
  });

  it("a phone removed on the server: the event goes again in a new epoch, without it", async () => {
    phones.ask(phone);
    phones.allow(phone);
    await bridge.start({ surface: "desktop" });
    await wait(() => relay.events.length > 0);
    const p = phoneOn(relay, phone, host);
    await p.read();
    await wait(() => relay.events.some(e => e.type === "sealed-key" && e.wraps.length === 1));
    await p.read();
    expect(p.phone.getState()).toBe("open");
    const { epoch } = relay.events[0];
    relay.phones = [];
    relay.readersChanged = 1;
    await bridge.emitAgentTurn("after the removal");
    expect(relay.events.at(-1).epoch).toBeGreaterThan(epoch);
    await p.read();
    expect(p.texts()).toEqual([]);
  });

  it("a message whose phone was removed a moment ago is not carried out", async () => {
    phones.ask(phone);
    phones.allow(phone);
    await bridge.start({ surface: "desktop" });
    await wait(() => relay.events.length > 0);
    const p = phoneOn(relay, phone, host);
    await p.read();
    await wait(() => relay.events.some(e => e.type === "sealed-key" && e.wraps.length === 1));
    await p.read();
    relay.phones = [];
    await p.phone.steer({ message: "from the lost phone" });
    await new Promise(r => setTimeout(r, 40));
    expect(handlers.onSteer).not.toHaveBeenCalled();
  });

  it("a paired key is no phone here, and a server from before the lasting key is said once and lets nobody in", async () => {
    const paired = identity(`device.${randomUUID()}.k`);
    phones.ask(paired);
    expect(phones.list()).toEqual([]);
    phones.ask(phone);
    phones.allow(phone);
    relay.old = true;
    await bridge.start({ surface: "desktop" });
    await wait(() => relay.events.length > 0);
    await phoneOn(relay, phone, host).read();
    await new Promise(r => setTimeout(r, 40));
    expect(oldServer).toHaveBeenCalledOnce();
    expect(relay.events.every(e => !e.wraps?.length)).toBe(true);
    relay.command({ type: "kill" });
    await wait(() => handlers.onKill.mock.calls.length === 1);
  });

  it("Stop arrives while the first key frame cannot be posted", async () => {
    relay.failEvents = 1;
    await bridge.start({ surface: "desktop" });
    relay.command({ type: "kill" });
    await wait(() => handlers.onKill.mock.calls.length === 1);
    expect(relay.events).toEqual([]);
    await wait(() => relay.events.some(e => e.type === "sealed-key"));
    relay.command({ type: "reject", actionId: "act-1" });
    await wait(() => handlers.onReject.mock.calls.length === 1);
  });

  it("a server without sealing gets nothing and the start fails", async () => {
    relay.sealing = false;
    await expect(bridge.start({ surface: "desktop" })).rejects.toThrow("cannot seal");
    expect(relay.events).toEqual([expect.objectContaining({ type: "status", state: "ended" })]);
  });
});

describe("the phones allowed on this computer", () => {
  it("one list per computer key; another key under an allowed name only asks; damage allows nobody", () => {
    const map = new Map<string, string>();
    const store = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => { map.set(k, v); } };
    const list = new DesktopPhones(store, "one");
    const kid = phoneKid();
    const real = identity(kid), other = identity(kid);
    list.ask(real);
    list.allow(real);
    list.ask(other);
    expect(list.allowed(real.kid)).toBe(real.publicKey);
    expect(list.list().map(r => r.state)).toEqual(["allowed", "asking"]);
    expect(markOf(real)).toMatch(/^([0-9A-F]{4} ){4}[0-9A-F]{4}$/);
    expect(new DesktopPhones(store, "two").list()).toEqual([]);
    list.remove(real);
    expect(list.allowed(real.kid)).toBeUndefined();
    map.set("bv.relay.phones.one", "{");
    expect(list.list()).toEqual([]);
  });

  it("a list full of allowed phones makes room for a new one, which still has to be allowed; a question goes before a phone", () => {
    const map = new Map<string, string>();
    const list = new DesktopPhones({ getItem: k => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); } }, "full");
    const phones = Array.from({ length: 64 }, () => identity(phoneKid()));
    for (const p of phones) { list.ask(p); list.allow(p); }
    const next = identity(phoneKid()), later = identity(phoneKid());
    list.ask(next);
    expect(list.list()).toHaveLength(64);
    expect(list.allowed(phones[0]!.kid)).toBeUndefined();
    expect(list.allowed(phones[1]!.kid)).toBe(phones[1]!.publicKey);
    expect(list.list().at(-1)).toMatchObject({ kid: next.kid, state: "asking" });
    list.ask(later);
    expect(list.allowed(phones[1]!.kid)).toBe(phones[1]!.publicKey);
    expect(list.list().filter(r => r.state === "asking").map(r => r.kid)).toEqual([later.kid]);
    // One that is in use stays, however old it is, and so does a question of a phone that is there.
    const last = identity(phoneKid());
    list.ask(last, new Set([phones[1]!.kid, later.kid, last.kid]));
    expect(list.allowed(phones[1]!.kid)).toBe(phones[1]!.publicKey);
    expect(list.allowed(phones[2]!.kid)).toBeUndefined();
    expect(list.list().filter(r => r.state === "asking").map(r => r.kid)).toEqual([later.kid, last.kid]);
  });

  it("has every text in every language", () => {
    for (const locale of LOCALES) expect(Object.values(sealedTexts(locale)).every(text => text.length > 0)).toBe(true);
    expect(new Set(LOCALES.map(l => sealedTexts(l).on)).size).toBe(LOCALES.length);
    expect(new Set(LOCALES.map(l => sealedTexts(l).old)).size).toBe(LOCALES.length);
  });
});

describe("receipts inside a sealed session (MOB-07)", () => {
  let bridge: RelayBridge | undefined;
  afterEach(async () => { await bridge?.stop(); bridge = undefined; });
  async function open(receipts: boolean) {
    const host = identity(`executor.${COMPUTER}.hk1`), me = identity(phoneKid());
    const relay = new Relay(host.kid);
    relay.phones = [{ kid: me.kid, publicKey: me.publicKey }];
    const handlers = { onSteer: vi.fn(() => "written"), onApprove: vi.fn(async () => {}), onReject: vi.fn(async () => {}), onKill: vi.fn(async () => "signalled"), currentTurnId: () => null };
    const cfg: Config = { apiUrl: "https://braavolabs.com/api/v1", token: randomUUID() };
    bridge = new RelayBridge(sealTransport(createRelayTransport({ cfg, fetchImpl: relay.fetch, sealed: true, receipts }), {
      cfg, fetchImpl: relay.fetch, phones: { allowed: () => me.publicKey, ask: () => {} }, receipts,
      computer: { computerId: COMPUTER, keyId: "hk1", publicKey: host.publicKey },
      sign: ({ sessionId, agreementPub, epoch }) => host.sign(`braavo.relay.agreement.v1\n${host.kid}\n${agreementPub}\n${sessionId}\n${epoch}`),
    }), handlers as unknown as BridgeHandlers, { receipts });
    await bridge.start({ surface: "desktop" });
    await wait(() => relay.events.length > 0);
    const p = phoneOn(relay, me, host);
    await p.read();
    relay.onEvent = e => { void p.phone.receive(e); };
    await wait(() => p.phone.getState() === "open");
    const told = () => p.shown.filter(s => s.event.type === "command-receipt").map(s => [s.event.commandId, s.event.outcome]);
    return { relay, handlers, phone: p.phone, told, live: bridge };
  }

  it("message and the Stop that ends the session are answered sealed, in one size, and the relay reads none of it", async () => {
    const s = await open(true);
    await s.phone.steer({ message: "go", commandId: "cmd_00000001" });
    await wait(() => s.told().length === 1);
    s.handlers.onKill.mockImplementation(async () => { void s.live.stop(); return "signalled"; });
    s.relay.command({ type: "kill", commandId: "cmd_00000002" });
    await wait(() => s.told().length === 2);
    expect(s.told()).toEqual([["cmd_00000001", "written"], ["cmd_00000002", "signalled"]]);
    expect(JSON.stringify(s.relay.events)).not.toMatch(/command-receipt|cmd_0000|written|signalled/);
    expect(new Set(s.relay.events.filter(e => e.type === "sealed").map(e => e.ct.length)).size).toBe(1);
  });

  it("a message that cannot be carried out because the phones cannot be read is told as certainly not taken", async () => {
    const s = await open(true);
    s.relay.peersStatus = 503;
    await s.phone.steer({ message: "go", commandId: "cmd_00000001" });
    await wait(() => s.told().length === 1);
    expect(s.told()).toEqual([["cmd_00000001", "refused_not_taken"]]);
    expect(s.handlers.onSteer).not.toHaveBeenCalled();
  });

  it("a new time on this computer makes no message old", async () => {
    const s = await open(true);
    const real = Date.now.bind(Date);
    await s.phone.steer({ message: "one", commandId: "cmd_00000001" });
    await wait(() => s.told().length === 1);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + 11 * 60_000);
    try {
      await s.phone.steer({ message: "two", commandId: "cmd_00000002" });
      await wait(() => s.told().length === 2);
    } finally { clock.mockRestore(); }
    expect(s.told()).toEqual([["cmd_00000001", "written"], ["cmd_00000002", "written"]]);
  });

  it("off: nothing is answered", async () => {
    const s = await open(false);
    const before = s.relay.events.length;
    await s.phone.steer({ message: "go", commandId: "cmd_00000001" });
    await wait(() => s.handlers.onSteer.mock.calls.length === 1);
    await new Promise(r => setTimeout(r, 60));
    expect(s.relay.events).toHaveLength(before);
  });
});
