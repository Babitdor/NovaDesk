import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

import { applyEvent, nextId, type ChatItem } from './chat.ts'
import type { AgentEvent } from './events'

/// Mirrors src-tauri/src/bots/store.rs.
export type Bot = {
  id: string; name: string; label: string; description: string; instructions: string
  avatarShape: string; avatarColor: string; model: string | null; sessionId: string | null
  generation: number; kind: 'agent' | 'room'; members: string[]; primary: boolean
  voice: string | null; createdAt: number
}
export type RoutineSpec =
  | { kind: 'once' }
  | { kind: 'daily'; time: string; weekdays: boolean }
  | { kind: 'every'; minutes: number }
export type Routine = {
  id: string; botId: string; name: string; prompt: string; spec: RoutineSpec
  nextAt: number; enabled: boolean; createdAt: number
}
export type PolicyMode = 'always_allow' | 'needs_approval' | 'blocked'
export type Roster = {
  bots: Bot[]; routines: Routine[]; policies: Record<string, PolicyMode>; running: string[]; composio: boolean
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
      const text = entry.from ? `[${entry.from}] ${entry.text}` : entry.text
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
  return `${spec.weekdays ? 'Weekdays' : 'Daily'} at ${spec.time}`
}
