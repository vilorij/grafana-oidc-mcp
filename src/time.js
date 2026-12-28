import { Failure } from './config.js'

const SECONDS = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 }

export function duration(text) {
  const [, n, unit] = /^(\d+)([smhdw])$/.exec(text.trim()) ?? []
  if (!Number(n)) throw new Failure(`not a duration: ${text}. Examples: 30s, 5m, 2h, 7d`)
  return n * SECONDS[unit]
}

/** now, now-1h or an ISO time (UTC when it names no zone) -> Unix seconds. */
export function moment(text) {
  text = text.trim()
  if (text === 'now') return Date.now() / 1000
  if (text.startsWith('now-')) return Date.now() / 1000 - duration(text.slice(4))
  const iso = /^\d{4}-\d\d-\d\d(T\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?)?$/.exec(text)
  const ms = iso ? Date.parse(iso[1] && !iso[4] ? `${text}Z` : text) : NaN
  if (Number.isNaN(ms)) throw new Failure(`not a time: ${text}. Examples: now, now-1h, 2026-01-31T10:00:00Z`)
  return ms / 1000
}

export function period(from, to) {
  const start = moment(from)
  const end = moment(to)
  if (start >= end) throw new Failure('start must be before end')
  return { start, end }
}
