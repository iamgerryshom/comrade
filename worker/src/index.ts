import { encode, decode } from '@/lib/wire'
import { FunctionsError } from '@/services/types'
import type { User } from '@/types'
import { api, PUBLIC, type Ctx } from './api'
import { IDENTITY_HEADERS, type Env, type Identity } from './env'
import { verifyIdToken } from './firebase'
import { FirestoreError } from './firestore'
import { armTimer, firestoreFor } from './timer'

export { Backend } from './backend'
export { NoticeTimer } from './timer'

/**
 * Routes
 *   POST /api/rpc              one service call, JSON body {method, args}      (Bearer Firebase ID token, optional for public calls)
 *   GET  /api/ws?token=…       WebSocket for live queries
 *   POST /api/upload           attachment upload to R2 (max 2 MB)             (Bearer token required)
 *   GET  /files/<key>          attachment download
 *   POST /hooks/hostpinnacle?key=…   HostPinnacle delivery reports
 *   GET  /health
 */

const MAX_UPLOAD = 2 * 1024 * 1024

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url)
    const origin = req.headers.get('origin')
    const cors = corsHeaders(origin, env)

    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors })

    try {
      if (url.pathname === '/health') return withCors(new Response('ok'), cors)



      if (url.pathname === '/api/rpc' && req.method === 'POST') {
        const identity = await identityOf(req, url, env)
        if (identity === 'invalid') return withCors(errorJson('unauthenticated', 'Your session has expired. Please sign in again.'), cors)
        if (env.DATA_BACKEND === 'do') return withCors(await backend(env).fetch(forward(req, '/rpc', identity, await req.text())), cors)
        return withCors(await firestoreRpc(req, env, identity, url), cors)
      }

      if (url.pathname === '/api/ws') {
        if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('Expected a WebSocket', { status: 426 })
        if (origin && !allowed(origin, env)) return new Response('Origin not allowed', { status: 403 })
        const identity = await identityOf(req, url, env)
        if (identity === 'invalid' || !identity) return new Response('Unauthorized', { status: 401 })
        const fwd = new Request(new URL('/ws', req.url), { headers: identityHeaders(identity, new Headers({ upgrade: 'websocket' })) })
        return backend(env).fetch(fwd)
      }

      if (url.pathname === '/api/upload' && req.method === 'POST') {
        const identity = await identityOf(req, url, env)
        if (identity === 'invalid' || !identity) return withCors(errorJson('unauthenticated', 'Please sign in again.'), cors)
        const form = await req.formData()
        const file = form.get('file')
        if (!(file instanceof File)) return withCors(errorJson('invalid-argument', 'No file received.'), cors)
        if (file.size > MAX_UPLOAD) return withCors(errorJson('invalid-argument', 'Attachments are limited to 2 MB.'), cors)
        const safe = file.name.replace(/[^\w.\-]+/g, '_').slice(-80) || 'file'
        const key = `${crypto.randomUUID()}/${safe}`
        const contentType = file.type || 'application/octet-stream'
        await env.FILES.put(key, file.stream(), { httpMetadata: { contentType }, customMetadata: { uploadedBy: identity.firebaseUid } })
        const body = { ok: true, value: { name: file.name, size: file.size, contentType, url: `${url.origin}/files/${key}` } }
        return withCors(new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }), cors)
      }

      if (url.pathname.startsWith('/files/') && req.method === 'GET') {
        const key = decodeURIComponent(url.pathname.slice('/files/'.length))
        const obj = await env.FILES.get(key)
        if (!obj) return new Response('Not found', { status: 404 })
        const headers = new Headers(cors)
        obj.writeHttpMetadata(headers)
        headers.set('cache-control', 'private, max-age=86400')
        return new Response(obj.body, { headers })
      }

      // One-off: copy accounts and settings from the original store into Firestore (MIGRATE_KEY secret)
      if (url.pathname === '/admin/migrate') {
        if (!env.MIGRATE_KEY || url.searchParams.get('key') !== env.MIGRATE_KEY) return new Response('Forbidden', { status: 403 })
        return migrate(env)
      }

      if (url.pathname === '/hooks/hostpinnacle') {
        if (!env.HOOK_SECRET || url.searchParams.get('key') !== env.HOOK_SECRET) return new Response('Forbidden', { status: 403 })
        const body = req.method === 'GET' ? url.searchParams.toString() : await req.text()
        if (env.DATA_BACKEND === 'do') return backend(env).fetch(new Request(new URL('/hook', req.url), { method: 'POST', body }))
        return deliveryReport(env, body)
      }

      return withCors(new Response('Not found', { status: 404 }), cors)
    } catch (err) {
      console.error(err)
      const reason = err instanceof Error ? err.message : String(err)
      return withCors(errorJson('internal', `Something went wrong on the server (${url.pathname}: ${reason.slice(0, 160)})`), cors)
    }
  },
} satisfies ExportedHandler<Env>

function backend(env: Env) {
  return env.BACKEND.get(env.BACKEND.idFromName('main'))
}

/** null = no token sent (public call); 'invalid' = token sent but rejected. */
async function identityOf(req: Request, url: URL, env: Env): Promise<Identity | null | 'invalid'> {
  // Local testing only (`wrangler dev` with DEV_TRUST_HEADERS=true in .dev.vars): take the identity from headers.
  if (env.DEV_TRUST_HEADERS === 'true') {
    const devUid = req.headers.get('x-dev-uid') ?? url.searchParams.get('dev_uid')
    const devEmail = req.headers.get('x-dev-email') ?? url.searchParams.get('dev_email') ?? ''
    if (devUid) return { firebaseUid: devUid, email: devEmail.toLowerCase(), emailVerified: true }
  }
  const auth = req.headers.get('authorization')
  const token = auth?.startsWith('Bearer ') ? auth.slice(7) : url.searchParams.get('token')
  if (!token) return null
  return (await verifyIdToken(token, env)) ?? 'invalid'
}

function identityHeaders(identity: Identity | null, headers = new Headers()) {
  if (identity) {
    headers.set(IDENTITY_HEADERS.uid, identity.firebaseUid)
    headers.set(IDENTITY_HEADERS.email, identity.email)
    headers.set(IDENTITY_HEADERS.verified, String(identity.emailVerified))
  }
  return headers
}

function forward(req: Request, path: string, identity: Identity | null, body: string) {
  return new Request(new URL(path, req.url), { method: 'POST', body, headers: identityHeaders(identity, new Headers({ 'content-type': 'application/json' })) })
}

/** ALLOWED_ORIGINS entries are exact origins, or patterns with "*" (e.g. Vercel preview deployments). */
function allowed(origin: string, env: Env) {
  return env.ALLOWED_ORIGINS.split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .some((p) => (p.includes('*') ? new RegExp(`^${p.split('*').map(escapeRe).join('[a-z0-9-]*')}$`).test(origin) : p === origin))
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function corsHeaders(origin: string | null, env: Env): Headers {
  const h = new Headers()
  if (origin && allowed(origin, env)) {
    h.set('access-control-allow-origin', origin)
    h.set('vary', 'origin')
    h.set('access-control-allow-headers', 'authorization, content-type')
    h.set('access-control-allow-methods', 'GET, POST, OPTIONS')
    h.set('access-control-max-age', '86400')
  }
  return h
}

function withCors(res: Response, cors: Headers) {
  const out = new Response(res.body, res)
  cors.forEach((v, k) => out.headers.set(k, v))
  return out
}

function errorJson(code: string, message: string) {
  return new Response(JSON.stringify({ ok: false, code, message }), { headers: { 'content-type': 'application/json' } })
}

// ───────── Firestore data backend ─────────

async function firestoreRpc(req: Request, env: Env, identity: Identity | null, url: URL): Promise<Response> {
  let method = ''
  const reply = (v: unknown) => new Response(encode(v), { headers: { 'content-type': 'application/json' } })
  try {
    const body = decode<{ method: string; args?: unknown[] }>(await req.text())
    method = body.method
    const fn = api[method]
    if (!fn) throw new FunctionsError('not-found', `Unknown method ${method}`)
    if (!identity && !PUBLIC.has(method)) throw new FunctionsError('unauthenticated', 'Please sign in again.')
    const ctx: Ctx = { fs: firestoreFor(env), env, identity, origin: url.origin, now: new Date(), users: new Map(), timer: (id, at) => armTimer(env, id, at) }
    return reply({ ok: true, value: await fn(ctx, body.args ?? []) })
  } catch (err) {
    if (err instanceof FunctionsError) return reply({ ok: false, code: err.code, message: err.message })
    console.error(method, err)
    const reason = err instanceof FirestoreError || err instanceof Error ? err.message : String(err)
    return reply({ ok: false, code: 'internal', message: `Something went wrong on the server (${method}: ${reason.slice(0, 160)})` })
  }
}

/** HostPinnacle delivery reports: kept raw for inspection, and matched to SMS records when possible. */
async function deliveryReport(env: Env, text: string): Promise<Response> {
  const fs = firestoreFor(env)
  const now = new Date()
  const fields: Record<string, string> = {}
  try {
    for (const [k, v] of Object.entries(JSON.parse(text) as Record<string, unknown>)) fields[k.toLowerCase()] = String(v)
  } catch {
    for (const [k, v] of new URLSearchParams(text)) fields[k.toLowerCase()] = v
  }
  await fs.commit([{ set: `smsReports/${crypto.randomUUID()}`, data: { at: now, body: text.slice(0, 10_000) } }])
  const txn = fields['transactionid'] ?? fields['txid'] ?? fields['msgid'] ?? fields['messageid'] ?? ''
  const mobile = (fields['mobile'] ?? fields['msisdn'] ?? fields['to'] ?? '').replace(/^\+/, '')
  const status = (fields['status'] ?? fields['dlrstatus'] ?? fields['deliverystatus'] ?? '').toUpperCase()
  const delivered = /DELIV/.test(status) && !/UNDELIV/.test(status)
  const failed = /FAIL|UNDELIV|REJECT|EXPIRED/.test(status)
  if (txn && (delivered || failed)) {
    const sms = await fs.query<{ id: string; to: string; deliveryId: string | null }>('smsMessages', [['providerMessageId', 'EQUAL', txn]])
    for (const s of sms.filter((x) => !mobile || x.to.replace(/^\+/, '') === mobile)) {
      const note = fields['cause'] ?? fields['reason'] ?? fields['description'] ?? null
      const writes: Parameters<typeof fs.commit>[0] = [
        { update: `smsMessages/${s.id}`, data: { status: delivered ? 'DELIVERED' : 'FAILED', deliveredAt: delivered ? now : null, operatorStatus: status, operatorNote: note, checkedAt: now, ...(delivered ? { error: null } : { error: note ?? status }) } },
      ]
      await fs.commit(writes)
      if (s.deliveryId) {
        const d = await fs.get<{ status: string; notificationId: string }>(`deliveries/${s.deliveryId}`)
        if (d?.status === 'SMS_SENT') {
          await fs.commit([{ update: `deliveries/${s.deliveryId}`, data: { status: delivered ? 'SMS_DELIVERED' : 'SMS_FAILED', updatedAt: now }, ifUpdateTime: d._updateTime }]).catch(() => {})
          await armTimer(env, d.notificationId, 'soon')
        }
      }
    }
  }
  return new Response('ok')
}

/** Copy users (keyed by their Firebase uid), leadership positions and settings from the original store. */
async function migrate(env: Env): Promise<Response> {
  const fs = firestoreFor(env)
  const res = await backend(env).fetch(new Request('https://backend/export'))
  const data = decode<{ users: User[]; settings: Record<string, unknown> | null; positions: Array<Record<string, unknown>>; links: Array<{ firebase_uid: string; uid: string }> }>(await res.text())
  const toFirebase = new Map(data.links.map((l) => [l.uid, l.firebase_uid]))
  const uidMap = new Map(data.users.map((u) => [u.uid, toFirebase.get(u.uid) ?? u.uid]))
  const writes: Parameters<typeof fs.commit>[0] = []
  for (const u of data.users) {
    const uid = uidMap.get(u.uid)!
    writes.push({ set: `users/${uid}`, data: { ...u, uid, nameLower: u.name.toLowerCase(), admissionNumber: u.admissionNumber?.toUpperCase() ?? null, staffNumber: u.staffNumber?.toUpperCase() ?? null } })
  }
  for (const p of data.positions) writes.push({ set: `leadershipPositions/${p.id}`, data: { ...p, userId: uidMap.get(String(p.userId)) ?? p.userId } })
  if (data.settings) writes.push({ set: 'settings/app', data: { ...data.settings, smsSenderId: env.SMS_SENDER_ID || data.settings.smsSenderId } })
  await fs.commitAll(writes)
  return new Response(JSON.stringify({ users: data.users.map((u) => ({ name: u.name, role: u.role, from: u.uid, to: uidMap.get(u.uid) })), positions: data.positions.length, settings: !!data.settings }, null, 2), {
    headers: { 'content-type': 'application/json' },
  })
}
