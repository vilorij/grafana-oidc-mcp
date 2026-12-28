// A fake provider and Grafana on loopback ports; the "browser" is a function that follows the login URL.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'

import { Auth } from '../src/auth.js'
import { loadConfig } from '../src/config.js'
import { Grafana } from '../src/grafana.js'
import { handle } from '../src/mcp.js'
import { duration, moment, period } from '../src/time.js'

let server, base, dir, env, windows, provider, routes

const jwt = (n, ttl) =>
  ['{}', JSON.stringify({ n, exp: Math.floor(Date.now() / 1000) + ttl }), 'sig']
    .map((s) => Buffer.from(s).toString('base64url'))
    .join('.')

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'grafana-oidc-mcp-'))
  windows = 0
  provider = { ttl: 300, issued: 0, sessionAlive: true, grants: [] }
  routes = {}
  server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const { pathname } = new URL(req.url, base)
    const json = (status, value) => res.writeHead(status).end(JSON.stringify(value))
    if (pathname === '/idp/.well-known/openid-configuration') {
      return json(200, {
        issuer: `${base}/idp`,
        authorization_endpoint: `${base}/idp/auth`,
        token_endpoint: `${base}/idp/token`,
      })
    }
    if (pathname === '/idp/token') {
      const form = Object.fromEntries(new URLSearchParams(body))
      provider.grants.push(form.grant_type)
      const valid =
        form.grant_type === 'refresh_token'
          ? provider.sessionAlive && form.refresh_token === 'refresh-1'
          : form.code === 'code-1' &&
            createHash('sha256').update(form.code_verifier).digest('base64url') === provider.challenge
      if (!valid) return json(400, { error: 'invalid_grant' })
      provider.issued++
      return json(200, { access_token: jwt(provider.issued, provider.ttl), refresh_token: 'refresh-1' })
    }
    const route = routes[pathname]
    if (!route) return json(404, { message: 'Not found' })
    const { status = 200, headers = {}, value } = route({ req, body: body && JSON.parse(body) })
    res.writeHead(status, headers).end(JSON.stringify(value))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
  env = { GRAFANA_URL: base, OIDC_ISSUER: `${base}/idp`, OIDC_CLIENT_ID: 'cli', XDG_STATE_HOME: dir }
})

afterEach(async () => {
  server.closeAllConnections()
  server.close()
  await rm(dir, { recursive: true, force: true })
})

async function browser(href, change = {}) {
  windows++
  const url = new URL(href)
  provider.challenge = url.searchParams.get('code_challenge')
  const back = new URL(url.searchParams.get('redirect_uri'))
  const answer = { code: 'code-1', state: url.searchParams.get('state'), ...change }
  for (const [k, v] of Object.entries(answer)) back.searchParams.set(k, v)
  return (await fetch(back)).status
}

const make = (open = browser) => {
  const config = loadConfig(env)
  const auth = new Auth(config, { open })
  return { auth, grafana: new Grafana(config, auth) }
}

test('one login serves parallel calls, other processes and later runs', async () => {
  const [a, b] = [make(), make()]
  const tokens = await Promise.all([a.auth.token(), a.auth.token(), b.auth.token()])
  assert.equal(new Set(tokens).size, 1)
  assert.equal(await make().auth.token(), tokens[0])
  assert.equal(windows, 1)
})

test('tokens are readable only by their owner and no lock is left', { skip: process.platform === 'win32' }, async () => {
  const { auth } = make()
  await auth.token()
  assert.equal((await stat(auth.file)).mode & 0o777, 0o600)
  assert.equal((await stat(join(dir, 'grafana-oidc-mcp'))).mode & 0o777, 0o700)
  assert.equal((await readdir(join(dir, 'grafana-oidc-mcp'))).length, 1)
})

test('an expiring token is renewed without a window; a finished session opens one', async () => {
  provider.ttl = 10
  await make().auth.token()
  await make().auth.token()
  assert.equal(windows, 1)
  assert.deepEqual(provider.grants, ['authorization_code', 'refresh_token'])
  provider.sessionAlive = false
  await make().auth.token()
  assert.equal(windows, 2)
})

test('a lock left by a dead process is taken over', async () => {
  const { auth } = make()
  await auth.token()
  await writeFile(`${auth.file}.lock`, '999999999')
  await make().auth.token()
  assert.equal(windows, 1)
})

test('a redirect with a wrong state or issuer is ignored', async () => {
  const statuses = []
  await make(async (url) => {
    statuses.push(await browser(url, { state: 'forged' }))
    statuses.push(await browser(url, { iss: 'https://evil.example' }))
    statuses.push(await browser(url, { iss: `${base}/idp` }))
  }).auth.token()
  // The last answer may arrive after token() returns.
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.deepEqual(statuses, [404, 404, 200])
})

test('a refused login says why', async () => {
  const { auth } = make((url) => {
    const { searchParams } = new URL(url)
    return fetch(`${searchParams.get('redirect_uri')}?error=access_denied&state=${searchParams.get('state')}`)
  })
  await assert.rejects(auth.token(), /refused the login: access_denied/)
})

test('a 401 renews the token once', async () => {
  const seen = []
  routes['/api/user'] = ({ req }) => {
    seen.push(req.headers['x-jwt-assertion'])
    return seen.length === 1 ? { status: 401, value: {} } : { value: { login: 'ed' } }
  }
  assert.deepEqual(await make().grafana.api('/api/user'), { login: 'ed' })
  assert.notEqual(seen[0], seen[1])
  assert.equal(windows, 1)
})

test('the token is not carried over a redirect or outside /api/', async () => {
  let leaked = false
  routes['/api/user'] = () => ({ status: 302, headers: { Location: `${base}/elsewhere` }, value: {} })
  routes['/elsewhere'] = () => ((leaked = true), { value: {} })
  const { grafana } = make()
  await assert.rejects(grafana.api('/api/user'), /HTTP 302/)
  for (const path of ['/api/../elsewhere', '/api/%2e%2e/elsewhere', '/login', '@evil.example/api/']) {
    await assert.rejects(grafana.api(path))
  }
  assert.equal(leaked, false)
})

test('settings are checked', () => {
  assert.throws(() => loadConfig({}), /OIDC_CLIENT_ID is not set/)
  assert.throws(() => loadConfig({ ...env, GRAFANA_URL: 'http://grafana.example' }), /must be https/)
  assert.throws(() => loadConfig({ ...env, OIDC_TOKEN: 'x' }), /must be one of/)
})

test('times', () => {
  assert.equal(duration('2h'), 7200)
  assert.equal(moment('2026-01-31T10:00:00'), Date.UTC(2026, 0, 31, 10) / 1000)
  assert.equal(moment('2026-01-31T10:00:00+06:00'), Date.UTC(2026, 0, 31, 4) / 1000)
  assert.ok(Math.abs(moment('now-1h') - (Date.now() / 1000 - 3600)) < 2)
  for (const bad of ['yesterday', 'now-0m', '2026-99-99', '']) assert.throws(() => moment(bad))
  assert.throws(() => period('now', 'now-1h'), /before/)
})

const call = async (grafana, name, args) => {
  const { content, isError } = await handle(grafana, 'tools/call', { name, arguments: args })
  return isError ? { error: content[0].text } : JSON.parse(content[0].text)
}

test('query_metrics picks the default data source and shapes the series', async () => {
  let sent
  routes['/api/frontend/settings'] = () => ({
    value: {
      datasources: {
        Other: { uid: 'o', name: 'Other', type: 'prometheus' },
        Main: { uid: 'm', name: 'Main', type: 'prometheus', isDefault: true },
        '-- Mixed --': { uid: '-- Mixed --', type: 'mixed', meta: { builtIn: true } },
      },
    },
  })
  routes['/api/ds/query'] = ({ body }) => {
    sent = body
    const fields = [{ name: 'Time' }, { name: 'Value', labels: { job: 'api' } }]
    return { value: { results: { A: { frames: [{ schema: { fields }, data: { values: [[0, 1000], [1, 2]] } }] } } } }
  }
  const { grafana } = make()
  assert.deepEqual(await call(grafana, 'query_metrics', { expr: 'up' }), {
    series_count: 1,
    series: [
      {
        labels: { job: 'api' },
        points: [
          ['1970-01-01T00:00:00.000Z', 1],
          ['1970-01-01T00:00:01.000Z', 2],
        ],
      },
    ],
  })
  assert.equal(sent.queries[0].datasource.uid, 'm')
  assert.match((await call(grafana, 'query_metrics', { expr: 'up', datasource: 'x' })).error, /Main \(m\)/)
  assert.match((await call(grafana, 'query_logs', { query: 'x' })).error, /no suitable data source/)
  assert.match((await call(grafana, 'query_metrics', {})).error, /expr is required/)
  assert.match((await call(grafana, 'query_metrics', { expr: 1 })).error, /must be of type string/)
})

test('both protocol generations', async () => {
  const old = await handle(null, 'initialize', { protocolVersion: '2025-06-18' })
  assert.equal(old.protocolVersion, '2025-06-18')
  assert.equal((await handle(null, 'tools/list')).resultType, undefined)
  const _meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' }
  const list = await handle(null, 'tools/list', { _meta })
  assert.equal(list.resultType, 'complete')
  assert.ok(list.tools.every((t) => t.annotations.readOnlyHint))
  _meta['io.modelcontextprotocol/protocolVersion'] = '2099-01-01'
  await assert.rejects(handle(null, 'tools/list', { _meta }), (e) => e.error.code === -32022)
  await assert.rejects(handle(null, 'nope'), (e) => e.error.code === -32601)
})
