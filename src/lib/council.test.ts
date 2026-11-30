import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_COUNCIL, DEFAULT_LENSES, decide, migrateCouncil, parseLenses, parseVerdict, runCouncil,
  type CouncilPorts, type CouncilSettings, type CouncilState,
} from './council.ts'

const settings = (patch: Partial<CouncilSettings> = {}): CouncilSettings => ({ ...DEFAULT_COUNCIL, ...patch })

test('defaults: target 9, ten rounds, the lead decides how many reviewers', () => {
  assert.deepEqual(migrateCouncil(undefined), { targetScore: 9, maxRounds: 10, reviewers: 'auto', startNew: false })
})

test('stored settings are pulled back into range: target 7 to 10, never a free pass', () => {
  assert.equal(migrateCouncil({ targetScore: 3 }).targetScore, 7)
  assert.equal(migrateCouncil({ targetScore: 99 }).targetScore, 10)
  assert.equal(migrateCouncil({ maxRounds: 0 }).maxRounds, 1)
  assert.equal(migrateCouncil({ maxRounds: 500 }).maxRounds, 25)
  assert.equal(migrateCouncil({ reviewers: 4 }).reviewers, 4)
  assert.equal(migrateCouncil({ reviewers: 40 }).reviewers, 8)
  assert.equal(migrateCouncil({ reviewers: 'lots' }).reviewers, 3)
  assert.equal(migrateCouncil({ targetScore: 'high' }).targetScore, 9)
  assert.equal(migrateCouncil({ targetScore: 8.5 }).targetScore, 8.5)
  assert.equal(migrateCouncil({ targetScore: 9.7 }).targetScore, 9.5)
  assert.equal(migrateCouncil({ startNew: true }).startNew, true)
  assert.equal(migrateCouncil({ startNew: 'yes' }).startNew, false)
})

test('a half-point target is met by a half-point score, and not by a lower one', () => {
  assert.equal(decide([{ lens: 'a', score: 9.5, issues: '' }], 9.5).passed, true)
  assert.equal(decide([{ lens: 'a', score: 9, issues: '' }], 9.5).passed, false)
  assert.equal(parseVerdict('a', true, '[[COUNCIL_SCORE: 9.5]]').score, 9.5)
})

test('a verdict is the last score marker, in either spelling', () => {
  assert.deepEqual(parseVerdict('security', true, 'Found one hole in x.ts.\n[[COUNCIL_SCORE: 6]]'),
    { lens: 'security', score: 6, issues: 'Found one hole in x.ts.' })
  assert.equal(parseVerdict('l', true, '[[COUNCIL_SCORE: 3]]\nreconsidered\n[[COUNCIL_SCORE: 8/10]]').score, 8)
  assert.equal(parseVerdict('l', true, '[[COUNCIL_SCORE: 14]]').score, 10)
})

test('silence is never a pass: no marker, or a failed turn, scores 0', () => {
  assert.equal(parseVerdict('l', true, 'Looks fine to me.').score, 0)
  assert.equal(parseVerdict('l', false, '[[COUNCIL_SCORE: 10]]').score, 0)
})

test('the lead names lenses as JSON or as a list; the defaults fill what is missing', () => {
  assert.deepEqual(parseLenses('```json\n["layout", {"lens":"security"}, "layout"]\n```', 'auto'), ['layout', 'security'])
  assert.deepEqual(parseLenses('- layout\n- is the diagnosis true', 'auto'), ['layout', 'is the diagnosis true'])
  assert.deepEqual(parseLenses('no idea', 'auto'), DEFAULT_LENSES.slice(0, 3))
  assert.deepEqual(parseLenses('["layout"]', 3), ['layout', DEFAULT_LENSES[0], DEFAULT_LENSES[1]])
  assert.deepEqual(parseLenses('["a","b","c","d"]', 2), ['a', 'b'])
})

test('every reviewer must reach the target: one low lens is not averaged away', () => {
  const result = decide([{ lens: 'a', score: 10, issues: '' }, { lens: 'b', score: 10, issues: '' }, { lens: 'sec', score: 6, issues: 'hole' }], 9)
  assert.equal(result.passed, false)
  assert.equal(result.lowest, 6)
  assert.deepEqual(result.flagged.map(({ lens }) => lens), ['sec'])
  assert.equal(decide([{ lens: 'a', score: 9, issues: '' }], 9).passed, true)
  assert.equal(decide([], 9).passed, false)
})

/// A script for the app's side: what each review round answers, in order.
function script(rounds: number[][], options: { lenses?: string; cancelAfterRound?: number } = {}) {
  const log: string[] = []
  const states: CouncilState[] = []
  let round = 0
  const ports = (overrides: Partial<CouncilSettings> = {}): CouncilPorts => ({
    settings: settings(overrides), task: 'ship it', context: () => 'ctx',
    lead: async (kind) => { log.push(kind); return { ok: true, reply: kind === 'convene' ? options.lenses ?? '["a","b"]' : 'fixed' } },
    review: async (jobs) => {
      const scores = rounds[Math.min(round++, rounds.length - 1)]
      log.push(`review:${jobs.length}`)
      return jobs.map((_, at) => ({ ok: true, reply: `notes\n[[COUNCIL_SCORE: ${scores[at] ?? 0}]]` }))
    },
    cancelled: () => options.cancelAfterRound !== undefined && round >= options.cancelAfterRound,
    progress: (state) => states.push(state),
  })
  return { ports, log, states }
}

test('approved in round one: convene, review, done — the lead is never sent back', async () => {
  const { ports, log } = script([[9, 10]])
  const outcome = await runCouncil(ports())
  assert.deepEqual(log, ['convene', 'review:2'])
  assert.deepEqual(outcome, { approved: true, rounds: 1, lowest: 9, flagged: [], cancelled: false })
})

test('below target blocks: the lead is sent back to fix, then another round convenes', async () => {
  const { ports, log, states } = script([[7, 10], [8, 9], [9, 9]])
  const outcome = await runCouncil(ports())
  assert.deepEqual(log, ['convene', 'review:2', 'revise', 'review:2', 'revise', 'review:2'])
  assert.equal(outcome.approved, true)
  assert.equal(outcome.rounds, 3)
  assert.deepEqual([...new Set(states.map((state) => state.lowest))], [null, 7, 8, 9])
  assert.equal(states.at(-1)?.approved, true)
})

test('the revision prompt carries what was flagged and the score it earned', async () => {
  const prompts: string[] = []
  const { ports } = script([[5, 10], [10, 10]])
  const base = ports()
  await runCouncil({ ...base, lead: async (kind, prompt) => { prompts.push(prompt); return base.lead(kind, prompt) } })
  const revise = prompts.at(-1) ?? ''
  assert.match(revise, /Lens: a\nScore: 5\/10/)
  assert.ok(!revise.includes('Lens: b'), 'a passing lens is not sent back')
  assert.match(revise, /Do not claim the task is complete/)
})

test('max rounds ends the run unapproved, and does not revise a round nobody will review', async () => {
  const { ports, log } = script([[4, 4]])
  const outcome = await runCouncil(ports({ maxRounds: 3 }))
  assert.equal(outcome.approved, false)
  assert.equal(outcome.rounds, 3)
  assert.equal(outcome.lowest, 4)
  assert.equal(log.filter((entry) => entry === 'review:2').length, 3)
  assert.equal(log.filter((entry) => entry === 'revise').length, 2)
  assert.equal(log.at(-1), 'review:2')
})

test('a reviewer that returns nothing keeps the gate shut', async () => {
  const { ports } = script([[10]])
  const base = ports()
  const outcome = await runCouncil({ ...base, settings: settings({ maxRounds: 1 }),
    review: async (jobs) => jobs.map(() => ({ ok: true, reply: 'all good!' })) })
  assert.equal(outcome.approved, false)
  assert.equal(outcome.lowest, 0)
})

test('a lead that cannot name reviewers does not stall the gate: the defaults review', async () => {
  let asked = 0
  const { ports } = script([[9, 9, 9]])
  const base = ports()
  const outcome = await runCouncil({ ...base,
    lead: async (kind) => kind === 'convene' ? { ok: false, reply: '' } : { ok: true, reply: '' },
    review: async (jobs) => { asked = jobs.length; return base.review(jobs, 1) } })
  assert.equal(asked, 3)
  assert.equal(outcome.approved, true)
})

test('a manual reviewer count is honoured whatever the lead proposes', async () => {
  const { ports, log } = script([[9, 9, 9, 9]], { lenses: '["one"]' })
  await runCouncil(ports({ reviewers: 4 }))
  assert.ok(log.includes('review:4'))
})

test('a stop between rounds stops the council, unapproved', async () => {
  const { ports, log } = script([[5, 5], [10, 10]], { cancelAfterRound: 1 })
  const outcome = await runCouncil(ports())
  assert.equal(outcome.cancelled, true)
  assert.equal(outcome.approved, false)
  assert.ok(log.filter((entry) => entry === 'review:2').length <= 1)
})
