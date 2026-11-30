import { COMPRESSION_MODES, levelsFor, type Compression, type CompressionLevel, type CompressionMode } from '../lib/compression'
import { ComposerPicker } from './ComposerPicker'

/// Two squeezing chevrons: the more levels are lit, the harder the squeeze.
function CompressionIcon({ level }: { level: number }) {
  return <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
    <path d="m3 3 5 3.5L13 3" opacity={level > 0 ? 1 : 0.5} />
    <path d="m3 13 5-3.5L13 13" opacity={level > 0 ? 1 : 0.5} />
    {level > 0 && <path d="M5.5 8h5" />}
    {level > 1 && <path d="M6.7 6.6v2.8M9.3 6.6v2.8" />}
    {level > 2 && <path d="M8 5.6v4.8" />}
  </svg>
}

/// "caveman:full" is one menu value so the existing single-choice picker can
/// carry both knobs; the setting itself stays two fields.
const id = ({ mode, level }: Compression) => mode === 'off' ? 'off' : `${mode}:${level}`

export function CompressionPicker({ value, onChange }: { value: Compression; onChange: (value: Compression) => void }) {
  const options = [
    { id: 'off', label: 'Compression off', detail: 'Normal replies.', icon: <CompressionIcon level={0} /> },
    ...COMPRESSION_MODES.filter(({ id }) => id !== 'off').flatMap((mode) => levelsFor(mode.id).map((level, at) => ({
      id: `${mode.id}:${level.id}`, label: `${mode.label} · ${level.label}`, detail: level.detail,
      icon: <CompressionIcon level={at + 1} />,
    }))),
  ]
  return <ComposerPicker name="compression" label="Reply compression" value={id(value)}
    options={options} onChange={(next) => {
      const [mode, level] = next.split(':') as [CompressionMode, CompressionLevel | undefined]
      // Turning it off keeps the last level, so switching back on lands where it was.
      onChange({ mode, level: level ?? value.level })
    }} />
}
