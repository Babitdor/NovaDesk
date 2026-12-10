import { invoke } from '@tauri-apps/api/core'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import {
  botRows, describeSpec, fold, foldAll, listBots, onBotEvent, sendToBot,
  type Bot, type Card, type PolicyMode, type Roster, type Routine, type RoutineSpec, type View,
} from '../lib/bots'
import type { AgentEvent } from '../lib/events'
import { errorText } from '../lib/ipc'
import { loadPreferences } from '../lib/settings'
import { speakReply, stopSpeaking } from '../lib/speak'
import { MicRecorder, voiceTranscribe, voiceTranscribeService } from '../lib/voice'
import { BOT_COLORS, BotAvatar, PICKER_SHAPES } from './BotAvatar'
import { ChatLog } from './ChatLog'
import { Interrupt as InterruptCard } from './Interrupt'
import { RailMode } from './RailMode'
import { Sky } from './Sky'

type Tab = 'Screen' | 'Routines' | 'Library' | 'Memory' | 'Apps' | 'Profile'
const TABS: Tab[] = ['Screen', 'Routines', 'Library', 'Memory', 'Apps', 'Profile']
type Interrupt = Extract<AgentEvent, { type: 'approvalRequired' }>
const EMPTY: View = { items: [], cards: [] }

/// The Bots workspace: a team of persistent Nova agents (src-tauri/src/bots),
/// laid out like the task shell (rail, transcript, panel) and built from its
/// classes. Rust stores and streams everything, so leaving never stops a bot.
export function BotsView({ onClose, onSettings }: { onClose: () => void; onSettings: () => void }) {
  const [preferences] = useState(loadPreferences)
  const [roster, setRoster] = useState<Roster | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [editing, setEditing] = useState<Partial<Bot> | null>(null)
  const [view, setView] = useState<View>(EMPTY)
  const [interrupts, setInterrupts] = useState<Interrupt[]>([])
  const [replying, setReplying] = useState(false)
  const [tab, setTab] = useState<Tab>('Screen')
  const [notice, setNotice] = useState('')
  const [call, setCall] = useState(false)
  const selectedRef = useRef(selected)
  const callRef = useRef(call)
  useEffect(() => {
    selectedRef.current = selected
    callRef.current = call
  }, [selected, call])

  const reload = () => listBots().then(setRoster).catch((error) => setNotice(errorText(error)))
  useEffect(() => { void reload() }, [])

  useEffect(() => {
    setView(EMPTY)
    setInterrupts([])
    if (!selected) return
    botRows(selected).then((rows) => setView(foldAll(rows))).catch((error) => setNotice(errorText(error)))
    // A live approval is heard once; one that came while another bot (or
    // another view) was showing is still waiting in Rust.
    invoke<Interrupt | null>('bot_interrupt', { id: selected })
      .then((pending) => { if (pending && selectedRef.current === selected) setInterrupts([pending]) })
      .catch((error) => setNotice(errorText(error)))
  }, [selected])

  useEffect(() => {
    const unlisten = onBotEvent((payload) => {
      if ('roster' in payload) return void reload()
      if (payload.botId !== selectedRef.current) {
        if ('event' in payload && payload.event.type === 'turnFinished') void reload()
        return
      }
      if ('entry' in payload) return setView((current) => fold(current, payload.entry))
      const { event } = payload
      if (event.type === 'approvalRequired') setInterrupts((list) => [...list, event])
      else if (event.type === 'approvalResolved') setInterrupts((list) => list.filter((item) => item.interruptId !== event.interruptId))
      else if (event.type === 'turnStarted' || event.type === 'turnFinished') {
        if (event.type === 'turnFinished') setInterrupts([])
        void reload()
      }
      // Rust stores the lasting events itself; the page folds every live one.
      setView((current) => fold(current, { kind: 'event', turn: payload.turnId, event }))
      if (event.type === 'messageFinal' && callRef.current && event.text.trim()) {
        void speakReply(event.text, { ...loadPreferences(), speak: true })
      }
    })
    return () => { void unlisten.then((stop) => stop()) }
  }, [])

  const bot = roster?.bots.find((candidate) => candidate.id === selected) ?? null
  const running = Boolean(bot && roster?.running.includes(bot.id))
  const agents = roster?.bots.filter((candidate) => candidate.kind === 'agent') ?? []
  const act = (work: Promise<unknown>) => work.catch((error) => setNotice(errorText(error)))
  const choose = (id: string | null) => { setSelected(id); setEditing(null); setCall(false); stopSpeaking() }

  return (
    <div className="shell bots-shell">
      <BotsRail roster={roster} selected={selected} onSelect={choose} onClose={onClose} onSettings={onSettings}
        onNew={(kind) => setEditing(kind === 'room'
          ? { kind: 'room', avatarShape: 'cloud', avatarColor: 'gray', members: [] }
          : { kind: 'agent', avatarShape: 'blob', avatarColor: 'blue' })}
        onEdit={(entry) => { setSelected(entry.id); setEditing(entry) }}
        onNewChat={(entry) => void act(invoke('bot_new_chat', { id: entry.id }).then(() => { if (entry.id === selected) setView(EMPTY) }))}
        onDelete={(entry) => void act(invoke('bot_delete', { id: entry.id }).then(() => { if (entry.id === selected) choose(null); return reload() }))} />

      <main className="main">
        {preferences.wallpaper && <Sky still={preferences.still} />}
        {editing ? (
          <BotEditor draft={editing} agents={agents} onCancel={() => setEditing(null)}
            onSaved={(saved) => { setEditing(null); setSelected(saved.id); void reload() }} onError={setNotice} />
        ) : bot ? (
          <>
            <header className="pane-head bots-head">
              <span className="bots-title">
                <BotAvatar shape={bot.avatarShape} color={bot.avatarColor} size={18} />
                {bot.name}{bot.label && <small>{bot.label}</small>}
              </span>
              <span>{running ? 'Working' : bot.kind === 'room' ? `${bot.members.length} members` : 'Idle'}</span>
            </header>
            <ChatLog key={`${bot.id}-${bot.generation}`} items={view.items} busy={running}
              markdown={preferences.markdown} backend={bot.name} workspaceReady
              compact={preferences.compactConversation} expandTools={preferences.expandToolActivity} onFork={() => {}} />
            {interrupts[0] && <InterruptCard key={interrupts[0].interruptId} request={interrupts[0]} pending={replying}
              onReply={(reply) => {
                const answered = interrupts[0].interruptId
                setReplying(true)
                // Nova sends no "resolved" event, so the card closes once its reply lands.
                void act(invoke('bot_respond', { id: bot.id, interruptId: answered, reply })
                  .then(() => setInterrupts((list) => list.filter((item) => item.interruptId !== answered))))
                  .finally(() => setReplying(false))
              }} />}
            {view.cards.map((card) => <CardStrip key={card.id} card={card} bot={bot} onError={setNotice}
              onAnswer={(text) => void act(sendToBot(bot.id, text))} />)}
            {notice && <div className="notice" role="status">
              <span>{notice}</span><button type="button" className="ghost" onClick={() => setNotice('')} aria-label="Dismiss notice">×</button>
            </div>}
            <BotComposer bot={bot} running={running} call={call} onError={setNotice}
              onCall={() => { if (call) stopSpeaking(); setCall(!call) }}
              onSend={(text, voice) => void act(sendToBot(bot.id, text, voice))}
              onStop={() => void act(invoke('bot_cancel', { id: bot.id }))} />
          </>
        ) : (
          <div className="bots-empty">
            {notice && <div className="notice" role="status"><span>{notice}</span>
              <button type="button" className="ghost" onClick={() => setNotice('')} aria-label="Dismiss notice">×</button></div>}
            <p className="hint">
              Each bot is a Nova agent with its own memory, a Linux computer, a Library, routines and your
              connected apps. It keeps working when you switch back to tasks.
            </p>
            <button type="button" className="primary" onClick={() => setEditing({ kind: 'agent', avatarShape: 'blob', avatarColor: 'blue' })}>Create a bot</button>
          </div>
        )}
      </main>

      {bot && !editing && roster && (
        <section className="right">
          {bot.kind === 'agent' && (
            <div className="file-tabs" role="tablist" aria-label="Bot">
              {TABS.map((name) => (
                <div key={name} className={tab === name ? 'file-tab is-active' : 'file-tab'}>
                  <button type="button" role="tab" aria-selected={tab === name} onClick={() => setTab(name)}>{name}</button>
                </div>
              ))}
            </div>
          )}
          <div className="pane bots-pane">
            {(bot.kind === 'room' || tab === 'Profile') && <ProfileTab bot={bot} roster={roster} onEdit={() => setEditing(bot)} />}
            {bot.kind === 'agent' && tab === 'Screen' && <ScreenTab key={bot.id} bot={bot} onError={setNotice} />}
            {bot.kind === 'agent' && tab === 'Routines' && <RoutinesTab bot={bot} routines={roster.routines.filter((r) => r.botId === bot.id)} onError={setNotice} />}
            {bot.kind === 'agent' && tab === 'Library' && <LibraryTab key={bot.id} bot={bot} onError={setNotice} />}
            {bot.kind === 'agent' && tab === 'Memory' && <MemoryTab key={bot.id} bot={bot} onError={setNotice} />}
            {bot.kind === 'agent' && tab === 'Apps' && <AppsTab roster={roster} onError={setNotice} onSettings={onSettings} />}
          </div>
        </section>
      )}
    </div>
  )
}

function BotsRail({ roster, selected, onSelect, onClose, onSettings, onNew, onEdit, onNewChat, onDelete }: {
  roster: Roster | null; selected: string | null; onSelect: (id: string) => void; onClose: () => void; onSettings: () => void
  onNew: (kind: Bot['kind']) => void; onEdit: (bot: Bot) => void; onNewChat: (bot: Bot) => void; onDelete: (bot: Bot) => void
}) {
  const [filter, setFilter] = useState('')
  const [menuId, setMenuId] = useState<string | null>(null)
  const [armedId, setArmedId] = useState<string | null>(null)
  const needle = filter.trim().toLowerCase()
  const shown = (roster?.bots ?? []).filter((bot) => !needle || bot.name.toLowerCase().includes(needle))
  const agents = shown.filter((bot) => bot.kind === 'agent')
  const groups = shown.filter((bot) => bot.kind === 'room')
  const close = () => { setMenuId(null); setArmedId(null) }

  const row = (bot: Bot) => (
    <div key={bot.id} className="chat-item">
      <button type="button" className={bot.id === selected ? 'chat-row bots-row is-active' : 'chat-row bots-row'}
        onClick={() => onSelect(bot.id)} title={bot.name}>
        <BotAvatar shape={bot.avatarShape} color={bot.avatarColor} size={16} />
        <span className="chat-title">{bot.name}{bot.primary ? ' ★' : ''}</span>
        <span className="chat-stamp">{roster?.running.includes(bot.id) ? 'working' : bot.label}</span>
      </button>
      <button type="button" className="chat-more" aria-label={`Actions for ${bot.name}`} aria-expanded={menuId === bot.id}
        onClick={() => { if (menuId === bot.id) close(); else { setMenuId(bot.id); setArmedId(null) } }}>⋯</button>
      {menuId === bot.id && (
        <>
          <div className="rail-scrim" onClick={close} />
          <div className="chat-menu" role="menu">
            <button type="button" role="menuitem" onClick={() => { onEdit(bot); close() }}>Edit</button>
            <button type="button" role="menuitem" onClick={() => { onNewChat(bot); close() }}>New chat</button>
            <button type="button" role="menuitem" className="is-danger" onClick={() => {
              if (armedId === bot.id) { onDelete(bot); close() } else setArmedId(bot.id)
            }}>{armedId === bot.id ? 'Delete for good?' : 'Delete'}</button>
          </div>
        </>
      )}
    </div>
  )

  return (
    <aside className="rail">
      <div className="rail-head">
        <img className="mark" src="/nova.webp" alt="" width={22} height={22} />
        <span className="wordmark">Nova Desktop</span>
      </div>
      <RailMode mode="bots" onChange={onClose} />
      <button type="button" className="new-task" onClick={() => onNew('agent')}>+ New bot</button>
      <input className="rail-filter" value={filter} placeholder="Filter bots" aria-label="Filter bots"
        onChange={(event) => setFilter(event.target.value)} />
      <div className="rail-list">
        {agents.map(row)}
        {roster && !roster.bots.length && <p className="hint">No bots yet. Create one to start your team.</p>}
        {(groups.length > 0 || agents.length > 1) && (
          <div className="rail-section">
            <span>Groups</span>
            <button type="button" className="ghost" disabled={(roster?.bots.filter((b) => b.kind === 'agent').length ?? 0) < 2}
              onClick={() => onNew('room')}>+ New</button>
          </div>
        )}
        {groups.map(row)}
      </div>
      <div className="rail-foot">
        <span className="root">{roster?.composio ? 'Connected apps on' : 'Connected apps off'}</span>
        <button type="button" className="ghost" onClick={onSettings}>{roster?.composio ? 'Manage' : 'Set up'}</button>
      </div>
      <button type="button" className="rail-settings" onClick={onSettings} aria-label="Settings" title="Settings">
        <span aria-hidden="true">⚙</span>Settings
      </button>
    </aside>
  )
}

/// One decision strip above the composer, in the shape of the task approvals.
function Strip({ title, detail, children }: { title: string; detail?: ReactNode; children: ReactNode }) {
  return (
    <div className="approval">
      <div className="approval-text" role="status">
        <strong>{title}</strong>
        {detail && <code className="approval-detail">{detail}</code>}
      </div>
      <div className="approval-actions">{children}</div>
    </div>
  )
}

function CardStrip({ card, bot, onError, onAnswer }: { card: Card; bot: Bot; onError: (text: string) => void; onAnswer: (text: string) => void }) {
  const fail = (error: unknown) => onError(errorText(error))
  const answer = (decision: string) => void invoke('bot_card_answer', { cardId: card.id, decision }).catch(fail)
  if (card.type === 'approval') return (
    <Strip title={card.title} detail={card.detail}>
      <button type="button" className="approve" onClick={() => answer('allow')}>Allow once</button>
      <button type="button" onClick={() => answer('always')}>Always allow</button>
      <button type="button" className="deny" onClick={() => answer('deny')}>Deny</button>
    </Strip>
  )
  if (card.type === 'connect') return (
    <Strip title={`Connect ${card.name}`} detail={card.reason}>
      <button type="button" className="approve" onClick={() => void invoke<string>('composio_connect', { toolkit: card.toolkit })
        .then((url) => invoke('open_link', { url })).catch(fail)}>Connect</button>
      <button type="button" onClick={() => void invoke('bot_app_connected', { id: bot.id, cardId: card.id, toolkit: card.name }).catch(fail)}>
        Done</button>
    </Strip>
  )
  return (
    <Strip title={`${bot.name} asks`} detail={card.question}>
      {card.options.map((option) => <button key={option} type="button" onClick={() => onAnswer(option)}>{option}</button>)}
    </Strip>
  )
}

/// The task composer's shape (.composer, .composer-meta, .composer-tags), with
/// a call toggle where dictation sits. On a call, Talk records a voice
/// message and replies are read aloud.
function BotComposer({ bot, running, call, onCall, onSend, onStop, onError }: {
  bot: Bot; running: boolean; call: boolean; onCall: () => void
  onSend: (text: string, voice: boolean) => void; onStop: () => void; onError: (text: string) => void
}) {
  const [draft, setDraft] = useState('')
  const mic = useRef<MicRecorder | null>(null)
  const [voice, setVoice] = useState<'idle' | 'recording' | 'transcribing'>('idle')
  useEffect(() => () => { void mic.current?.stop().catch(() => {}) }, [])
  const submit = () => {
    if (!draft.trim()) return
    onSend(draft.trim(), false)
    setDraft('')
  }
  const talk = async () => {
    const settings = loadPreferences().voice
    try {
      if (voice === 'idle') {
        if (settings.destination === 'off') return onError('Set up speech-to-text in Settings, Voice, to talk to a bot.')
        stopSpeaking()
        await (mic.current ??= new MicRecorder()).start(settings.microphone, () => {})
        return setVoice('recording')
      }
      if (voice !== 'recording' || !mic.current) return
      const recording = await mic.current.stop()
      setVoice('transcribing')
      const language = settings.language === 'all' ? undefined : settings.language
      const audio = { language, samples: recording.samples, sampleRate: recording.sampleRate, channels: recording.channels }
      const profile = settings.profiles.find((entry) => entry.id === settings.profileId)
      const result = settings.destination === 'service' && profile
        ? await voiceTranscribeService({ profile, ...audio })
        : await voiceTranscribe({ modelId: settings.model, ...audio })
      if (result.text.trim()) onSend(result.text.trim(), true)
    } catch (error) {
      onError(errorText(error))
    }
    setVoice('idle')
  }
  return (
    <div className="composer">
      <textarea rows={1} value={draft} aria-label="Message"
        placeholder={bot.kind === 'room' ? `Message ${bot.name} · @name asks one bot` : `Message ${bot.name}`}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submit() } }} />
      <div className="composer-meta">
        <span className="composer-tags">
          {bot.kind === 'agent' && (
            <button type="button" className="ghost voice-trigger" aria-pressed={call} data-state={call ? 'recording' : 'idle'} onClick={onCall}>
              <span className="voice-dot" aria-hidden="true" />{call ? 'End call' : 'Call'}
            </button>
          )}
          {call && (
            <button type="button" className="ghost voice-trigger" data-state={voice} aria-pressed={voice === 'recording'}
              disabled={voice === 'transcribing'} onClick={() => void talk()}>
              {voice === 'recording' ? 'Send voice' : voice === 'transcribing' ? 'Transcribing' : 'Talk'}
            </button>
          )}
          <span className="composer-workspace" title="Model">{bot.model ?? 'Nova default'}</span>
        </span>
        {running
          ? <button type="button" className="stop" onClick={onStop}>Stop</button>
          : <button type="button" className="send" onClick={submit} disabled={!draft.trim()}>Send</button>}
      </div>
    </div>
  )
}

function BotEditor({ draft, agents, onCancel, onSaved, onError }: {
  draft: Partial<Bot>; agents: Bot[]; onCancel: () => void; onSaved: (bot: Bot) => void; onError: (text: string) => void
}) {
  const [bot, setBot] = useState(draft)
  const room = bot.kind === 'room'
  const set = (patch: Partial<Bot>) => setBot((current) => ({ ...current, ...patch }))
  const save = () => invoke<Bot>('bot_save', {
    draft: {
      id: bot.id, name: bot.name ?? '', label: bot.label ?? '', description: bot.description ?? '',
      instructions: bot.instructions ?? '', avatarShape: bot.avatarShape ?? 'blob', avatarColor: bot.avatarColor ?? 'blue',
      model: bot.model ?? null, primary: bot.primary ?? false, voice: bot.voice ?? null, members: bot.members ?? [], room,
    },
  }).then(onSaved).catch((error) => onError(errorText(error)))
  return (
    <form className="bots-editor" onSubmit={(event) => { event.preventDefault(); void save() }}>
      <header className="pane-head">
        <span>{bot.id ? `Edit ${draft.name}` : room ? 'New group' : 'New bot'}</span>
        <BotAvatar shape={bot.avatarShape ?? 'blob'} color={bot.avatarColor ?? 'blue'} size={22} />
      </header>
      <div className="bots-fields">
        <label><span>Name</span><input value={bot.name ?? ''} maxLength={40} required onChange={(e) => set({ name: e.target.value })} /></label>
        {room ? (
          <fieldset><legend>Members</legend>
            {agents.map((agent) => (
              <label key={agent.id} className="bots-check"><input type="checkbox" checked={bot.members?.includes(agent.id) ?? false}
                onChange={(e) => set({ members: e.target.checked ? [...(bot.members ?? []), agent.id] : (bot.members ?? []).filter((id) => id !== agent.id) })} />
                {agent.name}</label>
            ))}
          </fieldset>
        ) : (
          <>
            <label><span>Role</span><input value={bot.label ?? ''} placeholder="Researcher, inbox manager…" onChange={(e) => set({ label: e.target.value })} /></label>
            <label><span>About</span><textarea value={bot.description ?? ''} rows={2} onChange={(e) => set({ description: e.target.value })} /></label>
            <label><span>Instructions</span><textarea value={bot.instructions ?? ''} rows={6} onChange={(e) => set({ instructions: e.target.value })} /></label>
            <label><span>Model</span><input value={bot.model ?? ''} placeholder="Nova default (provider:model)" onChange={(e) => set({ model: e.target.value })} /></label>
            <label className="bots-check"><input type="checkbox" checked={bot.primary ?? false} onChange={(e) => set({ primary: e.target.checked })} />Main point of contact</label>
            <span className="bots-label">Shape</span>
            <div className="bots-swatches" role="radiogroup" aria-label="Shape">
              {PICKER_SHAPES.map((shape) => (
                <button key={shape} type="button" role="radio" aria-checked={bot.avatarShape === shape} title={shape} aria-label={shape} onClick={() => set({ avatarShape: shape })}>
                  <BotAvatar shape={shape} color={bot.avatarColor ?? 'blue'} size={26} />
                </button>
              ))}
            </div>
            <span className="bots-label">Color</span>
            <div className="bots-swatches" role="radiogroup" aria-label="Color">
              {Object.entries(BOT_COLORS).map(([name, fill]) => (
                <button key={name} type="button" role="radio" className="bots-color" aria-label={name} title={name}
                  aria-checked={bot.avatarColor === name} style={{ background: fill }} onClick={() => set({ avatarColor: name })} />
              ))}
            </div>
          </>
        )}
        <div className="approval-actions">
          <button type="submit" className="primary">Save</button>
          <button type="button" onClick={onCancel}>Cancel</button>
        </div>
      </div>
    </form>
  )
}

function ProfileTab({ bot, roster, onEdit }: { bot: Bot; roster: Roster; onEdit: () => void }) {
  return (
    <>
      <header className="pane-head"><span>{bot.kind === 'room' ? 'Group' : 'Profile'}</span>
        <button type="button" className="ghost" onClick={onEdit}>Edit</button></header>
      <dl className="bots-facts">
        {bot.description && <><dt>About</dt><dd>{bot.description}</dd></>}
        {bot.kind === 'room' && <><dt>Members</dt><dd>{bot.members.map((id) => roster.bots.find((b) => b.id === id)?.name ?? '?').join(', ')}</dd></>}
        {bot.kind === 'agent' && <><dt>Model</dt><dd>{bot.model ?? 'Nova default'}</dd></>}
        {bot.instructions && <><dt>Instructions</dt><dd>{bot.instructions}</dd></>}
        <dt>Created</dt><dd>{new Date(bot.createdAt).toLocaleDateString()}</dd>
      </dl>
    </>
  )
}

type ScreenStatus = { phase?: string; stage?: string; error?: string; manual?: boolean; paused?: boolean }

/// The bot's Linux desktop, live. Rust reads frames from Nova's loopback
/// preview; taking control pauses the bot's own input until it is returned.
function ScreenTab({ bot, onError }: { bot: Bot; onError: (text: string) => void }) {
  const [status, setStatus] = useState<ScreenStatus | null>(null)
  const [frame, setFrame] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [text, setText] = useState('')
  const image = useRef<HTMLImageElement>(null)

  useEffect(() => {
    let live = true
    let picture: string | null = null
    let timer = 0
    const tick = async () => {
      try {
        if (!document.hidden) {
          const next = await invoke<ScreenStatus>('bot_screen', { id: bot.id, action: 'status' })
          if (!live) return
          setStatus(next)
          if (next.phase === 'ready') {
            const bytes = await invoke<ArrayBuffer>('bot_screen_frame', { id: bot.id })
            if (!live) return
            const url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }))
            setFrame(url)
            if (picture) URL.revokeObjectURL(picture)
            picture = url
          }
        }
      } catch (error) {
        if (live) setStatus({ phase: 'offline', error: errorText(error) })
      }
      if (live) timer = window.setTimeout(() => void tick(), 1000)
    }
    void tick()
    return () => { live = false; window.clearTimeout(timer); if (picture) URL.revokeObjectURL(picture) }
  }, [bot.id])

  const run = async (action: string, input?: object) => {
    setBusy(true)
    try {
      if (action === 'reset') await invoke('bot_computer', { id: bot.id, action: 'delete' })
      const next = action === 'start' || action === 'reset'
        ? await invoke<ScreenStatus>('bot_computer', { id: bot.id, action: 'start' })
        : await invoke<ScreenStatus>('bot_screen', { id: bot.id, action, input })
      setStatus(next)
    } catch (error) {
      onError(errorText(error))
    }
    setBusy(false)
  }
  const manual = Boolean(status?.manual)
  const ready = status?.phase === 'ready'
  const point = (event: React.MouseEvent<HTMLImageElement>) => {
    const img = image.current
    if (!manual || !img) return
    const box = img.getBoundingClientRect()
    void run('manual_action', {
      action: 'click', frame_width: img.naturalWidth, frame_height: img.naturalHeight,
      x: Math.min(img.naturalWidth - 1, Math.floor((event.clientX - box.left) * img.naturalWidth / box.width)),
      y: Math.min(img.naturalHeight - 1, Math.floor((event.clientY - box.top) * img.naturalHeight / box.height)),
    })
  }

  return (
    <>
      <header className="pane-head">
        <span>{manual ? 'You have control' : status?.phase ? `Computer · ${status.phase}` : 'Computer'}</span>
        <span className="bots-actions">
          {(!status || ['stopped', 'suspended', 'error', 'offline', undefined].includes(status.phase)) && (
            <button type="button" className="ghost" disabled={busy} onClick={() => void run('start')}>Start</button>
          )}
          {status?.phase === 'error' && (
            <button type="button" className="ghost" disabled={busy}
              onClick={() => { if (confirm(`Reset ${bot.name}'s computer? This deletes it and its files, then makes a new one.`)) void run('reset') }}>Reset</button>
          )}
          {ready && !manual && <button type="button" className="ghost" disabled={busy} onClick={() => void run('takeover')}>Take control</button>}
          {ready && manual && <button type="button" className="ghost" disabled={busy} onClick={() => void run('return_control')}>Return control</button>}
          {ready && !manual && (status?.paused
            ? <button type="button" className="ghost" disabled={busy} onClick={() => void run('resume')}>Resume</button>
            : <button type="button" className="ghost" disabled={busy} onClick={() => void run('pause')}>Pause</button>)}
          {ready && <button type="button" className="ghost" disabled={busy} onClick={() => void run('stop')}>Stop</button>}
        </span>
      </header>
      {ready && status?.stage?.startsWith('A new computer') && <p className="hint">{status.stage}.</p>}
      <div className={manual ? 'bots-screen is-manual' : 'bots-screen'}>
        {ready && frame
          ? <img ref={image} src={frame} alt={`${bot.name}'s screen`} onClick={point}
              onWheel={(event) => { if (manual) void run('manual_action', { action: 'scroll', dy: Math.sign(event.deltaY) * 3 }) }} />
          : <p className="hint">{status?.error || (status?.phase === 'starting'
              ? `${status.stage || 'Preparing the Linux computer'}. The first start can take a few minutes.`
              : status?.phase === 'suspended' ? 'Suspended. Start it, or send a task to wake it.'
              : `${bot.name}'s Linux computer is off. Start it here; after that, ${bot.name} wakes it when needed.`)}</p>}
      </div>
      {manual && (
        <form className="bots-type" onSubmit={(event) => {
          event.preventDefault()
          if (!text) return
          const keys = text.startsWith('key:') ? text.slice(4).split(',').map((key) => key.trim()).filter(Boolean) : null
          void run('manual_action', keys ? { action: 'key', keys } : { action: 'type', text })
          setText('')
        }}>
          <input className="rail-filter" value={text} placeholder="Type text · key:ctrl+l for keys" aria-label="Type on the bot's computer"
            onChange={(event) => setText(event.target.value)} />
          <button type="submit" disabled={busy || !text}>Send</button>
        </form>
      )}
    </>
  )
}

function RoutinesTab({ bot, routines, onError }: { bot: Bot; routines: Routine[]; onError: (text: string) => void }) {
  const [draft, setDraft] = useState<{ name: string; prompt: string; kind: RoutineSpec['kind']; time: string; minutes: number; at: string; weekdays: boolean } | null>(null)
  const act = (work: Promise<unknown>) => work.catch((error) => onError(errorText(error)))
  const save = () => {
    if (!draft) return
    const spec: RoutineSpec = draft.kind === 'once' ? { kind: 'once' }
      : draft.kind === 'every' ? { kind: 'every', minutes: draft.minutes }
      : { kind: 'daily', time: draft.time, weekdays: draft.weekdays }
    void act(invoke('routine_save', { draft: { botId: bot.id, name: draft.name, prompt: draft.prompt, spec, at: draft.at.replace('T', ' ') } }).then(() => setDraft(null)))
  }
  return (
    <>
      <header className="pane-head"><span>Routines · {routines.length}</span>
        {!draft && <button type="button" className="ghost" onClick={() => setDraft({ name: '', prompt: '', kind: 'daily', time: '09:00', minutes: 60, at: '', weekdays: false })}>+ Add</button>}
      </header>
      <div className="bots-scroll">
        {draft && (
          <form className="bots-fields" onSubmit={(event) => { event.preventDefault(); save() }}>
            <label><span>Name</span><input value={draft.name} required onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
            <label><span>What to do</span><textarea value={draft.prompt} required rows={3} onChange={(e) => setDraft({ ...draft, prompt: e.target.value })} /></label>
            <label><span>Repeat</span><select value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as RoutineSpec['kind'] })}>
              <option value="daily">Daily</option><option value="every">Every N minutes</option><option value="once">Once</option>
            </select></label>
            {draft.kind === 'daily' && <>
              <label><span>At</span><input type="time" value={draft.time} onChange={(e) => setDraft({ ...draft, time: e.target.value })} /></label>
              <label className="bots-check"><input type="checkbox" checked={draft.weekdays} onChange={(e) => setDraft({ ...draft, weekdays: e.target.checked })} />Weekdays only</label>
            </>}
            {draft.kind === 'every' && <label><span>Minutes</span><input type="number" min={5} max={10080} value={draft.minutes} onChange={(e) => setDraft({ ...draft, minutes: Number(e.target.value) })} /></label>}
            {draft.kind === 'once' && <label><span>When</span><input type="datetime-local" value={draft.at} onChange={(e) => setDraft({ ...draft, at: e.target.value })} /></label>}
            <div className="approval-actions"><button type="submit" className="primary">Save</button><button type="button" onClick={() => setDraft(null)}>Cancel</button></div>
          </form>
        )}
        {routines.map((routine) => (
          <article key={routine.id} className="bots-item">
            <strong>{routine.name}</strong>
            <small>{describeSpec(routine.spec)} · {routine.enabled ? `next ${new Date(routine.nextAt).toLocaleString()}` : 'paused'}</small>
            <p>{routine.prompt}</p>
            <span className="bots-actions">
              <button type="button" className="ghost" onClick={() => void act(invoke('routine_run', { id: routine.id }))}>Run now</button>
              <button type="button" className="ghost" onClick={() => void act(invoke('routine_save', { draft: { ...routine, at: null, enabled: !routine.enabled } }))}>
                {routine.enabled ? 'Pause' : 'Resume'}</button>
              <button type="button" className="ghost" onClick={() => void act(invoke('routine_delete', { id: routine.id }))}>Delete</button>
            </span>
          </article>
        ))}
        {!routines.length && !draft && <p className="hint">No routines yet. Ask {bot.name} in chat (“every weekday at 9, summarise my inbox”) or add one.</p>}
      </div>
    </>
  )
}

function LibraryTab({ bot, onError }: { bot: Bot; onError: (text: string) => void }) {
  const [files, setFiles] = useState<{ name: string; size: number; modified: number }[]>([])
  const load = () => invoke<typeof files>('bot_library', { id: bot.id }).then(setFiles).catch((error) => onError(errorText(error)))
  useEffect(() => { void load() }, [])
  const act = (work: Promise<unknown>) => work.catch((error) => onError(errorText(error)))
  return (
    <>
      <header className="pane-head"><span>Library · {files.length}</span>
        <span className="bots-actions">
          <button type="button" className="ghost" onClick={() => void load()}>Refresh</button>
          <button type="button" className="ghost" onClick={() => void act(invoke('bot_library_open', { id: bot.id, name: null }))}>Open folder</button>
        </span>
      </header>
      <div className="bots-scroll">
        {files.map((file) => (
          <div key={file.name} className="chat-item">
            <button type="button" className="chat-row" title={file.name} onClick={() => void act(invoke('bot_library_open', { id: bot.id, name: file.name }))}>
              <span className="chat-title">{file.name}</span>
              <span className="chat-stamp">{Math.ceil(file.size / 1024)} KB</span>
            </button>
            <button type="button" className="chat-more" aria-label={`Delete ${file.name}`} onClick={() => {
              if (confirm(`Delete ${file.name}?`)) void act(invoke('bot_library_delete', { id: bot.id, name: file.name }).then(load))
            }}>×</button>
          </div>
        ))}
        {!files.length && <p className="hint">Files {bot.name} saves, or copies out of its computer, show up here.</p>}
      </div>
    </>
  )
}

function MemoryTab({ bot, onError }: { bot: Bot; onError: (text: string) => void }) {
  const [files, setFiles] = useState<{ name: string; text: string }[] | null>(null)
  useEffect(() => { invoke<{ name: string; text: string }[]>('bot_memory', { id: bot.id }).then(setFiles).catch((error) => onError(errorText(error))) }, [])
  return (
    <>
      <header className="pane-head"><span>Memory · {files?.length ?? 0}</span></header>
      <div className="bots-scroll">
        {files?.map((file) => <details key={file.name} className="bots-item"><summary>{file.name}</summary><pre>{file.text}</pre></details>)}
        {files && !files.length && <p className="hint">{bot.name} has not saved any memories yet.</p>}
      </div>
    </>
  )
}

const MODES: [PolicyMode | '', string][] = [['', 'Ask'], ['always_allow', 'Always allow'], ['blocked', 'Block']]

function AppsTab({ roster, onError, onSettings }: { roster: Roster; onError: (text: string) => void; onSettings: () => void }) {
  const [connections, setConnections] = useState<{ id: string; toolkit: string; status: string }[]>([])
  const [toolkit, setToolkit] = useState('')
  const load = () => invoke<{ connections: typeof connections }>('composio_status')
    .then((status) => setConnections(status.connections)).catch((error) => onError(errorText(error)))
  useEffect(() => { if (roster.composio) void load() }, [roster.composio])
  const act = (work: Promise<unknown>) => work.catch((error) => onError(errorText(error)))
  if (!roster.composio) return (
    <>
      <header className="pane-head"><span>Connected apps</span></header>
      <p className="hint">Bots use Gmail, Calendar, Slack, GitHub and more through Composio. Add an API key to turn this on.</p>
      <div className="bots-scroll"><button type="button" className="primary" onClick={onSettings}>Open Connections</button></div>
    </>
  )
  return (
    <>
      <header className="pane-head"><span>Connected apps · {connections.length}</span>
        <button type="button" className="ghost" onClick={() => void load()}>Refresh</button></header>
      <div className="bots-scroll">
        <form className="bots-type" onSubmit={(event) => {
          event.preventDefault()
          void act(invoke<string>('composio_connect', { toolkit }).then((url) => invoke('open_link', { url })))
        }}>
          <input className="rail-filter" value={toolkit} placeholder="gmail, slack, github…" aria-label="App to connect" onChange={(e) => setToolkit(e.target.value)} />
          <button type="submit" disabled={!toolkit.trim()}>Connect</button>
        </form>
        {connections.map((connection) => (
          <div key={connection.id} className="chat-item">
            <span className="chat-row"><span className="chat-title">{connection.toolkit}</span><span className="chat-stamp">{connection.status.toLowerCase()}</span></span>
            <button type="button" className="chat-more" aria-label={`Disconnect ${connection.toolkit}`}
              onClick={() => void act(invoke('composio_disconnect', { toolkit: connection.toolkit }).then(load))}>×</button>
          </div>
        ))}
        <h3 className="bots-label">Action permissions</h3>
        {!Object.keys(roster.policies).length && <p className="hint">Every app action asks first. “Always allow” on a card lists the action here.</p>}
        {Object.entries(roster.policies).map(([slug, mode]) => (
          <label key={slug} className="bots-policy"><span>{slug.toLowerCase().replace(/_/g, ' ')}</span>
            <select value={mode} onChange={(e) => void act(invoke('bot_policy_set', { slug, mode: e.target.value || null }))}>
              {MODES.map(([value, label]) => <option key={label} value={value}>{label}</option>)}
            </select></label>
        ))}
      </div>
    </>
  )
}
