import { useEffect, useRef, useState } from 'react'

import { errorText, harnessUsage, type HarnessUsage, type UsageReport } from '../lib/ipc'
import { AGENTS, type AgentId } from '../lib/settings'
import { formatCost, formatCount, resetsIn, type AppTally } from '../lib/usage'
import { AgentMark } from './AgentMark'
import { ActionButton, Group } from './SettingsRows'

const RANGES = [1, 7, 30] as const

/// Usage per harness. The numbers are read from each CLI's own session logs on
/// this machine (see src-tauri/src/commands/usage.rs); a harness that keeps no
/// readable log says so and falls back to what this app's tasks recorded.
export function UsageSettings({ tally }: { tally: Partial<Record<AgentId, AppTally>> }) {
  const [days, setDays] = useState<number>(7)
  const [report, setReport] = useState<UsageReport | null>(null)
  const [loading, setLoading] = useState(true)
  const [status, setStatus] = useState('')
  const request = useRef(0)

  const refresh = (range: number) => {
    const current = ++request.current
    setLoading(true)
    setStatus('')
    harnessUsage(range)
      .then((value) => { if (request.current === current) setReport(value) })
      .catch((error) => { if (request.current === current) setStatus(errorText(error)) })
      .finally(() => { if (request.current === current) setLoading(false) })
  }

  useEffect(() => {
    const pending = setTimeout(() => refresh(days), 0)
    return () => { clearTimeout(pending); request.current += 1 }
  }, [days])

  const rows = report?.harnesses ?? []
  return <>
    <Group title="Range">
      <div className="settings-row">
        <span><strong>Usage window</strong><small>Read from each harness's local session logs. Nothing is sent anywhere.</small></span>
        <div className="usage-range" role="group" aria-label="Usage window">
          {RANGES.map((range) => <button key={range} type="button" aria-pressed={days === range}
            onClick={() => setDays(range)}>{range === 1 ? '24 hours' : `${range} days`}</button>)}
        </div>
        <ActionButton icon="refresh" type="button" disabled={loading} onClick={() => refresh(days)}>
          {loading ? 'Reading…' : 'Refresh'}
        </ActionButton>
      </div>
      {status && <p className="settings-help" role="alert">{status}</p>}
    </Group>
    <Group title="Harnesses">
      {!report && loading && <p className="settings-help">Reading session logs…</p>}
      {rows.map((usage) => <UsageRow key={usage.id} usage={usage} days={report?.days ?? days}
        tally={tally[usage.id]} now={(report?.generatedAt ?? 0) * 1000} />)}
    </Group>
  </>
}

function UsageRow({ usage, days, tally, now }: { usage: HarnessUsage; days: number; tally?: AppTally; now: number }) {
  const name = AGENTS[usage.id]?.name ?? usage.name
  const cost = formatCost(usage.cost)
  const total = usage.total
  const period = days === 1 ? 'last 24 hours' : `last ${days} days`
  return (
    <div className="usage-row">
      <header>
        <AgentMark id={usage.id} />
        <strong>{name}</strong>
        <span className={usage.available ? 'usage-source' : 'usage-source is-missing'}>
          {usage.available ? 'Local logs' : 'No usage data exposed'}
        </span>
      </header>
      {usage.available ? <>
        <dl className="usage-stats">
          <div><dt>Sessions</dt><dd>{usage.sessions.toLocaleString()}</dd></div>
          <div><dt>Input</dt><dd title={total.input.toLocaleString()}>{formatCount(total.input)}</dd></div>
          <div><dt>Output</dt><dd title={total.output.toLocaleString()}>{formatCount(total.output)}</dd></div>
          {(total.cacheRead > 0 || total.cacheWrite > 0) &&
            <div><dt>Cache read / write</dt><dd>{formatCount(total.cacheRead)} / {formatCount(total.cacheWrite)}</dd></div>}
          {total.reasoning > 0 && <div><dt>Reasoning</dt><dd>{formatCount(total.reasoning)}</dd></div>}
          <div><dt>Cost</dt><dd>{cost ?? <span title="This harness does not record cost">n/a</span>}</dd></div>
        </dl>
        <small>
          {period}{days > 1 && ` · last 24h ${formatCount(usage.lastDay.input)} in / ${formatCount(usage.lastDay.output)} out`}
          {days > 1 && usage.lastDayCost !== null && ` (${formatCost(usage.lastDayCost)})`}
          {usage.lastActivity && ` · last active ${new Date(usage.lastActivity * 1000).toLocaleString()}`}
          {usage.truncated && ' · partial: the read budget was reached'}
        </small>
        {usage.rateLimits.map((limit) => {
          const reset = resetsIn(limit.resetsAt, now)
          const used = Math.max(0, Math.min(100, limit.usedPercent))
          return <div className="usage-limit" key={limit.label}>
            <span>{limit.label}{limit.windowMinutes ? ` (${Math.round(limit.windowMinutes / 60)}h)` : ''}</span>
            <meter min={0} max={100} low={70} high={90} optimum={0} value={used} aria-label={`${limit.label} used`} />
            <span>{used.toFixed(0)}%{reset && ` · resets ${reset}`}</span>
          </div>
        })}
      </> : <small>{usage.source}</small>}
      {usage.available && <small className="usage-path">{usage.source}</small>}
      {tally && <small>In this app: {tally.tasks} task{tally.tasks === 1 ? '' : 's'} last reported {formatCount(tally.input)} in / {formatCount(tally.output)} out</small>}
    </div>
  )
}
