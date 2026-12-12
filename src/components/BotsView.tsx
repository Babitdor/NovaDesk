import { invoke } from '@tauri-apps/api/core'
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'

import {
  botRows, botSpeech, describeSpec, fold, foldAll, listBots, loadInbox, onBotEvent, sendToBot, unreadCount,
  type Bot, type Card, type Inbox, type Roster, type Routine, type RoutineSpec, type Run, type RunStatus, type View,
} from '../lib/bots'
import type { AgentEvent } from '../lib/events'
import { errorText } from '../lib/ipc'
import { loadPreferences } from '../lib/settings'
import { playbackSnapshot, speakSynthesize, stopSpeaking, subscribePlayback, turnSpeech } from '../lib/speak'
import { MIN_SPEECH_MS, startVad, stepVad, type Vad } from '../lib/vad'
import { MicRecorder, voiceTranscribe, voiceTranscribeService, warmTranscriber } from '../lib/voice'
import { BOT_COLORS, BotAvatar, PICKER_SHAPES } from './BotAvatar'
import { BotsInbox } from './BotsInbox'
import { BotsThreads } from './BotsThreads'
import { AppsTab, MembersCard, MemoryTab, SkillsTab, TasksTab, VoiceCard } from './BotPanels'
import { ScreenTab } from './BotScreen'
import { ChatLog } from './ChatLog'
import { ActionButton, Group, Toggle } from './SettingsRows'
import { Interrupt as InterruptCard } from './Interrupt'
import { RailMode } from './RailMode'
import { Sky } from './Sky'

type Tab = 'Screen' | 'Work' | 'Files' | 'Apps' | 'Profile'
const TABS: Tab[] = ['Screen', 'Work', 'Files', 'Apps', 'Profile']
/// Work and Files hold more than one view; the switch sits in the pane's own header.
const INBOX = 'inbox'
const SUBS = { Work: ['Tasks', 'Threads', 'Routines'], Files: ['Library', 'Skills', 'Memory'] } as const
type Sub = (typeof SUBS)[keyof typeof SUBS][number]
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
  const [sub, setSub] = useState<Record<'Work' | 'Files', Sub>>({ Work: 'Tasks', Files: 'Library' })
  const [notice, setNotice] = useState('')
  const [call, setCall] = useState(false)
  const [inbox, setInbox] = useState<Inbox | null>(null)
  const selectedRef = useRef(selected)
  const rosterRef = useRef(roster)
  useEffect(() => { rosterRef.current = roster }, [roster])
  const callRef = useRef(call)
  const speechRef = useRef<{ turn: string; player: ReturnType<typeof turnSpeech> } | null>(null)
  useEffect(() => {
    selectedRef.current = selected
    callRef.current = call
  }, [selected, call])

  const reload = () => {
    void loadInbox().then(setInbox, () => {})
    return listBots().then(setRoster).catch((error) => setNotice(errorText(error)))
  }
  useEffect(() => { void reload() }, [])

  // A new or opened thread changes the bot's generation: its transcript is read again.
  const generation = roster?.bots.find((candidate) => candidate.id === selected)?.generation
  useEffect(() => {
    setView(EMPTY)
    setInterrupts([])
    // The inbox is a pane, not a bot: it has no transcript to read.
    if (!selected || selected === INBOX) return
    botRows(selected).then((rows) => setView(foldAll(rows))).catch((error) => setNotice(errorText(error)))
    // A live approval is heard once; one that came while another bot (or
    // another view) was showing is still waiting in Rust.
    invoke<Interrupt | null>('bot_interrupt', { id: selected })
      .then((pending) => { if (pending && selectedRef.current === selected) setInterrupts([pending]) })
      .catch((error) => setNotice(errorText(error)))
  }, [selected, generation])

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
      // On a call the bot is read as it writes: the first sentence is spoken
      // while the rest is still being written, not after the whole reply.
      if (callRef.current) {
        if (speechRef.current?.turn !== payload.turnId) {
          const speaker = rosterRef.current?.bots.find((candidate) => candidate.id === payload.botId)
          speechRef.current = {
            turn: payload.turnId,
            player: turnSpeech(payload.turnId, { ...botSpeech(speaker, loadPreferences()), speak: true },
              (error) => setNotice(`Could not read the reply aloud: ${error}`), true),
          }
        }
        speechRef.current.player.accept(event)
        if (event.type === 'turnFinished') speechRef.current = null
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
      <BotsRail roster={roster} selected={selected} onSelect={choose} unread={unreadCount(inbox)} onClose={onClose} onSettings={onSettings}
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
        ) : selected === INBOX ? (
          <BotsInbox inbox={inbox} onOpen={choose} onChanged={() => void reload()} />
        ) : bot ? (
          <>
            <header className="pane-head bots-head">
              <span className="bots-title">
                <BotAvatar shape={bot.avatarShape} color={bot.avatarColor} size={18} />
                {bot.name}{bot.label && <small>{bot.label}</small>}
              </span>
              {bot.kind === 'agent' && (
                <button type="button" className="ghost" aria-pressed={bot.autoApprove}
                  title="Allow this bot's tool, plan and app requests without asking. Its questions still wait for you, and tools you blocked stay blocked."
                  onClick={() => void act(invoke('bot_save', { draft: { ...bot, autoApprove: !bot.autoApprove, room: false } }).then(() => reload()))}>
                  Auto-approve: {bot.autoApprove ? 'on' : 'off'}
                </button>
              )}
              <span>{running ? 'Working' : bot.kind === 'room' ? `${bot.members.length} members` : 'Idle'}</span>
            </header>
            <ChatLog key={`${bot.id}-${bot.generation}`} items={view.items} busy={running}
              markdown={preferences.markdown} backend={bot.name} workspaceReady
              compact={preferences.compactConversation} expandTools={preferences.expandToolActivity}
              voiceFor={(author) => botSpeech(roster?.bots.find((b) => b.kind === 'agent' && b.name === author) ?? bot, loadPreferences())} />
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
            {call && bot.kind === 'agent' && <CallBar key={bot.id} bot={bot} running={running} onError={setNotice}
              onSend={(text) => void act(sendToBot(bot.id, text, true))} onEnd={() => setCall(false)} />}
            {roster?.goals.includes(bot.id) && <div className="notice" role="status">
              <span>Goal mode: {bot.name} keeps working until the goal is done.</span>
              <button type="button" className="ghost" onClick={() => void act(invoke('bot_cancel', { id: bot.id }))}>Stop</button>
            </div>}
            <BotComposer bot={bot} running={running} call={call}
              onCall={() => setCall(!call)}
              onSend={(text) => void act(sendToBot(bot.id, text))}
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
            {(bot.kind === 'room' || tab === 'Profile') && <ProfileTab bot={bot} roster={roster} onEdit={() => setEditing(bot)} onError={setNotice} />}
            {bot.kind === 'agent' && tab === 'Screen' && <ScreenTab key={bot.id} bot={bot} />}
            {bot.kind === 'agent' && (tab === 'Work' || tab === 'Files') && (() => {
              const group = tab
              const view = sub[group]
              const waiting = roster.tasks.filter((t) => t.botId === bot.id && t.state === 'needs_input').length
              const head = (
                <span className="bots-seg" role="tablist" aria-label={group}>
                  {SUBS[group].map((name) => (
                    <button key={name} type="button" role="tab" aria-selected={view === name}
                      onClick={() => setSub({ ...sub, [group]: name })}>
                      {name}{name === 'Tasks' && waiting > 0 && <span className="bots-badge">{waiting}</span>}
                    </button>
                  ))}
                </span>
              )
              if (view === 'Tasks') return <TasksTab bot={bot} head={head} tasks={roster.tasks.filter((t) => t.botId === bot.id)} />
              if (view === 'Threads') return <BotsThreads key={bot.id} bot={bot} head={head} onError={setNotice} onChanged={() => void reload()} />
              if (view === 'Routines') return <RoutinesTab bot={bot} head={head} routines={roster.routines.filter((r) => r.botId === bot.id)} runs={roster.runs.filter((r) => r.botId === bot.id)} hookPort={roster.hookPort} onError={setNotice} />
              if (view === 'Library') return <LibraryTab key={bot.id} bot={bot} head={head} onError={setNotice} />
              if (view === 'Skills') return <SkillsTab key={bot.id} bot={bot} head={head} onError={setNotice} />
              return <MemoryTab key={bot.id} bot={bot} head={head} onError={setNotice} />
            })()}
            {bot.kind === 'agent' && tab === 'Apps' && <AppsTab roster={roster} onError={setNotice} onSettings={onSettings} />}
          </div>
        </section>
      )}
    </div>
  )
}

function BotsRail({ roster, selected, unread, onSelect, onClose, onSettings, onNew, onEdit, onNewChat, onDelete }: {
  roster: Roster | null; selected: string | null; unread: number; onSelect: (id: string) => void; onClose: () => void; onSettings: () => void
  onNew: (kind: Bot['kind']) => void; onEdit: (bot: Bot) => void; onNewChat: (bot: Bot) => void; onDelete: (bot: Bot) => void
}) {
  const [filter, setFilter] = useState('')
  const [menuId, setMenuId] = useState<string | null>(null)
  const [armedId, setArmedId] = useState<string | null>(null)
  const [hits, setHits] = useState<{ botId: string; snippet: string; at: number }[]>([])
  const needle = filter.trim().toLowerCase()
  const shown = (roster?.bots ?? []).filter((bot) => !needle
    || `${bot.name} ${bot.label} ${bot.description}`.toLowerCase().includes(needle))
  // Messages too, once there is something to look for.
  useEffect(() => {
    if (needle.length < 2) return
    const timer = window.setTimeout(() => {
      invoke<typeof hits>('bots_search', { query: needle }).then(setHits).catch(() => setHits([]))
    }, 200)
    return () => window.clearTimeout(timer)
  }, [needle])
  const waiting = (id: string) => roster?.tasks.filter((task) => task.botId === id && task.state === 'needs_input').length ?? 0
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
        {waiting(bot.id) > 0 && <span className="bots-badge" title={`${waiting(bot.id)} waiting on you`}>{waiting(bot.id)}</span>}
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
      <button type="button" className={selected === INBOX ? 'chat-row bots-row is-active' : 'chat-row bots-row'} onClick={() => onSelect(INBOX)}>
        <span className="chat-title">Inbox</span>
        {unread > 0 && <span className="bots-badge" title={`${unread} new`}>{unread}</span>}
      </button>
      <input className="rail-filter" type="search" value={filter} placeholder="Search bots and chats" aria-label="Search bots and chats"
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
        {needle.length >= 2 && hits.length > 0 && <div className="rail-section"><span>Messages</span></div>}
        {needle.length >= 2 && hits.map((hit, index) => {
          const owner = roster?.bots.find((bot) => bot.id === hit.botId)
          return owner && (
            <button key={index} type="button" className="chat-row bots-hit" onClick={() => onSelect(hit.botId)}>
              <BotAvatar shape={owner.avatarShape} color={owner.avatarColor} size={14} />
              <span className="bots-hit-text"><strong>{owner.name}</strong><span>{hit.snippet}</span></span>
            </button>
          )
        })}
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
      {!card.options.length && <>
        <button type="button" aria-label="Yes" onClick={() => onAnswer('👍 Yes, go ahead.')}>👍</button>
        <button type="button" aria-label="No" onClick={() => onAnswer('👎 No.')}>👎</button>
      </>}
    </Strip>
  )
}

/// The task composer's shape (.composer, .composer-meta, .composer-tags), with
/// a call toggle where dictation sits.
function BotComposer({ bot, running, call, onCall, onSend, onStop }: {
  bot: Bot; running: boolean; call: boolean; onCall: () => void
  onSend: (text: string) => void; onStop: () => void
}) {
  const [draft, setDraft] = useState('')
  const submit = () => {
    if (!draft.trim()) return
    onSend(draft.trim())
    setDraft('')
  }
  return (
    <div className="composer">
      <textarea rows={1} value={draft} aria-label="Message"
        placeholder={bot.kind === 'room' ? `Message ${bot.name} · @name asks one bot` : `Message ${bot.name} · /goal keeps it working until done`}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submit() } }} />
      <div className="composer-meta">
        <span className="composer-tags">
          {bot.kind === 'agent' && (
            <button type="button" className="ghost voice-trigger" aria-pressed={call} data-state={call ? 'recording' : 'idle'} onClick={onCall}>
              <span className="voice-dot" aria-hidden="true" />{call ? 'On a call' : 'Call'}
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

/// How long a pause lasts before a call starts transcribing what was said so far.
const EARLY_MS = 400

type VoicePreferences = ReturnType<typeof loadPreferences>['voice']

/// Speech to text with whatever the user chose: a hosted service or a model on this computer.
function recognise(settings: VoicePreferences, recording: { samples: Float32Array; sampleRate: number; channels: number }) {
  const language = settings.language === 'all' ? undefined : settings.language
  const audio = { language, samples: recording.samples, sampleRate: recording.sampleRate, channels: recording.channels }
  const profile = settings.profiles.find((entry) => entry.id === settings.profileId)
  return settings.destination === 'service' && profile
    ? voiceTranscribeService({ profile, ...audio })
    : voiceTranscribe({ modelId: settings.model, ...audio })
}

/// A voice call, like a phone call: it listens on its own, sends what you said
/// when you stop talking, waits while the bot works, reads the answer aloud in
/// its voice, and listens again. Mute pauses the listening, "Send now" ends a
/// turn early. After an error it stops listening until you press the button, so
/// a missing speech model is one message, not a loop. Ending the call (or leaving
/// the bot) drops the microphone and the audio.
function CallBar({ bot, running, onSend, onEnd, onError }: {
  bot: Bot; running: boolean; onSend: (text: string) => void; onEnd: () => void; onError: (text: string) => void
}) {
  const mic = useRef<MicRecorder | null>(null)
  const limit = useRef<number | null>(null)
  const [voice, setVoice] = useState<'idle' | 'opening' | 'recording' | 'transcribing'>('idle')
  const voiceRef = useRef(voice)
  const [muted, setMuted] = useState(false)
  // A turn is on its way to the bot: the call does not listen until the bot has answered.
  const [waiting, setWaiting] = useState(false)
  const [hearing, setHearing] = useState(false)
  const vad = useRef<Vad>(startVad())
  const early = useRef<{ samples: number; result: Promise<{ text: string } | null> } | null>(null)
  const blocked = useRef(false)
  const [stalled, setStalled] = useState(false) // blocked, for the screen
  const [started] = useState(() => Date.now())
  const [now, setNow] = useState(started)
  const playback = useSyncExternalStore(subscribePlayback, playbackSnapshot)
  const off = loadPreferences().voice.destination === 'off'
  useEffect(() => { voiceRef.current = voice }, [voice])
  // Everything the first exchange needs is loaded while the user is still saying hello:
  // the bot's process, the speech-to-text model and the voice. Failures surface later, on use.
  useEffect(() => {
    const settings = loadPreferences()
    void invoke('bot_warm', { id: bot.id }).catch(() => {})
    if (settings.voice.destination !== 'service' && settings.voice.model) void warmTranscriber(settings.voice.model)
    if (settings.speech.destination === 'local' && settings.speech.model) {
      void speakSynthesize({ id: crypto.randomUUID(), destination: 'local', modelId: settings.speech.model, text: 'Hi.', speed: settings.speech.speed,
        speaker: settings.speech.speaker || undefined }).catch(() => {})
    }
  }, [bot.id])
  useEffect(() => {
    const tick = window.setInterval(() => setNow(Date.now()), 1000)
    return () => {
      window.clearInterval(tick)
      if (limit.current !== null) window.clearTimeout(limit.current)
      mic.current?.cancel()
      stopSpeaking()
    }
  }, [])
  // The microphone's level, every 80 ms: when the user stops talking, the turn is sent.
  const listen = (level: number) => {
    if (voiceRef.current !== 'recording') return
    const step = stepVad(vad.current, level > 0 ? 20 * Math.log10(level / 3) : -160, 80)
    vad.current = step.vad
    // A pause of EARLY_MS: transcribe what was said so far, so that if the turn
    // does end, the words are ready. Speech coming back throws the guess away.
    if (step.vad.quietMs === 0) early.current = null
    else if (!step.done && step.vad.speaking && step.vad.quietMs >= EARLY_MS && !early.current) {
      const snap = mic.current?.snapshot()
      if (snap && snap.duration >= 0.4 && snap.peak >= 0.01) {
        early.current = { samples: snap.samples.length, result: recognise(loadPreferences().voice, snap).catch(() => null) }
      }
    }
    setHearing(step.vad.speaking && step.vad.quietMs === 0)
    if (!step.done) return
    if (step.spoke) void talk()
    else stopListening() // nothing worth sending: the effect below listens again
  }
  const stopListening = () => {
    if (limit.current !== null) window.clearTimeout(limit.current)
    limit.current = null
    mic.current?.cancel()
    voiceRef.current = 'idle'
    setVoice('idle')
  }
  const talk = async () => {
    const settings = loadPreferences().voice
    try {
      if (voiceRef.current === 'idle') early.current = null
      if (voiceRef.current === 'idle') {
        stopSpeaking()
        voiceRef.current = 'opening'
        setVoice('opening')
        vad.current = startVad()
        setHearing(false)
        await (mic.current ??= new MicRecorder()).start(settings.microphone, listen)
        voiceRef.current = 'recording'
        setVoice('recording')
        limit.current = window.setTimeout(() => (vad.current.spokeMs >= MIN_SPEECH_MS ? void talk() : stopListening()), 30_000)
        return
      }
      if (voiceRef.current !== 'recording' || !mic.current) return
      if (limit.current !== null) window.clearTimeout(limit.current)
      limit.current = null
      voiceRef.current = 'transcribing'
      setVoice('transcribing')
      const recording = await mic.current.stop()
      if (recording.duration < 0.4 || recording.peak < 0.01) throw new Error('Nothing was heard. Check the microphone in Settings, Voice.')
      // Transcribed already, while the pause was still being measured, and nothing
      // but quiet has been added since: use it. Otherwise transcribe what was said.
      const guess = early.current
      early.current = null
      const reuse = guess && recording.samples.length - guess.samples <= recording.sampleRate
      const result = (reuse ? await guess.result : null) ?? await recognise(settings, recording)
      if (result.text.trim()) {
        setWaiting(true)
        onSend(result.text.trim())
      } else {
        onError('Nothing was heard. Try again a little closer to the microphone.')
      }
    } catch (error) {
      mic.current?.cancel()
      blocked.current = true
      setStalled(true)
      onError(errorText(error))
    }
    voiceRef.current = 'idle'
    setVoice('idle')
  }
  const speaking = playback.status === 'playing' || playback.status === 'loading'
  const listening = !muted && !off && !running && !speaking && !waiting
  // The bot answered, or stayed silent: the call is the user's again.
  const seen = useRef(false)
  useEffect(() => {
    if (!waiting) { seen.current = false; return }
    if (running || speaking) seen.current = true
    else if (seen.current) setWaiting(false)
  }, [waiting, running, speaking])
  useEffect(() => {
    if (!waiting) return
    const timer = window.setTimeout(() => setWaiting(false), 120_000)
    return () => window.clearTimeout(timer)
  }, [waiting])
  // Listen whenever it is the user's turn; stop, and drop what was heard, when it is not.
  useEffect(() => {
    if (listening && !blocked.current && voice === 'idle') void talk()
    else if (!listening && voice === 'recording') stopListening()
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [listening, voice, stalled])
  const status = off ? 'Speech-to-text is off. Turn it on in Settings, Voice.'
    : voice === 'opening' ? 'Opening the microphone… allow it if Windows asks.'
    : voice === 'recording' ? (hearing ? 'Hearing you…' : 'Listening…')
    : voice === 'transcribing' ? 'Transcribing…'
    : running || waiting ? 'Thinking…'
    : speaking ? 'Speaking'
    : muted ? 'Muted'
    : stalled ? 'Select Listen to start again.'
    : 'Listening…'
  const seconds = Math.floor((now - started) / 1000)
  return (
    <div className="bots-call" role="region" aria-label={`Call with ${bot.name}`} data-state={voice === 'idle' ? (speaking ? 'speaking' : running ? 'thinking' : 'idle') : voice}>
      <span className="bots-call-avatar"><BotAvatar shape={bot.avatarShape} color={bot.avatarColor} size={32} /></span>
      <span className="bots-call-info">
        <strong>{bot.name} <small>{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</small></strong>
        <span aria-live="polite">{status}</span>
      </span>
      {speaking && <button type="button" className="ghost" onClick={stopSpeaking}>Skip</button>}
      {voice === 'recording' && hearing && <button type="button" className="primary" onClick={() => void talk()}>Send now</button>}
      <button type="button" className="ghost" disabled={off} aria-pressed={muted}
        onClick={() => { blocked.current = false; setStalled(false); if (!stalled) setMuted((on) => !on) }}>{muted ? 'Unmute' : stalled ? 'Listen' : 'Mute'}</button>
      <button type="button" className="ghost bots-call-end" onClick={onEnd}>End call</button>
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
  const title = bot.id ? `Edit ${draft.name}` : room ? 'New group' : 'New bot'
  // These go into the bot's fixed instructions, so Nova restarts to take them in.
  const restarts = Boolean(bot.id) && !room && (['name', 'label', 'description', 'instructions', 'model'] as const)
    .some((key) => (bot[key] ?? '') !== (draft[key] ?? '')) || Boolean(bot.id && !room && Boolean(bot.primary) !== Boolean(draft.primary))
  return (
    <form className="bots-editor settings-form" aria-label={title} onSubmit={(event) => { event.preventDefault(); void save() }}>
      <div className="settings-content">
        <header className="settings-heading bots-editor-head">
          {!room && <BotAvatar shape={bot.avatarShape ?? 'blob'} color={bot.avatarColor ?? 'blue'} size={52} />}
          <h1>{title}</h1>
        </header>
        <Group title={room ? 'Group' : 'Identity'}>
          <div className="settings-convert">
            <label>Name<input value={bot.name ?? ''} maxLength={40} required onChange={(e) => set({ name: e.target.value })} /></label>
            {!room && <>
              <label>Role<input value={bot.label ?? ''} placeholder="Researcher, inbox manager…" onChange={(e) => set({ label: e.target.value })} /></label>
              <label>About<textarea value={bot.description ?? ''} rows={2} placeholder="One line the team sees" onChange={(e) => set({ description: e.target.value })} /></label>
            </>}
          </div>
        </Group>
        {room ? (
          <Group title="Members">
            {agents.length === 0 && <p className="settings-help">Make a bot first; a group needs at least two.</p>}
            {agents.map((agent) => (
              <Toggle key={agent.id} title={agent.name} detail={agent.label || undefined} checked={bot.members?.includes(agent.id) ?? false}
                onChange={(on) => set({ members: on ? [...(bot.members ?? []), agent.id] : (bot.members ?? []).filter((id) => id !== agent.id) })} />
            ))}
          </Group>
        ) : (
          <>
            <Group title="Behaviour">
              <div className="settings-convert">
                <label>Instructions<textarea value={bot.instructions ?? ''} rows={7}
                  placeholder="How this bot works, what it cares about, what to avoid." onChange={(e) => set({ instructions: e.target.value })} /></label>
                <label>Model<input value={bot.model ?? ''} placeholder="Nova default (provider:model)" onChange={(e) => set({ model: e.target.value })} /></label>
              </div>
              <Toggle title="Main point of contact" detail="Coordinates the other bots, and the team sees it as your main contact."
                checked={bot.primary ?? false} onChange={(primary) => set({ primary })} />
            </Group>
            <Group title="Look">
              <div className="settings-convert">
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
              </div>
            </Group>
          </>
        )}
        {restarts && <p className="settings-help bots-editor-note" role="status">Saving restarts {draft.name}'s Nova process. If its computer is running, it is replaced by a new one and files on it are lost.</p>}
        <div className="settings-action bots-editor-actions">
          <ActionButton icon="save" type="submit" disabled={!bot.name?.trim()}>{bot.id ? 'Save changes' : room ? 'Create group' : 'Create bot'}</ActionButton>
          <ActionButton icon="close" onClick={onCancel}>Cancel</ActionButton>
        </div>
      </div>
    </form>
  )
}

function ProfileTab({ bot, roster, onEdit, onError }: { bot: Bot; roster: Roster; onEdit: () => void; onError: (text: string) => void }) {
  return (
    <>
      <header className="pane-head"><span>{bot.kind === 'room' ? 'Group' : 'Profile'}</span>
        <button type="button" className="ghost" onClick={onEdit}>Edit</button></header>
      <dl className="bots-facts">
        {bot.description && <><dt>About</dt><dd>{bot.description}</dd></>}
        {bot.kind === 'agent' && <><dt>Model</dt><dd>{bot.model ?? 'Nova default'}</dd></>}
        {bot.instructions && <><dt>Instructions</dt><dd>{bot.instructions}</dd></>}
        <dt>Created</dt><dd>{new Date(bot.createdAt).toLocaleDateString()}</dd>
      </dl>
      <div className="bots-scroll">
        {bot.kind === 'room' ? <MembersCard group={bot} roster={roster} onError={onError} /> : <VoiceCard key={bot.id} bot={bot} onError={onError} />}
      </div>
    </>
  )
}

/** Where a webhook routine is called, with the key to copy. */
function WebhookInfo({ routine, port, act }: { routine: Routine; port: number; act: (work: Promise<unknown>) => void }) {
  if (routine.spec.kind !== 'webhook') return null
  const { secret } = routine.spec
  const url = `http://127.0.0.1:${port}/hooks/${routine.id}`
  return (
    <details>
      <summary>{port ? 'Webhook URL' : 'Webhook receiver is starting…'}</summary>
      <pre>{url}</pre>
      <p>Send a POST with the header <code>Authorization: Bearer &lt;key&gt;</code>, or add <code>?key=&lt;key&gt;</code> to the URL. It only listens on this computer: to take calls from the internet, forward <code>/hooks/</code> from a tunnel to this port. NovaDesk must be running (turn on “Keep bots running in the background” in Settings). For events from your connected apps, give Composio the URL with key as its project webhook URL: every event arrives here as data, with its trigger name inside.</p>
      <span className="bots-actions">
        <button type="button" className="ghost" onClick={() => void navigator.clipboard.writeText(url)}>Copy URL</button>
        <button type="button" className="ghost" onClick={() => void navigator.clipboard.writeText(secret)}>Copy key</button>
        <button type="button" className="ghost" onClick={() => void navigator.clipboard.writeText(`${url}?key=${secret}`)}>Copy URL with key</button>
        <button type="button" className="ghost" onClick={() => act(invoke('routine_save', { draft: { ...routine, at: null, spec: { kind: 'webhook', secret: '' } } }))}>New key</button>
      </span>
    </details>
  )
}

const RUN_STATUS: Record<RunStatus, string> = { running: 'Running', ok: 'Done', quiet: 'Nothing new', failed: 'Failed', missed: 'Missed' }

/** The last runs of one routine, newest first. */
function RunHistory({ runs }: { runs: Run[] }) {
  if (!runs.length) return null
  const last = runs[0]
  return (
    <details>
      <summary>Last run: {RUN_STATUS[last.status]} · {new Date(last.startedAt).toLocaleString()} ({runs.length} kept)</summary>
      {runs.slice(0, 10).map((run) => (
        <p key={run.id}>
          <strong>{RUN_STATUS[run.status]}</strong> · {new Date(run.startedAt).toLocaleString()} · {run.how === 'startup' ? 'on start' : run.how === 'manual' ? 'run now' : run.how === 'webhook' ? 'webhook' : 'scheduled'}
          {run.summary && <><br />{run.summary.length > 280 ? `${run.summary.slice(0, 280)}…` : run.summary}</>}
        </p>
      ))}
    </details>
  )
}

function RoutinesTab({ bot, routines, runs, hookPort, onError, head }: { bot: Bot; routines: Routine[]; runs: Run[]; hookPort: number; onError: (text: string) => void; head?: ReactNode }) {
  const [draft, setDraft] = useState<{ name: string; prompt: string; kind: RoutineSpec['kind']; time: string; minutes: number; at: string; weekdays: boolean; remember: boolean; onStart: boolean; check: string } | null>(null)
  const act = (work: Promise<unknown>) => work.catch((error) => onError(errorText(error)))
  const save = () => {
    if (!draft) return
    const spec: RoutineSpec = draft.kind === 'once' ? { kind: 'once' }
      : draft.kind === 'every' ? { kind: 'every', minutes: draft.minutes }
      : draft.kind === 'webhook' ? { kind: 'webhook', secret: '' }
      : { kind: 'daily', time: draft.time, weekdays: draft.weekdays }
    void act(invoke('routine_save', { draft: { botId: bot.id, name: draft.name, prompt: draft.prompt, spec, at: draft.at.replace('T', ' '), remember: draft.remember, onStart: draft.onStart, check: draft.check } }).then(() => setDraft(null)))
  }
  return (
    <>
      <header className="pane-head">{head ?? <span>Routines</span>}
        {!draft && <button type="button" className="ghost" onClick={() => setDraft({ name: '', prompt: '', kind: 'daily', time: '09:00', minutes: 60, at: '', weekdays: false, remember: false, onStart: false, check: '' })}>+ Add</button>}
      </header>
      <div className="bots-scroll">
        {draft && (
          <form className="bots-fields" onSubmit={(event) => { event.preventDefault(); save() }}>
            <label><span>Name</span><input value={draft.name} required onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
            <label><span>What to do</span><textarea value={draft.prompt} required rows={3} onChange={(e) => setDraft({ ...draft, prompt: e.target.value })} /></label>
            <label><span>Repeat</span><select value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as RoutineSpec['kind'] })}>
              <option value="daily">Daily</option><option value="every">Every N minutes</option><option value="once">Once</option><option value="webhook">When a URL is called</option>
            </select></label>
            {draft.kind === 'daily' && <>
              <label><span>At</span><input type="time" value={draft.time} onChange={(e) => setDraft({ ...draft, time: e.target.value })} /></label>
              <label className="bots-check"><input type="checkbox" checked={draft.weekdays} onChange={(e) => setDraft({ ...draft, weekdays: e.target.checked })} />Weekdays only</label>
            </>}
            {draft.kind === 'every' && <label><span>Minutes</span><input type="number" min={5} max={10080} value={draft.minutes} onChange={(e) => setDraft({ ...draft, minutes: Number(e.target.value) })} /></label>}
            {draft.kind === 'webhook' && <p className="hint">You get the URL and key once it is saved. Whatever calls it is handed to {bot.name} as data.</p>}
            {draft.kind === 'once' && <label><span>When</span><input type="datetime-local" value={draft.at} onChange={(e) => setDraft({ ...draft, at: e.target.value })} /></label>}
            {draft.kind !== 'webhook' && <label><span>Check first (optional)</span>
              <textarea value={draft.check} rows={2} spellCheck={false} placeholder="A command that prints something only when there is news"
                onChange={(e) => setDraft({ ...draft, check: e.target.value })} /></label>}
            <label className="bots-check"><input type="checkbox" checked={draft.remember} onChange={(e) => setDraft({ ...draft, remember: e.target.checked })} />Remember the last run</label>
            <label className="bots-check"><input type="checkbox" checked={draft.onStart} onChange={(e) => setDraft({ ...draft, onStart: e.target.checked })} />Also run when NovaDesk starts</label>
            <div className="approval-actions"><button type="submit" className="primary">Save</button><button type="button" onClick={() => setDraft(null)}>Cancel</button></div>
          </form>
        )}
        {routines.map((routine) => (
          <article key={routine.id} className="bots-item">
            <strong>{routine.name}</strong>
            <small>{describeSpec(routine.spec)} · {!routine.enabled ? 'paused' : routine.spec.kind === 'webhook' ? 'waiting for a call' : `next ${new Date(routine.nextAt).toLocaleString()}`}</small>
            <p>{routine.prompt}</p>
            {routine.check && <details><summary>Checked first, at no AI cost</summary><pre>{routine.check}</pre>
              <p>Runs each time it is due (PowerShell on Windows, in the bot's Library). {bot.name} wakes only when it prints something, and is given that text.</p></details>}
            <label className="bots-check"><input type="checkbox" checked={routine.remember} onChange={(e) => void act(invoke('routine_save', { draft: { ...routine, at: null, remember: e.target.checked } }))} />Remember the last run</label>
            <label className="bots-check"><input type="checkbox" checked={routine.onStart} onChange={(e) => void act(invoke('routine_save', { draft: { ...routine, at: null, onStart: e.target.checked } }))} />Also run when NovaDesk starts</label>
            {routine.spec.kind === 'webhook' && <WebhookInfo routine={routine} port={hookPort} act={act} />}
            <RunHistory runs={runs.filter((run) => run.routineId === routine.id)} />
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

type LibraryEntry = { name: string; size: number; modified: number; dir: boolean }

/// The bot's Library as a tree: folders open and close, and what is inside them
/// is listed under them. Paths are relative to the Library, with `/`.
function LibraryTab({ bot, onError, head }: { bot: Bot; onError: (text: string) => void; head?: ReactNode }) {
  const [files, setFiles] = useState<LibraryEntry[]>([])
  const [closed, setClosed] = useState<Set<string>>(new Set())
  const load = () => invoke<LibraryEntry[]>('bot_library', { id: bot.id, tree: true }).then(setFiles).catch((error) => onError(errorText(error)))
  useEffect(() => { void load() }, [])
  const act = (work: Promise<unknown>) => work.catch((error) => onError(errorText(error)))
  const toggle = (folder: string) => setClosed((current) => {
    const next = new Set(current)
    if (!next.delete(folder)) next.add(folder)
    return next
  })
  const visible = files.filter((file) => ![...closed].some((folder) => file.name.startsWith(`${folder}/`)))
  const inside = (folder: string) => files.filter((file) => !file.dir && file.name.startsWith(`${folder}/`)).length
  return (
    <>
      <header className="pane-head">{head ?? <span>Library</span>}
        <span className="bots-actions">
          <button type="button" className="ghost" onClick={() => void load()}>Refresh</button>
          <button type="button" className="ghost" onClick={() => void act(invoke('bot_library_open', { id: bot.id, name: null }))}>Open folder</button>
        </span>
      </header>
      <div className="bots-scroll">
        {visible.map((file) => {
          const parts = file.name.split('/')
          const label = parts[parts.length - 1]
          const indent = { paddingLeft: 8 + (parts.length - 1) * 16 }
          const remove = () => {
            const what = file.dir ? `the folder ${file.name} and its ${inside(file.name)} file(s)` : file.name
            if (confirm(`Delete ${what}?`)) void act(invoke('bot_library_delete', { id: bot.id, name: file.name }).then(load))
          }
          return (
            <div key={file.name} className="chat-item">
              {file.dir ? (
                <button type="button" className="chat-row" style={indent} title={file.name} aria-expanded={!closed.has(file.name)} onClick={() => toggle(file.name)}>
                  <span className="chat-title">{closed.has(file.name) ? '▸' : '▾'} {label}/</span>
                  <span className="chat-stamp">{inside(file.name)} file{inside(file.name) === 1 ? '' : 's'}</span>
                </button>
              ) : (
                <button type="button" className="chat-row" style={indent} title={file.name} onClick={() => void act(invoke('bot_library_open', { id: bot.id, name: file.name }))}>
                  <span className="chat-title">{label}</span>
                  <span className="chat-stamp">{Math.ceil(file.size / 1024)} KB</span>
                </button>
              )}
              <button type="button" className="chat-more" aria-label={`Delete ${file.name}`} onClick={remove}>×</button>
            </div>
          )
        })}
        {!files.length && <p className="hint">Files {bot.name} saves, or copies out of its computer, show up here, with their folders.</p>}
      </div>
    </>
  )
}

