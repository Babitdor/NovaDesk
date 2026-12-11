/**
 * Hands-free listening for a call: from the recorder's level readings (dB, about
 * -160 to 0), when you have started talking and when you have stopped.
 *
 * The room's own noise is measured for the first CALIBRATE_MS, and speech is anything
 * well above it, so a quiet room and a noisy street both work.
 */
export type Vad = { noise: number[]; speaking: boolean; spokeMs: number; quietMs: number; totalMs: number };

export const CALIBRATE_MS = 400;
export const SILENCE_MS = 1200; // this long quiet after speech ends your turn
export const MIN_SPEECH_MS = 300; // shorter than this is a cough, not a turn
export const MAX_TURN_MS = 30_000;
const ABOVE_NOISE_DB = 12;
const FLOOR_DB = -45; // never treat anything quieter than this as speech

export const startVad = (): Vad => ({ noise: [], speaking: false, spokeMs: 0, quietMs: 0, totalMs: 0 });

export type Step = { vad: Vad; /** the turn is over */ done: boolean; /** and it held speech worth sending */ spoke: boolean };

export function stepVad(v: Vad, db: number, ms: number): Step {
  const totalMs = v.totalMs + ms;
  if (totalMs <= CALIBRATE_MS) return { vad: { ...v, totalMs, noise: [...v.noise, db] }, done: false, spoke: false };
  const noise = v.noise.length ? v.noise.reduce((a, b) => a + b, 0) / v.noise.length : FLOOR_DB;
  const loud = db > Math.max(noise + ABOVE_NOISE_DB, FLOOR_DB);
  const next: Vad = loud
    ? { ...v, totalMs, speaking: true, spokeMs: v.spokeMs + ms, quietMs: 0 }
    : { ...v, totalMs, quietMs: v.speaking ? v.quietMs + ms : 0 };
  const spoke = next.spokeMs >= MIN_SPEECH_MS;
  const done = (next.speaking && next.quietMs >= SILENCE_MS) || totalMs >= MAX_TURN_MS;
  return { vad: next, done, spoke };
}
