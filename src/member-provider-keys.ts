// EKP-03 b: a team member registers, replaces or deletes their OWN provider
// key for one team. Platform contract (EKP-03, flag MEMBER_PROVIDER_KEYS):
//   GET    /member-provider-keys/:companyId            -> { providers: [...] }
//   PUT    /member-provider-keys/:companyId/:provider  { apiKey } -> 204
//   DELETE /member-provider-keys/:companyId/:provider  -> 204
// Tenant and user come only from our session bearer; there is no owner field.
// The server never returns a key, and neither does this client: the key goes
// out in one PUT body and is not stored, echoed, logged or put in an error.
//
// OFF by default (client flag). While OFF no request leaves.
import { apiFetch, ApiError, captureSession, isCurrentSession, type RequestOpts } from './client'
import type { Config } from './config'

export const MEMBER_PROVIDER_KEYS_ENABLED = false
/** Build-time opt-in for local verification only; the shipped default stays OFF. */
export const memberProviderKeysEnabled = () =>
  MEMBER_PROVIDER_KEYS_ENABLED || import.meta.env.VITE_BRAAVO_MEMBER_PROVIDER_KEYS === '1'

export const MEMBER_PROVIDERS = [
  'ANTHROPIC', 'OPENAI', 'GOOGLE', 'MISTRAL', 'GROQ', 'OPENROUTER', 'DEEPSEEK', 'KIMI', 'QWEN', 'CEREBRAS', 'ZHIPU',
] as const
export type MemberProvider = typeof MEMBER_PROVIDERS[number]
export const isMemberProvider = (v: unknown): v is MemberProvider => MEMBER_PROVIDERS.includes(v as MemberProvider)

/** Same shape the server accepts: visible ASCII, no whitespace, 1..8192. */
export const validMemberKey = (v: string) => v.length >= 1 && v.length <= 8192 && /^[!-~]+$/.test(v)
const TEAM_ID = /^(?!\.{1,2}$)[^\s/?#%\\]{1,256}$/

export type MemberKeyErrorCode = 'disabled' | 'invalid' | 'auth' | 'not_member' | 'rate_limited' | 'session' | 'failed'
/** Carries a code only: never the key and never server text. */
export class MemberKeyError extends Error {
  constructor(readonly code: MemberKeyErrorCode) {
    super(code)
    this.name = 'MemberKeyError'
  }
}

function classify(e: unknown): MemberKeyError {
  if (e instanceof MemberKeyError) return e
  if (e instanceof ApiError) {
    if (e.status === 401) return new MemberKeyError('auth')
    if (e.status === 429) return new MemberKeyError('rate_limited')
    if (e.status === 400) return new MemberKeyError('invalid')
    // Flag OFF on the server answers a bare "Not found"; a non-member (or an
    // unknown team) gets the fixed "Member credential unavailable".
    if (e.status === 404) return new MemberKeyError(e.message === 'Member credential unavailable' ? 'not_member' : 'disabled')
  }
  return new MemberKeyError('failed')
}

type Opts = {
  cfg: Config
  enabled?: () => boolean
  fetchImpl?: RequestOpts['fetchImpl']
  save?: RequestOpts['save']
}

export function createMemberProviderKeys(o: Opts) {
  const enabled = o.enabled ?? memberProviderKeysEnabled
  const owner = captureSession(o.cfg)
  const call = async (path: string, method: string, body?: unknown) => {
    if (!enabled()) throw new MemberKeyError('disabled')
    if (!isCurrentSession(o.cfg, owner)) throw new MemberKeyError('session')
    try {
      return await apiFetch(path, { cfg: o.cfg, method, body, fetchImpl: o.fetchImpl, save: o.save })
    } catch (e) { throw classify(e) }
  }
  const base = (companyId: string) => {
    if (!TEAM_ID.test(companyId)) throw new MemberKeyError('invalid')
    return `/member-provider-keys/${encodeURIComponent(companyId)}`
  }
  return {
    /** Providers this member has registered for the team (names only). */
    async list(companyId: string): Promise<MemberProvider[]> {
      const r = await call(base(companyId), 'GET') as { providers?: unknown } | null
      if (!r || !Array.isArray(r.providers)) throw new MemberKeyError('failed')
      return r.providers.filter(isMemberProvider)
    },
    /** Register or replace. The key is sent once and not kept. */
    async set(companyId: string, provider: MemberProvider, apiKey: string): Promise<void> {
      if (!isMemberProvider(provider) || !validMemberKey(apiKey)) throw new MemberKeyError('invalid')
      await call(`${base(companyId)}/${provider}`, 'PUT', { apiKey })
    },
    async remove(companyId: string, provider: MemberProvider): Promise<void> {
      if (!isMemberProvider(provider)) throw new MemberKeyError('invalid')
      await call(`${base(companyId)}/${provider}`, 'DELETE')
    },
  }
}

const MESSAGES: Record<MemberKeyErrorCode | 'saved' | 'removed', { en: string; tr: string }> = {
  saved: { en: 'Key saved for you in this team. It is never shown again.', tr: 'Anahtar bu ekipte yalnız senin için kaydedildi. Bir daha gösterilmez.' },
  removed: { en: 'Your key was deleted for this team.', tr: 'Bu ekip için anahtarın silindi.' },
  disabled: { en: 'Member keys are not available yet.', tr: 'Üye anahtarları henüz kullanılamıyor.' },
  invalid: { en: 'Check the team and key. Keys have no spaces.', tr: 'Ekibi ve anahtarı kontrol et. Anahtarda boşluk olmaz.' },
  auth: { en: 'Please sign in again.', tr: 'Lütfen yeniden giriş yap.' },
  not_member: { en: 'You are not a member of this team, or it does not exist.', tr: 'Bu ekibin üyesi değilsin ya da ekip yok.' },
  rate_limited: { en: 'Too many attempts. Wait a minute and try again.', tr: 'Çok fazla deneme. Bir dakika bekleyip tekrar dene.' },
  session: { en: 'Your session changed. Nothing was sent.', tr: 'Oturumun değişti. Hiçbir şey gönderilmedi.' },
  failed: { en: 'Could not finish. Check the state before retrying.', tr: 'Tamamlanamadı. Yeniden denemeden önce durumu kontrol et.' },
}
export const memberKeyMessage = (k: keyof typeof MESSAGES, tr: boolean) => MESSAGES[k][tr ? 'tr' : 'en']
