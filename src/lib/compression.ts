/// Reply compression: the official caveman and ponytail skills, put in front of a
/// prompt so the agent answers with fewer tokens. It is harness-agnostic on
/// purpose — every harness already takes a prompt, and none shares a
/// system-prompt channel.
///
/// The skill text is upstream's, unmodified (see compression-skills.ts). Both skills
/// say they stay on for the whole session, so the full text goes out once per
/// session and every later turn carries a one-line reminder instead.
///
/// The transcript keeps what the user typed; only the text sent to the agent
/// carries the skill.
import { SKILLS } from './compression-skills.ts'

export const COMPRESSION_MODES = [
  { id: 'off', label: 'Off', detail: 'Normal replies.' },
  { id: 'caveman', label: 'Caveman', detail: 'Terse voice: answer first, no filler, every technical fact kept.' },
  { id: 'ponytail', label: 'Ponytail', detail: 'Lazy senior dev: the smallest change that fully solves the task.' },
] as const

export type CompressionMode = typeof COMPRESSION_MODES[number]['id']
export type CompressionLevel = 'lite' | 'full' | 'ultra' | 'wenyan'
export type Compression = { mode: CompressionMode; level: CompressionLevel }

/// The levels are the skills upstream publishes, not a shared scale: caveman is
/// the voice (`caveman`), its maximum (`ultracave`) and Classical Chinese
/// (`megacave`); ponytail has lite, full and ultra.
export const COMPRESSION_LEVELS: Record<Exclude<CompressionMode, 'off'>, readonly { id: CompressionLevel; label: string; detail: string }[]> = {
  caveman: [
    { id: 'full', label: 'Full', detail: 'The caveman voice.' },
    { id: 'ultra', label: 'Ultra', detail: 'Ultracave: fragments, each fact once.' },
    { id: 'wenyan', label: 'Wenyan', detail: 'Megacave: Classical Chinese, fewer characters.' },
  ],
  ponytail: [
    { id: 'lite', label: 'Lite', detail: 'Builds what was asked, names the smaller option.' },
    { id: 'full', label: 'Full', detail: 'The default: smallest complete change.' },
    { id: 'ultra', label: 'Ultra', detail: 'Also questions parts of the request.' },
  ],
}

export const defaultCompression: Compression = { mode: 'off', level: 'full' }

export const levelsFor = (mode: CompressionMode) => mode === 'off' ? [] : COMPRESSION_LEVELS[mode]

const ALL_LEVELS: readonly unknown[] = ['lite', 'full', 'ultra', 'wenyan']

/// A level only means something inside its own mode; anything else becomes that
/// mode's default instead of an instruction nobody published. Off has no levels
/// to check, so it keeps the last one chosen and turning it back on lands there.
export function fitLevel(mode: CompressionMode, level: unknown): CompressionLevel {
  const known = ALL_LEVELS.includes(level) ? level as CompressionLevel : 'full'
  return mode === 'off' ? known : levelsFor(mode).find(({ id }) => id === level)?.id ?? 'full'
}

const keyOf = ({ mode, level }: Compression) => mode === 'off' ? undefined : `${mode}:${level}`

function skillFor({ mode, level }: Compression): string {
  if (mode === 'caveman') return level === 'ultra' ? SKILLS.ultracave : level === 'wenyan' ? SKILLS.megacave : SKILLS.caveman
  return `${SKILLS.ponytail}\n\nActive level: ${level}.`
}

/// The skill, framed so the agent knows where it came from and where it ends.
export const compressionDirective = (compression: Compression): string => compression.mode === 'off' ? ''
  : `[Reply style: ${compression.mode}, ${compression.level}] Follow this skill for your replies in this task:\n\n${skillFor(compression)}\n\n[End of reply style]`

const reminder = ({ mode, level }: Compression) => `[Reply style still on: ${mode}, ${level}. Keep following the ${mode} skill.]`
const stop = '[Reply style off: stop caveman, stop ponytail. Reply normally.]'

/// What a turn sends, and what to remember about it. `sent` is the style this
/// session was last told (`mode:level`); `fresh` is a session with no memory of
/// any earlier turn. Slash commands and blank prompts pass through untouched: a
/// directive in front of `/model` would turn it into a sentence.
export function compressedPrompt(
  prompt: string, compression: Compression, sent: string | undefined, fresh: boolean,
): { prompt: string; sent: string | undefined } {
  if (!prompt.trim() || prompt.trimStart().startsWith('/')) return { prompt, sent }
  const key = keyOf(compression)
  if (!key) return sent ? { prompt: `${stop}\n\n${prompt}`, sent: undefined } : { prompt, sent }
  const lead = key === sent && !fresh ? reminder(compression) : compressionDirective(compression)
  return { prompt: `${lead}\n\n${prompt}`, sent: key }
}

/// For a turn with no session to remember it (a team stage): always the full skill.
export const withCompression = (prompt: string, compression: Compression) =>
  compressedPrompt(prompt, compression, undefined, true).prompt

export function describeCompression({ mode, level }: Compression): string {
  return mode === 'off' ? 'Reply compression is off.' : `Reply compression: ${mode}, ${level}.`
}

/// `/compress caveman ultra`, `/compress ultra`, `/compress off`. Words may come
/// in either order; a missing word keeps what is set. A level has to exist in the
/// mode it lands in (`/compress caveman lite` does not), and unknown words reject
/// the whole command, so a typo never silently half-applies.
export function parseCompression(args: string | undefined, current: Compression): Compression | null {
  let { mode, level } = current
  let named = false
  for (const word of (args ?? '').toLowerCase().split(/\s+/).filter(Boolean)) {
    if (COMPRESSION_MODES.some(({ id }) => id === word)) {
      const next = word as CompressionMode
      // Naming a mode keeps the current level when that mode has it, else its default.
      if (next !== 'off' && !named) level = fitLevel(next, level)
      mode = next
      named = true
    } else if (word === 'lite' || word === 'full' || word === 'ultra' || word === 'wenyan') {
      level = word
    } else return null
  }
  if (mode !== 'off' && !levelsFor(mode).some(({ id }) => id === level)) return null
  return { mode, level }
}

/// Stored values are untrusted: anything unknown falls back to the default.
export function migrateCompression(value: unknown): Compression {
  const stored = (value && typeof value === 'object' ? value : {}) as Partial<Record<keyof Compression, unknown>>
  const mode = COMPRESSION_MODES.find(({ id }) => id === stored.mode)?.id ?? defaultCompression.mode
  return { mode, level: fitLevel(mode, stored.level) }
}
