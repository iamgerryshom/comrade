import type { SmsProvider } from '@/core/delivery/engine'
import type { Env } from './env'

/**
 * HostPinnacle SMS (smsportal.hostpinnacle.co.ke), "Send SMS Batch" API with sendMethod=quick.
 * Auth: API key in the `apikey` header. Numbers go without "+", e.g. 254712345678.
 * Success reply (output=json): {"status":"success","transactionId":"…","statusCode":"200","reason":"success"}.
 * Anything else is treated as a failure, so the engine retries and finally marks SMS_FAILED.
 */
const SEND_URL = 'https://smsportal.hostpinnacle.co.ke/SMSApi/send'

/**
 * One request for many numbers (HostPinnacle "quick" accepts comma-separated mobiles).
 * Returns the batch's transaction id and the numbers HostPinnacle rejected as invalid.
 */
export async function sendBulk(env: Env, numbers: string[], text: string, senderId: string): Promise<{ transactionId: string; invalid: Set<string> }> {
  if (!env.HOSTPINNACLE_API_KEY) throw new Error('SMS is not configured: HOSTPINNACLE_API_KEY is missing.')
  const body = new URLSearchParams({
    sendMethod: 'quick',
    mobile: numbers.map((n) => n.replace(/^\+/, '')).join(','),
    msg: text,
    senderid: senderId,
    msgType: 'text',
    duplicatecheck: 'true',
    output: 'json',
  })
  if (env.HOSTPINNACLE_USERID) body.set('userid', env.HOSTPINNACLE_USERID)
  if (env.SMS_TEST_MODE !== 'false') body.set('testMessage', 'true')
  let res: Response
  try {
    res = await fetch(SEND_URL, {
      method: 'POST',
      headers: { apikey: env.HOSTPINNACLE_API_KEY, 'content-type': 'application/x-www-form-urlencoded', 'cache-control': 'no-cache' },
      body,
    })
  } catch (e) {
    throw new Error(`Could not reach HostPinnacle: ${e instanceof Error ? e.message : String(e)}`)
  }
  const raw = await res.text()
  console.log('HostPinnacle bulk reply', JSON.stringify({ http: res.status, count: numbers.length, senderId, body: raw.slice(0, 500) }))
  let data: { status?: string; transactionId?: string | number; reason?: string; statusCode?: string | number; invalidMobile?: string }
  try {
    data = JSON.parse(raw)
  } catch {
    throw new Error(`HostPinnacle replied with HTTP ${res.status}: ${raw.slice(0, 120)}`)
  }
  if (String(data.status ?? '').toLowerCase() !== 'success') throw new Error(`HostPinnacle: ${data.reason ?? data.status ?? `HTTP ${res.status}`}${data.statusCode ? ` (code ${data.statusCode})` : ''}`)
  const invalid = new Set(
    String(data.invalidMobile ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )
  return { transactionId: String(data.transactionId ?? ''), invalid }
}

export function hostPinnacle(env: Env, costKes: () => number): SmsProvider {
  return {
    async send(to, text, senderId) {
      if (!env.HOSTPINNACLE_API_KEY) throw new Error('SMS is not configured: HOSTPINNACLE_API_KEY is missing.')
      const body = new URLSearchParams({
        sendMethod: 'quick',
        mobile: to.replace(/^\+/, ''),
        msg: text,
        senderid: senderId,
        msgType: 'text',
        duplicatecheck: 'true',
        output: 'json',
      })
      // HostPinnacle identifies the account by its portal username; the API key in the header replaces the password.
      if (env.HOSTPINNACLE_USERID) body.set('userid', env.HOSTPINNACLE_USERID)
      if (env.SMS_TEST_MODE !== 'false') body.set('testMessage', 'true')
      let res: Response
      try {
        res = await fetch(SEND_URL, {
          method: 'POST',
          headers: { apikey: env.HOSTPINNACLE_API_KEY, 'content-type': 'application/x-www-form-urlencoded', 'cache-control': 'no-cache' },
          body,
        })
      } catch (e) {
        const reason = `Could not reach HostPinnacle: ${e instanceof Error ? e.message : String(e)}`
        console.error('SMS refused', reason)
        throw new Error(reason)
      }
      const raw = await res.text()
      // Logged for troubleshooting (visible with `wrangler tail`). The API key is never logged.
      console.log('HostPinnacle reply', JSON.stringify({ http: res.status, to: `${to.slice(0, 7)}…`, senderId, body: raw.slice(0, 500) }))
      let data: { status?: string; transactionId?: string | number; reason?: string; statusCode?: string | number }
      try {
        data = JSON.parse(raw)
      } catch {
        throw new Error(`HostPinnacle replied with HTTP ${res.status}: ${raw.slice(0, 120)}`)
      }
      if (String(data.status ?? '').toLowerCase() !== 'success') {
        const reason = `HostPinnacle: ${data.reason ?? data.status ?? `HTTP ${res.status}`}${data.statusCode ? ` (code ${data.statusCode})` : ''}`
        console.error('SMS refused', reason)
        throw new Error(reason)
      }
      if ((data as { invalidMobile?: string }).invalidMobile) {
        const reason = `HostPinnacle rejected the number as invalid: ${(data as { invalidMobile?: string }).invalidMobile}`
        console.error('SMS refused', reason)
        throw new Error(reason)
      }
      return { providerMessageId: String(data.transactionId ?? ''), costKes: costKes() }
    },
  }
}
