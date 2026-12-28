# grafana-oidc-mcp

**Grafana MCP server with SSO login for self-hosted Grafana.** Your coding agent (Claude Code, Codex, Cursor, VS Code,
Gemini CLI) reads metrics, logs, dashboards and alerts **as you**: you sign in once in the browser through your OIDC
provider, such as Keycloak, and Grafana applies your own role. No service account tokens to create, share or rotate.

## The problem it solves

Connecting an agent to a Grafana you host yourself usually needs a service account token. That is awkward when:

- **Only admins can create one.** Editors and Viewers cannot, and Grafana has no personal access tokens.
- **The token is not the person.** It has its own role, often shared by a team, and lives until someone remembers to
  revoke it.
- **Your Grafana is stateless.** Without a persistent database (`emptyDir` in Kubernetes, everything provisioned from
  git), service accounts and their tokens disappear at every restart.
- **You already have SSO.** People log in to Grafana through Keycloak or another provider, but their agent cannot.

Here the agent logs in the way people do:

```
agent ── stdio ── grafana-oidc-mcp ── your token (JWT) ──> Grafana checks it with the provider's public keys
                        │
                        └── browser login (OAuth 2.0 code + PKCE) ──> Keycloak or another OIDC provider
```

- **Your normal browser**, so passkeys and password managers work.
- **Short-lived tokens**, renewed while the provider's session lives. Remove someone's role there and access ends.
- **Nothing to run on a server.** It is a local process, started by the agent. Grafana needs a few lines of settings.
- **Read-only tools** and **no dependencies**: about 800 lines of plain JavaScript on Node.js 22 or newer.
- **Also for curl and scripts**: `grafana-oidc-mcp token` prints a fresh token.

### Is it for you?

| You have | Use |
|---|---|
| Self-hosted Grafana and an OIDC provider that issues JWTs | **this project** |
| Grafana Cloud | [Grafana's hosted MCP server](https://grafana.com/docs/grafana-cloud/ai-tools/mcp-servers/cloud-mcp/), it has a browser login |
| No OIDC provider, or a service account token is fine | the official [mcp-grafana](https://github.com/grafana/mcp-grafana), with many more tools |
| One shared MCP server for a whole team | the official mcp-grafana [behind an OAuth proxy](https://github.com/grafana/mcp-grafana/blob/main/docs/sources/configure/command-line-flags.md) |

## Connect your agent

An administrator [prepares Grafana and the provider](#set-up-grafana-and-the-provider) once. Then everyone needs three
settings:

| Variable | Example |
|---|---|
| `GRAFANA_URL` | `https://grafana.example.com` |
| `OIDC_ISSUER` | `https://sso.example.com/realms/main` |
| `OIDC_CLIENT_ID` | `grafana-cli` |

The first request opens the browser for the login and waits for up to 3 minutes. After that the token renews itself
until your provider ends the session.

### Claude Code

```sh
claude mcp add grafana --scope user \
  --env GRAFANA_URL=https://grafana.example.com \
  --env OIDC_ISSUER=https://sso.example.com/realms/main \
  --env OIDC_CLIENT_ID=grafana-cli \
  -- npx -y github:vilorij/grafana-oidc-mcp
```

To share it with a team, commit the [JSON below](#claude-desktop-cursor-vs-code-gemini-cli-and-others) as `.mcp.json`
in the repository. It holds no secrets.

### Codex

In `~/.codex/config.toml`:

```toml
[mcp_servers.grafana]
command = "npx"
args = ["-y", "github:vilorij/grafana-oidc-mcp"]
startup_timeout_sec = 30
tool_timeout_sec = 200 # the default of 60 is short for the first login

[mcp_servers.grafana.env]
GRAFANA_URL = "https://grafana.example.com"
OIDC_ISSUER = "https://sso.example.com/realms/main"
OIDC_CLIENT_ID = "grafana-cli"
```

### Claude Desktop, Cursor, VS Code, Gemini CLI and others

Most clients take the same JSON:

```json
{
  "mcpServers": {
    "grafana": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "github:vilorij/grafana-oidc-mcp"],
      "env": {
        "GRAFANA_URL": "https://grafana.example.com",
        "OIDC_ISSUER": "https://sso.example.com/realms/main",
        "OIDC_CLIENT_ID": "grafana-cli"
      }
    }
  }
}
```

| Client | File |
|---|---|
| Claude Code, one project | `.mcp.json` in the project |
| Claude Desktop, macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Claude Desktop, Windows | `%APPDATA%\Claude\claude_desktop_config.json` |
| Cursor | `~/.cursor/mcp.json`, or `.cursor/mcp.json` in the project |
| VS Code (Copilot) | `.mcp.json` in the workspace, or the command **MCP: Add Server** |
| Gemini CLI | `~/.gemini/settings.json` |

If a desktop app does not find `npx` (common with nvm), put its full path (`which npx`) in `command`.

### opencode

In `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "grafana": {
        "type": "local",
        "command": ["npx", "-y", "github:vilorij/grafana-oidc-mcp"],
        "environment": {
          "GRAFANA_URL": "https://grafana.example.com",
          "OIDC_ISSUER": "https://sso.example.com/realms/main",
          "OIDC_CLIENT_ID": "grafana-cli"
        }
      }
    }
  }
}
```

### Zed

In `settings.json`:

```json
{
  "context_servers": {
    "grafana": {
      "command": "npx",
      "args": ["-y", "github:vilorij/grafana-oidc-mcp"],
      "env": {
        "GRAFANA_URL": "https://grafana.example.com",
        "OIDC_ISSUER": "https://sso.example.com/realms/main",
        "OIDC_CLIENT_ID": "grafana-cli"
      }
    }
  }
}
```

### What to ask

- "Which alerts are firing in Grafana, and since when?"
- "Find errors in the logs of the `api` app for the last 2 hours and group them by cause."
- "Take the queries of the API dashboard and check whether latency grew after 14:00."

## Tools

| Tool | What it does |
|---|---|
| `list_datasources` | Data sources you may query |
| `query_metrics` | PromQL/MetricsQL, over a period or at one moment |
| `list_metrics`, `list_metric_labels` | Find metric names, labels and their values |
| `query_logs` | Search logs, newest first |
| `list_log_fields` | Log fields and their most frequent values |
| `list_dashboards`, `get_dashboard` | Find a dashboard and read the queries of its panels |
| `list_alerts` | Active alerts from Grafana and from Alertmanager data sources |

Supported data sources: Prometheus (and anything Grafana reaches through that type), VictoriaMetrics, VictoriaLogs and
Alertmanager. Loki is not supported yet; log backends are one small object each in
[`src/tools.js`](src/tools.js), so adding one is a good first contribution.

## Command line

Set the same three variables in your shell, then:

```sh
npm install -g github:vilorij/grafana-oidc-mcp

grafana-oidc-mcp login                           # sign in and show who you are
grafana-oidc-mcp get '/api/search?query=api'     # GET any Grafana API path
curl -H "X-JWT-Assertion: $(grafana-oidc-mcp token)" "$GRAFANA_URL/api/user"
grafana-oidc-mcp logout                          # forget the tokens
```

`token` prints your token with your full Grafana role, so it can also write whatever your role allows.

## Set up Grafana and the provider

### 1. A public client in the provider

It needs the authorization code flow with PKCE (S256), no secret, and the redirect URI `http://127.0.0.1/callback` on
any port. If your provider wants a fixed port, set `OIDC_REDIRECT_PORT`.

In Keycloak:

1. Create an OpenID Connect client `grafana-cli`: **Client authentication** off, only **Standard flow** on.
2. Valid redirect URIs: `http://127.0.0.1/callback`. Keycloak accepts any port for it.
3. Advanced → **Proof Key for Code Exchange Code Challenge Method**: `S256`.
4. In the client's dedicated scope, add a mapper of type **Audience** with the included custom audience `grafana-api`,
   added to the access token.
5. Make sure the access token has the claim your Grafana roles come from (`groups` below).

### 2. JWT login in Grafana

```ini
[auth]
# Only if people also log in to Grafana in the browser through OAuth. See the warning below.
oauth_allow_insecure_email_lookup = true

[auth.jwt]
enabled = true
header_name = X-JWT-Assertion
jwk_set_url = https://sso.example.com/realms/main/protocol/openid-connect/certs
expect_claims = {"iss": "https://sso.example.com/realms/main", "aud": "grafana-api"}
username_claim = preferred_username
email_claim = email
role_attribute_path = contains(groups[*], 'grafana-admin') && 'Admin' || contains(groups[*], 'grafana') && 'Editor'
role_attribute_strict = true
auto_sign_up = true
```

Three things matter here:

- **Always check `aud`.** Without it Grafana accepts a token issued to any client of your provider.
- **Browser login next to tokens.** If someone's first contact with Grafana is a token, their later OAuth login in the
  browser fails with "unable to create user" (seen on Grafana 13.3.4). `oauth_allow_insecure_email_lookup` fixes that
  by matching people by email. Turn it on only if people **cannot change their own email** in the provider.
- **Names are trusted.** Grafana matches a token to an existing user by login or email, including the built-in `admin`.
  People must not be able to choose these claims themselves.

## Other settings

| Variable | Default | Meaning |
|---|---|---|
| `OIDC_SCOPE` | `openid` | Scopes to ask for, e.g. `openid email offline_access` |
| `OIDC_TOKEN` | `access_token` | `id_token` for providers whose access tokens are not JWTs |
| `OIDC_REDIRECT_PORT` | any free port | Fixed port for the login redirect |
| `GRAFANA_JWT_HEADER` | `X-JWT-Assertion` | The `header_name` of `[auth.jwt]` |

A private certificate authority: set Node's own `NODE_EXTRA_CA_CERTS`.

## Troubleshooting

| What you see | Likely cause |
|---|---|
| The browser says you have no access, then "nobody signed in within 3 minutes" | Your provider refused you: check your role |
| `invalid redirect_uri` in the browser | The client lacks `http://127.0.0.1/callback` |
| `HTTP 401: Failed to verify JWT` | `iss` or `aud` in the token differs from `expect_claims`, or `[auth.jwt]` is off |
| `HTTP 403` right after the login | `role_attribute_path` found no role in the token |
| "unable to create user" when logging in to Grafana in the browser | See `oauth_allow_insecure_email_lookup` above |
| `no connection to ...` | VPN, or a private certificate authority (`NODE_EXTRA_CA_CERTS`) |

## Security

- Tokens are kept in `~/.local/state/grafana-oidc-mcp`, in files only you can read (mode 0600). On Windows the
  permissions of your user folder apply. They are sent only to your provider and your Grafana, never across a redirect.
- Any program running as you can read these files, as with `gh` or `gcloud`.
- Log lines and dashboard texts reach the agent, and someone else may have written them to steer it. The agent is told
  to treat them as data, but that is not a guarantee.
- What the agent reads goes to your model provider. Mind personal data in logs.

## Status

Tested against Keycloak 26.8 and Grafana 13.3 on macOS. Other OIDC providers should work but have not been tried:
[reports are welcome](https://github.com/vilorij/grafana-oidc-mcp/issues). Providers that demand a client secret from desktop
apps, such as Google, are not supported.

```sh
npm test
```

## License

[Apache 2.0](LICENSE). Not affiliated with Grafana Labs.
