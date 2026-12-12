import { invoke } from '@tauri-apps/api/core'
import { useEffect, useState, type ReactNode } from 'react'

import type { Bot } from '../lib/bots'
import { errorText } from '../lib/ipc'

type Thread = { generation: number; title: string; folder: string; active: boolean; changedAt: number; remembered: boolean }

/// A bot's conversations: open an older one, start a new one, rename it or file
/// it under a folder. One is open at a time; opening another restarts the bot's
/// process, which picks that conversation's session back up.
export function BotsThreads({ bot, head, onError, onChanged }: {
  bot: Bot; head: ReactNode; onError: (text: string) => void; onChanged: () => void
}) {
  const [threads, setThreads] = useState<Thread[]>([])
  const [armed, setArmed] = useState<number | null>(null)
  const load = () => invoke<Thread[]>('bot_threads', { id: bot.id }).then(setThreads, (e) => onError(errorText(e)))
  // The bot's generation changes when a conversation is opened or started.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void load() }, [bot.id, bot.generation])
  const act = (work: Promise<unknown>) => work.then(() => { onChanged(); return load() }, (e) => onError(errorText(e)))
  const folders = [...new Set(threads.map((thread) => thread.folder))].sort((a, b) => (a || '\uffff').localeCompare(b || '\uffff'))

  return (
    <>
      <header className="pane-head">{head}
        <button type="button" className="ghost" onClick={() => void act(invoke('bot_new_chat', { id: bot.id }))}>+ New thread</button>
      </header>
      <div className="bots-scroll">
        {folders.map((folder) => (
          <section key={folder || 'none'}>
            <p className="bots-label">{folder || 'No folder'}</p>
            {threads.filter((thread) => thread.folder === folder).map((thread) => (
              <article key={thread.generation} className="bots-item" aria-current={thread.active}>
                <strong>{thread.title}{thread.active && ' · open'}</strong>
                <small>
                  {thread.changedAt ? new Date(thread.changedAt).toLocaleString() : 'not started'}
                  {!thread.remembered && ' · an older chat: the bot starts fresh here'}
                </small>
                <span className="bots-actions">
                  {!thread.active && <button type="button" className="ghost"
                    onClick={() => void act(invoke('bot_thread_open', { id: bot.id, generation: thread.generation }))}>Open</button>}
                  <button type="button" className="ghost" onClick={() => {
                    const title = window.prompt('Name this thread', thread.title)
                    if (title !== null) void act(invoke('bot_thread_set', { id: bot.id, generation: thread.generation, title }))
                  }}>Rename</button>
                  <button type="button" className="ghost" onClick={() => {
                    const name = window.prompt('Folder (empty for none)', thread.folder)
                    if (name !== null) void act(invoke('bot_thread_set', { id: bot.id, generation: thread.generation, folder: name }))
                  }}>Folder…</button>
                  {!thread.active && <button type="button" className="ghost"
                    onClick={() => {
                      if (armed !== thread.generation) return setArmed(thread.generation)
                      setArmed(null)
                      void act(invoke('bot_thread_delete', { id: bot.id, generation: thread.generation }))
                    }}>{armed === thread.generation ? 'Delete for good?' : 'Delete'}</button>}
                </span>
              </article>
            ))}
          </section>
        ))}
        {!threads.length && <p className="hint">No conversations yet.</p>}
        <p className="hint">Threads share {bot.name}’s memory, skills, Library and computer. One is open at a time.</p>
      </div>
    </>
  )
}
