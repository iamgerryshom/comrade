import type { Auth, User as FirebaseUser } from 'firebase/auth'
import { studentSignUpInput } from '@/core/schemas'
import { env } from '@/lib/env'
import { getFirebaseApp } from '@/lib/firebase'
import { decode, encode } from '@/lib/wire'
import { createFirestoreLive } from './firestoreLive'
import type { Claims } from '@/types'
import {
  FunctionsError,
  type AuthService,
  type AuthUser,
  type Functions,
  type FunctionsErrorCode,
  type Services,
  type Unsubscribe,
} from '../types'

/**
 * Cloudflare implementation of the service layer.
 *  - Sign-in: Firebase Authentication (email + password). Admission/staff numbers are resolved to an email first.
 *  - Every read/write: POST {method, args} to the Worker (/api/rpc) with the user's Firebase ID token.
 *  - Live queries (inbox, sent, timeline, logs…): one WebSocket (/api/ws); the server pushes fresh results.
 *  - Attachments: /api/upload → Cloudflare R2.
 * The Worker runs the same business rules as the demo backend, so screens behave the same.
 */

/** Same shape as Firebase Auth errors, as the mock backend throws them. */
export class AuthError extends Error {
  constructor(
    public code: 'auth/invalid-credential' | 'auth/user-disabled' | 'auth/network-request-failed' | 'auth/email-already-in-use' | 'auth/invalid-argument',
    message: string,
  ) {
    super(message)
    this.name = 'AuthError'
  }
}

const WRONG = 'Wrong email/admission number or password.'

function mapFirebaseError(err: unknown): AuthError {
  const code = (err as { code?: string })?.code ?? ''
  if (code === 'auth/user-disabled') return new AuthError('auth/user-disabled', 'This account has been deactivated. Contact the registrar.')
  if (code === 'auth/network-request-failed') return new AuthError('auth/network-request-failed', 'No connection. Check your internet and try again.')
  if (code === 'auth/email-already-in-use') return new AuthError('auth/email-already-in-use', 'An account with that email already exists. Sign in instead.')
  if (code === 'auth/weak-password') return new AuthError('auth/invalid-argument', 'Choose a stronger password (at least 8 characters).')
  if (code === 'auth/invalid-email') return new AuthError('auth/invalid-argument', 'Enter a valid email address.')
  if (code === 'auth/too-many-requests') return new AuthError('auth/invalid-credential', 'Too many attempts. Wait a few minutes and try again.')
  return new AuthError('auth/invalid-credential', WRONG)
}

export async function createCloudflareServices(): Promise<Services> {
  if (!env.apiUrl) throw new Error('VITE_API_URL is not set: it must point at the Cloudflare Worker.')
  const app = await getFirebaseApp()
  const fa = await import('firebase/auth')
  const auth: Auth = fa.getAuth(app)

  // ───────── Transport ─────────

  async function token(): Promise<string | null> {
    return auth.currentUser ? auth.currentUser.getIdToken() : null
  }

  async function rpc<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
    const t = await token()
    let res: Response
    try {
      res = await fetch(`${env.apiUrl}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(t ? { authorization: `Bearer ${t}` } : {}) },
        body: encode({ method, args }),
      })
    } catch {
      throw new FunctionsError('internal', 'No connection to the server. Check your internet and try again.')
    }
    const body = decode<{ ok: boolean; value?: T; code?: FunctionsErrorCode; message?: string }>(await res.text())
    if (!body.ok) throw new FunctionsError(body.code ?? 'internal', body.message ?? 'Something went wrong.')
    return body.value as T
  }

  // Live data: straight from Firestore in Firebase data mode, otherwise over the Worker's WebSocket
  const live: LiveConnection = env.dataSource === 'firebase' ? await createFirestoreLive(app, auth) : createLiveConnection(token)

  // ───────── Auth ─────────

  type Me = { status: 'ok' | 'disabled' | 'verify' | 'none'; user: AuthUser | null }
  let current: AuthUser | null = null
  let resolved = false
  const authListeners = new Set<(u: AuthUser | null) => void>()
  const emit = () => {
    for (const l of authListeners) l(current)
  }

  async function loadMe(): Promise<Me> {
    if (!auth.currentUser) return { status: 'none', user: null }
    try {
      return await rpc<Me>('auth.me')
    } catch {
      return { status: 'none', user: null }
    }
  }

  let lastFirebaseUid: string | null = null
  fa.onAuthStateChanged(auth, async (fbUser: FirebaseUser | null) => {
    const me = fbUser ? await loadMe() : { status: 'none' as const, user: null }
    current = me.status === 'ok' ? me.user : null
    if ((fbUser?.uid ?? null) !== lastFirebaseUid) {
      lastFirebaseUid = fbUser?.uid ?? null
      live.reset()
    }
    resolved = true
    emit()
  })

  const authService: AuthService = {
    get currentUser() {
      return current
    },

    onAuthStateChanged(cb) {
      authListeners.add(cb)
      if (resolved) queueMicrotask(() => cb(current))
      return () => authListeners.delete(cb)
    },

    async signIn(identifier, password) {
      let email = identifier.trim()
      if (!email.includes('@')) {
        try {
          email = (await rpc<{ email: string }>('functions.resolveLoginIdentifier', { identifier: email })).email
        } catch {
          throw new AuthError('auth/invalid-credential', WRONG)
        }
      }
      try {
        await fa.signInWithEmailAndPassword(auth, email.toLowerCase(), password)
      } catch (e) {
        throw mapFirebaseError(e)
      }
      const me = await loadMe()
      if (me.status === 'ok' && me.user) {
        current = me.user
        live.reset()
        emit()
        return me.user
      }
      if (me.status === 'verify' && auth.currentUser) await fa.sendEmailVerification(auth.currentUser).catch(() => {})
      await fa.signOut(auth)
      if (me.status === 'disabled') throw new AuthError('auth/user-disabled', 'This account has been deactivated. Contact the registrar.')
      if (me.status === 'verify') throw new AuthError('auth/invalid-credential', 'Please verify your email first: we sent you a link. Then sign in again.')
      throw new AuthError('auth/invalid-credential', 'No account is linked to this email yet. Students can sign up; staff should ask an administrator.')
    },

    async signUpStudent(raw) {
      const parsed = studentSignUpInput.safeParse(raw)
      if (!parsed.success) throw new AuthError('auth/invalid-argument', parsed.error.issues[0]?.message ?? 'Check the form and try again.')
      const { password, ...profile } = parsed.data
      let fbUser: FirebaseUser
      try {
        fbUser = (await fa.createUserWithEmailAndPassword(auth, profile.email.toLowerCase(), password)).user
      } catch (e) {
        throw mapFirebaseError(e)
      }
      try {
        await rpc('auth.signUpStudent', { ...profile, email: profile.email.toLowerCase() })
      } catch (e) {
        // The server may have saved the profile even though the reply was lost: if so, carry on.
        const saved = await loadMe()
        if (saved.status === 'ok' && saved.user) {
          current = saved.user
          live.reset()
          emit()
          return saved.user
        }
        // Otherwise keep Firebase and the app in step: remove the half-created account
        await fbUser.delete().catch(() => fa.signOut(auth))
        const msg = e instanceof Error ? e.message : 'Could not create your account.'
        throw new AuthError(/already/i.test(msg) ? 'auth/email-already-in-use' : 'auth/invalid-argument', msg)
      }
      void fa.sendEmailVerification(fbUser).catch(() => {})
      const me = await loadMe()
      current = me.user
      live.reset()
      emit()
      if (!current) throw new AuthError('auth/invalid-argument', 'Your account was created but could not be loaded. Try signing in.')
      return current
    },

    async sendPasswordReset(identifier) {
      let email = identifier.trim()
      try {
        if (!email.includes('@')) email = (await rpc<{ email: string }>('functions.resolveLoginIdentifier', { identifier: email })).email
        await fa.sendPasswordResetEmail(auth, email.toLowerCase())
      } catch (e) {
        // Don't reveal whether an account exists; only surface connection problems
        const code = (e as { code?: string })?.code ?? ''
        if (code === 'auth/network-request-failed') throw mapFirebaseError(e)
        if (code === 'auth/too-many-requests') throw new AuthError('auth/invalid-credential', 'Too many attempts. Wait a few minutes and try again.')
      }
    },

    async signOut() {
      await fa.signOut(auth)
      current = null
      live.reset()
      emit()
    },

    async getIdTokenClaims() {
      return current ? rpc<Claims>('auth.claims') : null
    },
  }

  // ───────── Devices ─────────

  const DEVICE_KEY = 'flare.deviceId'
  const getDeviceId = () => {
    let id = localStorage.getItem(DEVICE_KEY)
    if (!id) {
      id = `web_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
      localStorage.setItem(DEVICE_KEY, id)
    }
    return id
  }

  // ───────── Functions (one RPC each) ─────────

  const fn = <K extends keyof Functions>(name: K) => ((input?: unknown) => rpc(`functions.${name}`, input)) as Functions[K]
  const functions: Functions = {
    sendNotification: fn('sendNotification'),
    previewAudience: fn('previewAudience'),
    lookupStudent: fn('lookupStudent'),
    searchRecipients: fn('searchRecipients'),
    ackDelivery: fn('ackDelivery'),
    getNodeDetails: fn('getNodeDetails'),
    getAnalytics: fn('getAnalytics'),
    resolveLoginIdentifier: fn('resolveLoginIdentifier'),
    getSendQuota: fn('getSendQuota'),
    updateSettings: fn('updateSettings'),
    adminListUsers: fn('adminListUsers'),
    adminSaveUser: fn('adminSaveUser'),
    adminSetUserActive: fn('adminSetUserActive'),
    adminListPositions: fn('adminListPositions'),
    adminAssignPosition: fn('adminAssignPosition'),
    adminEndPosition: fn('adminEndPosition'),
  }

  return {
    auth: authService,
    directory: {
      getHierarchy: () => rpc('directory.getHierarchy'),
      subscribeToProfile: (uid, cb) => live.subscribe('directory.subscribeToProfile', [uid], cb),
      updateProfile: (input) => rpc('directory.updateProfile', input),
      completeOnboarding: () => rpc('directory.completeOnboarding'),
      getMyUnits: () => rpc('directory.getMyUnits'),
      listMyPositions: () => rpc('directory.listMyPositions'),
    },
    notifications: {
      subscribeToInbox: (uid, cb) => live.subscribe('notifications.subscribeToInbox', [uid], cb),
      getNotice: (id) => rpc('notifications.getNotice', id),
      findByShortCode: (code) => rpc('notifications.findByShortCode', code),
      subscribeToSent: (uid, cb) => live.subscribe('notifications.subscribeToSent', [uid], cb),
      subscribeToNotification: (id, cb) => live.subscribe('notifications.subscribeToNotification', [id], cb),
      listDrafts: () => rpc('notifications.listDrafts'),
      saveDraft: (input) => rpc('notifications.saveDraft', input),
      deleteDraft: (id) => rpc('notifications.deleteDraft', id),
      listSavedGroups: () => rpc('notifications.listSavedGroups'),
      saveGroup: (name, memberIds) => rpc('notifications.saveGroup', name, memberIds),
      deleteGroup: (id) => rpc('notifications.deleteGroup', id),
      async uploadAttachment(file) {
        const t = await token()
        if (!t) throw new FunctionsError('unauthenticated', 'Please sign in again.')
        if (file.size > 2 * 1024 * 1024) throw new FunctionsError('invalid-argument', 'Attachments are limited to 2 MB.')
        const form = new FormData()
        form.append('file', file)
        const res = await fetch(`${env.apiUrl}/api/upload`, { method: 'POST', headers: { authorization: `Bearer ${t}` }, body: form })
        const body = (await res.json()) as { ok: boolean; value?: { name: string; size: number; contentType: string; url: string }; code?: FunctionsErrorCode; message?: string }
        if (!body.ok || !body.value) throw new FunctionsError(body.code ?? 'internal', body.message ?? 'Upload failed.')
        return body.value
      },
    },
    deliveries: {
      ack: async (deliveryId, deviceId, channel) => (await functions.ackDelivery({ deliveryId, deviceId, channel })).result,
      markRead: (deliveryId) => rpc('deliveries.markRead', deliveryId, getDeviceId()),
      archive: (deliveryId, archived) => rpc('deliveries.archive', deliveryId, archived),
      setDone: (deliveryId, done) => rpc('deliveries.setDone', deliveryId, done),
      vote: (notificationId, optionIds) => rpc('deliveries.vote', notificationId, optionIds),
      subscribeToNotificationDeliveries: (id, cb) => live.subscribe('deliveries.subscribeToNotificationDeliveries', [id], cb),
    },
    sms: {
      subscribeToSmsInbox: (cb) => live.subscribe('sms.subscribeToSmsInbox', [], cb),
      subscribeToSmsLogs: (cb) => live.subscribe('sms.subscribeToSmsLogs', [], cb),
    },
    audit: { subscribeToAuditLogs: (cb) => live.subscribe('audit.subscribeToAuditLogs', [], cb) },
    settings: { subscribeToSettings: (cb) => live.subscribe('settings.subscribeToSettings', [], cb) },
    devices: {
      getDeviceId,
      registerDevice: (_uid, opts) => rpc('devices.register', getDeviceId(), browserName(), opts),
      subscribeToDevices: (uid, cb) => live.subscribe('devices.subscribeToDevices', [uid], cb),
      removeDevice: (id) => rpc('devices.remove', id),
    },
    functions,
    demo: null,
  }
}

// ───────── Live queries over one WebSocket ─────────

interface LiveConnection {
  subscribe<T>(name: string, args: unknown[], cb: (v: T) => void): Unsubscribe
  /** Reconnect (after sign-in, sign-out or switching account). */
  reset(): void
}

function createLiveConnection(getToken: () => Promise<string | null>): LiveConnection {
  const wsBase = env.apiUrl.replace(/^http/, 'ws')
  const subs = new Map<string, { name: string; args: unknown[]; cb: (v: unknown) => void }>()
  let ws: WebSocket | null = null
  let seq = 0
  let backoff = 1000
  let retry: ReturnType<typeof setTimeout> | undefined
  let generation = 0

  const sendSub = (id: string) => {
    const s = subs.get(id)
    if (s && ws?.readyState === WebSocket.OPEN) ws.send(encode({ t: 'sub', id, name: s.name, args: s.args }))
  }

  async function connect() {
    clearTimeout(retry)
    if (ws || subs.size === 0) return
    const gen = ++generation
    const t = await getToken()
    if (gen !== generation || !t || ws) return
    const sock = new WebSocket(`${wsBase}/api/ws?token=${encodeURIComponent(t)}`)
    ws = sock
    sock.onopen = () => {
      backoff = 1000
      for (const id of subs.keys()) sendSub(id)
    }
    sock.onmessage = (e) => {
      const m = decode<{ t: string; id?: string; v?: unknown }>(String(e.data))
      if (m.t === 'data' && m.id) subs.get(m.id)?.cb(m.v)
    }
    sock.onclose = () => {
      if (ws === sock) ws = null
      if (subs.size === 0) return
      retry = setTimeout(() => void connect(), backoff)
      backoff = Math.min(backoff * 2, 30_000)
    }
  }

  // Phones drop sockets in the background: reconnect as soon as the app is visible or online again
  if (typeof window !== 'undefined') {
    const wake = () => {
      if (!ws && subs.size) {
        backoff = 1000
        void connect()
      }
    }
    window.addEventListener('online', wake)
    document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && wake())
  }

  return {
    subscribe(name, args, cb) {
      const id = String(++seq)
      subs.set(id, { name, args, cb: cb as (v: unknown) => void })
      if (ws?.readyState === WebSocket.OPEN) sendSub(id)
      else void connect()
      return () => {
        subs.delete(id)
        if (ws?.readyState === WebSocket.OPEN) ws.send(encode({ t: 'unsub', id }))
        if (subs.size === 0) {
          ws?.close()
          ws = null
        }
      }
    },
    reset() {
      generation++
      const old = ws
      ws = null
      old?.close()
      backoff = 1000
      void connect()
    },
  }
}

function browserName() {
  if (typeof navigator === 'undefined') return 'Browser'
  const ua = navigator.userAgent
  const name = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser'
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : ''
  return os ? `${name} on ${os}` : name
}
