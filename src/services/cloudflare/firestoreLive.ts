import type { FirebaseApp } from 'firebase/app'
import type { Auth } from 'firebase/auth'
import type { Unsubscribe } from '../types'

/**
 * Live queries read straight from Firestore (Firebase data mode). The security rules in
 * firebase/firestore.rules decide what each person may read; every query here is shaped so
 * the rules can prove it (e.g. the inbox always filters on the signed-in user's id).
 * Offline cache: the inbox and notices stay readable without a connection.
 */
export interface LiveSource {
  subscribe<T>(name: string, args: unknown[], cb: (v: T) => void): Unsubscribe
  reset(): void
}

export async function createFirestoreLive(app: FirebaseApp, auth: Auth): Promise<LiveSource> {
  const f = await import('firebase/firestore')
  let db: ReturnType<typeof f.getFirestore>
  try {
    db = f.initializeFirestore(app, { localCache: f.persistentLocalCache({ tabManager: f.persistentMultipleTabManager() }) })
  } catch {
    db = f.getFirestore(app)
  }

  /** Firestore Timestamps → Dates, recursively, so data looks like the rest of the app expects. */
  const toJs = (v: unknown): unknown => {
    if (v instanceof f.Timestamp) return v.toDate()
    if (Array.isArray(v)) return v.map(toJs)
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toJs(x)]))
    return v
  }
  const list = (snap: { docs: Array<{ data(): unknown }> }) => snap.docs.map((d) => toJs(d.data()))
  const warn = (name: string) => (e: unknown) => console.warn(`Live query ${name} failed`, e)
  const me = () => auth.currentUser?.uid ?? ''

  const handlers: Record<string, (args: unknown[], cb: (v: unknown) => void) => Unsubscribe> = {
    'directory.subscribeToProfile': ([uid], cb) =>
      f.onSnapshot(f.doc(db, 'users', String(uid)), (s) => cb(s.exists() ? toJs(s.data()) : null), warn('profile')),

    'notifications.subscribeToInbox': ([uid], cb) =>
      f.onSnapshot(
        f.query(f.collection(db, 'deliveries'), f.where('userId', '==', String(uid)), f.orderBy('createdAt', 'desc'), f.limit(300)),
        (s) => cb(list(s)),
        warn('inbox'),
      ),

    'notifications.subscribeToSent': ([uid], cb) =>
      f.onSnapshot(
        f.query(f.collection(db, 'notifications'), f.where('senderId', '==', String(uid)), f.orderBy('createdAt', 'desc'), f.limit(200)),
        (s) => cb(list(s).filter((n) => (n as { status: string }).status !== 'DRAFT')),
        warn('sent'),
      ),

    'notifications.subscribeToNotification': ([id], cb) =>
      f.onSnapshot(f.doc(db, 'notifications', String(id)), (s) => cb(s.exists() ? toJs(s.data()) : null), (e) => {
        warn('notification')(e)
        cb(null)
      }),

    // Senders query their own notice's deliveries (the rules require senderId == me); admins see any notice's.
    'deliveries.subscribeToNotificationDeliveries': ([id], cb) => {
      let off: Unsubscribe = () => {}
      let stopped = false
      const sort = (xs: unknown[]) => (xs as Array<{ recipientName: string }>).sort((a, b) => a.recipientName.localeCompare(b.recipientName))
      f.getDoc(f.doc(db, 'notifications', String(id)))
        .then((n) => {
          if (stopped) return
          const mine = n.exists() && n.data().senderId === me()
          const q = mine
            ? f.query(f.collection(db, 'deliveries'), f.where('notificationId', '==', String(id)), f.where('senderId', '==', me()))
            : f.query(f.collection(db, 'deliveries'), f.where('notificationId', '==', String(id)))
          off = f.onSnapshot(q, (s) => cb(sort(list(s))), (e) => {
            warn('timeline')(e)
            cb([])
          })
        })
        .catch(() => cb([]))
      return () => {
        stopped = true
        off()
      }
    },

    'sms.subscribeToSmsLogs': (_a, cb) =>
      f.onSnapshot(f.query(f.collection(db, 'smsMessages'), f.orderBy('createdAt', 'desc'), f.limit(500)), (s) => cb(list(s)), () => cb([])),

    'sms.subscribeToSmsInbox': (_a, cb) => {
      cb([])
      return () => {}
    },

    'audit.subscribeToAuditLogs': (_a, cb) =>
      f.onSnapshot(f.query(f.collection(db, 'auditLogs'), f.orderBy('createdAt', 'desc'), f.limit(500)), (s) => cb(list(s)), () => cb([])),

    'settings.subscribeToSettings': (_a, cb) =>
      f.onSnapshot(f.doc(db, 'settings', 'app'), (s) => s.exists() && cb(toJs(s.data())), warn('settings')),

    'devices.subscribeToDevices': ([uid], cb) =>
      f.onSnapshot(f.query(f.collection(db, 'devices'), f.where('userId', '==', String(uid))), (s) => cb(list(s)), () => cb([])),
  }

  return {
    subscribe(name, args, cb) {
      const h = handlers[name]
      if (!h) {
        console.warn(`No live query for ${name}`)
        return () => {}
      }
      return h(args, cb as (v: unknown) => void)
    },
    reset() {
      /* Firestore listeners follow the signed-in user automatically */
    },
  }
}
