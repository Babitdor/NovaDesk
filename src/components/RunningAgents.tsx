import { useId, useState, type MouseEvent } from 'react'

import { AGENTS, type AgentId } from '../lib/settings'

type Run = { chatId: string; title: string; work: string }

/// A task started with "Run in background". It keeps its row after it ends so
/// the outcome is still there when the user comes back.
export type BackgroundRun = {
  turnId: string
  chatId: string
  agent: AgentId
  startedAt: number
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  finishedAt?: number
}

type BackgroundRow = BackgroundRun & { title: string; waiting: boolean }

const STATUS: Record<BackgroundRun['status'], string> = {
  running: 'Running', completed: 'Finished', failed: 'Failed', cancelled: 'Stopped',
}

function elapsed(from: number, to?: number) {
  if (!to) return ''
  const seconds = Math.max(0, Math.round((to - from) / 1000))
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

export function RunningAgents({ runs, background = [], onSelect, onStop, onClear }: {
  runs: Run[]
  background?: BackgroundRow[]
  onSelect: (chatId: string) => void
  onStop?: (turnId: string) => void
  onClear?: () => void
}) {
  const [open, setOpen] = useState(false)
  const cardId = useId()
  const titleId = useId()
  const label = runs.length ? `Running agents (${runs.length})` : 'Running agents'
  const foreground = runs.filter((run) => !background.some((row) => row.chatId === run.chatId && row.status === 'running'))
  const finished = background.filter((run) => run.status !== 'running')
  const select = (event: MouseEvent<HTMLElement>, chatId: string) => {
    event.currentTarget.closest<HTMLElement>('[popover]')?.hidePopover()
    onSelect(chatId)
  }

  return (
    <>
      <button type="button" className={open ? 'view-tab agents-trigger is-on' : 'view-tab agents-trigger'}
        aria-label={label} aria-haspopup="dialog" aria-expanded={open} aria-controls={cardId}
        popoverTarget={cardId} title={label}>
        <Glyph />
        <span className="view-label">Agents</span>
        {runs.length > 0 && <span className="agent-count" aria-hidden="true">{runs.length}</span>}
      </button>
      <div className="agents-card" id={cardId} popover="auto" role="dialog" aria-labelledby={titleId}
        onToggle={(event) => setOpen(event.newState === 'open')}>
        <header>
          <h2 id={titleId}>Running agents <span>{runs.length}</span></h2>
          <button type="button" className="ghost agents-close" aria-label="Close running agents"
            ref={(button) => { button?.setAttribute('autofocus', '') }} popoverTarget={cardId} popoverTargetAction="hide">
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
              <path d="m4 4 8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.4" />
            </svg>
          </button>
        </header>
        {runs.length === 0 && finished.length === 0 ? (
          <p className="agents-empty">No agents running.<span>Start a task, or use Run in background, to see its progress here.</span></p>
        ) : <>
          {foreground.length > 0 && <ul>
            {foreground.map((run) => (
              <li key={run.chatId}>
                <button type="button" title={`${run.title} · ${run.work}`} onClick={(event) => select(event, run.chatId)}>
                  <span className="agent-live" aria-hidden="true" />
                  <strong>{run.title}</strong>
                  <small>{run.work}</small>
                </button>
              </li>
            ))}
          </ul>}
          {background.length > 0 && <>
            <h3 className="agents-section">Background tasks
              {finished.length > 0 && onClear && <button type="button" className="ghost" onClick={onClear}>Clear finished</button>}
            </h3>
            <ul>
              {background.map((run) => (
                <li key={run.turnId} className="agents-background" data-status={run.status}>
                  <button type="button" title={`Open ${run.title}`} onClick={(event) => select(event, run.chatId)}>
                    <span className={run.status === 'running' ? 'agent-live' : 'agent-done'} data-status={run.status} aria-hidden="true" />
                    <strong>{run.title}</strong>
                    <small>
                      {run.waiting ? 'Waiting for approval' : STATUS[run.status]}
                      {' · '}{AGENTS[run.agent]?.name ?? run.agent}
                      {run.finishedAt ? ' · ' + elapsed(run.startedAt, run.finishedAt) : ''}
                    </small>
                  </button>
                  {run.status === 'running' && onStop && <button type="button" className="ghost agents-stop"
                    aria-label={`Stop ${run.title}`} onClick={() => onStop(run.turnId)}>Stop</button>}
                </li>
              ))}
            </ul>
          </>}
        </>}
      </div>
    </>
  )
}

function Glyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="5.5" cy="6" r="2.1" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="11" cy="7.5" r="1.7" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M1.8 13c0-2 1.7-3.3 3.7-3.3S9.2 11 9.2 13M9.8 11.4c1.9-.4 4 .5 4 1.6"
        fill="none" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  )
}
