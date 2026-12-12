import { invoke } from '@tauri-apps/api/core'
import { useState } from 'react'

import { INBOX_SEEN, sendToBot, type Inbox, type Need } from '../lib/bots'
import { errorText } from '../lib/ipc'

const STATUS = { ok: 'Done', failed: 'Failed', missed: 'Missed', quiet: 'Nothing new', running: 'Running' } as const

/// Everything waiting on you across the team, then what routines last reported.
/// A thumb answers a question or approval the way tapping a reaction would.
export function BotsInbox({ inbox, onOpen, onChanged }: {
  inbox: Inbox | null; onOpen: (botId: string) => void; onChanged: () => void
}) {
  const [error, setError] = useState('')
  const [, redraw] = useState(0)
  const seen = Number(localStorage.getItem(INBOX_SEEN) ?? 0)
  const act = (work: Promise<unknown>) => work.then(onChanged, (e) => setError(errorText(e)))
  const answer = (need: Need, decision: string) => act(invoke('bot_card_answer', { cardId: need.cardId, decision }))
  const say = (need: Need, text: string) => act(sendToBot(need.botId, text))
  return (
    <div className="pane bots-pane">
      <header className="pane-head"><span>Inbox</span>
        <button type="button" className="ghost" onClick={() => { localStorage.setItem(INBOX_SEEN, String(Date.now())); redraw((n) => n + 1); onChanged() }}>
          Mark all read</button>
      </header>
      <div className="bots-scroll">
        {error && <div className="notice" role="status"><span>{error}</span></div>}
        <p className="bots-label">Needs you</p>
        {inbox?.needs.map((need) => (
          <article key={`${need.botId}-${need.cardId ?? 'interrupt'}`} className="bots-item">
            <strong>{need.botName}: {need.title}</strong>
            {need.detail && <p>{need.detail.length > 280 ? `${need.detail.slice(0, 280)}…` : need.detail}</p>}
            <span className="bots-actions">
              {need.kind === 'approval' && <>
                <button type="button" className="ghost" onClick={() => void answer(need, 'allow')}>👍 Allow</button>
                <button type="button" className="ghost" onClick={() => void answer(need, 'always')}>Always allow</button>
                <button type="button" className="ghost" onClick={() => void answer(need, 'deny')}>👎 Deny</button>
              </>}
              {need.kind === 'question' && (need.options?.length
                ? need.options.map((option) => <button key={option} type="button" className="ghost" onClick={() => void say(need, option)}>{option}</button>)
                : <>
                  <button type="button" className="ghost" onClick={() => void say(need, '👍 Yes, go ahead.')}>👍 Yes</button>
                  <button type="button" className="ghost" onClick={() => void say(need, '👎 No.')}>👎 No</button>
                </>)}
              <button type="button" className="ghost" onClick={() => onOpen(need.botId)}>Open chat</button>
            </span>
          </article>
        ))}
        {inbox && !inbox.needs.length && <p className="hint">Nothing is waiting on you.</p>}
        <p className="bots-label">Recent results</p>
        {inbox?.news.map((item) => (
          <article key={item.runId} className="bots-item" style={item.at > seen ? { borderColor: 'var(--accent, currentColor)' } : undefined}>
            <strong>{item.botName}: {item.name}</strong>
            <small>{STATUS[item.status]} · {new Date(item.at).toLocaleString()}</small>
            {item.summary && <p>{item.summary.length > 280 ? `${item.summary.slice(0, 280)}…` : item.summary}</p>}
            <span className="bots-actions"><button type="button" className="ghost" onClick={() => onOpen(item.botId)}>Open chat</button></span>
          </article>
        ))}
        {inbox && !inbox.news.length && <p className="hint">No routine or webhook has finished yet.</p>}
      </div>
    </div>
  )
}
