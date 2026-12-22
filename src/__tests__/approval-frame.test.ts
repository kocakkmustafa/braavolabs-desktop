import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { createFrameKeeper, FRAME_MAX_BASE64, FRAME_TTL_MS, type FramePort, type NativePicture } from "../approval-frame";

// The redaction, the strict PNG and the hash are native: their tests are in src-tauri/src/computer_frame.rs.
const ID = "p16_" + "a1b2c3d4-0000-4000-8000-000000000001";
const picture = (text = "picture"): NativePicture => {
  const png = Buffer.from(text);
  return { pngBase64: png.toString("base64"), sha256: createHash("sha256").update(png).digest("hex"), width: 30, height: 19 };
};
const raw = picture();

describe("frame keeper", () => {
  const make = (over: Partial<FramePort> = {}, clock = { t: 1000 }) => {
    const port: FramePort = { deposit: vi.fn(async () => true), revoke: vi.fn(async () => true), ...over };
    const events: string[] = [];
    const keeper = createFrameKeeper({ port, now: () => clock.t, onEvent: e => events.push(e) });
    return { port, events, clock, keeper: { ...keeper, capture: (p: NativePicture | null) => keeper.capture(p, clock.t) } };
  };
  it("deposits once, after the claim, only the redacted bytes with the signed hash", async () => {
    const { port, keeper } = make();
    const hash = keeper.capture(raw)!;
    expect(port.deposit).not.toHaveBeenCalled();
    expect(await keeper.claimed(ID, hash)).toBe(true);
    const body = (port.deposit as any).mock.calls[0][0];
    expect(body).toMatchObject({ approvalId: ID, mediaType: "image/png", redacted: true });
    expect(body.pngBase64).toBe(raw.pngBase64);
    expect(hash).toBe(raw.sha256);
    expect(await keeper.claimed(ID, hash)).toBe(false); // write once
    expect(port.deposit).toHaveBeenCalledTimes(1);
  });
  it("refuses a hash mismatch, a bad id, a late claim, and no port", async () => {
    const { port, keeper, clock } = make();
    const hash = keeper.capture(raw)!;
    expect(await keeper.claimed(ID, "0".repeat(64))).toBe(false);
    expect(await keeper.claimed("p16_x", hash)).toBe(false);
    clock.t += FRAME_TTL_MS;
    expect(await keeper.claimed(ID, hash)).toBe(false);
    expect(keeper.held()).toBe(false);
    expect(port.deposit).not.toHaveBeenCalled();
    const none = createFrameKeeper({ now: () => clock.t });
    const h2 = none.capture(raw, clock.t)!;
    expect(await none.claimed(ID, h2)).toBe(false);
  });
  it("no picture from native, or one that is not a picture, yields no frame and no upload", async () => {
    for (const bad of [null, { ...raw, sha256: "x" }, { ...raw, sha256: raw.sha256.toUpperCase() }, { ...raw, pngBase64: "" }, { ...raw, pngBase64: "%%%" },
      { ...raw, pngBase64: "abc" }, { ...raw, pngBase64: "A".repeat(FRAME_MAX_BASE64 + 4) }]) {
      const { port, keeper, events } = make();
      keeper.capture(raw);
      expect(keeper.capture(bad)).toBeNull();
      expect(events.at(-1)).toBe("refused");
      expect(keeper.held()).toBe(false); // the earlier one is gone too
      expect(await keeper.claimed(ID, raw.sha256)).toBe(false);
      expect(port.deposit).not.toHaveBeenCalled();
    }
  });
  it("freshness starts at the capture, not when the picture arrives", async () => {
    const port: FramePort = { deposit: vi.fn(async () => true), revoke: vi.fn(async () => true) };
    let t = 100;
    const keeper = createFrameKeeper({ port, now: () => t });
    t += FRAME_TTL_MS; // the capture took this long
    const hash = keeper.capture(raw, 100)!;
    expect(await keeper.claimed(ID, hash)).toBe(false);
    expect(port.deposit).not.toHaveBeenCalled();
  });
  it("withdraw (Stop, handoff, new capture) revokes a deposited frame", async () => {
    const { port, keeper } = make();
    const h = keeper.capture(raw)!;
    await keeper.claimed(ID, h);
    keeper.withdraw();
    await new Promise(r => setTimeout(r, 0));
    expect(port.revoke).toHaveBeenCalledWith(ID);
    expect(keeper.sha256()).toBeUndefined();
    const h2 = keeper.capture(raw)!;
    await keeper.claimed(ID, h2);
    keeper.capture(raw); // new capture withdraws the previous deposit
    await new Promise(r => setTimeout(r, 0));
    expect(port.revoke).toHaveBeenCalledTimes(2);
  });
  it("withdraw during an in-flight deposit revokes even though the port answered", async () => {
    let release!: (v: boolean) => void;
    const { port, keeper } = make({ deposit: vi.fn(() => new Promise<boolean>(r => { release = r; })) });
    const h = keeper.capture(raw)!;
    const pending = keeper.claimed(ID, h);
    keeper.withdraw();
    release(true);
    expect(await pending).toBe(false);
    await new Promise(r => setTimeout(r, 0));
    expect(port.revoke).toHaveBeenCalledWith(ID);
    expect(port.revoke).toHaveBeenCalledTimes(2); // at withdraw, and again because the deposit landed
  });
  it("a failed deposit drops the frame; a failing revoke is retried then reported", async () => {
    const a = make({ deposit: vi.fn(async () => { throw new Error("net"); }) });
    const h = a.keeper.capture(raw)!;
    expect(await a.keeper.claimed(ID, h)).toBe(false);
    expect(a.keeper.held()).toBe(false);
    expect(a.events).toContain("failed");
    await new Promise(r => setTimeout(r, 0));
    expect(a.port.revoke).toHaveBeenCalledWith(ID); // a lost answer may still have stored it
    const b = make({ revoke: vi.fn(async () => false) });
    const h2 = b.keeper.capture(raw)!;
    await b.keeper.claimed(ID, h2);
    b.keeper.withdraw();
    await new Promise(r => setTimeout(r, 0));
    expect(b.port.revoke).toHaveBeenCalledTimes(2);
    expect(b.events).toContain("failed");
  });
  it("a newer capture replaces the older one: only its hash is accepted", async () => {
    const { port, keeper } = make();
    const first = keeper.capture(raw)!;
    const second = keeper.capture(picture("second"))!;
    expect(await keeper.claimed(ID, first)).toBe(false);
    expect(await keeper.claimed(ID, second)).toBe(true);
    expect(port.deposit).toHaveBeenCalledTimes(1);
  });
});
