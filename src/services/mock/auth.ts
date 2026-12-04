import { DEMO_PASSWORD } from '@/data/demoAccounts'
import { academicCalendar } from '@/data/generate'
import { studentSignUpInput } from '@/core/schemas'
import type { User } from '@/types'
import type { AuthService, AuthUser } from '../types'
import { delay, getSessionUid, newId, onSessionChange, principalOf, setSessionUid } from './session'
import { mockFunctions } from './functions'
import { writeAudit } from './server'
import { store } from './store'

/**
 * Passwords for self-registered accounts (demo only: plain text in localStorage).
 * Seeded demo accounts keep the shared DEMO_PASSWORD. Firebase Auth replaces this in Firebase mode.
 */
const CRED_KEY = 'flare.mock.credentials'
const hasLocal = typeof localStorage !== 'undefined'
const credentials = new Map<string, string>(
  (() => {
    try {
      return hasLocal ? (Object.entries(JSON.parse(localStorage.getItem(CRED_KEY) ?? '{}')) as Array<[string, string]>) : []
    } catch {
      return []
    }
  })(),
)
function saveCredential(email: string, password: string) {
  credentials.set(email, password)
  try {
    if (hasLocal) localStorage.setItem(CRED_KEY, JSON.stringify(Object.fromEntries(credentials)))
  } catch {
    /* storage unavailable: account works until the page reloads */
  }
}

/** Error shaped like Firebase Auth's (`code` = "auth/…"). */
export class AuthError extends Error {
  constructor(
    public code: 'auth/invalid-credential' | 'auth/user-disabled' | 'auth/network-request-failed' | 'auth/email-already-in-use' | 'auth/invalid-argument',
    message: string,
  ) {
    super(message)
    this.name = 'AuthError'
  }
}

function current(): AuthUser | null {
  const uid = getSessionUid()
  const u = uid ? store.get('users', uid) : undefined
  return u ? { uid: u.uid, email: u.email, displayName: u.name } : null
}

export const mockAuth: AuthService = {
  get currentUser() {
    return current()
  },

  onAuthStateChanged(cb) {
    let last = JSON.stringify(current())
    queueMicrotask(() => cb(current()))
    const offSession = onSessionChange(() => {
      last = JSON.stringify(current())
      cb(current())
    })
    // A store reset (or profile edit) may change the user record
    const offStore = store.subscribe((changes, origin) => {
      if (origin !== 'reset' && !changes.some((c) => c.col === 'users')) return
      const now = JSON.stringify(current())
      if (now !== last) {
        last = now
        cb(current())
      }
    })
    return () => {
      offSession()
      offStore()
    }
  },

  async signIn(identifier, password) {
    let email: string
    try {
      email = (await mockFunctions.resolveLoginIdentifier({ identifier })).email
    } catch {
      throw new AuthError('auth/invalid-credential', 'Wrong email/admission number or password.')
    }
    await delay()
    const u = store.list('users', (x) => x.email.toLowerCase() === email)[0]
    const expected = u ? (credentials.get(u.email.toLowerCase()) ?? DEMO_PASSWORD) : null
    if (!u || password !== expected) throw new AuthError('auth/invalid-credential', 'Wrong email/admission number or password.')
    if (!u.isActive) throw new AuthError('auth/user-disabled', 'This account has been deactivated. Contact the registrar.')
    setSessionUid(u.uid)
    return { uid: u.uid, email: u.email, displayName: u.name }
  },

  async signUpStudent(raw) {
    const parsed = studentSignUpInput.safeParse(raw)
    if (!parsed.success) throw new AuthError('auth/invalid-argument', parsed.error.issues[0]?.message ?? 'Check the form and try again.')
    const input = parsed.data
    await delay()
    const email = input.email.toLowerCase()
    const adm = input.admissionNumber.toUpperCase()
    const taken = store.list('users', (u) => u.email.toLowerCase() === email || u.admissionNumber?.toUpperCase() === adm)[0]
    if (taken) {
      throw new AuthError(
        'auth/email-already-in-use',
        taken.email.toLowerCase() === email ? 'An account with that email already exists. Sign in instead.' : 'That admission number is already registered. Sign in instead.',
      )
    }
    const course = store.get('courses', input.courseId)
    if (!course) throw new AuthError('auth/invalid-argument', 'Choose a valid course.')
    if (input.yearOfStudy > course.durationYears) throw new AuthError('auth/invalid-argument', `${course.name} runs for ${course.durationYears} year(s).`)

    const now = new Date()
    const cal = academicCalendar(now)
    const unitIds = store
      .list('courseUnits', (cu) => cu.courseId === course.id && cu.yearOfStudy === input.yearOfStudy && cu.semester === cal.semester)
      .map((cu) => cu.unitId)
    const user: User = {
      uid: newId('u'),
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
    saveCredential(email, input.password)
    setSessionUid(user.uid)
    return { uid: user.uid, email: user.email, displayName: user.name }
  },

  async signOut() {
    setSessionUid(null)
  },

  async sendPasswordReset() {
    // Demo backend: accounts share a fixed password, so there is nothing to email
    await delay()
  },

  async getIdTokenClaims() {
    const uid = getSessionUid()
    const u = uid ? store.get('users', uid) : undefined
    return u ? principalOf(u).claims : null
  },
}
