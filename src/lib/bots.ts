import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

import { applyEvent, nextId, type ChatItem } from './chat.ts'
import type { AgentEvent } from './events'
import type { Preferences } from './settings'

/// Mirrors src-tauri/src/bots/store.rs.
export type Bot = {
  id: string; name: string; label: string; description: string; instructions: string
  avatarShape: string; avatarColor: string; model: string | null; sessionId: string | null
  generation: number; kind: 'agent' | 'room'; members: string[]; primary: boolean
  voice: string | null; voiceSpeed: number | null; autoApprove: boolean; createdAt: number
}
export type RoutineSpec =
  | { kind: 'once' }
  | { kind: 'daily'; time: string; weekdays: boolean }
  | { kind: 'every'; minutes: number }
  | { kind: 'webhook'; secret: string }
export type Routine = {
  id: string; botId: string; name: string; prompt: string; spec: RoutineSpec
  nextAt: number; enabled: boolean; createdAt: number; remember: boolean; onStart: boolean; check: string
}
export type RunStatus = 'running' | 'ok' | 'quiet' | 'failed' | 'missed'
export type Run = {
  id: string; routineId: string; botId: string; name: string; how: 'schedule' | 'startup' | 'manual' | 'webhook'
  status: RunStatus; startedAt: number; endedAt: number; summary: string
}
export type Task = { id: string; botId: string; title: string; state: 'working' | 'needs_input' | 'done'; note: string; updatedAt: number }
export type PolicyMode = 'always_allow' | 'needs_approval' | 'blocked'
export type Roster = {
  bots: Bot[]; routines: Routine[]; policies: Record<string, PolicyMode>; tasks: Task[]; runs: Run[]; hookPort: number; goals: string[]; running: string[]; composio: boolean
}
export type Card =
  | { id: string; type: 'approval'; title: string; asks: string[]; detail: string; status: string }
  | { id: string; type: 'connect'; toolkit: string; name: string; logo?: string; reason: string; status: string }
  | { id: string; type: 'question'; question: string; options: string[]; status: string }
export type Entry =
  | { kind: 'user'; text: string; from?: string | null; at: number }
  | { kind: 'event'; turn: string; event: AgentEvent }
  | { kind: 'post'; from: string; text: string; at: number }
  | { kind: 'card'; card: Card }
  | { kind: 'cardStatus'; id: string; status: string }

export type BotEvent =
  | { botId: string; entry: Entry }
  | { botId: string; turnId: string; event: AgentEvent }
  | { roster: true }

/// What waits on the owner across the team, and what routines last reported.
export type Need = {
  botId: string; botName: string; cardId: string | null; kind: 'approval' | 'question' | 'connect' | 'interrupt'
  title: string; detail: string; options: string[] | null
}
export type News = { runId: string; botId: string; botName: string; name: string; status: RunStatus; summary: string; at: number }
export type Inbox = { needs: Need[]; news: News[] }
export const INBOX_SEEN = 'nova.bots.inboxSeen'
/// How many things in the inbox the owner has not looked at: everything that
/// waits on them, plus results that came in after they last marked it read.
export function unreadCount(inbox: Inbox | null) {
  if (!inbox) return 0
  const seen = Number(localStorage.getItem(INBOX_SEEN) ?? 0)
  return inbox.needs.length + inbox.news.filter((item) => item.at > seen).length
}

export const loadInbox = () => invoke<Inbox>('bots_inbox')
export const listBots = () => invoke<Roster>('bots_list')
export const botRows = (id: string) => invoke<Entry[]>('bot_rows', { id })
export const sendToBot = (id: string, text: string, voice = false) => invoke<void>('bot_send', { id, text, voice })
export const onBotEvent = (handler: (event: BotEvent) => void) =>
  listen<BotEvent>('bot:event', ({ payload }) => handler(payload))

/// The transcript as the chat log shows it, plus the cards still waiting on
/// the owner. A resolved card becomes a one-line notice where it was.
export type View = { items: ChatItem[]; cards: Card[] }

const CARD_DONE: Record<string, string> = {
  allow: 'Allowed', always: 'Always allowed', deny: 'Declined', skipped: 'Skipped', connected: 'Connected',
}

function cardLabel(card: Card) {
  return card.type === 'approval' ? card.title : card.type === 'connect' ? `Connect ${card.name}` : card.question
}

export function fold(view: View, entry: Entry): View {
  switch (entry.kind) {
    case 'user': {
      // A spoken turn is still the owner talking; only other senders get a label.
      const text = entry.from && entry.from !== 'voice' ? `[${entry.from}] ${entry.text}` : entry.text
      // A question waits only until the next message, which is its answer.
      return { items: [...view.items, { id: nextId(), kind: 'user', text }], cards: view.cards.filter((card) => card.type !== 'question') }
    }
    case 'post':
      return { ...view, items: [...view.items, { id: nextId(), kind: 'assistant', text: entry.text, author: entry.from }] }
    case 'event': {
      // Nova names the bot's own replies after its agent (`bot-<id>`); the chat
      // already labels them with the bot's name.
      const event = entry.event.type === 'messageFinal' && /^bot[- ][0-9a-f]{16}$/i.test(entry.event.author ?? '')
        ? { ...entry.event, author: null } : entry.event
      return { ...view, items: applyEvent(view.items, event) }
    }
    case 'card':
      return { ...view, cards: [...view.cards.filter((card) => card.id !== entry.card.id), entry.card] }
    case 'cardStatus': {
      const card = view.cards.find((candidate) => candidate.id === entry.id)
      if (!card) return view
      const text = `${CARD_DONE[entry.status] ?? entry.status}: ${cardLabel(card)}`
      return {
        items: [...view.items, { id: nextId(), kind: 'notice', level: 'info', text }],
        cards: view.cards.filter((candidate) => candidate.id !== entry.id),
      }
    }
  }
}

export const foldAll = (entries: Entry[]): View => entries.reduce(fold, { items: [], cards: [] })

export function describeSpec(spec: RoutineSpec) {
  if (spec.kind === 'once') return 'Once'
  if (spec.kind === 'every') return `Every ${spec.minutes} min`
  if (spec.kind === 'webhook') return 'Webhook'
  return `${spec.weekdays ? 'Weekdays' : 'Daily'} at ${spec.time}`
}

/// The owner's speech settings with this bot's voice and pace on top.
export function botSpeech(bot: Bot | undefined, preferences: Preferences): Preferences {
  if (!bot?.voice && !bot?.voiceSpeed) return preferences
  return {
    ...preferences,
    speech: {
      ...preferences.speech,
      ...(bot.voice ? { destination: 'local' as const, model: bot.voice, speaker: 0 } : {}),
      ...(bot.voiceSpeed ? { speed: bot.voiceSpeed } : {}),
    },
  }
}

/// A computer failure in the owner's words. The raw message stays one click
/// away under Details.
export function explain(raw: string, name: string): { title: string; text: string } {
  const error = raw.toLowerCase()
  if (error.includes('insufficient disk') || error.includes('not enough disk')) {
    const need = raw.match(/needs about ([\d.]+ GiB)/)?.[1]
    const free = raw.match(/only ([\d.]+ GiB) is available/)?.[1]
    return {
      title: 'Not enough disk space',
      text: `The computer needs about ${need ?? 'a few GiB'} free on the drive that holds Cua's files${free ? ` (${free} free now)` : ''}. `
        + 'Free some space, or remove unused images with “cua cache prune”, then try again.',
    }
  }
  if (error.includes('whpx')) return {
    title: 'The virtual machine could not boot',
    text: 'Windows Hypervisor Platform stopped it while it started. Try again; if it keeps happening, Reset makes a new computer.',
  }
  if (error.includes('qemu is not available')) return {
    title: 'QEMU is not installed',
    text: 'Bot computers run in QEMU. Install it, add it to PATH, then restart Nova Desktop.',
  }
  if (error.includes('already starting')) return { title: 'Already starting', text: 'It is on its way up; this takes a minute or two.' }
  if (error.includes('deletion is incomplete')) return { title: 'A delete did not finish', text: 'Reset finishes it and makes a new computer.' }
  if (/not reachable|did not answer|process is not running|still starting/.test(error)) return {
    title: `${name}'s computer is not answering`,
    text: 'Its Nova process may be busy starting. Try again in a moment.',
  }
  return { title: 'The computer hit a problem', text: 'Try again. If it keeps failing, Reset makes a new computer; its files are lost.' }
}
