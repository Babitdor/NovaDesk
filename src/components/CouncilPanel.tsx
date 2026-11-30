import { useEffect, useId, useRef, useState } from 'react'

import {
  COUNCIL_REVIEWER_CHOICES, COUNCIL_ROUND_CHOICES, COUNCIL_TARGET_CHOICES, type CouncilSettings,
} from '../lib/council'

function Scales() {
  return <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
    <path d="M8 2.2v11.3M4.8 13.8h6.4M3 4.6h10" />
    <path d="M3 4.6 1.1 9.2a2 2 0 0 0 3.8 0zM13 4.6l-1.9 4.6a2 2 0 0 0 3.8 0z" />
  </svg>
}

function Segments<Value extends string | number>({ label, value, choices, show, onChange }: {
  label: string; value: Value; choices: readonly Value[]; show: (choice: Value) => string; onChange: (choice: Value) => void
}) {
  return <div className="council-segments" role="radiogroup" aria-label={label}>
    {choices.map((choice) => <button key={String(choice)} type="button" role="radio" aria-checked={choice === value}
      onClick={() => onChange(choice)}>{show(choice)}</button>)}
  </div>
}

/// The composer's Council control: a scales button that opens one panel holding the
/// switch and the three settings. Turning Council on starts a team for the task, and
/// whatever is chosen here is what every council uses from then on.
export function CouncilPanel({ on, settings, disabled, onToggle, onSettings }: {
  on: boolean
  settings: CouncilSettings
  disabled: boolean
  onToggle: (on: boolean) => void
  onSettings: (patch: Partial<CouncilSettings>) => void
}) {
  const id = useId()
  const panel = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (disabled && panel.current?.matches(':popover-open')) panel.current.hidePopover()
  }, [disabled])
  return <>
    <button type="button" className="ghost composer-picker-trigger council-trigger" data-on={on} disabled={disabled}
      aria-label={`Council: ${on ? 'on' : 'off'}`} title={on ? 'Council is on' : 'Council: reviewers approve the work before it is reported finished'}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={id} popoverTarget={id}>
      <Scales />
    </button>
    <div ref={panel} id={id} className="composer-menu council-menu" popover="auto" role="dialog" aria-label="Council"
      onToggle={(event) => setOpen(event.newState === 'open')}>
      <header className="council-head">
        <strong>Council</strong>
        <button type="button" role="switch" aria-checked={on} aria-label="Council" className="council-switch"
          onClick={() => onToggle(!on)}><span /></button>
      </header>
      <p className="council-note">Reviewers score the work until all reach your target. Starts a team; these become your defaults.</p>
      <h4>Target score</h4>
      <Segments label="Target score" value={settings.targetScore} choices={COUNCIL_TARGET_CHOICES}
        show={(score) => score.toFixed(1)} onChange={(targetScore) => onSettings({ targetScore })} />
      <h4>Max rounds</h4>
      <Segments label="Max rounds" value={settings.maxRounds} choices={COUNCIL_ROUND_CHOICES}
        show={String} onChange={(maxRounds) => onSettings({ maxRounds })} />
      <h4>Reviewers</h4>
      <Segments label="Reviewers" value={settings.reviewers} choices={COUNCIL_REVIEWER_CHOICES}
        show={(count) => count === 'auto' ? 'Auto' : String(count)} onChange={(reviewers) => onSettings({ reviewers })} />
      <label className="council-start">
        <input type="checkbox" checked={settings.startNew} onChange={(event) => onSettings({ startNew: event.target.checked })} />
        Start new threads with Council on
      </label>
    </div>
  </>
}
