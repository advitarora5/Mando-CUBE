import { createHash, randomBytes } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

export type AgentKeyKind = 'read' | 'operator';
export type AgentKey = { id: string; kind: AgentKeyKind; revoked_at: string | null };
export type AgentKeyStore = {
  findByHash(hash: string): Promise<AgentKey | null>;
  // 0 = allowed, n > 0 = seconds until the next window, null = key no longer active.
  consumeQuota(keyId: string): Promise<number | null>;
};
export type AuthResult = { ok: true; key: AgentKey } | { ok: false; response: Response };

const keyFormat = /^mando_(read|operator)_[A-Za-z0-9_-]{43}$/;
const noStore = { 'Cache-Control': 'no-store' };

export function failure(status: number, code: string, message: string, extra: Record<string, string> = {}) {
  return Response.json({ error: { code, message } }, {
    status,
    headers: { ...noStore, ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}), ...extra },
  });
}

export function hashAgentKey(key: string) {
  return createHash('sha256').update(key).digest('hex');
}

// The raw key is returned to the caller once and must never be stored or logged.
export function generateAgentKey(kind: AgentKeyKind) {
  const secret = randomBytes(32).toString('base64url');
  const key = `mando_${kind}_${secret}`;
  return { key, hash: hashAgentKey(key), prefix: `mando_${kind}_${secret.slice(0, 8)}` };
}

// Order: unknown/revoked key (401), then quota (429), then kind (403), so a read key
// cannot probe operator routes without spending its quota.
export async function authenticate(request: Request, requiredKind: AgentKeyKind, store: AgentKeyStore): Promise<AuthResult> {
  const supplied = /^Bearer (\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  const unauthorized = { ok: false as const, response: failure(401, 'unauthorized', 'A valid API key is required.') };
  if (!supplied || !keyFormat.test(supplied)) return unauthorized;

  const key = await store.findByHash(hashAgentKey(supplied));
  if (!key || key.revoked_at) return unauthorized;

  const retryAfter = await store.consumeQuota(key.id);
  if (retryAfter === null) return unauthorized;
  if (retryAfter > 0) {
    return { ok: false, response: failure(429, 'rate_limited', 'Too many requests for this API key.', { 'Retry-After': String(retryAfter) }) };
  }

  if (requiredKind === 'operator' && key.kind !== 'operator') {
    return { ok: false, response: failure(403, 'forbidden', 'This API key cannot perform this operation.') };
  }
  return { ok: true, key };
}

export function supabaseKeyStore(db: SupabaseClient): AgentKeyStore {
  return {
    async findByHash(hash) {
      const { data, error } = await db.from('agent_api_keys').select('id,kind,revoked_at').eq('key_hash', hash).maybeSingle();
      if (error) throw Error(error.message);
      return data;
    },
    async consumeQuota(keyId) {
      const { data, error } = await db.rpc('consume_api_quota', { p_key_id: keyId });
      if (error) throw Error(error.message);
      return data as number | null;
    },
  };
}
