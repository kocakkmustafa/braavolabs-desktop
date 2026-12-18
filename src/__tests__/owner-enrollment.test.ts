import { afterEach, expect, it, vi } from "vitest";
import { mountOwnerEnrollment } from "../owner-enrollment";

class NodeStub {
  children: NodeStub[] = [];
  textContent = "";
  value = "";
  src = "";
  onclick?: () => void;
  constructor(readonly tag: string) {}
  setAttribute() {}
  removeAttribute() { this.src = ""; }
  append(n: NodeStub) { this.children.push(n); }
  replaceChildren() { this.children = []; }
  contains(n: NodeStub) { return this.children.includes(n); }
  querySelectorAll(tag: string) { return this.children.filter(n => n.tag === tag); }
  querySelector(tag: string) { return this.querySelectorAll(tag)[0]; }
}

function fixture(issue?: () => Promise<unknown>, local?: () => Promise<unknown>) {
  vi.useFakeTimers();
  vi.stubGlobal("document", { createElement: (tag: string) => new NodeStub(tag) });
  let relay: string | null = "relay";
  const requests: Record<string,unknown>[] = [];
  const invoke = async (cmd: string, {request}: Record<string,unknown>) => {
    expect(cmd).toBe("owner_pairing");
    const req = request as Record<string,unknown>;
    requests.push(req);
    const expiresAtMs = Date.now() + 10000;
    switch (req.op) {
      case "local": return local?.();
      case "prepare": case "open": case "approve": case "verify": return {expiresAtMs};
      case "issue": return issue ? issue() : {qrText: "BRAAVO-PAIR|1|" + "a".repeat(64),expiresAtMs};
      case "review": return {deviceId:"phone", keyId:"key"};
      case "list": return {devices:[{deviceId:"phone",keyId:"key"}]};
      default: return {};
    }
  };
  const ui = mountOwnerEnrollment(k => k, invoke, () => relay);
  const root = ui.element as unknown as NodeStub;
  const click = async (key: string) => {
    const btn = root.children.find(n => n.textContent === key);
    expect(btn?.onclick).toBeDefined();
    btn!.onclick!();
    await vi.advanceTimersByTimeAsync(0);
  };
  const begin = async () => {
    await click("pair.start");
    const pw = root.querySelector("input");
    pw.value = "example";
    await click("pair.start");
    expect(pw.value).toBe("");
    await click("pair.qr");
  };
  return { ui, root, requests, begin, click, switchRelay: () => { relay = null; ui.reset(); } };
}
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("renders the challenge locally, requires an independent entry and waits for enrollment", async () => {
  const f = fixture();
  await f.begin();
  const img = f.root.querySelector("img");
  expect(img.src).toMatch(/^data:image\/gif/);
  await f.click("pair.review");
  expect(img.src).toBe("");
  const [fp, pw] = f.root.querySelectorAll("input");
  expect([fp.value,pw.value]).toEqual(["",""]);
  fp.value = "e".repeat(64);
  pw.value = "new";
  await f.click("inbox.approve");
  expect(f.requests.at(-1)).toMatchObject({op:"approve",fingerprint:"e".repeat(64),password:"new"});
  expect([fp.value,pw.value]).toEqual(["",""]);
  await f.click("pair.verify");
  f.ui.hide();
  await f.click("pair.list");
  await f.click("pair.revoke");
  expect(f.requests.at(-2)).toMatchObject({op:"revoke",index:0});
  expect(f.root.children[0].textContent).toBe("pair.revoked");
});

it("allows rejection without copying the expected fingerprint", async () => {
  const f = fixture();
  await f.begin();
  await f.click("pair.review");
  f.root.querySelectorAll("input")[1].value = "fresh";
  await f.click("inbox.reject");
  expect(f.requests.at(-2)).toMatchObject({op:"deny",password:"fresh"});
  expect(f.requests.at(-2)).not.toHaveProperty("fingerprint");
  expect(f.root.children[0].textContent).toBe("pair.denied");
});

it.each(["cancel","hide","switch","expiry"])("clears QR and cancels on %s",async reason => {
  const f = fixture();
  await f.begin();
  const img = f.root.querySelector("img");
  if (reason === "cancel") await f.click("panel.cancel");
  else if (reason === "switch") f.switchRelay();
  else if (reason === "hide") f.ui.hide();
  else await vi.advanceTimersByTimeAsync(10001);
  expect(img.src).toBe("");
  expect(f.requests.at(-1)?.op).toBe("cancel");
});

it("ignores a late challenge after a session switch", async () => {
  let resolve!: (v:unknown) => void;
  const f = fixture(() => new Promise(r => { resolve = r; }));
  await f.begin();
  f.switchRelay();
  resolve({qrText:"BRAAVO-PAIR|1|"+"a".repeat(64),expiresAtMs:Date.now()+10000});
  await vi.advanceTimersByTimeAsync(0);
  expect(f.root.children).toHaveLength(0);
  expect(f.requests.map(r => r.op)).toEqual(["prepare","open","issue","cancel"]);
});

it("expires even the initial password prompt", async () => {
  const f = fixture();
  await f.click("pair.start");
  const password = f.root.querySelector("input");
  password.value = "discard";
  await vi.advanceTimersByTimeAsync(10001);
  expect(password.value).toBe("");
  expect(f.requests.map(r => r.op)).toEqual(["prepare","cancel"]);
});

it.each([true,false])("only retires the observed native flow (replacement %s)", async replace => {
  let resolve!: (v:unknown) => void;
  const f = fixture(undefined, () => new Promise(r => { resolve = r; }));
  await f.begin();
  await f.click("pair.review");
  await f.click("inbox.approve");
  await f.click("pair.verify");
  await vi.advanceTimersByTimeAsync(1000);
  if (replace) {
    await f.click("panel.cancel");
    await f.click("pair.start");
  }
  resolve(null);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.root.children[0].textContent).toBe(replace ? "" : "pair.failed");
  expect(f.requests.at(-1)?.op).toBe(replace ? "prepare" : "cancel");
});
