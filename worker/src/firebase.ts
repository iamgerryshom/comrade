import { createRemoteJWKSet, jwtVerify } from 'jose'
import type { Env, Identity } from './env'

/**
 * Firebase Authentication from a Worker.
 * - verifyIdToken: checks the token's signature against Google's public keys, plus issuer, audience and expiry.
 *   (firebase-admin does not run on Workers; this is the documented manual check.)
 * - provisionAccount / sendPasswordReset: Identity Toolkit REST API with the project's public web API key,
 *   used when an admin creates a user, so the person gets a "set your password" email.
 */

const JWKS = createRemoteJWKSet(new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'))

export async function verifyIdToken(token: string, env: Env): Promise<Identity | null> {
  try {
    const { payload } = await jwtVerify(token, JWKS, {
      issuer: `https://securetoken.google.com/${env.FIREBASE_PROJECT_ID}`,
      audience: env.FIREBASE_PROJECT_ID,
    })
    if (typeof payload.sub !== 'string' || !payload.sub) return null
    return {
      firebaseUid: payload.sub,
      email: String(payload.email ?? '').toLowerCase(),
      emailVerified: payload.email_verified === true,
    }
  } catch {
    return null
  }
}

const IDT = 'https://identitytoolkit.googleapis.com/v1'

async function idt(path: string, env: Env, body: unknown) {
  const res = await fetch(`${IDT}/${path}?key=${encodeURIComponent(env.FIREBASE_API_KEY)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = (await res.json().catch(() => ({}))) as { localId?: string; error?: { message?: string } }
  return { ok: res.ok, data }
}

export async function sendPasswordReset(email: string, env: Env): Promise<boolean> {
  const r = await idt('accounts:sendOobCode', env, { requestType: 'PASSWORD_RESET', email })
  return r.ok
}

/**
 * Create a Firebase account for an admin-created user (random password nobody knows) and email
 * them a link to set their own password. Returns the Firebase uid, or null if the email already has
 * an account (they then sign in normally; linking happens by verified email).
 */
export async function provisionAccount(email: string, env: Env, admin?: { accessToken(): Promise<string>; projectId: string }): Promise<{ firebaseUid: string | null; emailed: boolean }> {
  const password = crypto.randomUUID() + crypto.randomUUID()
  const created = await idt('accounts:signUp', env, { email, password, returnSecureToken: false })
  let firebaseUid = created.ok ? (created.data.localId ?? null) : null
  if (!created.ok && created.data.error?.message !== 'EMAIL_EXISTS') return { firebaseUid: null, emailed: false }
  // The email already has a Firebase account: find its uid with the service account (admin API)
  if (!firebaseUid && admin) {
    const res = await fetch(`${IDT}/projects/${admin.projectId}/accounts:lookup`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await admin.accessToken()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ email: [email] }),
    })
    const data = (await res.json().catch(() => ({}))) as { users?: Array<{ localId?: string }> }
    firebaseUid = data.users?.[0]?.localId ?? null
  }
  const emailed = await sendPasswordReset(email, env)
  return { firebaseUid, emailed }
}
