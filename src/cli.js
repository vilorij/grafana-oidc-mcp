#!/usr/bin/env node
import { Auth } from './auth.js'
import { Failure, loadConfig } from './config.js'
import { Grafana } from './grafana.js'
import { serve } from './mcp.js'

const USAGE = `usage: grafana-oidc-mcp [command]

  (none)       run the MCP server on stdin/stdout
  login        sign in now and show who you are
  whoami       the same
  get <path>   GET a Grafana API path and print the JSON, e.g. /api/search?query=api
  token        print a fresh token, for curl:
               curl -H "X-JWT-Assertion: $(grafana-oidc-mcp token)" "$GRAFANA_URL/api/user"
  logout       forget the saved tokens

Settings (environment): GRAFANA_URL, OIDC_ISSUER, OIDC_CLIENT_ID. See the README for the rest.
`

async function main([command, ...args]) {
  if (['help', '-h', '--help'].includes(command)) return void process.stdout.write(USAGE)
  const known = { login: 0, whoami: 0, token: 0, logout: 0, get: 1 }
  const wrong = command === undefined ? process.stdin.isTTY : known[command] !== args.length
  if (wrong) {
    process.stderr.write(USAGE)
    process.exitCode = 2
    return
  }
  const config = loadConfig()
  const auth = new Auth(config)
  const grafana = new Grafana(config, auth)
  switch (command) {
    case undefined:
      await serve(grafana)
      process.exit() // the client is gone
    case 'login':
    case 'whoami': {
      const [user, orgs] = [await grafana.api('/api/user'), await grafana.api('/api/user/orgs')]
      console.log(`${user.login}: ${orgs.map((o) => o.role).join(', ')}`)
      break
    }
    case 'token':
      console.log(await auth.token())
      break
    case 'get':
      console.log(JSON.stringify(await grafana.api(args[0]), null, 2))
      break
    case 'logout':
      await auth.logout()
      console.log('logged out')
  }
}

main(process.argv.slice(2)).catch((e) => {
  console.error(`grafana-oidc-mcp: ${e instanceof Failure ? e.message : e.stack}`)
  process.exitCode = 1
})
