/// The Tasks | Bots switch at the top of the rail. Both rails render it in the
/// same place, so switching keeps the eye where it was.
export function RailMode({ mode, onChange }: { mode: 'tasks' | 'bots'; onChange: () => void }) {
  return (
    <div className="rail-mode" role="tablist" aria-label="Workspace">
      {(['tasks', 'bots'] as const).map((name) => (
        <button key={name} type="button" role="tab" aria-selected={mode === name}
          className={mode === name ? 'is-on' : undefined}
          onClick={() => { if (mode !== name) onChange() }}>
          {name === 'tasks' ? 'Tasks' : 'Bots'}
        </button>
      ))}
    </div>
  )
}
