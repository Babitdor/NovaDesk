import type { ChatItem } from './chat'

export type SubagentStatus = 'running' | 'finished' | 'failed' | 'stopped'

export type Subagent = {
  id: string
  label: string
  status: SubagentStatus
  /// The last few lines it reported while working.
  preview: string
  /// Everything it streamed, then its final output when there is one.
  detail: string
}

const PREFIX = 'subagent:'

/// Subagent rows of the latest turn, read from the transcript. Harnesses report
/// them as `subagentTask`/`subagentPreview` events (Nova natively, Claude Code's
/// Task tool through the adapter), which chat.ts folds into tool rows whose
/// call id carries the `subagent:` prefix.
export function subagentsOf(items: ChatItem[], live: boolean, lines = 4): Subagent[] {
  const start = items.findLastIndex((item) => item.kind === 'user' && !item.steered) + 1
  const rows: Subagent[] = []
  for (const item of items.slice(start)) {
    if (item.kind !== 'tool' || !item.callId.includes(PREFIX)) continue
    const stream = (item.stream ?? '').trim()
    const status: SubagentStatus = item.ok === false ? 'failed'
      : item.ok === true ? 'finished'
        : live && !item.finished ? 'running' : 'stopped'
    rows.push({
      id: item.callId,
      label: item.label,
      status,
      preview: stream.split('\n').filter((line) => line.trim()).slice(-lines).join('\n'),
      detail: [stream, item.output?.trim()].filter(Boolean).join('\n\n— result —\n'),
    })
  }
  return rows
}

export function subagentSummary(rows: Subagent[]) {
  const running = rows.filter((row) => row.status === 'running').length
  const done = rows.length - running
  return [running && `${running} running`, done && `${done} done`].filter(Boolean).join(' · ')
}
