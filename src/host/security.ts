/**
 * HTTP surface protection for the loopback-only MeetScribe route.
 *
 * Layers:
 *  - Network boundary: only loopback peers are accepted, and the Host header must
 *    name the local app (blocks DNS rebinding from a browser tab).
 *  - Browser CSRF: state-changing requests must be same-origin and must not be
 *    sent by a cross-site fetch (`Sec-Fetch-Site`).
 *  - Abuse suppression: a bounded sliding-window rate limiter protects the ASR
 *    and model routes from runaway loops.
 */
import type { IncomingMessage } from 'node:http'

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1', 'app', 'dsh-app'])

/** Request socket peer is loopback. */
export function isLoopbackRequest(req: IncomingMessage): boolean {
  const addr = req.socket.remoteAddress ?? ''
  return LOOPBACK_ADDRESSES.has(addr)
}

/**
 * Host header names the local app. Rejects external domains and missing Host
 * headers so a malicious web page cannot use DNS rebinding to reach the route.
 */
export function isAllowedHost(req: IncomingMessage, extraHosts: Iterable<string> = []): boolean {
  const raw = req.headers.host
  if (typeof raw !== 'string' || !raw.trim()) return false
  let hostname: string
  try {
    hostname = new URL(`http://${raw.trim()}`).hostname.toLowerCase()
  } catch {
    return false
  }
  if (LOCAL_HOSTNAMES.has(hostname)) return true
  for (const extra of extraHosts) {
    if (String(extra).toLowerCase() === hostname) return true
  }
  return false
}

/**
 * Same-origin check for state-changing requests.
 *
 * Browsers always send Origin on cross-origin mutations; when Origin is present
 * its host (including port) must equal the Host header that actually reached
 * the server. `X-Forwarded-Host` is deliberately ignored because the plugin is
 * not meant to sit behind a proxy. Origin-less clients (curl, native helpers)
 * are still constrained by the loopback and Host checks above, but if the
 * browser supplied `Sec-Fetch-Site`, it must be `same-origin` or `none`.
 */
export function sameOriginRequest(req: IncomingMessage): boolean {
  const fetchSite = req.headers['sec-fetch-site']
  if (!req.headers.origin) {
    if (typeof fetchSite === 'string' && fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      return false
    }
    return true
  }
  const origin = req.headers.origin
  if (origin === 'null') return false
  try {
    const originHost = new URL(origin).host.toLowerCase()
    const host = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : ''
    if (!host) return false
    return originHost === host
  } catch {
    return false
  }
}

/**
 * Bounded sliding-window limiter: key -> timestamps.
 * When maxKeys is reached new keys are rejected to bound memory.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, number[]>()
  private readonly maxKeys: number

  constructor(maxKeys = 10000) {
    this.maxKeys = maxKeys
  }

  /** Record one hit; returns whether the request is allowed (maxHits per windowMs). */
  hit(key: string, maxHits: number, windowMs: number): boolean {
    const now = Date.now()
    const cutoff = now - windowMs
    let bucket = this.buckets.get(key)
    if (!bucket) {
      if (this.buckets.size >= this.maxKeys) return false
      bucket = []
      this.buckets.set(key, bucket)
    }
    while (bucket.length > 0 && bucket[0] <= cutoff) bucket.shift()
    if (bucket.length >= maxHits) return false
    bucket.push(now)
    return true
  }

  /** Drop entries older than windowMs. */
  prune(now = Date.now(), windowMs: number): void {
    const cutoff = now - windowMs
    for (const [key, bucket] of this.buckets) {
      while (bucket.length > 0 && bucket[0] <= cutoff) bucket.shift()
      if (bucket.length === 0) this.buckets.delete(key)
    }
  }

  clear(): void {
    this.buckets.clear()
  }

  get size(): number {
    return this.buckets.size
  }
}