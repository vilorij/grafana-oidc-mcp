import { Failure } from './config.js'

/**
 * { status, text }. Never follows redirects: fetch repeats custom headers after one, so the token could reach another
 * host. Throws Failure when there is no answer at all.
 */
export async function request(url, { timeout = 60_000, ...options } = {}) {
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeout), ...options })
    return { status: response.status, text: await response.text() }
  } catch (e) {
    const reason = e.cause?.code || e.cause?.message || e.message
    throw new Failure(`no connection to ${new URL(url).host}: ${reason}. Is a VPN needed?`)
  }
}

export function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
