// Sign-in: OAuth authorization code with PKCE in the person's normal browser, back to a port on 127.0.0.1 (RFC 8252).
// The tokens are kept in a file only its owner can read, as gh and gcloud do. The token is renewed until the
// provider's session ends; then the browser opens again.

import { spawn } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { Failure } from './config.js'
import { parseJson, request } from './http.js'

const LOGIN_TIMEOUT = 180_000
const RENEW_BEFORE = 30_000

const base64url = (bytes) => Buffer.from(bytes).toString('base64url')
const sha256 = (text) => createHash('sha256').update(text).digest()
const same = (a, b) => timingSafeEqual(sha256(a), sha256(b))
const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** When the token stops being valid (ms): its own `exp`, else the provider's `expires_in`. */
function validUntil(token, expiresIn) {
  const payload = parseJson(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString())
  return payload?.exp ? payload.exp * 1000 : Date.now() + (expiresIn ?? 60) * 1000
}

function openBrowser(url) {
  const [command, ...args] = {
    darwin: ['open', url],
    win32: ['rundll32', 'url.dll,FileProtocolHandler', url],
  }[process.platform] ?? ['xdg-open', url]
  // No browser (a server, a container): the address is printed anyway.
  spawn(command, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref()
}

export class Auth {
  #config
  #open
  #endpoints
  #pending

  constructor(config, { open = openBrowser } = {}) {
    this.#config = config
    this.#open = open
    // One file per Grafana and client, so that several of them do not mix.
    const id = sha256([config.grafanaUrl, config.issuer, config.clientId, config.scope, config.tokenKind].join('\n'))
    this.file = join(config.stateDir, `${id.toString('hex').slice(0, 16)}.json`)
  }

  /** A valid token. Opens the browser when there is no session. `refused`: a token Grafana did not accept. */
  token(refused) {
    // Parallel calls share one login.
    this.#pending ??= this.#locked(() => this.#obtain(refused)).finally(() => {
      this.#pending = undefined
    })
    return this.#pending
  }

  async #obtain(refused) {
    const saved = await this.#load()
    if (saved && saved.token !== refused && saved.until - RENEW_BEFORE > Date.now()) return saved.token
    const fresh = (saved?.refresh && (await this.#renew(saved.refresh))) || (await this.#login())
    await this.#save(fresh)
    return fresh.token
  }

  /** Forget the tokens and withdraw the refresh token. The person's session in the browser stays. */
  logout() {
    return this.#locked(async () => {
      const saved = await this.#load()
      await rm(this.file, { force: true })
      const { revocation_endpoint: url } = saved?.refresh ? await this.#discover() : {}
      if (url) await this.#post(url, { token: saved.refresh, token_type_hint: 'refresh_token' })
    })
  }

  async #load() {
    try {
      return parseJson(await readFile(this.file, 'utf8'))
    } catch (e) {
      if (e.code === 'ENOENT') return undefined
      throw e
    }
  }

  async #save(tokens) {
    const temporary = `${this.file}.${process.pid}.tmp`
    await rm(temporary, { force: true })
    const file = await open(temporary, 'wx', 0o600)
    try {
      await file.writeFile(JSON.stringify(tokens))
    } finally {
      await file.close()
    }
    await rename(temporary, this.file)
  }

  /**
   * One login or renewal at a time across processes: several agents on one machine share one browser window.
   * If a dead owner's lock is taken over by two processes at once, the worst case is a second window.
   */
  async #locked(action) {
    await mkdir(this.#config.stateDir, { recursive: true, mode: 0o700 })
    await chmod(this.#config.stateDir, 0o700)
    const lock = `${this.file}.lock`
    const deadline = Date.now() + LOGIN_TIMEOUT + 60_000
    for (;;) {
      try {
        const file = await open(lock, 'wx', 0o600)
        await file.writeFile(String(process.pid))
        await file.close()
        break
      } catch (e) {
        if (e.code !== 'EEXIST') throw e
        if (await abandoned(lock)) await rm(lock, { force: true })
        else if (Date.now() > deadline) throw new Failure(`another login is still running (lock file ${lock})`)
        else await sleep(200)
      }
    }
    try {
      return await action()
    } finally {
      await rm(lock, { force: true })
    }
  }

  async #discover() {
    if (this.#endpoints) return this.#endpoints
    const { issuer } = this.#config
    const { status, text } = await request(`${issuer}/.well-known/openid-configuration`)
    const found = parseJson(text)
    if (status !== 200 || !found?.authorization_endpoint || !found?.token_endpoint) {
      throw new Failure(`no OpenID configuration at ${issuer} (HTTP ${status})`)
    }
    if (found.issuer.replace(/\/+$/, '') !== issuer) {
      throw new Failure(`OIDC_ISSUER is ${issuer}, but the provider calls itself ${found.issuer}`)
    }
    return (this.#endpoints = found)
  }

  #post(url, form) {
    return request(url, { method: 'POST', body: new URLSearchParams({ client_id: this.#config.clientId, ...form }) })
  }

  /** Tokens, or undefined when the provider no longer accepts the grant. */
  async #exchange(form) {
    const { token_endpoint: url } = await this.#discover()
    const { status, text } = await this.#post(url, form)
    const answer = parseJson(text)
    if (status === 200) {
      const token = answer?.[this.#config.tokenKind]
      if (!token) throw new Failure(`the provider sent no ${this.#config.tokenKind}`)
      return { token, until: validUntil(token, answer.expires_in), refresh: answer.refresh_token }
    }
    if (answer?.error === 'invalid_grant') return undefined
    throw new Failure(`the provider refused the token request: HTTP ${status} ${describe(answer)}`)
  }

  async #renew(refresh) {
    const tokens = await this.#exchange({ grant_type: 'refresh_token', refresh_token: refresh })
    // Providers without rotation send the refresh token only once.
    return tokens && { ...tokens, refresh: tokens.refresh ?? refresh }
  }

  async #login() {
    const { authorization_endpoint: endpoint } = await this.#discover()
    const state = base64url(randomBytes(32))
    const verifier = base64url(randomBytes(48))
    const callback = await listen(this.#config, state)
    try {
      const url = new URL(endpoint)
      for (const [key, value] of Object.entries({
        response_type: 'code',
        client_id: this.#config.clientId,
        redirect_uri: callback.uri,
        scope: this.#config.scope,
        state,
        code_challenge: base64url(sha256(verifier)),
        code_challenge_method: 'S256',
      })) {
        url.searchParams.set(key, value)
      }
      // stdout belongs to MCP.
      console.error(`grafana-oidc-mcp: sign in in the browser: ${url}`)
      this.#open(url.href)
      const answer = await callback.answer
      if (!answer) {
        throw new Failure('nobody signed in within 3 minutes. Repeat the request or run `grafana-oidc-mcp login`')
      }
      if (!answer.code) throw new Failure(`the provider refused the login: ${describe(answer)}`)
      const tokens = await this.#exchange({
        grant_type: 'authorization_code',
        code: answer.code,
        redirect_uri: callback.uri,
        code_verifier: verifier,
      })
      if (!tokens) throw new Failure('the provider did not accept the login code. Repeat the request')
      return tokens
    } finally {
      callback.close()
    }
  }
}

const describe = (answer) => answer?.error_description || answer?.error || ''

async function abandoned(lock) {
  try {
    const pid = Number(await readFile(lock, 'utf8'))
    if (!pid) return false // being written right now
    process.kill(pid, 0)
    return false
  } catch (e) {
    return e.code === 'ESRCH'
  }
}

/** A one-time server for the redirect. `answer` resolves to its parameters, or undefined on timeout. */
async function listen({ redirectPort, issuer }, state) {
  let finish
  const answer = new Promise((resolve) => (finish = resolve))
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const params = Object.fromEntries(url.searchParams)
    // `iss` (RFC 9207), when sent, must be our provider.
    const ours = same(params.state ?? '', state) && (!params.iss || params.iss.replace(/\/+$/, '') === issuer)
    if (req.method !== 'GET' || url.pathname !== '/callback' || !ours) {
      res.writeHead(404).end()
      return
    }
    const text = params.code ? 'Signed in. You can close this tab.' : `Not signed in: ${describe(params)}`
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' })
    res.end(`<!doctype html><title>grafana-oidc-mcp</title><p>${escapeHtml(text)}</p>`, () => finish(params))
  })
  await new Promise((resolve, reject) => {
    server.once('error', (e) => reject(new Failure(`cannot listen on 127.0.0.1:${redirectPort}: ${e.code}`)))
    server.listen(redirectPort, '127.0.0.1', resolve)
  })
  const timer = setTimeout(finish, LOGIN_TIMEOUT)
  return {
    uri: `http://127.0.0.1:${server.address().port}/callback`,
    answer,
    close() {
      clearTimeout(timer)
      server.close()
      server.closeAllConnections()
    },
  }
}
