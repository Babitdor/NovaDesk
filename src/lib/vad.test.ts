// A call hears when a turn starts and ends, whatever the room's noise.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startVad, stepVad } from './vad.ts';

const run = (levels: number[]) => {
  let vad = startVad();
  for (const [i, db] of levels.entries()) {
    const step = stepVad(vad, db, 100);
    vad = step.vad;
    if (step.done) return { at: i, spoke: step.spoke };
  }
  return null;
};
const room = (db: number, n: number) => Array(n).fill(db);

test('speech then a pause ends the turn; a quiet room never does', () => {
  const turn = run([...room(-60, 5), ...room(-20, 8), ...room(-60, 14)]);
  assert.ok(turn?.spoke);
  assert.equal(run(room(-60, 100)), null, 'silence alone does not end a listen');
});

test('a noisy room still hears speech above its own noise, and a cough is not a turn', () => {
  assert.ok(run([...room(-35, 5), ...room(-15, 8), ...room(-35, 14)])?.spoke);
  const cough = run([...room(-60, 5), -20, ...room(-60, 14)]);
  assert.equal(cough?.spoke, false);
});
