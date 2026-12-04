import { DurableObject } from 'cloudflare:workers'
import { AsyncLocalStorage } from 'node:async_hooks'
import structure from '@/data/kisii-structure.json'
import { academicCalendar, generateDataset, type Dataset, type KisiiStructure } from '@/data/generate'
import { applyRead, AWAITING_ACK } from '@/core/delivery/state'
import { studentSignUpInput } from '@/core/schemas'
import { encode, decode } from '@/lib/wire'
import { store, type Change } from '@/services/mock/store'
import { newId, principalOf, requireAuth, setFakeDelay, setSessionProvider } from '@/services/mock/session'
import { mockFunctions } from '@/services/mock/functions'
import { mockAudit, mockDeliveries, mockDevices, mockDirectory, mockNotifications, mockSettings, mockSms } from '@/services/mock/services'
import { settings, watchDeliveryChanges, workerTick, writeAudit } from '@/services/mock/server'
import { FunctionsError, type Unsubscribe } from '@/services/types'
import type { CollectionName, User } from '@/types'
import { identityFrom, type Env, type Identity } from './env'
import { provisionAccount } from './firebase'
import { hostPinnacle } from './hostpinnacle'

/**
 * The whole backend lives in ONE Durable Object: a single-threaded, always-consistent server
 * that keeps the data in memory and in its own SQLite database.
 *
 * It runs the same business logic as the in-browser demo backend (src/services/mock): permissions,
 * audiences, the delivery state machine, the SMS fallback engine, audit logs. What changes here:
 *  - the signed-in user comes from a verified Firebase ID token (AsyncLocalStorage per request);
 *  - data is persisted to SQLite on every write;
 *  - an alarm runs the fallback worker exactly when a delivery's 60-second deadline passes;
 *  - SMS goes out through HostPinnacle.
 */

/**
 * The data store is a module-level singleton, but Cloudflare can recreate this Durable Object
 * inside the same isolate (after it was idle, or after a deploy). The previous instance's listeners
 * would then still be attached and try to write to ITS storage, which throws
 * "Cannot perform I/O on behalf of a different Durable Object". Each new instance detaches them first.
 */
let detachPrevious: Array<() => void> = []

const als = new AsyncLocalStorage<string | null>()
setSessionProvider(() => als.getStore() ?? null)
setFakeDelay(0)

/** Collections that hold people or activity. Seeded empty: real users sign up or are created by an admin. */
const PEOPLE: CollectionName[] = ['users', 'devices', 'leadershipPositions', 'enrollments', 'unitAssignments', 'notifications', 'deliveries', 'smsMessages', 'savedGroups', 'auditLogs']

type Args = unknown[]
type Rpc = (args: Args, call: { identity: Identity | null; origin: string }) => Promise<unknown> | unknown
type Sub = (args: Args, cb: (v: unknown) => void) => Unsubscribe

const deny = (msg = "You don't have permission for this.") => new FunctionsError('permission-denied', msg)

export class Backend extends DurableObject<Env> {
  private sql: SqlStorage
  private countsDirty = false

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    ctx.blockConcurrencyWhile(async () => {
      await this.load()
    })
  }

  // ───────── Storage ─────────

  private async load() {
    this.sql.exec('CREATE TABLE IF NOT EXISTS docs (col TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (col, id))')
    this.sql.exec('CREATE TABLE IF NOT EXISTS links (firebase_uid TEXT PRIMARY KEY, uid TEXT NOT NULL)')
    this.sql.exec('CREATE TABLE IF NOT EXISTS hooks (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, body TEXT NOT NULL)')

    const rows = this.sql.exec<{ col: string; json: string }>('SELECT col, json FROM docs').toArray()
    if (rows.length === 0) {
      this.seed()
    } else {
      const data: Record<string, unknown[]> = {}
      for (const r of rows) (data[r.col] ??= []).push(decode(r.json))
      store.load(data as unknown as Dataset)
    }
    // The SMS sender ID comes from configuration (it must match the approved name exactly, e.g. "ScopeData")
    // ACK_TIMEOUT_SECONDS (optional) overrides the wait before the SMS fallback; "0" = send the SMS immediately (testing).
    const sid = this.env.SMS_SENDER_ID?.trim()
    const ackOverride = this.env.ACK_TIMEOUT_SECONDS !== undefined && this.env.ACK_TIMEOUT_SECONDS !== '' ? Math.max(0, Number(this.env.ACK_TIMEOUT_SECONDS) || 0) : null
    const s = store.get('settings', 'app')
    if (s && ((sid && s.smsSenderId !== sid) || (ackOverride !== null && s.ackTimeoutSeconds !== ackOverride))) {
      const next = { ...s, smsSenderId: sid || s.smsSenderId, ackTimeoutSeconds: ackOverride ?? s.ackTimeoutSeconds, updatedAt: new Date() }
      store.set('settings', next)
      this.write('settings', 'app', next)
    }

    for (const off of detachPrevious) off()
    detachPrevious = [
      store.subscribe((changes) => this.persist(changes)),
      watchDeliveryChanges(),
      store.subscribe((changes) => {
        if (changes.some((c) => c.col === 'deliveries')) this.countsDirty = true
      }),
    ]
    await this.provisionAdmins()
  }

  /** First start: the real Kisii University structure (schools, departments, courses, units), no people. */
  private seed() {
    const ds = generateDataset(structure as KisiiStructure, { ackTimeoutSeconds: 60 })
    for (const col of PEOPLE) (ds as unknown as Record<string, unknown[]>)[col] = []
    ds.settings = ds.settings.map((s) => ({ ...s, smsSenderId: this.env.SMS_SENDER_ID || s.smsSenderId, ackTimeoutSeconds: 60, updatedAt: new Date() }))
    store.load(ds)
    for (const [col, docs] of Object.entries(ds) as Array<[CollectionName, unknown[]]>) {
      for (const doc of docs) this.write(col, idOf(col, doc), doc)
    }
  }

  private write(col: string, id: string, doc: unknown) {
    this.sql.exec('INSERT OR REPLACE INTO docs (col, id, json) VALUES (?, ?, ?)', col, id, encode(doc))
  }

  private persist(changes: Change[]) {
    for (const c of changes) {
      if (c.doc === null) this.sql.exec('DELETE FROM docs WHERE col = ? AND id = ?', c.col, c.id)
      else this.write(c.col, c.id, c.doc)
    }
  }

  // ───────── Identity ─────────

  private adminEmails() {
    return (this.env.ADMIN_EMAILS ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  }

  /**
   * Create the Super Admin records listed in ADMIN_EMAILS and email each a set-password link.
   * Retried on every start until Firebase confirms the email went out (e.g. if sign-in wasn't enabled yet).
   */
  private async provisionAdmins() {
    this.sql.exec('CREATE TABLE IF NOT EXISTS provisioned (email TEXT PRIMARY KEY, at TEXT NOT NULL)')
    for (const email of this.adminEmails()) {
      const existing = store.list('users', (u) => u.email.toLowerCase() === email)[0]
      if (existing) {
        if (this.sql.exec('SELECT 1 FROM provisioned WHERE email = ?', email).toArray().length) continue
        const { firebaseUid, emailed } = await provisionAccount(email, this.env)
        if (firebaseUid) this.link(firebaseUid, existing.uid)
        if (emailed) this.sql.exec('INSERT OR REPLACE INTO provisioned (email, at) VALUES (?, ?)', email, new Date().toISOString())
        continue
      }
      const now = new Date()
      const uid = newId('u')
      const user: User = {
        uid,
        name: email.split('@')[0],
        email,
        phone: null,
        userType: 'STAFF',
        role: 'SUPER_ADMIN',
        photoURL: null,
        isActive: true,
        smsOptOut: false,
        schoolId: null,
        facultyId: null,
        courseId: null,
        yearOfStudy: null,
        unitIds: [],
        createdAt: now,
        onboardedAt: null,
      }
      store.set('users', user)
      const { firebaseUid, emailed } = await provisionAccount(email, this.env)
      if (firebaseUid) this.link(firebaseUid, uid)
      if (emailed) this.sql.exec('INSERT OR REPLACE INTO provisioned (email, at) VALUES (?, ?)', email, new Date().toISOString())
    }
  }
  private link(firebaseUid: string, uid: string) {
    this.sql.exec('INSERT OR REPLACE INTO links (firebase_uid, uid) VALUES (?, ?)', firebaseUid, uid)
  }

  /**
   * Which app user is this Firebase account?
   * 1. Self-registered students use their Firebase uid as their app uid.
   * 2. Admin-created users are linked when their account is provisioned.
   * 3. Otherwise, an existing user with the same email, but only once Firebase has verified that email.
   */
  private resolve(identity: Identity | null): { uid: string | null; needsVerification: boolean } {
    if (!identity) return { uid: null, needsVerification: false }
    if (store.get('users', identity.firebaseUid)) return { uid: identity.firebaseUid, needsVerification: false }
    const linked = this.sql.exec<{ uid: string }>('SELECT uid FROM links WHERE firebase_uid = ?', identity.firebaseUid).toArray()[0]
    if (linked && store.get('users', linked.uid)) return { uid: linked.uid, needsVerification: false }
    if (!identity.email) return { uid: null, needsVerification: false }
    const byEmail = store.list('users', (u) => u.email.toLowerCase() === identity.email)[0]
    if (!byEmail) return { uid: null, needsVerification: false }
    if (!identity.emailVerified) return { uid: null, needsVerification: true }
    this.link(identity.firebaseUid, byEmail.uid)
    return { uid: byEmail.uid, needsVerification: false }
  }

  // ───────── RPC table ─────────

  private rpc: Record<string, Rpc> = {
    // Public (no sign-in needed)
    'directory.getHierarchy': () => mockDirectory.getHierarchy(),
    'functions.resolveLoginIdentifier': ([input]) => mockFunctions.resolveLoginIdentifier(input as { identifier: string }),

    // Session
    'auth.me': (_a, { identity }) => {
      const r = this.resolve(identity)
      const u = r.uid ? store.get('users', r.uid) : undefined
      if (u) return { status: u.isActive ? 'ok' : 'disabled', user: { uid: u.uid, email: u.email, displayName: u.name } }
      return { status: r.needsVerification ? 'verify' : 'none', user: null }
    },
    'auth.claims': () => {
      const { user } = requireAuth()
      return principalOf(user).claims
    },
    'auth.signUpStudent': ([raw], { identity }) => this.signUpStudent(raw, identity),

    // Directory
    'directory.updateProfile': ([i], { origin }) => {
      // Profile photos must be files uploaded to this API (R2), not arbitrary outside images
      const photo = (i as { photoURL?: string | null } | undefined)?.photoURL
      if (photo && !photo.startsWith(`${origin}/files/`)) throw new FunctionsError('invalid-argument', 'Upload the photo from your profile page.')
      return mockDirectory.updateProfile(i as never)
    },
    'directory.completeOnboarding': () => mockDirectory.completeOnboarding(),
    'directory.getMyUnits': () => mockDirectory.getMyUnits(),
    'directory.listMyPositions': () => mockDirectory.listMyPositions(),

    // Notifications
    'notifications.getNotice': ([id]) => mockNotifications.getNotice(id as string),
    'notifications.findByShortCode': ([code]) => mockNotifications.findByShortCode(code as string),
    'notifications.listDrafts': () => mockNotifications.listDrafts(),
    'notifications.saveDraft': ([i]) => mockNotifications.saveDraft(i as never),
    'notifications.deleteDraft': ([id]) => mockNotifications.deleteDraft(id as string),
    'notifications.listSavedGroups': () => mockNotifications.listSavedGroups(),
    'notifications.saveGroup': ([name, ids]) => mockNotifications.saveGroup(name as string, ids as string[]),
    'notifications.deleteGroup': ([id]) => mockNotifications.deleteGroup(id as string),

    // Deliveries
    'deliveries.archive': ([id, archived]) => mockDeliveries.archive(id as string, archived as boolean),
    'deliveries.setDone': ([id, done]) => mockDeliveries.setDone(id as string, done as boolean),
    'deliveries.vote': ([id, ids]) => mockDeliveries.vote(id as string, ids as string[]),
    'deliveries.markRead': ([id, deviceId]) => {
      const { user } = requireAuth()
      const d = store.get('deliveries', id as string)
      if (!d || d.userId !== user.uid) throw deny()
      const next = applyRead(d, user.uid, String(deviceId), new Date())
      if (next && next !== d) store.set('deliveries', next)
    },

    // Devices (the browser sends its own id and label)
    'devices.register': ([deviceId, label, opts]) => {
      const { user } = requireAuth()
      const o = (opts ?? {}) as { notificationsEnabled?: boolean; pushToken?: string | null }
      const id = `${user.uid}_${String(deviceId)}`
      const now = new Date()
      const existing = store.get('devices', id)
      store.set('devices', {
        id,
        userId: user.uid,
        kind: 'WEB',
        browser: String(label),
        label: String(label),
        pushToken: o.pushToken ?? existing?.pushToken ?? null,
        notificationsEnabled: !!o.notificationsEnabled,
        lastSeenAt: now,
        createdAt: existing?.createdAt ?? now,
      })
    },
    'devices.remove': ([id]) => mockDevices.removeDevice(id as string),
  }

  private sub: Record<string, Sub> = {
    'directory.subscribeToProfile': ([uid], cb) => mockDirectory.subscribeToProfile(uid as string, cb),
    'notifications.subscribeToInbox': ([uid], cb) => mockNotifications.subscribeToInbox(uid as string, cb),
    'notifications.subscribeToSent': ([uid], cb) => mockNotifications.subscribeToSent(uid as string, cb),
    'notifications.subscribeToNotification': ([id], cb) => mockNotifications.subscribeToNotification(id as string, cb),
    'deliveries.subscribeToNotificationDeliveries': ([id], cb) => mockDeliveries.subscribeToNotificationDeliveries(id as string, cb),
    'sms.subscribeToSmsLogs': (_a, cb) => mockSms.subscribeToSmsLogs(cb),
    'sms.subscribeToSmsInbox': (_a, cb) => {
      cb([])
      return () => {}
    },
    'audit.subscribeToAuditLogs': (_a, cb) => mockAudit.subscribeToAuditLogs(cb),
    'settings.subscribeToSettings': (_a, cb) => mockSettings.subscribeToSettings(cb),
    'devices.subscribeToDevices': ([uid], cb) => {
      // mockDevices.subscribeToDevices reads the session at compute time, like the others
      const devicesOf = () => store.list('devices', (d) => d.userId === uid)
      cb(devicesOf())
      return store.subscribe((changes) => {
        if (changes.some((c) => c.col === 'devices')) cb(devicesOf())
      })
    },
  }

  constructorFunctions() {
    for (const [name, fn] of Object.entries(mockFunctions)) {
      if (name === 'resolveLoginIdentifier') continue
      this.rpc[`functions.${name}`] = ([input]) => (fn as (i: unknown) => Promise<unknown>)(input)
    }
    // Admin-created users get a Firebase account and a "set your password" email
    this.rpc['functions.adminSaveUser'] = async ([input]) => {
      const res = await mockFunctions.adminSaveUser(input as never)
      const i = input as { uid?: string; email: string }
      if (!i.uid) {
        const { firebaseUid } = await provisionAccount(i.email.toLowerCase(), this.env)
        if (firebaseUid) this.link(firebaseUid, res.uid)
      }
      return res
    }
  }

  private signUpStudent(raw: unknown, identity: Identity | null) {
    if (!identity) throw new FunctionsError('unauthenticated', 'Please sign in again.')
    const parsed = studentSignUpInput.omit({ password: true }).safeParse(raw)
    if (!parsed.success) throw new FunctionsError('invalid-argument', parsed.error.issues[0]?.message ?? 'Check the form and try again.')
    const input = parsed.data
    const email = input.email.toLowerCase()
    if (email !== identity.email) throw new FunctionsError('permission-denied', 'The email does not match your account.')
    if (store.get('users', identity.firebaseUid)) return { uid: identity.firebaseUid }
    const adm = input.admissionNumber.toUpperCase()
    const taken = store.list('users', (u) => u.email.toLowerCase() === email || u.admissionNumber?.toUpperCase() === adm)[0]
    // Signing up again after an interrupted sign-up: the same student (same email AND admission number)
    // whose earlier Firebase account was lost reclaims their record instead of being told it's taken.
    const reclaimable =
      !!taken &&
      taken.userType === 'STUDENT' &&
      taken.email.toLowerCase() === email &&
      taken.admissionNumber?.toUpperCase() === adm &&
      this.sql.exec('SELECT 1 FROM links WHERE uid = ? AND firebase_uid != ?', taken.uid, identity.firebaseUid).toArray().length === 0
    if (reclaimable) {
      this.link(identity.firebaseUid, taken.uid)
      return { uid: taken.uid }
    }
    if (taken) {
      throw new FunctionsError(
        'failed-precondition',
        taken.email.toLowerCase() === email ? 'An account with that email already exists. Sign in instead.' : 'That admission number is already registered. Sign in instead.',
      )
    }
    const course = store.get('courses', input.courseId)
    if (!course) throw new FunctionsError('invalid-argument', 'Choose a valid course.')
    if (input.yearOfStudy > course.durationYears) throw new FunctionsError('invalid-argument', `${course.name} runs for ${course.durationYears} year(s).`)
    const now = new Date()
    const cal = academicCalendar(now)
    const unitIds = store
      .list('courseUnits', (cu) => cu.courseId === course.id && cu.yearOfStudy === input.yearOfStudy && cu.semester === cal.semester)
      .map((cu) => cu.unitId)
    const user: User = {
      uid: identity.firebaseUid,
      name: input.name,
      email,
      phone: input.phone,
      userType: 'STUDENT',
      role: 'STUDENT',
      photoURL: null,
      isActive: true,
      smsOptOut: false,
      schoolId: course.schoolId,
      facultyId: course.facultyId,
      courseId: course.id,
      yearOfStudy: input.yearOfStudy,
      unitIds,
      admissionNumber: adm,
      intakeYear: cal.startYear - input.yearOfStudy + 1,
      semester: cal.semester,
      status: 'ACTIVE',
      onboardedAt: null,
      createdAt: now,
    }
    store.transaction(() => {
      store.set('users', user)
      writeAudit(
        { user, principal: principalOf(user, now), now },
        { action: 'user.signup', targetType: 'USER', targetId: user.uid, targetLabel: user.name, scope: null, metadata: { courseId: course.id, yearOfStudy: input.yearOfStudy } },
      )
    })
    return { uid: user.uid }
  }

  private PUBLIC = new Set(['directory.getHierarchy', 'functions.resolveLoginIdentifier', 'auth.me', 'auth.signUpStudent'])

  // ───────── HTTP entry (called by the Worker) ─────────

  async fetch(req: Request): Promise<Response> {
    if (!this.rpc['functions.sendNotification']) this.constructorFunctions()
    const url = new URL(req.url)
    const identity = identityFrom(req)
    if (url.pathname === '/rpc') return this.handleRpc(req, identity)
    if (url.pathname === '/ws') return this.handleWs(identity)
    if (url.pathname === '/hook') return this.handleHook(req)
    // One-off copy to Firestore (called only by the Worker's protected /admin/migrate route)
    if (url.pathname === '/export') {
      const links = this.sql.exec<{ firebase_uid: string; uid: string }>('SELECT firebase_uid, uid FROM links').toArray()
      return json({ users: store.list('users'), settings: store.get('settings', 'app') ?? null, positions: store.list('leadershipPositions'), links })
    }
    return new Response(`Not found: ${req.method} ${url.pathname}`, { status: 404 })
  }

  private async handleRpc(req: Request, identity: Identity | null): Promise<Response> {
    let method = ''
    try {
      const body = decode<{ method: string; args?: Args }>(await req.text())
      method = body.method
      const fn = this.rpc[method]
      if (!fn) throw new FunctionsError('not-found', `Unknown method ${method}`)
      const { uid } = this.resolve(identity)
      if (!uid && !this.PUBLIC.has(method)) throw new FunctionsError('unauthenticated', 'Please sign in again.')
      const value = await als.run(uid, () => fn(body.args ?? [], { identity, origin: new URL(req.url).origin }))
      // The work is done and saved: a timer hiccup must not turn it into an error for the user
      await this.kick().catch((e) => console.error('kick failed', e))
      return json({ ok: true, value })
    } catch (err) {
      await this.kick().catch(() => {})
      if (err instanceof FunctionsError) return json({ ok: false, code: err.code, message: err.message })
      console.error(method, err)
      const reason = err instanceof Error ? err.message : String(err)
      return json({ ok: false, code: 'internal', message: `Something went wrong on the server (${method}: ${reason.slice(0, 160)})` })
    }
  }

  /** Live queries over one WebSocket: {t:"sub",id,name,args} → {t:"data",id,v}; {t:"unsub",id}. */
  private handleWs(identity: Identity | null): Response {
    const pair = new WebSocketPair()
    const [client, server] = [pair[0], pair[1]]
    server.accept()
    const { uid } = this.resolve(identity)
    const subs = new Map<string, Unsubscribe>()
    const send = (m: unknown) => {
      try {
        server.send(encode(m))
      } catch {
        /* closed */
      }
    }
    server.addEventListener('message', (e) => {
      let m: { t: string; id: string; name?: string; args?: Args }
      try {
        m = decode(String(e.data))
      } catch {
        return
      }
      if (m.t === 'unsub') {
        subs.get(m.id)?.()
        subs.delete(m.id)
        return
      }
      if (m.t !== 'sub' || !m.name) return
      const fn = this.sub[m.name]
      if (!fn) return send({ t: 'error', id: m.id, code: 'not-found', message: `Unknown subscription ${m.name}` })
      if (!uid) return send({ t: 'error', id: m.id, code: 'unauthenticated', message: 'Please sign in again.' })
      subs.get(m.id)?.()
      const off = als.run(uid, () => fn(m.args ?? [], (v) => send({ t: 'data', id: m.id, v })))
      subs.set(m.id, off)
    })
    const closeAll = () => {
      for (const off of subs.values()) off()
      subs.clear()
    }
    server.addEventListener('close', closeAll)
    server.addEventListener('error', closeAll)
    send({ t: 'ready', uid })
    return new Response(null, { status: 101, webSocket: client })
  }

  /** HostPinnacle delivery reports. The payload format is not documented, so every report is kept for inspection. */
  private async handleHook(req: Request): Promise<Response> {
    const text = await req.text()
    this.sql.exec('INSERT INTO hooks (at, body) VALUES (?, ?)', new Date().toISOString(), text.slice(0, 10_000))
    const fields: Record<string, string> = {}
    try {
      const j = JSON.parse(text) as Record<string, unknown>
      for (const [k, v] of Object.entries(j)) fields[k.toLowerCase()] = String(v)
    } catch {
      for (const [k, v] of new URLSearchParams(text)) fields[k.toLowerCase()] = v
    }
    const txn = fields['transactionid'] ?? fields['txid'] ?? fields['msgid'] ?? fields['messageid'] ?? ''
    const status = (fields['status'] ?? fields['dlrstatus'] ?? fields['deliverystatus'] ?? '').toUpperCase()
    if (txn) {
      const sms = store.list('smsMessages', (s) => s.providerMessageId === txn)[0]
      if (sms) {
        const delivered = /DELIV/.test(status) && !/UNDELIV/.test(status)
        const failed = /FAIL|UNDELIV|REJECT|EXPIRED/.test(status)
        if (delivered || failed) {
          store.transaction(() => {
            store.update('smsMessages', sms.id, { status: delivered ? 'DELIVERED' : 'FAILED', deliveredAt: delivered ? new Date() : null })
            const d = sms.deliveryId ? store.get('deliveries', sms.deliveryId) : undefined
            if (d?.status === 'SMS_SENT') store.update('deliveries', d.id, { status: delivered ? 'SMS_DELIVERED' : 'SMS_FAILED', updatedAt: new Date() })
          })
          await this.kick()
        }
      }
    }
    return new Response('ok')
  }

  // ───────── Fallback timer ─────────

  /** Set the alarm for the next moment there is work: an ACK deadline, an SMS retry, a scheduled send, or counters to refresh. */
  private async kick() {
    const now = Date.now()
    let next = Number.POSITIVE_INFINITY
    for (const d of store.list('deliveries', (x) => (AWAITING_ACK.includes(x.status) && !x.ackedAt) || x.status === 'SMS_QUEUED')) {
      const due = d.status === 'SMS_QUEUED' ? (d.nextSmsAttemptAt?.getTime() ?? now) : d.ackDeadline.getTime()
      if (due < next) next = due
    }
    for (const n of store.list('notifications', (x) => x.status === 'SCHEDULED' && !!x.scheduledFor)) {
      const due = n.scheduledFor!.getTime()
      if (due < next) next = due
    }
    if (this.countsDirty) next = Math.min(next, now + 1000)
    if (!Number.isFinite(next)) return
    const at = Math.max(next, now + 200)
    const current = await this.ctx.storage.getAlarm()
    if (current === null || current > at) await this.ctx.storage.setAlarm(at)
  }

  async alarm() {
    this.countsDirty = false
    await workerTick(new Date(), hostPinnacle(this.env, () => settings().smsCostKes), false)
    await this.kick()
  }
}

function idOf(col: CollectionName, doc: unknown): string {
  return col === 'users' ? (doc as { uid: string }).uid : (doc as { id: string }).id
}

function json(v: unknown): Response {
  return new Response(encode(v), { headers: { 'content-type': 'application/json' } })
}
