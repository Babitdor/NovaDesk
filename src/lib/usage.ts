import type { AgentId } from './settings'

/// Token counts the transcripts recorded, per harness. A task keeps the last
/// usage its harness reported, so this is "what tasks in this app last saw",
/// the only number available for harnesses without a readable log.
export type AppTally = { tasks: number; input: number; output: number }

export function tallyByAgent(chats: { agent?: AgentId; usage?: { input: number; output: number } }[]) {
  const tally: Partial<Record<AgentId, AppTally>> = {}
  for (const chat of chats) {
    if (!chat.agent || !chat.usage) continue
    const entry = tally[chat.agent] ??= { tasks: 0, input: 0, output: 0 }
    entry.tasks += 1
    entry.input += chat.usage.input
    entry.output += chat.usage.output
  }
  return tally
}

export function formatCount(value: number) {
  if (value >= 1e9) return (value / 1e9).toFixed(value >= 1e10 ? 0 : 1) + 'B'
  if (value >= 1e6) return (value / 1e6).toFixed(value >= 1e7 ? 0 : 1) + 'M'
  if (value >= 1e3) return (value / 1e3).toFixed(value >= 1e4 ? 0 : 1) + 'k'
  return String(value)
}

export function formatCost(value: number | null) {
  if (value === null) return null
  return value < 0.01 && value > 0 ? '<$0.01' : '$' + value.toFixed(2)
}

/// "in 3h 20m", "in 2d 4h"; null when the reset is unknown or already past.
export function resetsIn(resetsAt: number | null, now: number) {
  if (resetsAt === null) return null
  const seconds = resetsAt - Math.floor(now / 1000)
  if (seconds <= 0) return null
  const days = Math.floor(seconds / 86400), hours = Math.floor(seconds % 86400 / 3600), minutes = Math.floor(seconds % 3600 / 60)
  if (days) return `in ${days}d ${hours}h`
  if (hours) return `in ${hours}h ${minutes}m`
  return `in ${Math.max(1, minutes)}m`
}
