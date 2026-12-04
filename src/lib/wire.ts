/**
 * JSON that keeps Date objects. Shared by the app and the Cloudflare Worker, because the
 * service layer passes Dates everywhere (createdAt, ackDeadline, scheduledFor…).
 * A Date travels as {"$d":"<ISO>"} and comes back as a Date.
 */
export function encode(value: unknown): string {
  return JSON.stringify(value, function (this: Record<string, unknown>, key, val) {
    const original = this[key]
    return original instanceof Date ? { $d: Number.isNaN(original.getTime()) ? null : original.toISOString() } : val
  })
}

export function decode<T = unknown>(text: string): T {
  return JSON.parse(text, (_key, val) => {
    if (val && typeof val === 'object' && !Array.isArray(val) && '$d' in val && Object.keys(val).length === 1) {
      return val.$d === null ? new Date(NaN) : new Date(val.$d as string)
    }
    return val
  }) as T
}
