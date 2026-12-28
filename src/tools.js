import { Failure } from './config.js'
import { duration, period } from './time.js'

const METRICS = ['prometheus', 'victoriametrics-metrics-datasource']

/** The plugin takes these parameters only as a JSON body. */
async function victoriaFields(grafana, ds, what, { start, end }, { query, ...rest }) {
  const body = { query: query || '*', start: String(Math.floor(start)), end: String(Math.ceil(end)), ...rest }
  return (await grafana.resource(ds, `select/logsql/${what}`, {}, body)).values
}

/**
 * Log backends by data source type. To add one (Loki, Elasticsearch, ...), give it the same three functions and its
 * query language; the tools need no change.
 */
const LOGS = {
  'victoriametrics-logs-datasource': {
    search: (grafana, ds, range, query, limit) =>
      grafana.query(ds, range, { expr: query, queryType: 'instant', maxLines: limit, direction: 'desc' }),
    fields: (grafana, ds, range, query) => victoriaFields(grafana, ds, 'field_names', range, { query }),
    values: (grafana, ds, range, query, field) =>
      victoriaFields(grafana, ds, 'field_values', range, { query, field, limit: '100' }),
  },
}

const string = (description, fallback) => ({ type: 'string', description, default: fallback })
const RANGE = {
  start: string('Start: now-1h, now-2d or an ISO time', 'now-1h'),
  end: string('End: now or an ISO time', 'now'),
}
const DATASOURCE = {
  datasource: string('Data source uid or name from list_datasources. Empty: the default one', ''),
}

const iso = (ms) => new Date(ms).toISOString()
const rows = (frame) => (frame.data.values[0] ?? []).map((_, i) => frame.data.values.map((column) => column[i]))

/** A property without `default` is required. */
export const TOOLS = {
  list_datasources: {
    description: 'List the data sources you may query, with their types.',
    properties: {},
    run: (grafana) => grafana.datasources(),
  },

  query_metrics: {
    description:
      'Run a PromQL/MetricsQL query. Returns [time, value] points per series; with instant=true only the value at `end`.',
    properties: {
      expr: string('PromQL or MetricsQL expression'),
      ...RANGE,
      step: string('Distance between points, e.g. 30s or 5m. Empty: about 60 points per series', ''),
      instant: { type: 'boolean', description: 'One value per series, at `end`', default: false },
      ...DATASOURCE,
    },
    async run(grafana, { expr, start, end, step, instant, datasource }) {
      const range = period(start, end)
      const length = range.end - range.start
      const interval = step ? duration(step) : Math.max(15, Math.floor(length / 60))
      if (length / interval > 1000) {
        throw new Failure('more than 1000 points per series: use a larger step or a shorter period')
      }
      const ds = await grafana.datasource(datasource, METRICS)
      const frames = await grafana.query(ds, range, {
        expr,
        instant,
        range: !instant,
        interval: `${interval}s`,
        intervalMs: interval * 1000,
        maxDataPoints: 1100,
      })
      const series = frames.flatMap((frame) =>
        frame.schema.fields.slice(1).map((field, i) => ({
          labels: field.labels ?? {},
          points: rows(frame).map((row) => [iso(row[0]), row[i + 1]]),
        })),
      )
      return { series_count: series.length, series }
    },
  },

  list_metrics: {
    description: 'List metric names, optionally only those matching a regular expression.',
    properties: { match: string('Regular expression for the name, e.g. ^http_', ''), ...DATASOURCE },
    async run(grafana, { match, datasource }) {
      let wanted
      try {
        wanted = new RegExp(match)
      } catch (e) {
        throw new Failure(e.message)
      }
      const ds = await grafana.datasource(datasource, METRICS)
      return (await grafana.resource(ds, 'api/v1/label/__name__/values')).data.filter((name) => wanted.test(name))
    },
  },

  list_metric_labels: {
    description: 'List the labels a metric had in the last hour, or the values of one label.',
    properties: {
      metric: string('Metric name or selector, e.g. up or up{job="api"}'),
      label: string('Label whose values to list. Empty: list label names', ''),
      ...DATASOURCE,
    },
    async run(grafana, { metric, label, datasource }) {
      if (label && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(label)) throw new Failure(`not a label name: ${label}`)
      const ds = await grafana.datasource(datasource, METRICS)
      const end = Math.floor(Date.now() / 1000)
      const path = label ? `api/v1/label/${label}/values` : 'api/v1/labels'
      return (await grafana.resource(ds, path, { 'match[]': metric, start: end - 3600, end })).data
    },
  },

  query_logs: {
    description:
      'Search logs, newest first, in the query language of the data source. VictoriaLogs (LogsQL): `error`, ' +
      '`{app="api"} error`, `level:error`, `_msg:~"time.?out"`; a bare word searches only the message.',
    properties: {
      query: string('Query, e.g. LogsQL'),
      ...RANGE,
      limit: { type: 'integer', description: 'Most lines to return, 1-500', default: 50 },
      ...DATASOURCE,
    },
    async run(grafana, { query, start, end, limit, datasource }) {
      if (limit < 1 || limit > 500) throw new Failure('limit must be 1-500')
      const range = period(start, end)
      const ds = await grafana.datasource(datasource, Object.keys(LOGS))
      const frames = await LOGS[ds.type].search(grafana, ds, range, query, limit)
      const lines = frames.flatMap((frame) => {
        const names = frame.schema.fields.map((f) => f.name)
        return rows(frame).map((row) => {
          const line = Object.fromEntries(names.map((name, i) => [name, row[i]]))
          return { time: iso(line.Time), message: line.Line, fields: line.labels }
        })
      })
      lines.sort((a, b) => b.time.localeCompare(a.time))
      return { count: lines.length, limit_reached: lines.length >= limit, lines }
    },
  },

  list_log_fields: {
    description: 'List log fields with how many lines have them, or the most frequent values of one field.',
    properties: {
      query: string('Which lines to look at. Empty: all', ''),
      field: string('Field whose values to list. Empty: list field names', ''),
      ...RANGE,
      ...DATASOURCE,
    },
    async run(grafana, { query, field, start, end, datasource }) {
      const range = period(start, end)
      const ds = await grafana.datasource(datasource, Object.keys(LOGS))
      const backend = LOGS[ds.type]
      return field ? backend.values(grafana, ds, range, query, field) : backend.fields(grafana, ds, range, query)
    },
  },

  list_dashboards: {
    description: 'Find dashboards by title.',
    properties: { query: string('Part of the title. Empty: all', '') },
    async run(grafana, { query }) {
      const found = await grafana.api('/api/search', { type: 'dash-db', query, limit: 500 })
      return found.map((d) => ({ uid: d.uid, title: d.title, folder: d.folderTitle, url: grafana.link(d.url) }))
    },
  },

  get_dashboard: {
    description: "Show a dashboard's variables and panels with their queries, to run them with the query tools.",
    properties: { uid: string('Dashboard uid from list_dashboards') },
    async run(grafana, { uid }) {
      const { dashboard } = await grafana.api(`/api/dashboards/uid/${encodeURIComponent(uid)}`)
      // Collapsed rows hold their panels inside.
      const panels = (dashboard.panels ?? []).flatMap((p) => (p.type === 'row' ? (p.panels ?? []) : [p]))
      return {
        title: dashboard.title,
        variables: (dashboard.templating?.list ?? []).map((v) => ({
          name: v.name,
          current: v.current?.value,
          query: v.query,
        })),
        panels: panels.map((p) => ({
          title: p.title,
          type: p.type,
          datasource: p.datasource?.uid,
          queries: (p.targets ?? []).map((t) => t.expr ?? t.query).filter(Boolean),
        })),
      }
    },
  },

  list_alerts: {
    description: 'List active alerts: from Grafana itself and from every Alertmanager data source.',
    properties: {},
    async run(grafana) {
      const external = (await grafana.datasources()).filter((d) => d.type === 'alertmanager')
      const sources = [{ uid: 'grafana', name: 'Grafana' }, ...external]
      const lists = await Promise.all(
        sources.map(async ({ uid, name }) => {
          try {
            const alerts = await grafana.api(`/api/alertmanager/${encodeURIComponent(uid)}/api/v2/alerts`)
            return alerts.map((a) => ({
              source: name,
              state: a.status.state,
              since: a.startsAt,
              labels: a.labels,
              annotations: a.annotations,
            }))
          } catch (e) {
            // One broken source must not hide the alerts of the others.
            if (e instanceof Failure) return [{ source: name, error: e.message }]
            throw e
          }
        }),
      )
      return lists.flat()
    },
  },
}
