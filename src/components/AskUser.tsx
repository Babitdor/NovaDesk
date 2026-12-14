import { useId, useState } from 'react'

import { answerFor, type Question, type QuestionAnswer } from '../lib/questions'
import { Markdown } from './Markdown'

/// An agent's ask_user question, shown where the composer's approvals go. The
/// answer goes straight back to the waiting tool call.
export function AskUser({ question, agent, onAnswer }: {
  question: Question
  agent: string
  onAnswer: (answer: QuestionAnswer | null) => void
}) {
  const [selected, setSelected] = useState<number[]>([])
  const [text, setText] = useState('')
  const title = useId()
  const reply = answerFor(question, selected, text)
  const toggle = (index: number) => setSelected((current) => question.multiple
    ? current.includes(index) ? current.filter((entry) => entry !== index) : [...current, index]
    : current[0] === index ? [] : [index])
  return (
    <form className="approval approval-input ask-user" aria-labelledby={title} onSubmit={(event) => {
      event.preventDefault()
      if (reply.answer) onAnswer(reply)
    }}>
      <div className="ask-user-body">
      <small className="ask-user-from">{agent} asks</small>
      {/* A div, not an h2: the question is Markdown, and block content (code, lists)
          inside a heading inherits the 22px display face and breaks the layout. */}
      <div id={title} role="heading" aria-level={2} className="ask-user-question"><Markdown text={question.question} /></div>
      {question.options.length > 0 && <div className="approval-options" role="group"
        aria-label={question.multiple ? 'Choose any that apply' : 'Choose one'}>
        {question.options.map((option, index) => (
          <label className="approval-option" key={index}>
            <input type={question.multiple ? 'checkbox' : 'radio'} name={'ask-' + question.id}
              checked={selected.includes(index)} onChange={() => toggle(index)}
              onClick={() => { if (!question.multiple && selected[0] === index) setSelected([]) }} />
            <span>{option}</span>
          </label>
        ))}
      </div>}
      {question.allowFreeText && <label className="approval-field">
        {question.options.length ? (question.multiple ? 'Add something else' : 'Or answer in your own words') : 'Answer'}
        <textarea value={text} maxLength={8000} rows={2} autoFocus={!question.options.length}
          onChange={(event) => {
            setText(event.target.value)
            if (!question.multiple && event.target.value.trim()) setSelected([])
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && reply.answer) {
              event.preventDefault()
              onAnswer(reply)
            }
          }} />
      </label>}
      </div>
      <div className="approval-actions">
        <button type="submit" className="approve" disabled={!reply.answer}>Answer</button>
        <button type="button" onClick={() => onAnswer(null)}>Skip</button>
      </div>
    </form>
  )
}
