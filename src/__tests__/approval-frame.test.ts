import { describe, expect, it, vi } from "vitest";
import { deflateSync, inflateSync } from "node:zlib";
import { createHash } from "node:crypto";
import { createFrameKeeper, crc32, encodeStrictPng, fromBase64, redactFrame, redactRaster, toBase64, FRAME_MAX_BYTES, FRAME_TTL_MS, type FramePorts, type FramePort, type Raster } from "../approval-frame";

const ID = "p16_" + "a1b2c3d4-0000-4000-8000-000000000001";
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** Source "screenshot": the base64 of the text "SECRET" is the stand-in PNG; the decoder returns a raster with a hot pixel. */
function raster(w = 480, h = 300): Raster {
  const rgba = new Uint8ClampedArray(w * h * 4).fill(255);
  for (let i = 0; i < 40; i++) { const o = ((100 + i) * w + 200) * 4; rgba[o] = rgba[o + 1] = rgba[o + 2] = 0; } // a 1-px black line ("text")
  return { width: w, height: h, rgba };
}
const ports = (r: Raster | null = raster()): FramePorts => ({
  decode: async () => r,
  deflate: async d => new Uint8Array(deflateSync(d)),
  sha256: async d => sha(d),
});
const raw = toBase64(new TextEncoder().encode("rawpng"));

function parseChunks(png: Uint8Array) {
  const out: Array<{ type: string; data: Uint8Array; crcOk: boolean }> = [];
  const v = new DataView(png.buffer, png.byteOffset);
  let at = 8;
  while (at < png.length) {
    const len = v.getUint32(at), type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    const data = png.subarray(at + 8, at + 8 + len);
    out.push({ type, data, crcOk: v.getUint32(at + 8 + len) === crc32(png.subarray(at + 4, at + 8 + len)) });
    at += 12 + len;
  }
  return { out, end: at };
}

describe("redaction and strict PNG", () => {
  it("block-averages so a thin dark line is no longer a black pixel", () => {
    const red = redactRaster(raster())!;
    expect(red.width).toBe(30); expect(red.height).toBe(19); // cell 16 -> ceil(480/16)
    expect(red.rgb.every(v => v % 17 === 0)).toBe(true);
    expect(Math.min(...red.rgb)).toBeGreaterThan(200);
  });
  it("refuses bad sizes", () => {
    expect(redactRaster({ width: 0, height: 1, rgba: new Uint8ClampedArray(0) })).toBeNull();
    expect(redactRaster({ width: 2, height: 2, rgba: new Uint8ClampedArray(3) })).toBeNull();
  });
  it("encodes only IHDR, IDAT, IEND with good CRCs, 8-bit RGB, no interlace, and round-trips", async () => {
    const red = redactRaster(raster())!;
    const png = (await encodeStrictPng(red.rgb, red.width, red.height, ports().deflate))!;
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const { out, end } = parseChunks(png);
    expect(end).toBe(png.length);
    expect(out.map(c => c.type)).toEqual(["IHDR", "IDAT", "IEND"]);
    expect(out.every(c => c.crcOk)).toBe(true);
    expect([...out[0].data.subarray(8)]).toEqual([8, 2, 0, 0, 0]);
    expect(inflateSync(out[1].data).length).toBe(red.height * (1 + red.width * 3));
    expect(png.length).toBeLessThanOrEqual(FRAME_MAX_BYTES);
  });
  it("refuses oversize edge and oversize bytes", async () => {
    expect(await encodeStrictPng(new Uint8Array(3), 2049, 1, ports().deflate)).toBeNull();
    const noise = new Uint8Array(1500 * 400 * 3).map((_, i) => (i * 2654435761) >>> 24);
    expect(await encodeStrictPng(noise, 1500, 400, async d => d)).toBeNull();
  });
  it("fails closed on bad input, decode errors and missing raster", async () => {
    expect(await redactFrame("%%%", ports(), Date.now)).toBeNull();
    expect(await redactFrame(raw, ports(null), Date.now)).toBeNull();
    expect(await redactFrame(raw, { ...ports(), decode: async () => { throw new Error("x"); } }, Date.now)).toBeNull();
    expect(fromBase64("abc")).toBeNull();
  });
  it("freshness starts at the capture, not after redaction", async () => {
    let t = 100;
    const slow: FramePorts = { ...ports(), decode: async () => { t += 59_000; return raster(); } };
    const f = (await redactFrame(raw, slow, () => t))!;
    expect(f.capturedAtMs).toBe(100);
  });
  it("frame hash is the hash of the redacted bytes, never of the raw screenshot", async () => {
    const f = (await redactFrame(raw, ports(), () => 5))!;
    expect(f.sha256).toBe(sha(f.png));
    expect(f.sha256).not.toBe(sha(new TextEncoder().encode("rawpng")));
    expect(f.base64).not.toContain(raw);
  });
});

describe("frame keeper", () => {
  const make = (over: Partial<FramePort> = {}, clock = { t: 1000 }) => {
    const port: FramePort = { deposit: vi.fn(async () => true), revoke: vi.fn(async () => true), ...over };
    const events: string[] = [];
    const keeper = createFrameKeeper({ ports: ports(), port, now: () => clock.t, onEvent: e => events.push(e) });
    return { port, keeper, events, clock };
  };
  it("deposits once, after the claim, only the redacted bytes with the signed hash", async () => {
    const { port, keeper } = make();
    const hash = (await keeper.capture(raw))!;
    expect(port.deposit).not.toHaveBeenCalled();
    expect(await keeper.claimed(ID, hash)).toBe(true);
    const body = (port.deposit as any).mock.calls[0][0];
    expect(body).toMatchObject({ approvalId: ID, mediaType: "image/png", redacted: true });
    expect(sha(fromBase64(body.pngBase64)!)).toBe(hash);
    expect(await keeper.claimed(ID, hash)).toBe(false); // write once
    expect(port.deposit).toHaveBeenCalledTimes(1);
  });
  it("refuses a hash mismatch, a bad id, a late claim, and no port", async () => {
    const { port, keeper, clock } = make();
    const hash = (await keeper.capture(raw))!;
    expect(await keeper.claimed(ID, "0".repeat(64))).toBe(false);
    expect(await keeper.claimed("p16_x", hash)).toBe(false);
    clock.t += FRAME_TTL_MS;
    expect(await keeper.claimed(ID, hash)).toBe(false);
    expect(keeper.held()).toBe(false);
    expect(port.deposit).not.toHaveBeenCalled();
    const none = createFrameKeeper({ ports: ports() });
    const h2 = (await none.capture(raw))!;
    expect(await none.claimed(ID, h2)).toBe(false);
  });
  it("capture failure yields no frame and no upload", async () => {
    const { port, keeper } = make();
    const k = createFrameKeeper({ ports: ports(null), port });
    expect(await k.capture(raw)).toBeNull();
    expect(await k.claimed(ID, "0".repeat(64))).toBe(false);
    expect(await keeper.claimed(ID, "0".repeat(64))).toBe(false);
    expect(port.deposit).not.toHaveBeenCalled();
    expect(await createFrameKeeper({ ports: null, port }).capture(raw)).toBeNull();
  });
  it("withdraw (Stop, handoff, new capture) revokes a deposited frame", async () => {
    const { port, keeper } = make();
    const h = (await keeper.capture(raw))!;
    await keeper.claimed(ID, h);
    keeper.withdraw();
    await new Promise(r => setTimeout(r, 0));
    expect(port.revoke).toHaveBeenCalledWith(ID);
    expect(keeper.sha256()).toBeUndefined();
    const h2 = (await keeper.capture(raw))!;
    await keeper.claimed(ID, h2);
    await keeper.capture(raw); // new capture withdraws the previous deposit
    await new Promise(r => setTimeout(r, 0));
    expect(port.revoke).toHaveBeenCalledTimes(2);
  });
  it("withdraw during an in-flight deposit revokes even though the port answered", async () => {
    let release!: (v: boolean) => void;
    const { port, keeper } = make({ deposit: vi.fn(() => new Promise<boolean>(r => { release = r; })) });
    const h = (await keeper.capture(raw))!;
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
    const h = (await a.keeper.capture(raw))!;
    expect(await a.keeper.claimed(ID, h)).toBe(false);
    expect(a.keeper.held()).toBe(false);
    expect(a.events).toContain("failed");
    await new Promise(r => setTimeout(r, 0));
    expect(a.port.revoke).toHaveBeenCalledWith(ID); // a lost answer may still have stored it
    const b = make({ revoke: vi.fn(async () => false) });
    const h2 = (await b.keeper.capture(raw))!;
    await b.keeper.claimed(ID, h2);
    b.keeper.withdraw();
    await new Promise(r => setTimeout(r, 0));
    expect(b.port.revoke).toHaveBeenCalledTimes(2);
    expect(b.events).toContain("failed");
  });
  it("ready() waits for the latest capture", async () => {
    const { keeper } = make();
    const p = keeper.capture(raw);
    await keeper.ready();
    expect(keeper.sha256()).toBeDefined();
    await p;
  });
  it("a capture superseded while redacting is discarded", async () => {
    const { keeper } = make();
    const first = keeper.capture(raw);
    const second = keeper.capture(raw);
    expect(await first).toBeNull();
    expect(await second).not.toBeNull();
  });
});
