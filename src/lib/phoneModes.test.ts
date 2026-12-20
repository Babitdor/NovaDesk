import assert from 'node:assert/strict'
import { test } from 'node:test'
import { changeMode, phoneModes, type ModeState } from './phoneModes.ts'

const idle: ModeState = {
  approvalMode: 'standard', compression: { mode: 'off', level: 'full' }, council: false,
  agent: 'codex', busy: false, anyBusy: false,
}
const mode = (state: ModeState, id: string) => phoneModes(state).find((entry) => entry.id === id)

test('a phone reads and changes the modes of one task', () => {
  assert.equal(mode(idle, 'plan')?.value, false)
  assert.equal(mode(idle, 'strength'), undefined)
  assert.deepEqual(changeMode(idle, 'plan', true), { preferences: { approvalMode: 'plan' } })
  // A level only exists inside its own style.
  const wenyan: ModeState = { ...idle, compression: { mode: 'caveman', level: 'wenyan' } }
  assert.deepEqual(changeMode(wenyan, 'lite', 'ponytail'), { preferences: { compression: { mode: 'ponytail', level: 'full' } } })
  assert.deepEqual(changeMode(wenyan, 'strength', 'ultra'), { preferences: { compression: { mode: 'caveman', level: 'ultra' } } })
  assert.throws(() => changeMode(wenyan, 'strength', 'lite'), /no such setting/)
  assert.deepEqual(changeMode({ ...idle, crew: 'nora' }, 'crew', 'none'), { chat: { crew: undefined } })
  assert.deepEqual(changeMode({ ...idle, approvalMode: 'plan' }, 'council', true),
    { preferences: { approvalMode: 'standard' }, chat: { council: true, crew: 'team' } })
})

test('a phone never loosens approvals past Plan mode, and Plan mode keeps its conditions', () => {
  for (const approvalMode of ['acceptEdits', 'fullAccess'] as const) {
    // "Plan is off" is already true there: nothing may change.
    assert.deepEqual(changeMode({ ...idle, approvalMode }, 'plan', false), {})
  }
  assert.throws(() => changeMode(idle, 'approvalMode', 'fullAccess'), /not available/)
  assert.throws(() => changeMode(idle, 'plan', 'fullAccess'), /no such setting/)
  assert.throws(() => changeMode({ ...idle, agent: 'nova' }, 'plan', true), /Codex/)
  assert.throws(() => changeMode({ ...idle, crew: 'team' }, 'plan', true), /single agent/)
  assert.throws(() => changeMode({ ...idle, anyBusy: true }, 'plan', true), /running/)
  assert.throws(() => changeMode({ ...idle, busy: true }, 'crew', 'team'), /working/)
  // Leaving it is always possible.
  assert.deepEqual(changeMode({ ...idle, agent: 'nova', approvalMode: 'plan', anyBusy: true }, 'plan', false),
    { preferences: { approvalMode: 'standard' } })
})
