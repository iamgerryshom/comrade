import { IDENTITY_HEADERS, type Env, type Identity } from './env'
import { verifyIdToken } from './firebase'

export { Backend } from './backend'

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
        return withCors(await backend(env).fetch(forward(req, '/rpc', identity, await req.text())), cors)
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

      if (url.pathname === '/hooks/hostpinnacle') {
        if (!env.HOOK_SECRET || url.searchParams.get('key') !== env.HOOK_SECRET) return new Response('Forbidden', { status: 403 })
        const body = req.method === 'GET' ? url.searchParams.toString() : await req.text()
        return backend(env).fetch(new Request(new URL('/hook', req.url), { method: 'POST', body }))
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
