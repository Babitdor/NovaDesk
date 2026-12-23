import { useLayoutEffect, useRef, useState } from 'react'
import { skillText } from '../lib/activity'
import type { ChatItem } from '../lib/chat'
import { speakerName } from '../lib/crew'
import { Markdown } from './Markdown'

/// "Loaded skill · name" in the transcript; the button opens what the skill says.
export function SkillLoad({ name, item }: { name:string; item:Extract<ChatItem, { kind:'tool' }> }) {
  const [open, setOpen] = useState(false)
  const state = item.ok === undefined ? item.finished ? 'Interrupted' : 'Loading…' : item.ok ? '' : 'Failed'
  return <>
    <button type="button" className="skill-load" onClick={() => setOpen(true)} aria-haspopup="dialog">
      <span className="skill-load-glyph" aria-hidden="true">✦</span>
      <span>{item.speaker ? speakerName(item.speaker) + ' · ' : ''}Loaded skill ·</span>
      <strong>{name}</strong>
      {state && <span className={item.ok === false ? 'tool-state is-failed' : 'tool-state'}>{state}</span>}
    </button>
    {open && <SkillDialog name={name} item={item} onClose={() => setOpen(false)} />}
  </>
}

function SkillDialog({ name, item, onClose }: { name:string; item:Extract<ChatItem, { kind:'tool' }>; onClose:() => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => { dialog.current?.showModal() }, [])
  const text = skillText(item.output ?? '').trim()
  // Claude Code's Skill tool answers "Launching skill: …" and puts the text in
  // the model's context directly, so there may be nothing more to show.
  const thin = !text || /^Launching skill/i.test(text)
  return <dialog ref={dialog} className="skill-dialog" aria-label={`Skill ${name}`} {...{ closedby:'any' }} onClose={onClose}>
    <header>
      <strong>{name}</strong>
      <button type="button" className="ghost" onClick={() => dialog.current?.close()}>Close</button>
    </header>
    <div className="skill-dialog-body">
      {item.ok === false ? <pre className="tool-output">{text || 'The skill could not be loaded.'}</pre>
        : thin ? <p className="skill-dialog-empty">{text ? text + '. ' : ''}This harness loaded the skill's text straight into the agent, so it isn't in the chat.</p>
        : <Markdown text={text} />}
    </div>
  </dialog>
}
