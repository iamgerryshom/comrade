import { importPKCS8, SignJWT } from 'jose'

/**
 * Minimal Firestore REST client for Cloudflare Workers (the Firebase Admin SDK doesn't run here).
 * Authenticates with a Google service account (OAuth2 JWT bearer flow). Talks to the local
 * Firestore emulator instead when FIRESTORE_EMULATOR_HOST is set.
 *
 * Values: JS Date <-> timestampValue, so documents round-trip with real Dates like the rest of the app.
 */

export interface ServiceAccount {
  project_id: string
  client_email: string
  private_key: string
}

type FsValue =
  | { nullValue: null }
  | { booleanValue: boolean }
  | { integerValue: string }
  | { doubleValue: number }
  | { timestampValue: string }
  | { stringValue: string }
  | { arrayValue: { values?: FsValue[] } }
  | { mapValue: { fields?: Record<string, FsValue> } }

export type Op = 'EQUAL' | 'NOT_EQUAL' | 'LESS_THAN' | 'LESS_THAN_OR_EQUAL' | 'GREATER_THAN' | 'GREATER_THAN_OR_EQUAL' | 'ARRAY_CONTAINS' | 'IN' | 'ARRAY_CONTAINS_ANY'
export type Where = [field: string, op: Op, value: unknown]

export interface QueryOptions {
  orderBy?: Array<[field: string, dir?: 'ASCENDING' | 'DESCENDING']>
  limit?: number
  select?: string[]
}

export type Write =
  | { set: string; data: Record<string, unknown>; ifUpdateTime?: string; mustNotExist?: boolean }
  | { update: string; data: Record<string, unknown>; ifUpdateTime?: string; mustExist?: boolean }
  | { delete: string }

export class FirestoreError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message)
    this.name = 'FirestoreError'
  }
}

// ───────── Value encoding ─────────

export function toValue(v: unknown): FsValue {
  if (v === null || v === undefined) return { nullValue: null }
  if (v instanceof Date) return { timestampValue: v.toISOString() }
  if (typeof v === 'boolean') return { booleanValue: v }
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }
  if (typeof v === 'string') return { stringValue: v }
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toValue) } }
  if (typeof v === 'object') return { mapValue: { fields: toFields(v as Record<string, unknown>) } }
  return { stringValue: String(v) }
}

export function toFields(o: Record<string, unknown>): Record<string, FsValue> {
  const out: Record<string, FsValue> = {}
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = toValue(v)
  return out
}

export function fromValue(v: FsValue): unknown {
  if ('nullValue' in v) return null
  if ('booleanValue' in v) return v.booleanValue
  if ('integerValue' in v) return Number(v.integerValue)
  if ('doubleValue' in v) return v.doubleValue
  if ('timestampValue' in v) return new Date(v.timestampValue)
  if ('stringValue' in v) return v.stringValue
  if ('arrayValue' in v) return (v.arrayValue.values ?? []).map(fromValue)
  if ('mapValue' in v) return fromFields(v.mapValue.fields ?? {})
  return null
}

export function fromFields(f: Record<string, FsValue>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(f)) out[k] = fromValue(v)
  return out
}

// ───────── Client ─────────

let tokenCache: { token: string; exp: number; key: string } | null = null

export class Firestore {
  private root: string
  private docsBase: string
  readonly projectId: string

  constructor(
    private sa: ServiceAccount | null,
    private emulatorHost?: string,
    projectId?: string,
  ) {
    this.projectId = sa?.project_id ?? projectId ?? 'demo-project'
    const origin = emulatorHost ? `http://${emulatorHost}` : 'https://firestore.googleapis.com'
    this.root = `projects/${this.projectId}/databases/(default)/documents`
    this.docsBase = `${origin}/v1/${this.root}`
  }

  /** OAuth access token for the service account (cached until shortly before expiry). */
  async accessToken(): Promise<string> {
    if (this.emulatorHost) return 'owner'
    if (!this.sa) throw new Error('FIREBASE_SERVICE_ACCOUNT is not configured.')
    const now = Math.floor(Date.now() / 1000)
    if (tokenCache && tokenCache.key === this.sa.client_email && tokenCache.exp - 60 > now) return tokenCache.token
    const key = await importPKCS8(this.sa.private_key, 'RS256')
    const assertion = await new SignJWT({ scope: 'https://www.googleapis.com/auth/cloud-platform' })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(this.sa.client_email)
      .setSubject(this.sa.client_email)
      .setAudience('https://oauth2.googleapis.com/token')
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(key)
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    })
    const data = (await res.json()) as { access_token?: string; expires_in?: number; error_description?: string }
    if (!data.access_token) throw new Error(`Google sign-in for the service account failed: ${data.error_description ?? res.status}`)
    tokenCache = { token: data.access_token, exp: now + (data.expires_in ?? 3600), key: this.sa.client_email }
    return data.access_token
  }

  private async call<T>(url: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(url, {
      ...init,
      headers: { authorization: `Bearer ${await this.accessToken()}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
    })
    if (res.status === 404 && init.method !== 'POST') return null as T
    const text = await res.text()
    if (!res.ok) {
      let code = String(res.status)
      let message = text.slice(0, 300)
      try {
        const e = JSON.parse(text) as { error?: { status?: string; message?: string } } | Array<{ error?: { status?: string; message?: string } }>
        const err = Array.isArray(e) ? e[0]?.error : e.error
        code = err?.status ?? code
        message = err?.message ?? message
      } catch {
        /* keep raw */
      }
      throw new FirestoreError(res.status, code, `Firestore ${code}: ${message}`)
    }
    return (text ? JSON.parse(text) : null) as T
  }

  private name(path: string) {
    return `${this.root}/${path}`
  }

  async get<T = Record<string, unknown>>(path: string): Promise<(T & { _updateTime: string }) | null> {
    const doc = await this.call<{ fields?: Record<string, FsValue>; updateTime: string } | null>(`${this.docsBase}/${path}`)
    if (!doc) return null
    return { ...(fromFields(doc.fields ?? {}) as T), _updateTime: doc.updateTime }
  }

  /** Read many documents in one call (missing ones come back as null), in the order requested. */
  async getAll<T = Record<string, unknown>>(paths: string[]): Promise<Array<T | null>> {
    if (!paths.length) return []
    const out = new Map<string, T>()
    for (let i = 0; i < paths.length; i += 300) {
      const chunk = paths.slice(i, i + 300)
      const res = await this.call<Array<{ found?: { name: string; fields?: Record<string, FsValue> } }>>(`${this.docsBase}:batchGet`, {
        method: 'POST',
        body: JSON.stringify({ documents: chunk.map((p) => this.name(p)) }),
      })
      for (const r of res) if (r.found) out.set(r.found.name.slice(this.root.length + 1), fromFields(r.found.fields ?? {}) as T)
    }
    return paths.map((p) => out.get(p) ?? null)
  }

  private structured(collection: string, where: Where[], opts: QueryOptions = {}) {
    const filters = where.map(([field, op, value]) =>
      value === null && op === 'EQUAL'
        ? { unaryFilter: { field: { fieldPath: field }, op: 'IS_NULL' } }
        : { fieldFilter: { field: { fieldPath: field }, op, value: toValue(value) } },
    )
    return {
      from: [{ collectionId: collection }],
      ...(filters.length === 1 ? { where: filters[0] } : filters.length > 1 ? { where: { compositeFilter: { op: 'AND', filters } } } : {}),
      ...(opts.orderBy ? { orderBy: opts.orderBy.map(([f, d]) => ({ field: { fieldPath: f }, direction: d ?? 'ASCENDING' })) } : {}),
      ...(opts.limit ? { limit: opts.limit } : {}),
      ...(opts.select ? { select: { fields: opts.select.map((f) => ({ fieldPath: f })) } } : {}),
    }
  }

  async query<T = Record<string, unknown>>(collection: string, where: Where[] = [], opts: QueryOptions = {}): Promise<Array<T & { _id: string; _updateTime: string }>> {
    const res = await this.call<Array<{ document?: { name: string; fields?: Record<string, FsValue>; updateTime: string } }>>(`${this.docsBase}:runQuery`, {
      method: 'POST',
      body: JSON.stringify({ structuredQuery: this.structured(collection, where, opts) }),
    })
    return res
      .filter((r) => r.document)
      .map((r) => ({ ...(fromFields(r.document!.fields ?? {}) as T), _id: r.document!.name.split('/').pop()!, _updateTime: r.document!.updateTime }))
  }

  async count(collection: string, where: Where[] = []): Promise<number> {
    const res = await this.call<Array<{ result?: { aggregateFields?: { n?: FsValue } } }>>(`${this.docsBase}:runAggregationQuery`, {
      method: 'POST',
      body: JSON.stringify({ structuredAggregationQuery: { structuredQuery: this.structured(collection, where), aggregations: [{ alias: 'n', count: {} }] } }),
    })
    const n = res[0]?.result?.aggregateFields?.n
    return n ? Number(fromValue(n)) : 0
  }

  /**
   * Atomic batch of up to 500 writes. Returns each write's new updateTime.
   * Preconditions (ifUpdateTime / mustExist / mustNotExist) make a write conditional:
   * if any fails, nothing is written and a FirestoreError (FAILED_PRECONDITION) is thrown.
   */
  async commit(writes: Write[]): Promise<string[]> {
    if (!writes.length) return []
    if (writes.length > 500) throw new Error('A Firestore batch can hold at most 500 writes.')
    const body = {
      writes: writes.map((w) => {
        if ('delete' in w) return { delete: this.name(w.delete) }
        const path = 'set' in w ? w.set : w.update
        const base: Record<string, unknown> = { update: { name: this.name(path), fields: toFields(w.data) } }
        if ('update' in w) base.updateMask = { fieldPaths: Object.keys(w.data).filter((k) => w.data[k] !== undefined).map(maskPath) }
        if (w.ifUpdateTime) base.currentDocument = { updateTime: w.ifUpdateTime }
        else if ('mustNotExist' in w && w.mustNotExist) base.currentDocument = { exists: false }
        else if ('update' in w && w.mustExist !== false) base.currentDocument = { exists: true }
        return base
      }),
    }
    const res = await this.call<{ writeResults?: Array<{ updateTime?: string }>; commitTime: string }>(`${this.docsBase}:commit`, { method: 'POST', body: JSON.stringify(body) })
    return (res.writeResults ?? []).map((r) => r.updateTime ?? res.commitTime)
  }

  /** Many writes, committed in batches of 500 (not atomic across batches). */
  async commitAll(writes: Write[]) {
    for (let i = 0; i < writes.length; i += 500) await this.commit(writes.slice(i, i + 500))
  }
}

/** Field names with characters outside [A-Za-z0-9_] must be backtick-quoted in update masks. */
function maskPath(k: string) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? k : `\`${k.replace(/`/g, '\\`')}\``
}

export function isPreconditionFailure(e: unknown) {
  return e instanceof FirestoreError && (e.code === 'FAILED_PRECONDITION' || e.code === 'ABORTED' || e.code === 'NOT_FOUND' || e.code === 'ALREADY_EXISTS')
}
