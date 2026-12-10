import { invoke } from '@tauri-apps/api/core'
import { useEffect, useMemo, useState, type ReactNode } from 'react'

import { botSpeech, type Bot, type PolicyMode, type Roster, type Task } from '../lib/bots'
import { errorText } from '../lib/ipc'
import { loadPreferences } from '../lib/settings'
import { speakCatalog, speakInstalled, speakReply, type SpeakVoice } from '../lib/speak'
import { BotAvatar } from './BotAvatar'

type OnError = (text: string) => void
const act = (onError: OnError, work: Promise<unknown>) => work.catch((error) => onError(errorText(error)))

const STATE_LABEL: Record<string, string> = { working: 'Working on it', needs_input: 'Waiting on you', done: 'Done' }
const RANK: Record<string, number> = { needs_input: 0, working: 1, done: 2 }

/// What the bot tracks with create_task and update_task, waiting-on-you first.
export function TasksTab({ bot, tasks, head }: { bot: Bot; tasks: Task[]; head?: ReactNode }) {
  const [done, setDone] = useState(false)
  const sorted = [...tasks].sort((a, b) => (RANK[a.state] ?? 1) - (RANK[b.state] ?? 1) || b.updatedAt - a.updatedAt)
  const shown = sorted.filter((task) => done ? task.state === 'done' : task.state !== 'done')
  return (
    <>
      <header className="pane-head">{head ?? <span>Tasks</span>}
        <button type="button" className="ghost" onClick={() => setDone(!done)}>{done ? 'Show open' : 'Show done'}</button>
      </header>
      <div className="bots-scroll">
        {shown.map((task) => (
          <article key={task.id} className={`bots-item bots-task is-${task.state}`}>
            <strong>{task.title}</strong>
            <small>{STATE_LABEL[task.state] ?? task.state} · {new Date(task.updatedAt).toLocaleString()}</small>
            {task.note && <p>{task.note}</p>}
          </article>
        ))}
        {!shown.length && <p className="hint">{done ? 'Nothing finished yet.'
          : `Nothing in progress. Ask ${bot.name} for a few things at once and each one is tracked here.`}</p>}
      </div>
    </>
  )
}

type Skill = { slug: string; description: string; body: string }
type SkillDraft = { previous: string | null; name: string; description: string; body: string }

/// The bot's how-tos: SKILL.md files in its Library's .nova/skills, which
/// Nova loads like any project skill.
export function SkillsTab({ bot, onError, head }: { bot: Bot; onError: OnError; head?: ReactNode }) {
  const [skills, setSkills] = useState<Skill[] | null>(null)
  const [draft, setDraft] = useState<SkillDraft | null>(null)
  const load = () => act(onError, invoke<Skill[]>('bot_skills', { id: bot.id }).then(setSkills))
  useEffect(() => { void load() }, [])  // eslint-disable-line react-hooks/exhaustive-deps
  const save = () => {
    if (!draft) return
    void act(onError, invoke('bot_skill_save', { id: bot.id, ...draft }).then(() => { setDraft(null); return load() }))
  }
  return (
    <>
      <header className="pane-head">{head ?? <span>Skills</span>}
        {!draft && <button type="button" className="ghost" onClick={() => setDraft({ previous: null, name: '', description: '', body: '' })}>+ Add</button>}
      </header>
      <div className="bots-scroll">
        {draft && (
          <form className="bots-fields" onSubmit={(event) => { event.preventDefault(); save() }}>
            <label><span>Name</span><input value={draft.name} required maxLength={64} placeholder="Weekly report"
              onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
            <label><span>When to use it</span><input value={draft.description} maxLength={300} placeholder="When I ask for the weekly report"
              onChange={(e) => setDraft({ ...draft, description: e.target.value })} /></label>
            <label><span>Steps</span><textarea value={draft.body} required rows={8} placeholder={'1. …\n2. …'}
              onChange={(e) => setDraft({ ...draft, body: e.target.value })} /></label>
            <div className="approval-actions"><button type="submit" className="primary">Save</button>
              <button type="button" onClick={() => setDraft(null)}>Cancel</button></div>
          </form>
        )}
        {skills?.map((skill) => (
          <article key={skill.slug} className="bots-item">
            <strong>{skill.slug.replace(/-/g, ' ')}</strong>
            <p>{skill.description}</p>
            <span className="bots-actions">
              <button type="button" className="ghost" onClick={() => setDraft({ previous: skill.slug, name: skill.slug, description: skill.description, body: skill.body })}>Edit</button>
              <button type="button" className="ghost" onClick={() => {
                if (confirm(`Delete the skill ${skill.slug}?`)) void act(onError, invoke('bot_skill_delete', { id: bot.id, slug: skill.slug }).then(load))
              }}>Delete</button>
            </span>
          </article>
        ))}
        {skills && !skills.length && !draft && <p className="hint">
          No skills yet. Write down how you like something done, like “Prep for a sales call”, and {bot.name} follows it every time.</p>}
      </div>
    </>
  )
}

type MemoryFile = { name: string; text: string }

/// What Nova remembers for the bot, file by file: agent.md and its topics.
export function MemoryTab({ bot, onError, head }: { bot: Bot; onError: OnError; head?: ReactNode }) {
  const [files, setFiles] = useState<MemoryFile[] | null>(null)
  const [editing, setEditing] = useState<MemoryFile | null>(null)
  const load = () => act(onError, invoke<MemoryFile[]>('bot_memory', { id: bot.id }).then(setFiles))
  useEffect(() => { void load() }, [])  // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <>
      <header className="pane-head">{head ?? <span>Memory</span>}
        <button type="button" className="ghost" onClick={() => void load()}>Refresh</button></header>
      <div className="bots-scroll">
        {files?.map((file) => editing?.name === file.name ? (
          <form key={file.name} className="bots-fields" onSubmit={(event) => {
            event.preventDefault()
            void act(onError, invoke('bot_memory_save', { id: bot.id, name: editing.name, text: editing.text }).then(() => { setEditing(null); return load() }))
          }}>
            <label><span>{file.name}</span><textarea rows={12} value={editing.text}
              onChange={(e) => setEditing({ ...editing, text: e.target.value })} /></label>
            <div className="approval-actions"><button type="submit" className="primary">Save</button>
              <button type="button" onClick={() => setEditing(null)}>Cancel</button></div>
          </form>
        ) : (
          <details key={file.name} className="bots-item">
            <summary>{file.name}</summary>
            <pre>{file.text || '(empty)'}</pre>
            <span className="bots-actions">
              <button type="button" className="ghost" onClick={() => setEditing(file)}>Edit</button>
              {file.name !== 'agent.md' && <button type="button" className="ghost" onClick={() => {
                if (confirm(`Make ${bot.name} forget ${file.name}?`)) void act(onError, invoke('bot_memory_delete', { id: bot.id, name: file.name }).then(load))
              }}>Forget</button>}
            </span>
          </details>
        ))}
        {files && !files.length && <p className="hint">{bot.name} has not saved any memories yet.</p>}
      </div>
    </>
  )
}

type App = { slug: string; name: string; description: string; categories: string[]; noAuth: boolean }
/// The categories NovaBot showed as pills, by Composio's own names.
const PILLS: [string, string][] = [
  ['Productivity', 'productivity'], ['Communication', 'communication'], ['Code', 'developer tools'],
  ['Design', 'images & design'], ['Passwords', 'security & identity tools'],
]
const MODES: [PolicyMode | '', string][] = [['', 'Ask'], ['always_allow', 'Always allow'], ['blocked', 'Block']]

/// Composio's catalog: search it, browse by category, connect and disconnect,
/// and the per-action permissions approval cards remember.
export function AppsTab({ roster, onError, onSettings }: { roster: Roster; onError: OnError; onSettings: () => void }) {
  const [apps, setApps] = useState<App[] | null>(null)
  const [connected, setConnected] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('')  // '' all, 'connected', or a Composio category
  const [waiting, setWaiting] = useState<string | null>(null)
  const load = () => act(onError, invoke<{ apps: App[]; connected: string[] }>('composio_apps')
    .then((data) => { setApps(data.apps); setConnected(data.connected) }))
  useEffect(() => { if (roster.composio) void load() }, [roster.composio])  // eslint-disable-line react-hooks/exhaustive-deps
  const others = useMemo(() => [...new Set((apps ?? []).flatMap((app) => app.categories))]
    .filter((name) => !PILLS.some(([, id]) => id === name.toLowerCase())).sort(), [apps])

  if (!roster.composio) return (
    <>
      <header className="pane-head"><span>Connected apps</span></header>
      <p className="hint">Bots use Gmail, Calendar, Slack, GitHub and more through Composio. Add an API key to turn this on.</p>
      <div className="bots-scroll"><button type="button" className="primary" onClick={onSettings}>Open Connections</button></div>
    </>
  )
  const needle = query.trim().toLowerCase()
  const shown = (apps ?? []).filter((app) =>
    (category === 'connected' ? connected.includes(app.slug)
      : !category || app.categories.some((name) => name.toLowerCase() === category))
    && (!needle || app.name.toLowerCase().includes(needle) || app.slug.includes(needle) || app.description.toLowerCase().includes(needle)))
  const connect = (slug: string) => {
    setWaiting(slug)
    void act(onError, invoke<string>('composio_connect', { toolkit: slug }).then((url) => invoke('open_link', { url })))
  }
  return (
    <>
      <header className="pane-head"><span>Apps · {connected.length} connected</span>
        <button type="button" className="ghost" onClick={() => { setWaiting(null); void load() }}>Refresh</button></header>
      <div className="bots-scroll">
        <input className="rail-filter" value={query} placeholder="Search apps" aria-label="Search apps" onChange={(e) => setQuery(e.target.value)} />
        <div className="bots-pills" role="group" aria-label="App categories">
          {([['All', ''], ['Connected', 'connected'], ...PILLS] as [string, string][]).map(([label, id]) => (
            <button key={label} type="button" aria-pressed={category === id} onClick={() => setCategory(id)}>{label}</button>
          ))}
          <select aria-label="More categories" value={others.some((name) => name.toLowerCase() === category) ? category : ''}
            onChange={(e) => setCategory(e.target.value)}>
            <option value="">More…</option>
            {others.map((name) => <option key={name} value={name.toLowerCase()}>{name}</option>)}
          </select>
        </div>
        {apps === null && <p className="hint">Loading apps…</p>}
        {shown.slice(0, 80).map((app) => (
          <div key={app.slug} className="bots-app" title={app.description}>
            <span className="bots-app-text"><strong>{app.name}</strong><small>{app.description}</small></span>
            {connected.includes(app.slug)
              ? <button type="button" className="ghost" onClick={() => {
                  if (confirm(`Disconnect ${app.name}? Bots lose access to it.`)) void act(onError, invoke('composio_disconnect', { toolkit: app.slug }).then(load))
                }}>Disconnect</button>
              : app.noAuth ? <small>Built in</small>
              : <button type="button" className="ghost" onClick={() => connect(app.slug)}>{waiting === app.slug ? 'Waiting…' : 'Connect'}</button>}
          </div>
        ))}
        {apps && !shown.length && <p className="hint">{category === 'connected' ? 'No apps connected yet.' : 'No apps match.'}</p>}
        {waiting && <p className="hint">Finish connecting in your browser, then Refresh.</p>}
        <h3 className="bots-label">Action permissions</h3>
        {!Object.keys(roster.policies).length && <p className="hint">Every app action asks first. “Always allow” on a card lists the action here.</p>}
        {Object.entries(roster.policies).map(([slug, mode]) => (
          <label key={slug} className="bots-policy"><span>{slug.toLowerCase().replace(/_/g, ' ')}</span>
            <select value={mode} onChange={(e) => void act(onError, invoke('bot_policy_set', { slug, mode: e.target.value || null }))}>
              {MODES.map(([value, label]) => <option key={label} value={value}>{label}</option>)}
            </select></label>
        ))}
      </div>
    </>
  )
}

/// bot_save takes the whole draft; these cards change one field of it.
const saveBot = (bot: Bot, patch: Partial<Bot>) => invoke('bot_save', { draft: { ...bot, ...patch, room: bot.kind === 'room' } })

/// A group's members, with add and remove (a group keeps at least two).
export function MembersCard({ group, roster, onError }: { group: Bot; roster: Roster; onError: OnError }) {
  const agents = roster.bots.filter((bot) => bot.kind === 'agent')
  const out = agents.filter((bot) => !group.members.includes(bot.id))
  const set = (members: string[]) => void act(onError, saveBot(group, { members }))
  return (
    <div className="bots-members">
      <h3 className="bots-label">Members</h3>
      {group.members.map((id) => {
        const member = agents.find((bot) => bot.id === id)
        return (
          <div key={id} className="bots-member">
            {member && <BotAvatar shape={member.avatarShape} color={member.avatarColor} size={16} />}
            <span>{member?.name ?? 'A deleted bot'}{member?.label && <small> · {member.label}</small>}</span>
            <button type="button" className="ghost" disabled={group.members.length <= 2} aria-label={`Remove ${member?.name ?? id}`}
              onClick={() => set(group.members.filter((other) => other !== id))}>Remove</button>
          </div>
        )
      })}
      {out.length > 0 && (
        <select aria-label="Add a bot" value="" onChange={(e) => { if (e.target.value) set([...group.members, e.target.value]) }}>
          <option value="">+ Add a bot…</option>
          {out.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
        </select>
      )}
      <p className="hint">@mention a bot to ask just them; otherwise the group answers.</p>
    </div>
  )
}

const SPEEDS = [0.7, 0.85, 1, 1.15, 1.3, 1.5]

/// The bot's own read-aloud voice for calls, from the voices installed here.
export function VoiceCard({ bot, onError }: { bot: Bot; onError: OnError }) {
  const [voices, setVoices] = useState<SpeakVoice[]>([])
  useEffect(() => {
    void Promise.all([speakCatalog(), speakInstalled()])
      .then(([catalog, installed]) => setVoices(catalog.filter((voice) => installed.includes(voice.id))))
      .catch(() => {})
  }, [])
  return (
    <div className="bots-fields bots-voice">
      <h3 className="bots-label">Voice on calls</h3>
      <label><span>Voice</span>
        <select value={bot.voice ?? ''} onChange={(e) => void act(onError, saveBot(bot, { voice: e.target.value || null }))}>
          <option value="">Same as Settings</option>
          {voices.map((voice) => <option key={voice.id} value={voice.id}>{voice.name} · {voice.language.name}</option>)}
        </select></label>
      <label><span>Speed</span>
        <select value={bot.voiceSpeed ?? ''} onChange={(e) => void act(onError, saveBot(bot, { voiceSpeed: e.target.value ? Number(e.target.value) : null }))}>
          <option value="">Same as Settings</option>
          {SPEEDS.map((speed) => <option key={speed} value={speed}>{speed}×</option>)}
        </select></label>
      {!voices.length && <p className="hint">Install a voice in Settings, Voice, to give {bot.name} one of its own.</p>}
      <button type="button" className="ghost" onClick={() => void speakReply(`Hi, I'm ${bot.name}.`, { ...botSpeech(bot, loadPreferences()), speak: true })
        .then((error) => { if (error) onError(error) })}>Preview</button>
    </div>
  )
}
