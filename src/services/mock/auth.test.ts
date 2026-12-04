import { beforeEach, describe, expect, it } from 'vitest'
import { dataset, bscs } from '@/test/fixtures'
import { mockAuth } from './auth'
import { getSessionUid, setFakeDelay, setSessionUid } from './session'
import { store } from './store'

const input = {
  name: 'New Student',
  email: 'New.Student@example.com',
  admissionNumber: 'bscs/9999/2026',
  phone: '+254712000111',
  courseId: bscs.id,
  yearOfStudy: 1,
  password: 'supersecret',
}

describe('student sign-up (mock)', () => {
  beforeEach(() => {
    setFakeDelay(0)
    store.load(structuredClone(dataset))
    setSessionUid(null)
  })

  it('creates an active student in the chosen course and signs them in', async () => {
    const au = await mockAuth.signUpStudent(input)
    expect(getSessionUid()).toBe(au.uid)
    const u = store.get('users', au.uid)!
    expect(u).toMatchObject({ role: 'STUDENT', userType: 'STUDENT', email: 'new.student@example.com', admissionNumber: 'BSCS/9999/2026', courseId: bscs.id, schoolId: bscs.schoolId, isActive: true })
    const claims = await mockAuth.getIdTokenClaims()
    expect(claims?.userType).toBe('STUDENT')
  })

  it('lets the new student sign in with their own password (by email or admission number)', async () => {
    await mockAuth.signUpStudent(input)
    await mockAuth.signOut()
    await expect(mockAuth.signIn('new.student@example.com', 'wrong-pass')).rejects.toMatchObject({ code: 'auth/invalid-credential' })
    await expect(mockAuth.signIn('BSCS/9999/2026', 'supersecret')).resolves.toMatchObject({ email: 'new.student@example.com' })
  })

  it('rejects duplicate email or admission number', async () => {
    const existing = dataset.users.find((u) => u.userType === 'STUDENT' && u.admissionNumber)!
    await expect(mockAuth.signUpStudent({ ...input, email: existing.email })).rejects.toMatchObject({ code: 'auth/email-already-in-use' })
    await expect(mockAuth.signUpStudent({ ...input, admissionNumber: existing.admissionNumber! })).rejects.toMatchObject({ code: 'auth/email-already-in-use' })
  })

  it('rejects a year beyond the course length', async () => {
    await expect(mockAuth.signUpStudent({ ...input, yearOfStudy: bscs.durationYears + 1 })).rejects.toMatchObject({ code: 'auth/invalid-argument' })
  })
})
