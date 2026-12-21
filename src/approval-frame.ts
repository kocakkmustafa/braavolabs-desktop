/**
 * Approval frame producer (BIL-05 desktop, platform contract `approval-frame.v1`). OFF unless
 * localStorage `bv.flags.approvalFrame` is "1" together with the computer step flag, and it
 * reaches the network only through a `FramePort` the app installs. None is installed yet: the
 * native owner session has no task binding (api_proxy/owner/enroll.rs `task_bound`), so nothing
 * here leaves the machine today.
 *
 * What it does for one supervised capture:
 *  1. Redacts. The raw screenshot is decoded and replaced by block averages (one pixel per
 *     CELL×CELL block, at most MAX_COLUMNS wide), so layout stays visible and text, faces and
 *     secrets cannot be read. The raw PNG is never hashed, stored or sent.
 *  2. Re-encodes a strict PNG the platform accepts: 8-bit RGB, no interlace, only IHDR, IDAT
 *     and IEND, at most 512 KiB and 2048×2048.
 *  3. Hashes the redacted bytes (SHA-256). That value is what the signed click must carry as
 *     `pngSha256`.
 *  4. Deposits only after the phone claimed the approval and only when the signed hash equals
 *     this frame's hash. One deposit per capture. Anything else (new capture, Stop, handoff,
 *     expiry, decision) withdraws it.
 * Every error fails closed: no frame, nothing sent, and a deposit that may have landed is revoked.
 */

export const FRAME_MAX_BYTES = 512 * 1024;
export const FRAME_MAX_EDGE = 2048;
/** The platform keeps a frame at most 60 s. */
export const FRAME_TTL_MS = 60_000;
export const MAX_COLUMNS = 64;
export const MIN_CELL = 16;
/** Refuse sources that would need an absurd amount of memory to decode. */
export const MAX_SOURCE_PIXELS = 64_000_000;
export const MAX_SOURCE_BASE64 = 48 * 1024 * 1024;

export interface Raster { width: number; height: number; rgba: Uint8ClampedArray }
export interface RedactedFrame { png: Uint8Array; base64: string; sha256: string; width: number; height: number; capturedAtMs: number }

export interface FramePorts {
  /** Decode a PNG into RGBA pixels. Null = unreadable. */
  decode(png: Uint8Array): Promise<Raster | null>;
  /** zlib (RFC 1950) compression. */
  deflate(data: Uint8Array): Promise<Uint8Array>;
  sha256(data: Uint8Array): Promise<string>;
}

// ── redaction and strict PNG ────────────────────────────────────────────────

/** Block-average every CELL×CELL tile. Alpha is ignored: the output is opaque. */
export function redactRaster(src: Raster): { width: number; height: number; rgb: Uint8Array } | null {
  const { width: w, height: h, rgba } = src;
  if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h) || w < 1 || h < 1 || w * h > MAX_SOURCE_PIXELS || rgba.length !== w * h * 4) return null;
  const cell = Math.max(MIN_CELL, Math.ceil(w / MAX_COLUMNS));
  const ow = Math.ceil(w / cell);
  const oh = Math.ceil(h / cell);
  if (ow > FRAME_MAX_EDGE || oh > FRAME_MAX_EDGE) return null;
  const rgb = new Uint8Array(ow * oh * 3);
  for (let by = 0; by < oh; by++) {
    for (let bx = 0; bx < ow; bx++) {
      let r = 0, g = 0, b = 0, n = 0;
      const x1 = Math.min(w, (bx + 1) * cell), y1 = Math.min(h, (by + 1) * cell);
      for (let y = by * cell; y < y1; y++) {
        for (let x = bx * cell, i = (y * w + x) * 4; x < x1; x++, i += 4) { r += rgba[i]; g += rgba[i + 1]; b += rgba[i + 2]; n++; }
      }
      const o = (by * ow + bx) * 3;
      // Averaged, then posterized to 16 levels so block values cannot be inverted back to strokes.
      rgb[o] = Math.round(r / n / 17) * 17; rgb[o + 1] = Math.round(g / n / 17) * 17; rgb[o + 2] = Math.round(b / n / 17) * 17;
    }
  }
  return { width: ow, height: oh, rgb };
}

let crcTable: Uint32Array | undefined;
export function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c >>> 0; }
  }
  let c = 0xffffffff;
  for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** 8-bit RGB, filter 0 on every row, one IDAT, no ancillary chunks. */
export async function encodeStrictPng(rgb: Uint8Array, width: number, height: number, deflate: FramePorts["deflate"]): Promise<Uint8Array | null> {
  if (!(width >= 1 && height >= 1 && width <= FRAME_MAX_EDGE && height <= FRAME_MAX_EDGE) || rgb.length !== width * height * 3) return null;
  const raw = new Uint8Array(height * (1 + width * 3));
  for (let y = 0; y < height; y++) raw.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), y * (1 + width * 3) + 1);
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width); v.setUint32(4, height);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit, truecolour; compression, filter, interlace stay 0
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", await deflate(raw)), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out.length <= FRAME_MAX_BYTES ? out : null;
}

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
export function fromBase64(text: string): Uint8Array | null {
  if (text.length > MAX_SOURCE_BASE64 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4) return null;
  try {
    const bin = atob(text);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch { return null; }
}

/** The raw screenshot (base64 PNG) → the redacted, hashed frame. Null on any failure. */
export async function redactFrame(rawBase64: string, ports: FramePorts, now: () => number): Promise<RedactedFrame | null> {
  const capturedAtMs = now(); // freshness runs from the capture, not from the end of redaction
  try {
    const raw = fromBase64(rawBase64);
    if (!raw?.length) return null;
    const raster = await ports.decode(raw);
    if (!raster) return null;
    const red = redactRaster(raster);
    raster.rgba.fill(0); // the raw pixels are not kept
    if (!red) return null;
    const png = await encodeStrictPng(red.rgb, red.width, red.height, ports.deflate);
    if (!png) return null;
    return { png, base64: toBase64(png), sha256: await ports.sha256(png), width: red.width, height: red.height, capturedAtMs };
  } catch { return null; }
}

/** Browser ports. Null where the webview lacks the API: the producer then stays off. */
export function browserFramePorts(): FramePorts | null {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.createImageBitmap !== "function" || typeof g.OffscreenCanvas !== "function" || typeof g.CompressionStream !== "function" || !globalThis.crypto?.subtle) return null;
  const toBytes = async (stream: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(stream).arrayBuffer());
  return {
    async decode(png) {
      const bitmap = await createImageBitmap(new Blob([png as BlobPart], { type: "image/png" }));
      try {
        const { width, height } = bitmap;
        if (width * height > MAX_SOURCE_PIXELS) return null;
        const canvas = new OffscreenCanvas(width, height);
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) return null;
        ctx.drawImage(bitmap, 0, 0);
        return { width, height, rgba: ctx.getImageData(0, 0, width, height).data };
      } finally { bitmap.close(); }
    },
    deflate: data => toBytes(new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream("deflate"))),
    async sha256(data) {
      return [...new Uint8Array(await crypto.subtle.digest("SHA-256", data as BufferSource))].map(b => b.toString(16).padStart(2, "0")).join("");
    },
  };
}

// ── deposit lifecycle ───────────────────────────────────────────────────────

/** The transport the app installs (native owner route). Each call resolves true only on success. */
export interface FramePort {
  deposit(body: { approvalId: string; mediaType: "image/png"; redacted: true; pngBase64: string }): Promise<boolean>;
  revoke(approvalId: string): Promise<boolean>;
}
export type FrameEvent = "captured" | "refused" | "deposited" | "withdrawn" | "failed" | "expired";

export interface FrameKeeperDeps {
  ports: FramePorts | null;
  /** No port = never uploads. */
  port?: FramePort;
  now?: () => number;
  onEvent?: (event: FrameEvent) => void;
}

const APPROVAL_ID = /^p16_[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;

export function createFrameKeeper(deps: FrameKeeperDeps) {
  const now = deps.now ?? Date.now;
  const emit = (e: FrameEvent) => { try { deps.onEvent?.(e); } catch { /* observers must not break the keeper */ } };
  let generation = 0;
  let frame: RedactedFrame | undefined;
  let deposited: string | undefined; // approvalId on the platform
  let depositing: string | undefined;
  let settled: Promise<unknown> = Promise.resolve();

  const revoke = (approvalId: string) => {
    const port = deps.port;
    if (!port) return;
    // Two tries: the server also drops it by TTL (at most 60 s), so a failure is reported, never hidden.
    void (async () => {
      for (let i = 0; i < 2; i++) {
        try { if (await port.revoke(approvalId)) { emit("withdrawn"); return; } } catch { /* retry */ }
      }
      emit("failed");
    })();
  };

  function withdraw() {
    generation++;
    frame = undefined;
    const id = deposited ?? depositing;
    deposited = depositing = undefined;
    if (id) revoke(id);
  }

  return {
    /** A fresh capture replaces (and withdraws) the previous one. Resolves the redacted hash or null. */
    async capture(rawBase64: string): Promise<string | null> {
      withdraw();
      const mine = generation;
      if (!deps.ports) { emit("refused"); return null; }
      const work = redactFrame(rawBase64, deps.ports, now);
      settled = work;
      const result = await work;
      if (mine !== generation) return null; // a newer capture, Stop or handoff retired this one
      if (!result) { emit("refused"); return null; }
      frame = result;
      emit("captured");
      return result.sha256;
    },
    /** Resolves when the latest capture finished: a click must wait for it before it reads sha256(). */
    ready: () => settled.then(() => undefined),
    /** Hash the signed click must carry, while a frame is held. */
    sha256: () => frame?.sha256,
    /**
     * The phone claimed `approvalId`. Deposit only if the signed click hash is this frame's hash,
     * the frame is still fresh and nothing was deposited for it yet.
     */
    async claimed(approvalId: string, signedSha256: string): Promise<boolean> {
      const port = deps.port;
      const held = frame;
      const mine = generation;
      if (!port || !held || deposited || depositing || !APPROVAL_ID.test(approvalId) || !HASH.test(signedSha256)
        || signedSha256 !== held.sha256 || now() - held.capturedAtMs >= FRAME_TTL_MS) {
        if (held && now() - held.capturedAtMs >= FRAME_TTL_MS) { withdraw(); emit("expired"); }
        else emit("refused");
        return false;
      }
      depositing = approvalId;
      let ok = false;
      try { ok = await port.deposit({ approvalId, mediaType: "image/png", redacted: true, pngBase64: held.base64 }); } catch { ok = false; }
      if (mine !== generation) {
        // withdraw() already revoked this id; revoke again only if the platform stored it after that.
        if (ok) revoke(approvalId);
        return false;
      }
      depositing = undefined;
      // An error or a lost answer may still have stored it: revoke before dropping the frame.
      if (!ok) { frame = undefined; revoke(approvalId); emit("failed"); return false; }
      deposited = approvalId;
      emit("deposited");
      return true;
    },
    withdraw,
    held: () => !!frame,
  };
}
export type FrameKeeper = ReturnType<typeof createFrameKeeper>;
