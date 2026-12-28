import { homedir } from 'node:os'
import { join } from 'node:path'

/** An error whose text is meant for the person or the model. */
export class Failure extends Error {}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

function siteUrl(env, name) {
  const value = env[name]
  if (!value) throw new Failure(`${name} is not set`)
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Failure(`${name} is not a URL: ${value}`)
  }
  // Tokens travel to these addresses.
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
    throw new Failure(`${name} must be https:// (http:// only for localhost)`)
  }
  return value.replace(/\/+$/, '')
}

function choice(env, name, allowed) {
  const value = env[name] || allowed[0]
  if (!allowed.includes(value)) throw new Failure(`${name} must be one of: ${allowed.join(', ')}`)
  return value
}

export function loadConfig(env = process.env) {
  const port = Number(env.OIDC_REDIRECT_PORT || 0)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Failure('OIDC_REDIRECT_PORT must be 0-65535')
  if (!env.OIDC_CLIENT_ID) throw new Failure('OIDC_CLIENT_ID is not set')
  return {
    grafanaUrl: siteUrl(env, 'GRAFANA_URL'),
    issuer: siteUrl(env, 'OIDC_ISSUER'),
    clientId: env.OIDC_CLIENT_ID,
    scope: env.OIDC_SCOPE || 'openid',
    tokenKind: choice(env, 'OIDC_TOKEN', ['access_token', 'id_token']),
    redirectPort: port,
    header: env.GRAFANA_JWT_HEADER || 'X-JWT-Assertion',
    stateDir: join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'grafana-oidc-mcp'),
  }
}
