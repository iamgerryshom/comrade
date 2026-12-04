import hierarchyJson from './generated/hierarchy.json'
import { resolveAudience, ruleToScopes } from '@/core/audience'
import { applyAck, applyRead, markPushed, newDelivery } from '@/core/delivery/state'
import { scopeContains, type HierarchyLookup } from '@/core/hierarchy'
import { POSITION_LABEL } from '@/core/labels'
import { can, canSendAtAll, computeClaims, dailySendLimit, INSTITUTION_ID, phoneVisibility, type Principal } from '@/core/permissions'
import { maskPhone } from '@/core/phone'
import {
  ackInput,
  audienceSchema,
  lookupStudentInput,
  positionInput,
  profileInput,
  sendNotificationInput,
  settingsInput,
  studentSignUpInput,
  userInput,
} from '@/core/schemas'
import { buildPoll, voteError } from '@/core/reminders'
import { computeSenderLabel } from '@/core/senderLabel'
import { academicCalendar } from '@/data/generate'
import { FunctionsError, type AnalyticsData, type LookupResult, type NodeDetails } from '@/services/types'
import type {
  AppSettings,
  AuditLog,
  AudienceRule,
  Course,
  CourseUnit,
  Delivery,
  Faculty,
  Institution,
  LeadershipPosition,
  Notification,
  PersonSummary,
  SavedGroup,
  School,
  Scope,
  Unit,
  UnitAssignment,
  User,
} from '@/types'
import type { Env, Identity } from './env'
import { Firestore, isPreconditionFailure, type Where, type Write } from './firestore'
import { provisionAccount } from './firebase'

/**
 * The app's server actions, backed by Firestore. Same method names and results as the demo
 * backend, so the app's screens don't change. Business rules come from the shared core modules.
 */

// ───────── University structure (bundled; changes only with a redeploy) ─────────

const HJ = hierarchyJson as unknown as {
  institutions: Institution[]
  schools: School[]
  faculties: Faculty[]
  courses: Course[]
  units: Unit[]
  courseUnits: CourseUnit[]
  settings: AppSettings
}
export const hierarchy = {
  institution: HJ.institutions[0],
  schools: HJ.schools,
  faculties: HJ.faculties,
  courses: HJ.courses,
  units: HJ.units,
  courseUnits: HJ.courseUnits,
}
const schoolById = new Map(HJ.schools.map((x) => [x.id, x]))
const facultyById = new Map(HJ.faculties.map((x) => [x.id, x]))
const courseById = new Map(HJ.courses.map((x) => [x.id, x]))
const unitById = new Map(HJ.units.map((x) => [x.id, x]))

export function defaultSettings(env: Env): AppSettings {
  return { ...HJ.settings, smsSenderId: env.SMS_SENDER_ID || HJ.settings.smsSenderId, ackTimeoutSeconds: 60, updatedAt: new Date() }
}

// ───────── Request context ─────────

export interface Ctx {
  fs: Firestore
  env: Env
  identity: Identity | null
  origin: string
  now: Date
  /** Users loaded during this request (also feeds the permission lookup). */
  users: Map<string, User | null>
  /** Notifies a notice's timer (fallback / counters) after changes. */
  timer: (notificationId: string, at: Date | 'soon') => Promise<void>
}

interface Me {
  user: User
  principal: Principal
}

const strip = <T>(d: T): T => {
  if (!d || typeof d !== 'object') return d
  const { _id, _updateTime, ...rest } = d as Record<string, unknown>
  void _id
  void _updateTime
  return rest as T
}

const deny = (msg = "You don't have permission for this.") => new FunctionsError('permission-denied', msg)
const invalid = (msg: string) => new FunctionsError('invalid-argument', msg)

function parse<T>(schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: { issues: Array<{ message: string }> } } }, raw: unknown): T {
  const r = schema.safeParse(raw)
  if (!r.success) throw invalid(r.error.issues[0]?.message ?? 'Invalid input')
  return r.data
}

export function newId(prefix = '') {
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16)
  return prefix ? `${prefix}_${id}` : id
}

function lookupFor(ctx: Ctx): HierarchyLookup {
  return {
    school: (id) => schoolById.get(id),
    faculty: (id) => facultyById.get(id),
    course: (id) => courseById.get(id),
    unit: (id) => unitById.get(id),
    user: (id) => ctx.users.get(id) ?? undefined,
  }
}

async function getUser(ctx: Ctx, uid: string): Promise<User | null> {
  if (ctx.users.has(uid)) return ctx.users.get(uid)!
  const u = await ctx.fs.get<User>(`users/${uid}`)
  const clean = u ? strip(u) : null
  ctx.users.set(uid, clean)
  return clean
}

async function getUsers(ctx: Ctx, uids: string[]): Promise<User[]> {
  const missing = [...new Set(uids)].filter((u) => !ctx.users.has(u))
  const docs = await ctx.fs.getAll<User>(missing.map((u) => `users/${u}`))
  missing.forEach((u, i) => ctx.users.set(u, docs[i] ? strip(docs[i]!) : null))
  return uids.map((u) => ctx.users.get(u)).filter((u): u is User => !!u)
}

function cacheUsers(ctx: Ctx, list: User[]) {
  for (const u of list) ctx.users.set(u.uid, u)
  return list
}

/** App settings; the Worker's configuration (sender ID, ACK wait) takes precedence over stored values. */
export async function settings(ctx: Pick<Ctx, 'fs' | 'env'>): Promise<AppSettings> {
  const s = await ctx.fs.get<AppSettings>('settings/app')
  const out = s ? strip(s) : defaultSettings(ctx.env)
  if (ctx.env.SMS_SENDER_ID) out.smsSenderId = ctx.env.SMS_SENDER_ID
  if (ctx.env.ACK_TIMEOUT_SECONDS !== undefined && ctx.env.ACK_TIMEOUT_SECONDS !== '') out.ackTimeoutSeconds = Math.max(0, Number(ctx.env.ACK_TIMEOUT_SECONDS) || 0)
  return out
}

async function principalOf(ctx: Ctx, user: User): Promise<Principal> {
  const positions = (await ctx.fs.query<LeadershipPosition>('leadershipPositions', [['userId', 'EQUAL', user.uid]])).map(strip)
  return { uid: user.uid, isActive: user.isActive, claims: computeClaims(user, positions, ctx.now) }
}

async function requireMe(ctx: Ctx): Promise<Me> {
  if (!ctx.identity) throw new FunctionsError('unauthenticated', 'Please sign in again.')
  const user = await getUser(ctx, ctx.identity.firebaseUid)
  if (!user) throw new FunctionsError('unauthenticated', 'Please sign in again.')
  if (!user.isActive) throw deny('This account has been deactivated.')
  return { user, principal: await principalOf(ctx, user) }
}

async function audit(ctx: Ctx, me: Me, entry: Omit<AuditLog, 'id' | 'actorId' | 'actorName' | 'actorRole' | 'createdAt'>) {
  const id = newId('aud')
  await ctx.fs.commit([{ set: `auditLogs/${id}`, data: { id, actorId: me.user.uid, actorName: me.user.name, actorRole: me.user.role, createdAt: ctx.now, ...entry } }])
}

/** Fields kept on every user document so the server can query and search. */
function userDoc(u: User): Record<string, unknown> {
  return { ...u, nameLower: u.name.toLowerCase(), admissionNumber: u.admissionNumber?.toUpperCase() ?? null, staffNumber: u.staffNumber?.toUpperCase() ?? null }
}

// ───────── Audiences ─────────

/** Candidate users for a rule, fetched with indexed queries, then filtered by the shared rule logic. */
export async function resolveRecipients(ctx: Ctx, rule: AudienceRule, excludeUid: string | undefined): Promise<User[]> {
  let candidates: User[] = []
  let groups: SavedGroup[] = []
  const active: Where = ['isActive', 'EQUAL', true]
  const q = async (where: Where[]) => (await ctx.fs.query<User>('users', where)).map(strip)
  switch (rule.targetType) {
    case 'INSTITUTION':
      candidates = await q(rule.includeStaff ? [active] : [['userType', 'EQUAL', 'STUDENT'], active])
      break
    case 'SCHOOL':
      candidates = await q([['schoolId', 'EQUAL', rule.targetId], active])
      break
    case 'FACULTY':
      candidates = await q([['facultyId', 'EQUAL', rule.targetId], active])
      break
    case 'COURSE':
      candidates = await q([['courseId', 'EQUAL', rule.targetId], active])
      break
    case 'COURSE_YEAR':
      candidates = await q([['courseId', 'EQUAL', rule.targetId], ['yearOfStudy', 'EQUAL', rule.yearOfStudy ?? 0], active])
      break
    case 'UNIT':
      candidates = await q([['unitIds', 'ARRAY_CONTAINS', rule.targetId], active])
      break
    case 'USER': {
      const u = await getUser(ctx, rule.targetId)
      candidates = u ? [u] : []
      break
    }
    case 'GROUP': {
      const g = await ctx.fs.get<SavedGroup>(`savedGroups/${rule.targetId}`)
      if (g) {
        groups = [strip(g)]
        candidates = await getUsers(ctx, g.memberIds)
      }
      break
    }
  }
  cacheUsers(ctx, candidates)
  const ids = new Set(resolveAudience(rule, { users: candidates, groups }, { excludeUid }))
  return candidates.filter((u) => ids.has(u.uid))
}

function audienceLabel(ctx: Ctx, rule: AudienceRule, group?: SavedGroup | null): string {
  switch (rule.targetType) {
    case 'INSTITUTION':
      return rule.includeStaff ? 'Whole university (students & staff)' : 'Whole university'
    case 'SCHOOL':
      return schoolById.get(rule.targetId)?.name ?? 'School'
    case 'FACULTY':
      return facultyById.get(rule.targetId)?.name ?? 'Department'
    case 'COURSE':
      return courseById.get(rule.targetId)?.name ?? 'Course'
    case 'COURSE_YEAR':
      return `${courseById.get(rule.targetId)?.name ?? 'Course'} · Year ${rule.yearOfStudy}`
    case 'UNIT': {
      const u = unitById.get(rule.targetId)
      return u ? `${u.code} – ${u.name}` : 'Unit'
    }
    case 'USER': {
      const u = ctx.users.get(rule.targetId)
      return u ? `${u.name}${u.admissionNumber ? ` (${u.admissionNumber})` : ''}` : 'One person'
    }
    case 'GROUP':
      return group?.name ?? 'Saved group'
  }
}

async function checkAudience(ctx: Ctx, me: Me, rule: AudienceRule, urgent: boolean): Promise<SavedGroup | null> {
  if (!canSendAtAll(me.principal.claims)) throw deny('Only staff and student leaders can send notifications.')
  let group: SavedGroup | null = null
  if (rule.targetType === 'GROUP') {
    const g = await ctx.fs.get<SavedGroup>(`savedGroups/${rule.targetId}`)
    if (!g || g.ownerId !== me.user.uid) throw new FunctionsError('not-found', 'Saved group not found.')
    group = strip(g)
    await getUsers(ctx, group.memberIds)
  }
  if (rule.targetType === 'USER' && !(await getUser(ctx, rule.targetId))) throw new FunctionsError('not-found', 'Recipient not found.')
  const scopes = ruleToScopes(rule, { users: [], groups: group ? [group] : [] })
  const h = lookupFor(ctx)
  for (const s of scopes) {
    if (!can(me.principal, 'notification.send', s, h)) throw deny('That audience is outside your scope.')
    if (urgent && !can(me.principal, 'notification.send_urgent', s, h)) throw deny('Only staff and the Student President can send URGENT notices.')
  }
  return group
}

// ───────── People summaries ─────────

async function activePositions(ctx: Ctx): Promise<LeadershipPosition[]> {
  return (await ctx.fs.query<LeadershipPosition>('leadershipPositions', [['isActive', 'EQUAL', true]])).map(strip)
}

function toSummary(ctx: Ctx, viewer: Principal, u: User, positions: LeadershipPosition[]): PersonSummary {
  ctx.users.set(u.uid, u)
  const vis = phoneVisibility(viewer, u.uid, lookupFor(ctx))
  return {
    uid: u.uid,
    name: u.name,
    userType: u.userType,
    role: u.role,
    positions: positions.filter((p) => p.userId === u.uid && p.endDate.getTime() >= Date.now()).map((p) => p.position),
    photoURL: u.photoURL,
    admissionNumber: u.admissionNumber,
    staffNumber: u.staffNumber,
    title: u.title,
    courseId: u.courseId,
    facultyId: u.facultyId,
    schoolId: u.schoolId,
    yearOfStudy: u.yearOfStudy,
    phone: !u.phone || vis === 'HIDDEN' ? null : vis === 'FULL' ? u.phone : maskPhone(u.phone),
    phoneVisibility: vis,
    email: vis === 'FULL' || viewer.claims.userType === 'STAFF' ? u.email : null,
    isActive: u.isActive,
  }
}

// ───────── Sending ─────────

async function shortCode(ctx: Ctx) {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  for (;;) {
    const c = Array.from({ length: 4 }, () => A[Math.floor(Math.random() * A.length)]).join('')
    if (!(await ctx.fs.query('notifications', [['shortCode', 'EQUAL', c]], { limit: 1, select: ['shortCode'] })).length) return c
  }
}

/** Create one delivery per recipient (batches of 500), mark them pushed and start the notice's timer. */
export async function fanOut(ctx: Ctx, n: Notification, recipients: Array<Pick<User, 'uid' | 'name'>>) {
  const now = ctx.now
  const writes: Write[] = recipients.map((u) => {
    const d = newDelivery(`${n.id}_${u.uid}`, n, u, now, n.ackTimeoutSeconds)
    return { set: `deliveries/${d.id}`, data: { ...(markPushed(d, now) ?? d) } }
  })
  await ctx.fs.commitAll(writes)
  const counts = { total: recipients.length, pending: recipients.length, delivered: 0, read: 0, sms: 0, failed: 0, skipped: 0 }
  await ctx.fs.commit([{ update: `notifications/${n.id}`, data: { status: 'SENT', sentAt: now, updatedAt: now, counts } }])
  await ctx.timer(n.id, new Date(now.getTime() + n.ackTimeoutSeconds * 1000))
}

function sentSince(ctx: Ctx, uid: string) {
  return ctx.fs.count('notifications', [
    ['senderId', 'EQUAL', uid],
    ['createdAt', 'GREATER_THAN_OR_EQUAL', new Date(ctx.now.getTime() - 86_400_000)],
  ])
}

async function refreshDoneCount(ctx: Ctx, notificationId: string) {
  try {
    const doneCount = await ctx.fs.count('deliveries', [['notificationId', 'EQUAL', notificationId], ['doneAt', 'GREATER_THAN', new Date(0)]])
    await ctx.fs.commit([{ update: `notifications/${notificationId}`, data: { doneCount } }])
  } catch (e) {
    console.error('Done recount failed', e instanceof Error ? e.message : e)
  }
}

// ───────── The RPC table ─────────

type Handler = (ctx: Ctx, args: unknown[]) => Promise<unknown>

export const PUBLIC = new Set(['directory.getHierarchy', 'functions.resolveLoginIdentifier', 'auth.me', 'auth.signUpStudent'])

export const api: Record<string, Handler> = {
  // ── Public ──
  'directory.getHierarchy': async () => hierarchy,

  'functions.resolveLoginIdentifier': async (ctx, [input]) => {
    const id = String((input as { identifier?: string })?.identifier ?? '').trim()
    if (id.includes('@')) return { email: id.toLowerCase() }
    const up = id.toUpperCase()
    const hit =
      (await ctx.fs.query<User>('users', [['admissionNumber', 'EQUAL', up]], { limit: 1 }))[0] ??
      (await ctx.fs.query<User>('users', [['staffNumber', 'EQUAL', up]], { limit: 1 }))[0]
    if (!hit) throw new FunctionsError('not-found', 'No account with that admission or staff number.')
    return { email: hit.email }
  },

  // ── Session ──
  'auth.me': async (ctx) => {
    if (!ctx.identity) return { status: 'none', user: null }
    let u = await getUser(ctx, ctx.identity.firebaseUid)
    // First sign-in of a configured administrator: create their Super Admin profile
    const admins = (ctx.env.ADMIN_EMAILS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    if (!u && ctx.identity.emailVerified && admins.includes(ctx.identity.email)) {
      u = {
        uid: ctx.identity.firebaseUid,
        name: ctx.identity.email.split('@')[0],
        email: ctx.identity.email,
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
        createdAt: ctx.now,
        onboardedAt: null,
      }
      await ctx.fs.commit([{ set: `users/${u.uid}`, data: userDoc(u), mustNotExist: true }])
      ctx.users.set(u.uid, u)
    }
    if (u) return { status: u.isActive ? 'ok' : 'disabled', user: { uid: u.uid, email: u.email, displayName: u.name } }
    return { status: 'none', user: null }
  },

  'auth.claims': async (ctx) => (await requireMe(ctx)).principal.claims,

  'auth.signUpStudent': async (ctx, [raw]) => {
    const identity = ctx.identity
    if (!identity) throw new FunctionsError('unauthenticated', 'Please sign in again.')
    const input = parse(studentSignUpInput.omit({ password: true }), raw)
    const email = input.email.toLowerCase()
    if (email !== identity.email) throw deny('The email does not match your account.')
    if (await getUser(ctx, identity.firebaseUid)) return { uid: identity.firebaseUid }
    const adm = input.admissionNumber.toUpperCase()
    const taken =
      (await ctx.fs.query<User>('users', [['email', 'EQUAL', email]], { limit: 1 }))[0] ??
      (await ctx.fs.query<User>('users', [['admissionNumber', 'EQUAL', adm]], { limit: 1 }))[0]
    if (taken) {
      throw new FunctionsError(
        'failed-precondition',
        taken.email.toLowerCase() === email ? 'An account with that email already exists. Sign in instead.' : 'That admission number is already registered. Sign in instead.',
      )
    }
    const course = courseById.get(input.courseId)
    if (!course) throw invalid('Choose a valid course.')
    if (input.yearOfStudy > course.durationYears) throw invalid(`${course.name} runs for ${course.durationYears} year(s).`)
    const cal = academicCalendar(ctx.now)
    const unitIds = HJ.courseUnits.filter((cu) => cu.courseId === course.id && cu.yearOfStudy === input.yearOfStudy && cu.semester === cal.semester).map((cu) => cu.unitId)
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
      createdAt: ctx.now,
    }
    await ctx.fs.commit([{ set: `users/${user.uid}`, data: userDoc(user), mustNotExist: true }])
    ctx.users.set(user.uid, user)
    await audit(ctx, { user, principal: { uid: user.uid, isActive: true, claims: computeClaims(user, [], ctx.now) } }, {
      action: 'user.signup',
      targetType: 'USER',
      targetId: user.uid,
      targetLabel: user.name,
      scope: null,
      metadata: { courseId: course.id, yearOfStudy: input.yearOfStudy },
    })
    return { uid: user.uid }
  },

  // ── Directory ──
  'directory.updateProfile': async (ctx, [raw]) => {
    const me = await requireMe(ctx)
    const input = parse(profileInput, raw)
    if (input.photoURL && !input.photoURL.startsWith(`${ctx.origin}/files/`)) throw invalid('Upload the photo from your profile page.')
    const next = { ...me.user, ...input }
    await ctx.fs.commit([{ update: `users/${me.user.uid}`, data: { ...input, nameLower: next.name.toLowerCase() } }])
  },

  'directory.completeOnboarding': async (ctx) => {
    const me = await requireMe(ctx)
    await ctx.fs.commit([{ update: `users/${me.user.uid}`, data: { onboardedAt: ctx.now } }])
  },

  'directory.getMyUnits': async (ctx) => {
    const { user } = await requireMe(ctx)
    const course = user.courseId ? (courseById.get(user.courseId) ?? null) : null
    const units = user.unitIds.map((id) => unitById.get(id)).filter((u): u is Unit => !!u)
    const lecturers = new Map<string, string[]>()
    for (let i = 0; i < units.length; i += 30) {
      const ids = units.slice(i, i + 30).map((u) => u.id)
      const as = await ctx.fs.query<UnitAssignment>('unitAssignments', [['unitId', 'IN', ids]])
      const people = await getUsers(ctx, as.map((a) => a.userId))
      const nameOf = new Map(people.map((p) => [p.uid, p.name]))
      for (const a of as) lecturers.set(a.unitId, [...(lecturers.get(a.unitId) ?? []), nameOf.get(a.userId) ?? ''].filter(Boolean))
    }
    return {
      course,
      yearOfStudy: user.yearOfStudy,
      semester: user.semester ?? academicCalendar(ctx.now).semester,
      units: units.map((u) => ({ ...u, lecturers: lecturers.get(u.id) ?? [] })),
    }
  },

  'directory.listMyPositions': async (ctx) => {
    const { user } = await requireMe(ctx)
    const ps = (await ctx.fs.query<LeadershipPosition>('leadershipPositions', [['userId', 'EQUAL', user.uid]])).map(strip)
    return ps.sort((a, b) => b.startDate.getTime() - a.startDate.getTime())
  },

  // ── Notifications ──
  'notifications.getNotice': async (ctx, [id]) => {
    const me = await requireMe(ctx)
    const [n, d] = await ctx.fs.getAll<Notification | Delivery>([`notifications/${id}`, `deliveries/${id}_${me.user.uid}`])
    const notification = n as Notification | null
    if (!notification || (notification.status === 'DRAFT' && notification.senderId !== me.user.uid)) throw new FunctionsError('not-found', 'Notice not found.')
    if (!d && notification.senderId !== me.user.uid && !can(me.principal, 'audit.view')) throw deny('This notice was not sent to you.')
    return { notification, delivery: (d as Delivery | null) ?? null }
  },

  'notifications.findByShortCode': async (ctx, [code]) => {
    const me = await requireMe(ctx)
    const n = (await ctx.fs.query<Notification>('notifications', [['shortCode', 'EQUAL', String(code).trim().toUpperCase()]], { limit: 1 }))[0]
    if (!n) return null
    if (n.senderId === me.user.uid) return n.id
    return (await ctx.fs.get(`deliveries/${n.id}_${me.user.uid}`)) ? n.id : null
  },

  'notifications.listDrafts': async (ctx) => {
    const me = await requireMe(ctx)
    const ds = (await ctx.fs.query<Notification>('notifications', [['senderId', 'EQUAL', me.user.uid], ['status', 'EQUAL', 'DRAFT']])).map(strip)
    return ds.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
  },

  'notifications.saveDraft': async (ctx, [raw]) => {
    const me = await requireMe(ctx)
    const input = (raw ?? {}) as Partial<Notification> & { id?: string }
    const existing = input.id ? await ctx.fs.get<Notification>(`notifications/${input.id}`) : null
    if (existing && (existing.senderId !== me.user.uid || existing.status !== 'DRAFT')) throw deny()
    const id = existing?.id ?? newId('ntf')
    const base: Notification = existing
      ? strip(existing)
      : {
          id,
          shortCode: '',
          title: '',
          body: '',
          category: 'GENERAL',
          priority: 'NORMAL',
          senderId: me.user.uid,
          senderName: me.user.name,
          senderRole: me.user.role,
          senderPosition: null,
          senderLabel: '',
          audience: { targetType: 'INSTITUTION', targetId: '' },
          audienceLabel: '',
          attachment: null,
          allowSmsFallback: true,
          status: 'DRAFT',
          scheduledFor: null,
          ackTimeoutSeconds: 0,
          counts: { total: 0, pending: 0, delivered: 0, read: 0, sms: 0, failed: 0, skipped: 0 },
          createdAt: ctx.now,
          updatedAt: ctx.now,
          sentAt: null,
        }
    const next: Notification = {
      ...base,
      title: input.title ?? base.title,
      body: input.body ?? base.body,
      category: input.category ?? base.category,
      priority: input.priority ?? base.priority,
      audience: input.audience ?? base.audience,
      allowSmsFallback: input.allowSmsFallback ?? base.allowSmsFallback,
      attachment: input.attachment ?? base.attachment,
      scheduledFor: input.scheduledFor ?? base.scheduledFor,
      updatedAt: ctx.now,
    }
    await ctx.fs.commit([{ set: `notifications/${id}`, data: { ...next } }])
    return id
  },

  'notifications.deleteDraft': async (ctx, [id]) => {
    const me = await requireMe(ctx)
    const n = await ctx.fs.get<Notification>(`notifications/${id}`)
    if (!n || n.senderId !== me.user.uid || n.status !== 'DRAFT') throw deny()
    await ctx.fs.commit([{ delete: `notifications/${id}` }])
  },

  'notifications.listSavedGroups': async (ctx) => {
    const me = await requireMe(ctx)
    return (await ctx.fs.query<SavedGroup>('savedGroups', [['ownerId', 'EQUAL', me.user.uid]])).map(strip)
  },

  'notifications.saveGroup': async (ctx, [name, memberIds]) => {
    const me = await requireMe(ctx)
    const id = newId('grp')
    await ctx.fs.commit([{ set: `savedGroups/${id}`, data: { id, ownerId: me.user.uid, name: String(name), memberIds: [...new Set(memberIds as string[])], createdAt: ctx.now } }])
    return id
  },

  'notifications.deleteGroup': async (ctx, [id]) => {
    const me = await requireMe(ctx)
    const g = await ctx.fs.get<SavedGroup>(`savedGroups/${id}`)
    if (!g || g.ownerId !== me.user.uid) throw deny()
    await ctx.fs.commit([{ delete: `savedGroups/${id}` }])
  },

  // ── Deliveries ──
  'deliveries.archive': async (ctx, [id, archived]) => {
    const me = await requireMe(ctx)
    const d = await ctx.fs.get<Delivery>(`deliveries/${id}`)
    if (!d || d.userId !== me.user.uid) throw deny()
    await ctx.fs.commit([{ update: `deliveries/${id}`, data: { archivedAt: archived ? ctx.now : null } }])
  },

  'deliveries.markRead': async (ctx, [id, deviceId]) => {
    const me = await requireMe(ctx)
    const d = await ctx.fs.get<Delivery>(`deliveries/${id}`)
    if (!d || d.userId !== me.user.uid) throw deny()
    const next = applyRead(strip(d), me.user.uid, String(deviceId), ctx.now)
    if (next && JSON.stringify(next) !== JSON.stringify(strip(d))) {
      await ctx.fs.commit([{ set: `deliveries/${id}`, data: { ...next }, ifUpdateTime: d._updateTime }]).catch((e) => {
        if (!isPreconditionFailure(e)) throw e
      })
      await ctx.timer(d.notificationId, 'soon')
    }
  },

  // ── Reminders and polls ──
  'deliveries.setDone': async (ctx, [id, done]) => {
    const me = await requireMe(ctx)
    const d = await ctx.fs.get<Delivery>(`deliveries/${id}`)
    if (!d || d.userId !== me.user.uid) throw deny()
    if (d.isPoll) throw new FunctionsError('failed-precondition', 'Vote in the poll to complete it.')
    await ctx.fs.commit([{ update: `deliveries/${id}`, data: { doneAt: done ? ctx.now : null } }])
    await refreshDoneCount(ctx, d.notificationId)
  },

  'deliveries.vote': async (ctx, [notificationId, optionIds]) => {
    const me = await requireMe(ctx)
    const ids = [...new Set((optionIds as string[]) ?? [])].map(String)
    const [n, d] = (await ctx.fs.getAll<Notification | Delivery>([`notifications/${notificationId}`, `deliveries/${notificationId}_${me.user.uid}`])) as [Notification | null, Delivery | null]
    if (!n || !d) throw deny('This poll was not sent to you.')
    const err = voteError(n.poll, ids, n.dueAt, ctx.now)
    if (err) throw new FunctionsError('failed-precondition', err)
    await ctx.fs.commit([{ update: `deliveries/${d.id}`, data: { vote: ids, doneAt: ctx.now } }])
    // Results are recounted from the votes themselves, so they stay right however many people vote at once
    try {
      const base: Where = ['notificationId', 'EQUAL', n.id]
      const entries = await Promise.all(n.poll!.options.map(async (o) => [o.id, await ctx.fs.count('deliveries', [base, ['vote', 'ARRAY_CONTAINS', o.id]])] as const))
      const voters = await ctx.fs.count('deliveries', [base, ['doneAt', 'GREATER_THAN', new Date(0)]])
      await ctx.fs.commit([{ update: `notifications/${n.id}`, data: { poll: { ...n.poll!, counts: Object.fromEntries(entries), voters }, doneCount: voters } }])
    } catch (e) {
      console.error('Poll recount failed', e instanceof Error ? e.message : e)
    }
  },

  // ── Devices ──
  'devices.register': async (ctx, [deviceId, label, opts]) => {
    const me = await requireMe(ctx)
    const o = (opts ?? {}) as { notificationsEnabled?: boolean; pushToken?: string | null }
    const id = `${me.user.uid}_${String(deviceId)}`
    const existing = await ctx.fs.get<{ createdAt: Date; pushToken: string | null }>(`devices/${id}`)
    await ctx.fs.commit([
      {
        set: `devices/${id}`,
        data: {
          id,
          userId: me.user.uid,
          kind: 'WEB',
          browser: String(label),
          label: String(label),
          pushToken: o.pushToken ?? existing?.pushToken ?? null,
          notificationsEnabled: !!o.notificationsEnabled,
          lastSeenAt: ctx.now,
          createdAt: existing?.createdAt ?? ctx.now,
        },
      },
    ])
  },

  'devices.remove': async (ctx, [id]) => {
    const me = await requireMe(ctx)
    const d = await ctx.fs.get<{ userId: string }>(`devices/${id}`)
    if (!d || d.userId !== me.user.uid) throw deny()
    await ctx.fs.commit([{ delete: `devices/${id}` }])
  },

  // ── Callable functions ──
  'functions.sendNotification': async (ctx, [raw]) => {
    const me = await requireMe(ctx)
    const input = parse(sendNotificationInput, raw)
    const urgent = input.priority === 'URGENT'
    const group = await checkAudience(ctx, me, input.audience, urgent)
    const s = await settings(ctx)
    const limit = dailySendLimit(me.principal.claims, s)
    if (limit !== null && (await sentSince(ctx, me.user.uid)) >= limit)
      throw new FunctionsError('resource-exhausted', `Daily limit reached (${limit} notifications per day). Try again tomorrow.`)
    const recipients = await resolveRecipients(ctx, input.audience, me.user.uid)
    if (recipients.length === 0) throw new FunctionsError('failed-precondition', 'This audience has no active recipients.')

    const scheduled = !!input.scheduledFor && input.scheduledFor.getTime() > ctx.now.getTime() + 5000
    let id = newId('ntf')
    if (input.draftId) {
      const draft = await ctx.fs.get<Notification>(`notifications/${input.draftId}`)
      if (draft?.senderId === me.user.uid) id = input.draftId
    }
    const activeNow = (await ctx.fs.query<LeadershipPosition>('leadershipPositions', [['userId', 'EQUAL', me.user.uid], ['isActive', 'EQUAL', true]])).map(strip)
    const now = ctx.now.getTime()
    const usable = activeNow.filter((p) => me.principal.claims.positions.includes(p.position) && p.startDate.getTime() <= now && p.endDate.getTime() >= now)
    const n: Notification = {
      id,
      shortCode: await shortCode(ctx),
      title: input.title,
      body: input.body,
      category: input.category,
      priority: input.priority,
      senderId: me.user.uid,
      senderName: me.user.name,
      senderRole: me.user.role,
      senderPosition: me.principal.claims.positions[0] ?? null,
      senderLabel: computeSenderLabel(me.user, usable, input.audience, {
        unitCode: (x) => unitById.get(x)?.code,
        facultyName: (x) => facultyById.get(x)?.name,
        schoolCode: (x) => schoolById.get(x)?.code,
        courseCode: (x) => courseById.get(x)?.code,
      }),
      audience: input.audience,
      audienceLabel: audienceLabel(ctx, input.audience, group),
      attachment: input.attachment ?? null,
      allowSmsFallback: urgent ? true : input.allowSmsFallback,
      status: scheduled ? 'SCHEDULED' : 'SENT',
      scheduledFor: scheduled ? input.scheduledFor! : null,
      ackTimeoutSeconds: s.ackTimeoutSeconds,
      counts: { total: recipients.length, pending: recipients.length, delivered: 0, read: 0, sms: 0, failed: 0, skipped: 0 },
      createdAt: ctx.now,
      updatedAt: ctx.now,
      sentAt: scheduled ? null : ctx.now,
      dueAt: input.dueAt ?? null,
      smsReminder: !!input.dueAt && !!input.smsReminder,
      remindedAt: null,
      poll: input.poll ? buildPoll(input.poll) : null,
      doneCount: 0,
    }
    if (n.dueAt && n.dueAt.getTime() <= (n.scheduledFor ?? ctx.now).getTime()) throw invalid('The deadline must be after the notice is sent.')
    await ctx.fs.commit([{ set: `notifications/${id}`, data: { ...n } }])
    if (scheduled) await ctx.timer(id, n.scheduledFor!)
    else await fanOut(ctx, n, recipients)
    await audit(ctx, me, {
      action: scheduled ? 'notification.schedule' : 'notification.send',
      targetType: input.audience.targetType,
      targetId: input.audience.targetId,
      targetLabel: n.audienceLabel,
      scope: ruleToScopes(input.audience, { users: [], groups: group ? [group] : [] })[0] ?? null,
      metadata: { notificationId: id, title: n.title, priority: n.priority, recipients: recipients.length },
    })
    return { notificationId: id, recipientCount: recipients.length, scheduled }
  },

  'functions.previewAudience': async (ctx, [raw]) => {
    const me = await requireMe(ctx)
    const rule = parse(audienceSchema, raw)
    const group = await checkAudience(ctx, me, rule, false)
    const count = (await resolveRecipients(ctx, rule, me.user.uid)).length
    return { count, label: audienceLabel(ctx, rule, group) }
  },

  'functions.lookupStudent': async (ctx, [raw]): Promise<LookupResult> => {
    const me = await requireMe(ctx)
    const input = parse(lookupStudentInput, raw)
    if (!can(me.principal, 'student.search_by_admission')) throw deny('Only staff and student leaders can look up students.')
    const q = input.admissionNumber.trim().toUpperCase()
    const u = (await ctx.fs.query<User>('users', [['admissionNumber', 'EQUAL', q], ['userType', 'EQUAL', 'STUDENT']], { limit: 1 })).map(strip)[0]
    if (u) ctx.users.set(u.uid, u)
    const inScope = !!u && can(me.principal, 'student.search_by_admission', { type: 'USER', id: u.uid }, lookupFor(ctx))
    await audit(ctx, me, { action: 'student.search_by_admission', targetType: 'USER', targetId: u?.uid ?? '', targetLabel: q, scope: null, metadata: { found: inScope, byStudent: me.user.userType === 'STUDENT' } })
    if (!u || !inScope) throw new FunctionsError('not-found', 'No student with that admission number in your scope.')
    const course = u.courseId ? courseById.get(u.courseId) : undefined
    return {
      ...toSummary(ctx, me.principal, u, await activePositions(ctx)),
      courseName: course?.name ?? null,
      facultyName: u.facultyId ? (facultyById.get(u.facultyId)?.name ?? null) : null,
      schoolName: u.schoolId ? (schoolById.get(u.schoolId)?.name ?? null) : null,
      units: u.unitIds.map((id) => unitById.get(id)).filter((x): x is Unit => !!x).map((x) => ({ code: x.code, name: x.name })),
    }
  },

  'functions.searchRecipients': async (ctx, [raw]) => {
    const me = await requireMe(ctx)
    if (!canSendAtAll(me.principal.claims)) throw deny()
    const query = String((raw as { query?: string })?.query ?? '').trim()
    const q = query.toLowerCase()
    if (q.length < 2) return []
    const prefix = async (field: string, v: string) =>
      (await ctx.fs.query<User>('users', [[field, 'GREATER_THAN_OR_EQUAL', v], [field, 'LESS_THAN', `${v}`]], { limit: 25 })).map(strip)
    const found = [...(await prefix('nameLower', q)), ...(await prefix('admissionNumber', query.toUpperCase())), ...(await prefix('staffNumber', query.toUpperCase()))]
    const unique = [...new Map(found.map((u) => [u.uid, u])).values()]
    cacheUsers(ctx, unique)
    const h = lookupFor(ctx)
    const out = unique.filter((u) => u.isActive && u.uid !== me.user.uid && can(me.principal, 'notification.send', { type: 'USER', id: u.uid }, h)).slice(0, 10)
    if (me.user.userType === 'STUDENT')
      await audit(ctx, me, { action: 'student.search', targetType: 'QUERY', targetId: '', targetLabel: query, scope: null, metadata: { results: out.length } })
    const positions = await activePositions(ctx)
    return out.map((u) => ({ ...toSummary(ctx, me.principal, u, positions), phone: null, phoneVisibility: 'HIDDEN' as const }))
  },

  'functions.ackDelivery': async (ctx, [raw]) => {
    const me = await requireMe(ctx)
    const input = parse(ackInput, raw)
    const d = await ctx.fs.get<Delivery>(`deliveries/${input.deliveryId}`)
    if (!d) throw new FunctionsError('not-found', 'Delivery not found.')
    if (d.userId !== me.user.uid) throw deny('Only the recipient can acknowledge a notice.')
    const cur = strip(d)
    const { result, delivery } = applyAck(cur, { userId: me.user.uid, deviceId: input.deviceId, channel: input.channel }, ctx.now)
    if (delivery !== cur) {
      try {
        await ctx.fs.commit([{ set: `deliveries/${d.id}`, data: { ...delivery }, ifUpdateTime: d._updateTime }])
      } catch (e) {
        if (!isPreconditionFailure(e)) throw e
        // Changed meanwhile (e.g. the SMS step): apply the ACK to the latest version once more
        const again = await ctx.fs.get<Delivery>(`deliveries/${d.id}`)
        if (again) {
          const r2 = applyAck(strip(again), { userId: me.user.uid, deviceId: input.deviceId, channel: input.channel }, ctx.now)
          await ctx.fs.commit([{ set: `deliveries/${d.id}`, data: { ...r2.delivery }, ifUpdateTime: again._updateTime }]).catch(() => {})
        }
      }
      await ctx.timer(d.notificationId, 'soon')
    }
    const devId = `${me.user.uid}_${input.deviceId}`
    await ctx.fs.commit([{ update: `devices/${devId}`, data: { lastSeenAt: ctx.now } }]).catch(() => {})
    return { result }
  },

  'functions.getNodeDetails': async (ctx, [raw]): Promise<NodeDetails> => {
    const me = await requireMe(ctx)
    const scope = (raw as { scope: Scope }).scope
    if (!can(me.principal, 'directory.view', scope, lookupFor(ctx))) throw deny('This part of the university is outside your scope.')
    const active: Where = ['isActive', 'EQUAL', true]
    let where: Where[] = [active]
    let unitCount = 0
    let courseCount = 0
    let title = ''
    let subtitle = ''
    switch (scope.type) {
      case 'INSTITUTION':
        unitCount = HJ.units.length
        courseCount = HJ.courses.length
        title = hierarchy.institution.name
        subtitle = 'Institution'
        break
      case 'SCHOOL':
        where = [['schoolId', 'EQUAL', scope.id], active]
        unitCount = HJ.units.filter((u) => u.schoolId === scope.id).length
        courseCount = HJ.courses.filter((c) => c.schoolId === scope.id).length
        title = schoolById.get(scope.id)?.name ?? ''
        subtitle = 'School'
        break
      case 'FACULTY':
        where = [['facultyId', 'EQUAL', scope.id], active]
        unitCount = HJ.units.filter((u) => u.facultyId === scope.id).length
        courseCount = HJ.courses.filter((c) => c.facultyId === scope.id).length
        title = facultyById.get(scope.id)?.name ?? ''
        subtitle = 'Faculty / Department'
        break
      case 'COURSE':
      case 'COURSE_YEAR': {
        where = [['courseId', 'EQUAL', scope.id], ...(scope.type === 'COURSE_YEAR' ? ([['yearOfStudy', 'EQUAL', scope.yearOfStudy ?? 0]] as Where[]) : []), active]
        const cus = HJ.courseUnits.filter((cu) => cu.courseId === scope.id && (scope.type === 'COURSE' || cu.yearOfStudy === scope.yearOfStudy))
        unitCount = new Set(cus.map((c) => c.unitId)).size
        courseCount = 1
        const c = courseById.get(scope.id)
        title = `${c?.name ?? ''}${scope.type === 'COURSE_YEAR' ? ` · Year ${scope.yearOfStudy}` : ''}`
        subtitle = `Course · ${c?.code ?? ''}`
        break
      }
      case 'UNIT': {
        where = [['unitIds', 'ARRAY_CONTAINS', scope.id], active]
        unitCount = 1
        courseCount = new Set(HJ.courseUnits.filter((cu) => cu.unitId === scope.id).map((c) => c.courseId)).size
        const u = unitById.get(scope.id)
        title = u ? `${u.code} – ${u.name}` : ''
        subtitle = 'Unit'
        break
      }
      default: {
        const u = await getUser(ctx, scope.id)
        where = [['uid', 'EQUAL', scope.id]]
        title = u?.name ?? ''
        subtitle = 'Person'
      }
    }
    const [students, staff] = await Promise.all([
      ctx.fs.count('users', [...where, ['userType', 'EQUAL', 'STUDENT']]),
      ctx.fs.count('users', [...where, ['userType', 'EQUAL', 'STAFF']]),
    ])
    const LIMIT = 150
    const staffList = (await ctx.fs.query<User>('users', [...where, ['userType', 'EQUAL', 'STAFF']], { limit: LIMIT })).map(strip)
    const studentList = (await ctx.fs.query<User>('users', [...where, ['userType', 'EQUAL', 'STUDENT']], { limit: Math.max(0, LIMIT - staffList.length) })).map(strip)
    const sorted = [...staffList, ...studentList.sort((a, b) => (a.yearOfStudy ?? 0) - (b.yearOfStudy ?? 0) || a.name.localeCompare(b.name))]
    const positions = await activePositions(ctx)
    return {
      scope,
      title,
      subtitle,
      stats: { students, staff, units: unitCount, courses: courseCount },
      members: sorted.map((u) => toSummary(ctx, me.principal, u, positions)),
      membersTruncated: students + staff > sorted.length,
    }
  },

  'functions.getAnalytics': async (ctx): Promise<AnalyticsData> => {
    const me = await requireMe(ctx)
    if (!can(me.principal, 'analytics.view')) throw deny()
    // Built from notices' delivery counters (no per-delivery scan), most recent 300 sent notices.
    const recentSent = (await ctx.fs.query<Notification>('notifications', [['status', 'EQUAL', 'SENT']], { orderBy: [['sentAt', 'DESCENDING']], limit: 300 })).map(strip)
    const h = lookupFor(ctx)
    const inScope = recentSent.filter((n) => {
      const scopes = n.audience.targetType === 'USER' || n.audience.targetType === 'GROUP' ? [] : ruleToScopes(n.audience, { users: [], groups: [] })
      return scopes.length === 0 ? can(me.principal, 'audit.view') : scopes.every((s) => me.principal.claims.scopes.some((g) => scopeContains(g, s, h)))
    })
    const s = await settings(ctx)
    const t = { notifications: inScope.length, deliveries: 0, inApp: 0, sms: 0, failed: 0, skipped: 0, pending: 0, avgAckSeconds: null as number | null, smsCostKes: 0 }
    const days = new Map<string, { date: string; inApp: number; sms: number; failed: number }>()
    const bySchool = new Map<string, { name: string; code: string; total: number; inApp: number; sms: number; failed: number }>()
    const byCourse = new Map<string, { name: string; code: string; total: number; inApp: number; sms: number }>()
    const byCat = new Map<string, number>()
    const schoolOf = (r: AudienceRule) =>
      r.targetType === 'SCHOOL' ? r.targetId : r.targetType === 'FACULTY' ? facultyById.get(r.targetId)?.schoolId : r.targetType === 'COURSE' || r.targetType === 'COURSE_YEAR' ? courseById.get(r.targetId)?.schoolId : r.targetType === 'UNIT' ? unitById.get(r.targetId)?.schoolId : undefined
    for (const n of inScope) {
      const c = n.counts
      t.deliveries += c.total
      t.inApp += c.delivered
      t.sms += c.sms
      t.failed += c.failed
      t.skipped += c.skipped
      t.pending += c.pending
      byCat.set(n.category, (byCat.get(n.category) ?? 0) + 1)
      const day = (n.sentAt ?? n.createdAt).toISOString().slice(0, 10)
      const row = days.get(day) ?? { date: day, inApp: 0, sms: 0, failed: 0 }
      row.inApp += c.delivered
      row.sms += c.sms
      row.failed += c.failed
      days.set(day, row)
      const sid = schoolOf(n.audience)
      const sch = sid ? schoolById.get(sid) : undefined
      if (sch) {
        const r = bySchool.get(sch.id) ?? { name: sch.name, code: sch.code, total: 0, inApp: 0, sms: 0, failed: 0 }
        r.total += c.total
        r.inApp += c.delivered
        r.sms += c.sms
        r.failed += c.failed
        bySchool.set(sch.id, r)
      }
      if (n.audience.targetType === 'COURSE' || n.audience.targetType === 'COURSE_YEAR') {
        const co = courseById.get(n.audience.targetId)
        if (co) {
          const r = byCourse.get(co.id) ?? { name: co.name, code: co.code, total: 0, inApp: 0, sms: 0 }
          r.total += c.total
          r.inApp += c.delivered
          r.sms += c.sms
          byCourse.set(co.id, r)
        }
      }
    }
    t.smsCostKes = Math.round(t.sms * s.smsCostKes * 100) / 100
    return {
      totals: t,
      overTime: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-30),
      bySchool: [...bySchool.values()].sort((a, b) => b.total - a.total),
      byCourse: [...byCourse.values()].sort((a, b) => b.total - a.total).slice(0, 10),
      byCategory: [...byCat.entries()].map(([category, total]) => ({ category: category as Notification['category'], total })),
      recent: inScope.slice(0, 8),
    }
  },

  'functions.getSendQuota': async (ctx) => {
    const me = await requireMe(ctx)
    return { limit: dailySendLimit(me.principal.claims, await settings(ctx)), used: await sentSince(ctx, me.user.uid) }
  },

  'functions.updateSettings': async (ctx, [raw]) => {
    const me = await requireMe(ctx)
    const input = parse(settingsInput, raw)
    if (!can(me.principal, 'settings.manage')) throw deny()
    const current = await settings(ctx)
    await ctx.fs.commit([{ set: 'settings/app', data: { ...current, ...input, updatedAt: ctx.now } }])
    await audit(ctx, me, { action: 'settings.update', targetType: 'settings', targetId: 'app', targetLabel: 'App settings', scope: null, metadata: { ...input } })
  },

  'functions.adminListUsers': async (ctx) => {
    const me = await requireMe(ctx)
    if (!can(me.principal, 'user.manage')) throw deny()
    return (await ctx.fs.query<User>('users', [], { orderBy: [['nameLower', 'ASCENDING']], limit: 2000 })).map(strip)
  },

  'functions.adminSaveUser': async (ctx, [raw]) => {
    const me = await requireMe(ctx)
    const input = parse(userInput, raw)
    if (!can(me.principal, 'user.manage')) throw deny()
    if (input.role === 'SUPER_ADMIN' && me.user.role !== 'SUPER_ADMIN') throw deny('Only a Super Admin can create Super Admins.')
    if ((input.userType === 'STUDENT') !== (input.role === 'STUDENT')) throw invalid('Students must have the STUDENT role; staff need a staff role.')
    const email = input.email.toLowerCase()
    const dupEmail = (await ctx.fs.query<User>('users', [['email', 'EQUAL', email]], { limit: 2 })).filter((u) => u.uid !== input.uid)
    const dupAdm = input.admissionNumber ? (await ctx.fs.query<User>('users', [['admissionNumber', 'EQUAL', input.admissionNumber.toUpperCase()]], { limit: 2 })).filter((u) => u.uid !== input.uid) : []
    if (dupEmail.length || dupAdm.length) throw new FunctionsError('failed-precondition', 'Another user already has that email or admission number.')
    const course = input.courseId ? courseById.get(input.courseId) : undefined
    const cal = academicCalendar(ctx.now)
    const unitIds =
      input.userType === 'STUDENT' && course && input.yearOfStudy
        ? HJ.courseUnits.filter((cu) => cu.courseId === course.id && cu.yearOfStudy === input.yearOfStudy && cu.semester === cal.semester).map((cu) => cu.unitId)
        : undefined
    const existing = input.uid ? await getUser(ctx, input.uid) : null
    let uid = existing?.uid
    if (!uid) {
      // A Firebase account with a "set your password" email; its uid becomes the app uid
      const { firebaseUid } = ctx.env.FIRESTORE_EMULATOR_HOST ? { firebaseUid: newId('u') } : await provisionAccount(email, ctx.env, ctx.fs)
      if (!firebaseUid) throw new FunctionsError('internal', 'Could not create the sign-in account for this email.')
      if (await getUser(ctx, firebaseUid)) throw new FunctionsError('failed-precondition', 'That email already belongs to another user.')
      uid = firebaseUid
    }
    const base: User = existing ?? {
      uid,
      name: input.name,
      email,
      phone: null,
      userType: input.userType,
      role: input.role,
      photoURL: null,
      isActive: true,
      smsOptOut: false,
      schoolId: null,
      facultyId: null,
      courseId: null,
      yearOfStudy: null,
      unitIds: [],
      createdAt: ctx.now,
      onboardedAt: null,
    }
    const next: User = {
      ...base,
      name: input.name,
      email,
      phone: input.phone,
      userType: input.userType,
      role: input.role,
      schoolId: course?.schoolId ?? input.schoolId,
      facultyId: course?.facultyId ?? input.facultyId,
      courseId: input.userType === 'STUDENT' ? input.courseId : null,
      yearOfStudy: input.userType === 'STUDENT' ? input.yearOfStudy : null,
      unitIds: unitIds ?? (input.userType === 'STAFF' ? base.unitIds : []),
      admissionNumber: input.userType === 'STUDENT' ? input.admissionNumber?.toUpperCase() : undefined,
      staffNumber: input.userType === 'STAFF' ? input.staffNumber?.toUpperCase() : undefined,
      title: input.title,
      semester: input.userType === 'STUDENT' ? cal.semester : undefined,
      status: input.userType === 'STUDENT' ? (base.status ?? 'ACTIVE') : undefined,
      intakeYear: base.intakeYear ?? (input.userType === 'STUDENT' && input.yearOfStudy ? cal.startYear - input.yearOfStudy + 1 : undefined),
    }
    await ctx.fs.commit([{ set: `users/${uid}`, data: userDoc(next) }])
    await audit(ctx, me, { action: existing ? 'user.update' : 'user.create', targetType: 'USER', targetId: uid, targetLabel: next.name, scope: null, metadata: { role: next.role } })
    return { uid }
  },

  'functions.adminSetUserActive': async (ctx, [raw]) => {
    const me = await requireMe(ctx)
    const input = raw as { uid: string; isActive: boolean }
    if (!can(me.principal, 'user.manage')) throw deny()
    if (input.uid === me.user.uid) throw new FunctionsError('failed-precondition', "You can't deactivate yourself.")
    const u = await getUser(ctx, input.uid)
    if (!u) throw new FunctionsError('not-found', 'User not found.')
    await ctx.fs.commit([{ update: `users/${u.uid}`, data: { isActive: !!input.isActive } }])
    await audit(ctx, me, { action: input.isActive ? 'user.activate' : 'user.deactivate', targetType: 'USER', targetId: u.uid, targetLabel: u.name, scope: null, metadata: {} })
  },

  'functions.adminListPositions': async (ctx) => {
    const me = await requireMe(ctx)
    if (!can(me.principal, 'role.assign')) throw deny()
    const ps = (await ctx.fs.query<LeadershipPosition>('leadershipPositions')).map(strip)
    return ps.sort((a, b) => b.startDate.getTime() - a.startDate.getTime())
  },

  'functions.adminAssignPosition': async (ctx, [raw]) => {
    const me = await requireMe(ctx)
    const input = parse(positionInput, raw)
    if (!can(me.principal, 'role.assign')) throw deny()
    const u = await getUser(ctx, input.userId)
    if (!u || u.userType !== 'STUDENT') throw new FunctionsError('failed-precondition', 'Leadership positions are for students only.')
    if (input.endDate <= input.startDate) throw invalid('End date must be after start date.')
    const exists =
      input.scopeType === 'INSTITUTION' ? input.scopeId === INSTITUTION_ID
      : input.scopeType === 'SCHOOL' ? schoolById.has(input.scopeId)
      : input.scopeType === 'FACULTY' ? facultyById.has(input.scopeId)
      : courseById.has(input.scopeId) && !!input.yearOfStudy
    if (!exists) throw invalid('Choose a valid scope for this position.')
    const id = newId('pos')
    await ctx.fs.commit([{ set: `leadershipPositions/${id}`, data: { id, ...input, isActive: true } }])
    await audit(ctx, me, {
      action: 'role.assign',
      targetType: 'USER',
      targetId: u.uid,
      targetLabel: u.name,
      scope: { type: input.scopeType, id: input.scopeId, yearOfStudy: input.yearOfStudy },
      metadata: { position: POSITION_LABEL[input.position], title: input.title },
    })
    return { id }
  },

  'functions.adminEndPosition': async (ctx, [raw]) => {
    const me = await requireMe(ctx)
    const { positionId } = raw as { positionId: string }
    if (!can(me.principal, 'role.assign')) throw deny()
    const p = await ctx.fs.get<LeadershipPosition>(`leadershipPositions/${positionId}`)
    if (!p) throw new FunctionsError('not-found', 'Position not found.')
    await ctx.fs.commit([{ update: `leadershipPositions/${positionId}`, data: { isActive: false, endDate: ctx.now } }])
    const u = await getUser(ctx, p.userId)
    await audit(ctx, me, { action: 'role.revoke', targetType: 'USER', targetId: p.userId, targetLabel: u?.name ?? p.userId, scope: null, metadata: { position: p.title } })
  },
}
