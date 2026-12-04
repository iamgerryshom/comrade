export interface Env {
  BACKEND: DurableObjectNamespace
  NOTICE_TIMER: DurableObjectNamespace
  /** "firestore" = data in Firestore (default); "do" = the original single Durable Object store. */
  DATA_BACKEND?: string
  /** Service account JSON (secret) for Firestore and Firebase admin calls. */
  FIREBASE_SERVICE_ACCOUNT?: string
  /** Local testing: host:port of the Firestore emulator. */
  FIRESTORE_EMULATOR_HOST?: string
  /** Temporary: protects the one-off data copy from the old store. */
  MIGRATE_KEY?: string
  FILES: R2Bucket
  FIREBASE_PROJECT_ID: string
  FIREBASE_API_KEY: string
  ALLOWED_ORIGINS: string
  ADMIN_EMAILS: string
  SMS_SENDER_ID: string
  SMS_TEST_MODE: string
  /** Optional: seconds to wait for a device ACK before the SMS fallback ("0" = immediately, for testing). */
  ACK_TIMEOUT_SECONDS?: string
  HOSTPINNACLE_API_KEY?: string
  /** HostPinnacle portal username (sent as `userid` alongside the API key). */
  HOSTPINNACLE_USERID?: string
  HOOK_SECRET?: string
  /** Local `wrangler dev` only (from .dev.vars). Never set in production. */
  DEV_TRUST_HEADERS?: string
}

/** Who is calling, as proven by a verified Firebase ID token. Passed from the Worker to the Durable Object in headers. */
export interface Identity {
  firebaseUid: string
  email: string
  emailVerified: boolean
}

export const IDENTITY_HEADERS = { uid: 'x-fb-uid', email: 'x-fb-email', verified: 'x-fb-email-verified' } as const

export function identityFrom(req: Request): Identity | null {
  const uid = req.headers.get(IDENTITY_HEADERS.uid)
  if (!uid) return null
  return { firebaseUid: uid, email: (req.headers.get(IDENTITY_HEADERS.email) ?? '').toLowerCase(), emailVerified: req.headers.get(IDENTITY_HEADERS.verified) === 'true' }
}
