// EK1-06: which model each connected app may use (`/media/caller-grants`). The server decides; this
// client shows its answer. "off": the server does not offer it (404).
import { ApiError, apiFetch, type RequestOpts } from "./client";
import type { Config } from "./config";

export type Provider = "FAL" | "ELEVENLABS" | "GOOGLE_TTS";
export const PROVIDERS: readonly Provider[] = ["FAL", "ELEVENLABS", "GOOGLE_TTS"];
export interface Installation { applicationId: string; app: "desktop" | "cli" | "phone" | null; name: string | null; enrolledAt: string }
export interface Grant { id: string; applicationId: string; provider: string; model: string; voice: string | null; grantedAt: string }
export interface NewGrant { applicationId: string; provider: Provider; model: string; voice?: string }
export interface Overview { installations: Installation[]; grants: Grant[]; imageModels: string[] }
export type GrantResult = "added" | "revoked" | "exists" | "limit" | "gone" | "proof" | "refused" | "unclear";

const text = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const date = (v: unknown): v is string => text(v) && !Number.isNaN(Date.parse(v));
const orNull = (v: unknown): string | null => (text(v) ? v : null);

/** One entry that cannot be read makes the whole list unknown: a grant must not vanish from it. */
function rows<T>(body: any, key: string, read: (r: any) => T | undefined): T[] {
  if (!Array.isArray(body?.[key])) throw new ApiError(502, "Unexpected list");
  return body[key].map((r: any) => {
    const row = read(r);
    if (!row) throw new ApiError(502, "Unexpected entry");
    return row;
  });
}
const installation = (r: any): Installation | undefined => text(r?.applicationId) && date(r.enrolledAt)
  ? { applicationId: r.applicationId, app: ["desktop", "cli", "phone"].includes(r.app) ? r.app : null, name: orNull(r.name), enrolledAt: r.enrolledAt } : undefined;
const grant = (r: any): Grant | undefined => text(r?.id) && text(r.applicationId) && text(r.provider) && text(r.model) && date(r.grantedAt)
  ? { id: r.id, applicationId: r.applicationId, provider: r.provider, model: r.model, voice: orNull(r.voice), grantedAt: r.grantedAt } : undefined;

/** The form in which the server takes it, or null. The catalog names image models only; ElevenLabs and
 * Google names are typed, and for Google the voice is the model. */
export function newGrant(applicationId: string, provider: Provider, model: string, voice: string): NewGrant | null {
  const spoken = /^[A-Za-z0-9._-]{1,64}$/;
  const base = { applicationId, provider };
  if (!applicationId) return null;
  if (provider === "FAL") return model ? { ...base, model } : null;
  if (!spoken.test(voice)) return null;
  if (provider === "GOOGLE_TTS") return { ...base, model: voice, voice };
  return /^[a-z0-9_]{1,48}$/.test(model) ? { ...base, model, voice } : null;
}

export function createCallerGrants(o: { cfg: Config; fetchImpl?: RequestOpts["fetchImpl"]; signal: AbortSignal }) {
  const read = { cfg: o.cfg, fetchImpl: o.fetchImpl, signal: o.signal };
  const get = async (path: string) => await apiFetch(path, { ...read, raw: true }) as { status: number; body: any };

  async function overview(): Promise<Overview | "off"> {
    const [apps, given, catalog] = await Promise.all([
      get("/media/caller-grants/installations"),
      get("/media/caller-grants"),
      get("/media/catalog").catch(() => null), // without it only the image models are missing
    ]);
    if (apps.status === 404 || given.status === 404) return "off";
    if (apps.status !== 200 || given.status !== 200) throw new ApiError(502, "No list");
    const images = catalog?.status === 200 ? catalog.body?.models?.image : [];
    return {
      installations: rows(apps.body, "installations", installation),
      grants: rows(given.body, "grants", grant),
      imageModels: Array.isArray(images) ? images.map((m: any) => m?.model).filter(text) : [],
    };
  }

  /** Not tied to the page: closing it must not cut a change that is on its way. */
  async function change(method: "POST" | "DELETE", path: string, done: number, ok: GrantResult, body?: object): Promise<GrantResult> {
    let answer: { status: number; body: any };
    try { answer = await apiFetch(path, { cfg: o.cfg, fetchImpl: o.fetchImpl, method, raw: true, ...(body ? { body } : {}) }) as typeof answer; } catch { return "unclear"; }
    const { status, body: said } = answer;
    if (status === done) return ok;
    if (status === 404) return "gone";
    if (said?.code === "CALLER_GRANT_EXISTS") return "exists";
    if (said?.code === "CALLER_GRANT_LIMIT") return "limit";
    if (status === 403 && said?.code === "CALLER_IDENTITY_REQUIRED") return "proof";
    return status >= 400 && status < 500 && status !== 408 ? "refused" : "unclear";
  }
  return {
    overview,
    add: (g: NewGrant) => change("POST", "/media/caller-grants", 201, "added", { ...g, operation: "media.generate" }),
    revoke: (id: string) => change("DELETE", `/media/caller-grants/${encodeURIComponent(id)}`, 204, "revoked"),
  };
}
