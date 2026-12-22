/**
 * Approval frame keeper (BIL-05 desktop, platform contract `approval-frame.v1`). OFF unless
 * localStorage `bv.flags.approvalFrame` is "1" together with the computer step flag, and it
 * reaches the network only through a `FramePort` the app installs. None is installed yet: the
 * native owner session has no task binding (api_proxy/owner/enroll.rs `task_bound`), so nothing
 * here leaves the machine today.
 *
 * The picture itself is made natively (src-tauri/src/computer_frame.rs): redacted to block
 * averages, encoded as a strict PNG and hashed next to the capture. This file never sees the raw
 * screenshot and never computes a hash; a click is checked against native's own copy.
 *
 * What it does for one supervised capture: it deposits the picture only after the phone claimed
 * the approval and only when the signed hash equals this picture's hash. One deposit per capture.
 * Anything else (new capture, Stop, handoff, expiry, decision) withdraws it. Every error fails
 * closed: no frame, nothing sent, and a deposit that may have landed is revoked.
 */

/** The platform keeps a frame at most 60 s. */
export const FRAME_TTL_MS = 60_000;
/** The platform's limit of 512 KiB, in base64 characters. */
export const FRAME_MAX_BASE64 = Math.ceil((512 * 1024) / 3) * 4;

/** The redacted picture as native returns it with a supervised capture. */
export interface NativePicture { pngBase64: string; sha256: string; width: number; height: number }
interface HeldFrame { base64: string; sha256: string; capturedAtMs: number }

// ── deposit lifecycle ───────────────────────────────────────────────────────

/** The transport the app installs (native owner route). Each call resolves true only on success. */
export interface FramePort {
  deposit(body: { approvalId: string; mediaType: "image/png"; redacted: true; pngBase64: string }): Promise<boolean>;
  revoke(approvalId: string): Promise<boolean>;
}
export type FrameEvent = "captured" | "refused" | "deposited" | "withdrawn" | "failed" | "expired";

export interface FrameKeeperDeps {
  /** No port = never uploads. */
  port?: FramePort;
  now?: () => number;
  onEvent?: (event: FrameEvent) => void;
}

const APPROVAL_ID = /^p16_[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function createFrameKeeper(deps: FrameKeeperDeps) {
  const now = deps.now ?? Date.now;
  const emit = (e: FrameEvent) => { try { deps.onEvent?.(e); } catch { /* observers must not break the keeper */ } };
  let generation = 0;
  let frame: HeldFrame | undefined;
  let deposited: string | undefined; // approvalId on the platform
  let depositing: string | undefined;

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
    /**
     * A fresh capture replaces (and withdraws) the previous one. `capturedAtMs` is a time before the
     * capture was asked for: freshness never runs from a later moment. Returns the hash or null.
     */
    capture(picture: NativePicture | null | undefined, capturedAtMs: number): string | null {
      withdraw();
      if (!picture || !HASH.test(picture.sha256) || !picture.pngBase64 || picture.pngBase64.length > FRAME_MAX_BASE64 || !BASE64.test(picture.pngBase64)) {
        emit("refused");
        return null;
      }
      frame = { base64: picture.pngBase64, sha256: picture.sha256, capturedAtMs };
      emit("captured");
      return frame.sha256;
    },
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
