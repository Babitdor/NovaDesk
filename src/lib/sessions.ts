import { recoverTeamRun } from './teamSchedule.ts'
import { applyEvent, type ChatItem } from './chat.ts'
import type { AgentEvent } from './events'
import type { AgentId } from './settings'
import type { CrewMode, CrewSpeaker, TeamRun } from './crew'

/// One conversation, and the only unit the shell switches between.
///
/// `items` is exactly what the transcript renders, so history and screen can
/// never disagree; `state` is the one field that is not history — it is what the
/// list stamps while a turn is in flight.
export type Chat = {
  id: string
  title: string
  createdAt: number
  items: ChatItem[]
  state: 'idle' | 'running'
  /// Where the card sits on the board. Optional because the board arrived after
  /// the first saved sessions, so an unset column is derived rather than trusted.
  column?: Column
  /// Pinned chats sort to the top of the rail; nothing else about them changes.
  pinned?: boolean
  workspace?: string
  agent?: AgentId
  crew?: CrewMode
  /// Council is on for this task: a @team run cannot report until reviewers approve.
  council?: boolean
  model?: string | null
  effort?: string
  connectionId?: string
  session?: string
  /// The reply style (`mode:level`) this task's harness session was last told, so
  /// the full skill is sent once and later turns carry a one-line reminder.
  compressionSent?: string
  usage?: { input: number; output: number }
  /// The latest @team run: live stage statuses for the pipeline strip, and the
  /// handoff context a retry of failed stages needs. Replaced by each new run.
  teamRun?: TeamRun
}

/// The board's columns, in the order they are read: what is not started, what is
/// in flight, what is finished. A saved `column` wins; without one the task's
/// own state answers, so a session written before the board still lands somewhere
/// sensible instead of in a fourth bucket named "unknown".
export const COLUMNS = ['todo', 'doing', 'done'] as const

export type Column = (typeof COLUMNS)[number]

export function boardColumn(chat: Chat): Column {
  if (chat.column) return chat.column
  if (chat.state === 'running') return 'doing'
  return chat.items.length ? 'done' : 'todo'
}

const KEY = 'nova.chats.v1'

/// History is a convenience, not an archive: past a few dozen chats and a few
/// hundred items a session stops being something a person scrolls, and an
/// unbounded store would only turn the save into a quota error.
export const MAX_CHATS = 25
export const MAX_ITEMS = 400

export const createChat = (): Chat => ({
  id: crypto.randomUUID(),
  title: 'New task',
  createdAt: Date.now(),
  items: [],
  state: 'idle',
})

/// A task the user starts: a team with Council already on when the panel's
/// "start new threads with Council on" default says so.
export const startChat = (council: boolean): Chat => council ? { ...createChat(), crew: 'team', council: true } : createChat()

/// A fork is a task of its own that starts from one entry of another: the
/// transcript is copied through the entry it was forked at, and the harness
/// session comes along, so the branch inherits the conversation the agent was
/// already having. From the fork point the two tasks diverge — nothing is shared
/// but the text, and a pinned flag or a finished team run belongs to the parent.
export function forkChat(chat: Chat, itemId: string): Chat {
  const at = chat.items.findIndex((item) => item.id === itemId)
  return {
    ...createChat(),
    title: chat.title,
    items: at === -1 ? chat.items : chat.items.slice(0, at + 1),
    column: chat.column,
    workspace: chat.workspace,
    agent: chat.agent,
    crew: chat.crew,
    council: chat.council,
    model: chat.model,
    effort: chat.effort,
    connectionId: chat.connectionId,
    session: chat.session,
    compressionSent: chat.compressionSent,
    usage: chat.usage,
  }
}

export function taskModel(chat: Chat, configured?: string): string | undefined {
  if (chat.model !== undefined) return chat.model ?? undefined
  if (chat.agent && chat.items.length) return undefined
  return configured?.trim() || undefined
}

/// A chat is named by the first thing asked of it: that is the only title the
/// user would recognise in a list they wrote themselves.
export function titleFromPrompt(prompt: string): string {
  const line = prompt.trim().split('\n')[0]?.trim() ?? ''
  if (!line) return 'New task'
  return line.length > 48 ? `${line.slice(0, 48)}…` : line
}

/// A list of tasks is scanned, not read: the stamp is the coarse distance, and a
/// live turn is the only state worth a word. The rail and the board share it.
export function stamp(chat: Chat): string {
  if (chat.state === 'running') return 'live'
  const minutes = Math.round((Date.now() - chat.createdAt) / 60000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `${hours}h` : `${Math.round(hours / 24)}d`
}

/// Folds a backend event into the chat that started the turn.
///
/// Events arrive on a per-turn channel, so the chat id has to travel with the
/// subscriber — never be read from whatever the user is looking at when the
/// delta lands, or a slow turn would write into the wrong transcript.
export function routeEvent(chats: Chat[], chatId: string, event: AgentEvent, speaker?: CrewSpeaker): Chat[] {
  return chats.map((chat) => {
    if (chat.id !== chatId) return chat
    const items = applyEvent(chat.items, event, speaker)
    return {
      ...chat,
      ...(event.type === 'session' && !speaker ? { session: event.id } : {}),
      ...(event.type === 'usage' ? { usage: { input: event.input, output: event.output } } : {}),
      items: items.length > MAX_ITEMS ? items.slice(-MAX_ITEMS) : items,
      // A TurnError can arrive with no TurnFinished behind it (a turn that never
      // started), so it has to clear the stamp too.
      state: !speaker && (event.type === 'turnFinished' || event.type === 'turnError') ? 'idle' : chat.state,
    }
  })
}

/// Restores what the last run wrote. A persisted `running` is a turn that died
/// with the process, so it is normalised on the way in rather than trusted.
export function load(): Chat[] {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(isChat)
      .slice(0, MAX_CHATS)
      .map((chat) => ({
        ...chat,
        state: 'idle' as const,
        teamRun: chat.teamRun && Array.isArray(chat.teamRun.stages) ? recoverTeamRun(chat.teamRun) : undefined,
        // An unknown column is dropped rather than invented: `boardColumn`
        // derives it from the task itself, which is truer than a stored guess.
        column: COLUMNS.includes(chat.column as Column) ? chat.column : undefined,
        items: chat.items.slice(-MAX_ITEMS).map((item:ChatItem) => item.kind === 'thinking' ? { ...item, active:false }
          : item.kind === 'tool' && item.ok === undefined ? { ...item, finished:true } : item),
      }))
  } catch {
    // Corrupt history is not a startup error: an empty list beats a blank window.
    return []
  }
}

export function save(chats: Chat[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(chats.slice(0, MAX_CHATS).map((chat) => ({
      ...chat,
      items: chat.items.filter((item) => item.kind !== 'assistant' || !item.provisional),
    }))))
  } catch {
    // Quota or a blocked store: the transcript on screen is still correct, and
    // losing the next restore is better than interrupting the turn.
  }
}

function isChat(value: unknown): value is Chat {
  if (typeof value !== 'object' || value === null) return false
  const chat = value as Chat
  return (
    typeof chat.id === 'string' &&
    typeof chat.title === 'string' &&
    typeof chat.createdAt === 'number' &&
    Array.isArray(chat.items)
  )
}
