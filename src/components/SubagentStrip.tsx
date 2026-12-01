import { useState } from 'react'

import { subagentSummary, type Subagent } from '../lib/subagents'

const STATUS: Record<Subagent['status'], string> = {
  running: 'Running', finished: 'Finished', failed: 'Failed', stopped: 'Stopped',
}

/// The subagents the harness spawned in this task's latest turn, above the
/// composer: what each is doing now, and its full output on demand. Collapsed
/// to one line so a long fan-out never pushes the composer off screen.
export function SubagentStrip({ rows }: { rows: Subagent[] }) {
  const [open, setOpen] = useState(true)
  const [expanded, setExpanded] = useState<string | null>(null)
  if (!rows.length) return null
  const running = rows.some((row) => row.status === 'running')
  return (
    <section className="subagent-strip" aria-label="Subagents" data-running={running}>
      <button type="button" className="ghost subagent-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={running ? 'agent-live' : 'agent-done'} data-status="completed" aria-hidden="true" />
        <strong>Subagents</strong>
        <span>{subagentSummary(rows)}</span>
        <span className="subagent-chevron" aria-hidden="true">{open ? '▾' : '▸'}</span>
      </button>
      {open && <ul>
        {rows.map((row) => (
          <li key={row.id} data-status={row.status}>
            <button type="button" className="ghost subagent-row" aria-expanded={expanded === row.id}
              onClick={() => setExpanded(expanded === row.id ? null : row.id)}>
              <span className="subagent-status">{STATUS[row.status]}</span>
              <strong title={row.label}>{row.label}</strong>
            </button>
            {expanded === row.id
              ? <pre className="subagent-detail">{row.detail || 'No output yet.'}</pre>
              : row.preview && <pre className="subagent-preview">{row.preview}</pre>}
          </li>
        ))}
      </ul>}
    </section>
  )
}
