import type { ChatItem } from './chat.ts'
import { CREW } from './crew.ts'

/// A task as Markdown: what was asked, what was answered, and which tools ran in
/// between. Reasoning, streaming previews and tool output stay out — they are
/// the noise a person pastes a transcript to get away from.
export function transcriptMarkdown(title: string, items: readonly ChatItem[], assistant = 'Assistant'): string {
  let body = ''
  let inToolList = false
  for (const item of items) {
    let block = ''
    let isTool = false
    switch (item.kind) {
      case 'user': block = `## You\n\n${item.text}`; break
      case 'assistant':
        if (!item.provisional && item.text.trim()) {
          block = `## ${item.author ?? (item.speaker ? CREW[item.speaker.role].name : assistant)}\n\n${item.text}`
        }
        break
      case 'tool':
        block = `- \`${item.label.replaceAll('`', "'")}\`${item.ok === false ? ' (failed)' : ''}`
        isTool = true
        break
      case 'notice': block = `> ${item.text}`; break
      case 'error': block = `> **Error:** ${item.text}`; break
      case 'thinking': break
    }
    if (!block) continue
    // Consecutive tool lines read as one list; everything else is its own paragraph.
    body += (body ? (isTool && inToolList ? '\n' : '\n\n') : '') + block
    inToolList = isTool
  }
  return `# ${title}\n\n${body}\n`
}
