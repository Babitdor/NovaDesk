/// A question an agent asked through the ask_user tool. Rust validated the
/// shape; this is the page's own guard, because the bridge is a boundary.
export type Question = {
  id: string
  chatId: string
  turnId: string | null
  question: string
  options: string[]
  multiple: boolean
  allowFreeText: boolean
}

export type QuestionAnswer = { answer: string; selected: string[]; skipped: boolean; note?: string }

export function parseQuestion(args: Record<string, unknown>, fallbackChat: string, id: string): Question {
  const question = typeof args.question === 'string' ? args.question.trim().slice(0, 2000) : ''
  if (!question) throw new Error('question is required')
  const options = Array.isArray(args.options)
    ? args.options.filter((option): option is string => typeof option === 'string' && option.trim() !== '')
      .map((option) => option.trim().slice(0, 200)).slice(0, 8)
    : []
  const allowFreeText = args.allowFreeText !== false || options.length === 0
  return {
    id,
    chatId: typeof args.chatId === 'string' && args.chatId ? args.chatId : fallbackChat,
    turnId: typeof args.turnId === 'string' && args.turnId ? args.turnId : null,
    question, options, allowFreeText,
    multiple: args.multiple === true && options.length > 1,
  }
}

/// What the agent reads back. `answer` is one line a model can quote; the
/// chosen options travel separately so it never has to parse them out.
export function answerFor(question: Question, selected: number[], text: string): QuestionAnswer {
  const chosen = selected.filter((index) => index >= 0 && index < question.options.length)
    .slice(0, question.multiple ? question.options.length : 1)
    .map((index) => question.options[index])
  const typed = question.allowFreeText ? text.trim().slice(0, 8000) : ''
  return { answer: [...chosen, typed].filter(Boolean).join('; '), selected: chosen, skipped: false }
}

export const skipped = (note: string): QuestionAnswer => ({ answer: '', selected: [], skipped: true, note })
