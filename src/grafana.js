import { Failure } from './config.js'
import { parseJson, request } from './http.js'

const errorText = (answer) =>
  Object.values(answer?.results ?? {}).find((r) => r.error)?.error || answer?.message || answer?.error || ''

export class Grafana {
  #config
  #auth
  #datasources

  constructor(config, auth) {
    this.#config = config
    this.#auth = auth
  }

  link(path) {
    return this.#config.grafanaUrl + path
  }

  /** GET, or POST when there is a body. The only POSTs in this program are queries to data sources. */
  async api(path, params = {}, body) {
    const url = new URL(this.#config.grafanaUrl + path)
    if (!path.startsWith('/api/') || !url.href.startsWith(`${this.#config.grafanaUrl}/api/`)) {
      throw new Failure('the path must start with /api/')
    }
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
    let token, answer
    for (let attempt = 0; attempt < 2; attempt++) {
      token = await this.#auth.token(token)
      answer = await request(url, {
        method: body ? 'POST' : 'GET',
        headers: {
          Accept: 'application/json',
          [this.#config.header]: token,
          ...(body && { 'Content-Type': 'application/json' }),
        },
        body: body && JSON.stringify(body),
      })
      if (answer.status !== 401) break
    }
    const json = parseJson(answer.text)
    if (answer.status >= 300 || json === undefined) {
      throw new Failure(`Grafana answered HTTP ${answer.status}: ${errorText(json) || answer.text.slice(0, 500)}`)
    }
    return json
  }

  /** The data sources this person may query: { uid, name, type, isDefault }. */
  async datasources() {
    // Unlike /api/datasources, the front-end settings are open to every role.
    this.#datasources ??= Object.values((await this.api('/api/frontend/settings')).datasources ?? {})
      .filter((d) => d.uid && !d.meta?.builtIn)
      .map(({ uid, name, type, isDefault = false }) => ({ uid, name, type, isDefault }))
    return this.#datasources
  }

  /** The data source with this uid or name; without one, the default or the first of the given types. */
  async datasource(wanted, types) {
    const suitable = (await this.datasources()).filter((d) => types.includes(d.type))
    const found = wanted
      ? suitable.find((d) => d.uid === wanted || d.name === wanted)
      : (suitable.find((d) => d.isDefault) ?? suitable[0])
    if (found) return found
    const known = suitable.map((d) => `${d.name} (${d.uid})`).join(', ') || 'none'
    throw new Failure(
      `${wanted ? `no suitable data source ${wanted}` : 'no suitable data source'}. Of type ${types.join(' or ')}: ${known}`,
    )
  }

  async query({ uid, type }, { start, end }, query) {
    const answer = await this.api('/api/ds/query', {}, {
      from: String(Math.round(start * 1000)),
      to: String(Math.round(end * 1000)),
      queries: [{ refId: 'A', datasource: { uid, type }, ...query }],
    })
    const error = errorText(answer)
    if (error) throw new Failure(`the query failed: ${error}`)
    return answer.results.A.frames ?? []
  }

  resource({ uid }, path, params, body) {
    return this.api(`/api/datasources/uid/${encodeURIComponent(uid)}/resources/${path}`, params, body)
  }
}
