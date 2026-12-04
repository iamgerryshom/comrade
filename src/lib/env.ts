/** Typed access to VITE_ env variables. Never put secrets here: everything VITE_ ships to the browser. */
// The Cloudflare Worker reuses some of this code and has no import.meta.env: fall back to {}.
const e: Record<string, string | undefined> = (import.meta as { env?: Record<string, string | undefined> }).env ?? {}

export const env = {
  /** "mock" = in-browser demo backend; "cloudflare" = Worker API + Firebase sign-in. */
  dataSource: (e.VITE_DATA_SOURCE ?? 'mock') as 'mock' | 'firebase' | 'cloudflare',
  demoMode: (e.VITE_DEMO_MODE ?? 'true') !== 'false',
  ackTimeoutSeconds: Number(e.VITE_ACK_TIMEOUT_SECONDS ?? 60) || 60,
  /** Base URL of the Cloudflare Worker API, e.g. https://comrade-api.<account>.workers.dev */
  apiUrl: (e.VITE_API_URL ?? '').replace(/\/$/, ''),
  firebase: {
    apiKey: e.VITE_FIREBASE_API_KEY ?? '',
    authDomain: e.VITE_FIREBASE_AUTH_DOMAIN ?? '',
    projectId: e.VITE_FIREBASE_PROJECT_ID ?? '',
    storageBucket: e.VITE_FIREBASE_STORAGE_BUCKET ?? '',
    messagingSenderId: e.VITE_FIREBASE_MESSAGING_SENDER_ID ?? '',
    appId: e.VITE_FIREBASE_APP_ID ?? '',
  },
  vapidKey: e.VITE_FIREBASE_VAPID_KEY ?? '',
}
