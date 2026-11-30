/// Council: a team run may not report its work as finished until reviewers
/// have judged it. The lead picks the reviewers and gives each one a lens (one
/// concern to judge); each scores the work out of ten; a score below the target
/// sends the lead back to fix what was flagged, then another round convenes.
///
/// The gate is code, not a prompt. `runCouncil` is awaited before the reporting
/// stage can start, and it only resolves `approved` from scores the app parsed
/// itself: a missing, malformed or failed review counts as 0, so the lead cannot
/// talk its way past a reviewer by saying nothing.

export type CouncilSettings = {
  /// Every reviewer must score at least this, out of 10.
  targetScore: number
  /// Review-and-revise rounds before the run stops unapproved.
  maxRounds: number
  /// How many reviewers; auto lets the lead decide.
  reviewers: 'auto' | number
  /// New tasks start with Council already on (as a team).
  startNew: boolean
}

export const DEFAULT_COUNCIL: CouncilSettings = { targetScore: 9, maxRounds: 10, reviewers: 'auto', startNew: false }
export const COUNCIL_TARGET_RANGE = [7, 10] as const
export const COUNCIL_ROUNDS_RANGE = [1, 25] as const
export const COUNCIL_MAX_REVIEWERS = 8
/// What the composer's panel offers; the settings pane accepts anything in range.
export const COUNCIL_TARGET_CHOICES = [7, 8, 8.5, 9, 9.5, 10] as const
export const COUNCIL_ROUND_CHOICES = [3, 5, 10, 25] as const
export const COUNCIL_REVIEWER_CHOICES = ['auto', 2, 3, 4, 5] as const

const clamp = (value: unknown, [min, max]: readonly [number, number], fallback: number, step = 1) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value / step) * step)) : fallback

/// Stored values are untrusted: anything out of range is pulled back in. Scores
/// move in half points, so 8.5 and 9.5 are targets and 8.7 is not.
export function migrateCouncil(value: unknown): CouncilSettings {
  const stored = (value && typeof value === 'object' ? value : {}) as Partial<Record<keyof CouncilSettings, unknown>>
  return {
    targetScore: clamp(stored.targetScore, COUNCIL_TARGET_RANGE, DEFAULT_COUNCIL.targetScore, 0.5),
    maxRounds: clamp(stored.maxRounds, COUNCIL_ROUNDS_RANGE, DEFAULT_COUNCIL.maxRounds),
    reviewers: stored.reviewers === 'auto' || stored.reviewers === undefined
      ? 'auto' : clamp(stored.reviewers, [1, COUNCIL_MAX_REVIEWERS], 3),
    startNew: stored.startNew === true,
  }
}

/// Used when the lead names none, or fewer than were asked for.
export const DEFAULT_LENSES = [
  'Correctness: does the work do what was asked, and is every claim made about it true?',
  'Verification: is it tested or checked, and do the edge cases and failure paths hold?',
  'Security and data safety: can it expose or destroy anything it should not?',
  'Completeness: is any part of the request missing, or left half-done?',
]

export type Verdict = { lens: string; score: number; issues: string }

const SCORE = /\[\[COUNCIL_SCORE:\s*(\d{1,2}(?:\.\d+)?)\s*(?:\/\s*10)?\s*\]\]/gi

/// The score is the last marker in the reply. No marker, or a reviewer whose turn
/// failed, is a 0: silence is never a pass.
export function parseVerdict(lens: string, ok: boolean, reply: string): Verdict {
  if (!ok) return { lens, score: 0, issues: 'The reviewer’s turn failed before it could score the work.' }
  const marks = [...reply.matchAll(SCORE)]
  const mark = marks.at(-1)
  const issues = reply.replace(SCORE, '').trim().slice(0, 4000)
  if (!mark) return { lens, score: 0, issues: 'The reviewer gave no score. ' + issues }
  return { lens, score: Math.min(10, Math.max(0, Number(mark[1]))), issues }
}

/// The lead answers with a JSON array of lenses; a bulleted list is accepted too,
/// because models drift. Anything else is no answer, and the defaults stand in.
export function parseLenses(reply: string, want: CouncilSettings['reviewers']): string[] {
  const found: string[] = []
  const array = /\[[\s\S]*\]/.exec(reply)?.[0]
  if (array) {
    try {
      const parsed: unknown = JSON.parse(array)
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          const lens = typeof entry === 'string' ? entry : (entry as { lens?: unknown } | null)?.lens
          if (typeof lens === 'string') found.push(lens)
        }
      }
    } catch { /* not JSON: fall through to bullets */ }
  }
  if (!found.length) {
    for (const line of reply.split('\n')) {
      const bullet = /^\s*(?:[-*]|\d+[.)])\s+(.+)$/.exec(line)
      if (bullet) found.push(bullet[1])
    }
  }
  const lenses = found.map((lens) => lens.trim().slice(0, 300)).filter(Boolean)
    .filter((lens, at, all) => all.findIndex((other) => other.toLowerCase() === lens.toLowerCase()) === at)
    .slice(0, COUNCIL_MAX_REVIEWERS)
  const count = want === 'auto' ? Math.max(1, lenses.length || 3) : want
  for (const lens of DEFAULT_LENSES) if (lenses.length < count && !lenses.includes(lens)) lenses.push(lens)
  return lenses.slice(0, count)
}

/// Every reviewer must reach the target, so one failing lens (security, say)
/// cannot be averaged away by three generous ones. No verdicts is no approval.
export function decide(verdicts: Verdict[], target: number) {
  const lowest = verdicts.length ? Math.min(...verdicts.map(({ score }) => score)) : 0
  return {
    passed: verdicts.length > 0 && lowest >= target,
    lowest,
    flagged: verdicts.filter(({ score }) => score < target),
  }
}

export const conveneLeadPrompt = (task: string, want: CouncilSettings['reviewers'], context: string) => [
  'The team’s work is done and must be reviewed by a council before it can be reported as finished. You choose the reviewers.',
  `Give each reviewer a lens: one concern that reviewer alone is responsible for judging (for example visual layout, security, or whether a diagnosis you gave is actually true). Choose ${want === 'auto' ? 'as many lenses as this task needs, between 1 and ' + COUNCIL_MAX_REVIEWERS : 'exactly ' + want + ' lens' + (want === 1 ? '' : 'es')}, each distinct and specific to this task.`,
  'Answer with only a JSON array of strings, one lens per reviewer. Do not change any files.',
  context && `Team context:\n${context}`,
  `User request:\n${task}`,
].filter(Boolean).join('\n\n')

export const reviewerPrompt = (lens: string, task: string, context: string, round: number, target: number) => [
  `You are a council reviewer. Your lens, and the only thing you judge: ${lens}`,
  'Inspect the actual workspace state and the team’s work for your lens. Do not modify any files, and do not review concerns outside your lens.',
  `Score the work from 0 to 10 for your lens; ${target} or more means it is good enough to report as finished. List each problem you found, concretely, with where it is and what would fix it.`,
  'Finish with the score on its own line in exactly this form, and nothing after it:\n[[COUNCIL_SCORE: N]]',
  round > 1 ? `This is review round ${round}: the lead has revised the work since the last round.` : '',
  context && `Team context:\n${context}`,
  `User request:\n${task}`,
].filter(Boolean).join('\n\n')

export const reviseLeadPrompt = (flagged: Verdict[], round: number, max: number, target: number) => [
  `The council reviewed the work (round ${round} of ${max}) and did not approve it: every reviewer must score at least ${target}/10.`,
  'Fix the problems below, then say what you changed. Do not claim the task is complete: the council will review again.',
  flagged.map(({ lens, score, issues }) => `Lens: ${lens}\nScore: ${score}/10\n${issues}`).join('\n\n'),
].join('\n\n')

export type CouncilState = {
  round: number
  max: number
  target: number
  lowest: number | null
  /// null while the council is still at work.
  approved: boolean | null
  lenses: string[]
}

export type CouncilOutcome = { approved: boolean; rounds: number; lowest: number | null; flagged: Verdict[]; cancelled: boolean }

type Turn = { ok: boolean; reply: string }

/// What the loop needs from the app. The app implements these with real stages;
/// the tests implement them with scripts.
export type CouncilPorts = {
  settings: CouncilSettings
  task: string
  /// The team's handoffs so far, as reviewers and the lead should see them.
  context: () => string
  /// A turn by the lead: choosing the lenses, or fixing what was flagged.
  lead: (kind: 'convene' | 'revise', prompt: string) => Promise<Turn>
  /// One review per job, run together where the app allows.
  review: (jobs: { lens: string; prompt: string }[], round: number) => Promise<Turn[]>
  cancelled: () => boolean
  progress: (state: CouncilState) => void
}

export async function runCouncil(ports: CouncilPorts): Promise<CouncilOutcome> {
  const { settings, task } = ports
  const { targetScore: target, maxRounds: max } = settings
  const stopped = (round: number, lowest: number | null, flagged: Verdict[]): CouncilOutcome =>
    ({ approved: false, rounds: round, lowest, flagged, cancelled: true })

  const convened = await ports.lead('convene', conveneLeadPrompt(task, settings.reviewers, ports.context()))
  // A lead that fails to answer must not stall the gate: the defaults review the work.
  const lenses = parseLenses(convened.ok ? convened.reply : '', settings.reviewers)
  let state: CouncilState = { round: 0, max, target, lowest: null, approved: null, lenses }
  let flagged: Verdict[] = []

  for (let round = 1; round <= max; round++) {
    if (ports.cancelled()) return stopped(round - 1, state.lowest, flagged)
    state = { ...state, round }
    ports.progress(state)
    const turns = await ports.review(
      lenses.map((lens) => ({ lens, prompt: reviewerPrompt(lens, task, ports.context(), round, target) })), round)
    if (ports.cancelled()) return stopped(round, state.lowest, flagged)
    const verdicts = lenses.map((lens, at) => parseVerdict(lens, turns[at]?.ok ?? false, turns[at]?.reply ?? ''))
    const result = decide(verdicts, target)
    flagged = result.flagged
    state = { ...state, lowest: result.lowest, approved: result.passed ? true : round === max ? false : null }
    ports.progress(state)
    if (result.passed) return { approved: true, rounds: round, lowest: result.lowest, flagged: [], cancelled: false }
    if (round === max) break
    // Below target: back to the lead to fix what was flagged, then another round.
    await ports.lead('revise', reviseLeadPrompt(flagged, round, max, target))
  }
  return { approved: false, rounds: max, lowest: state.lowest, flagged, cancelled: false }
}

/// Reviewers borrow Nora's seat, so her investigator persona is replaced: a reviewer
/// judges one lens, never edits, and always ends with the line the gate reads.
export const REVIEWER_SYSTEM = 'You are an independent council reviewer. You judge only the lens you are given, you never modify files, and you always finish with the required score line.'
