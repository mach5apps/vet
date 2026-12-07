// Behaviour signals, read from the step logs by code (free, the same every time), not by a model:
// what people did, as opposed to what they said.
//
// - repeated: the person touched the same thing again right after it did nothing (their own
//   repeats; the rage knob's injected repeats are counted apart, as chaos)
// - dead: a touch that changed nothing on screen or in the app's saved state
// - refused: they named something that wasn't on screen any more
// - missed: the finger landed on something other than what they aimed at
// - backs: they went back
// - errors: console errors and uncaught exceptions during a step
// - untouched: things shown to people in several runs that nobody ever touched
// - quits: where a day ended in give_up, with the last screen
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type Step = Record<string, any>;
export type RunSignals = {
  run: string; steps: number; repeated: number; chaos: number; dead: number; refused: number; missed: number; backs: number; errors: number;
  negative: number; meanNegative: number; quits: { day: number; step: number; reason: string; shot?: string }[]; cameBack?: boolean;
};

const TOUCH = new Set(['tap', 'long_press', 'type', 'drag', 'swipe']);
export const NEGATIVE = /annoy|frustrat|confus|anxious|anxiety|uneasy|bored|guilt|irritat|angry|lost|tired|overwhelm|stress|disappoint|impatient|worr|suspicious|sceptic|skeptic|scared|sad|meh/i;

export function readSteps(dir: string): Step[] {
  const f = join(dir, 'steps.jsonl');
  return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}

export function runSignals(run: string, steps: Step[]): RunSignals {
  const acts = steps.filter((s) => s.action);
  const s: RunSignals = { run, steps: acts.length, repeated: 0, chaos: 0, dead: 0, refused: 0, missed: 0, backs: 0, errors: 0, negative: 0, meanNegative: 0, quits: [] };
  let negSum = 0;
  acts.forEach((a, i) => {
    const prev = acts[i - 1];
    if (prev && prev.day === a.day && TOUCH.has(a.action) && a.ref && a.ref === prev.ref && prev.changed === false) s.repeated++;
    if ((a.chaos ?? []).length) s.chaos++;
    if (TOUCH.has(a.action) && a.result === 'ok' && a.changed === false) s.dead++;
    if (String(a.result ?? '').startsWith('there is no')) s.refused++;
    if (a.hit && a.target && a.hit !== a.target) s.missed++;
    if (a.action === 'back') s.backs++;
    s.errors += (a.errors ?? []).length;
    if (NEGATIVE.test(String(a.feel ?? ''))) { s.negative++; negSum += Number(a.intensity ?? 0); }
  });
  s.meanNegative = s.negative ? +(negSum / s.negative).toFixed(2) : 0;
  for (const e of steps.filter((x) => x.end === 'give_up')) {
    const last = [...acts].reverse().find((a) => a.day === e.day && a.shot);
    s.quits.push({ day: e.day, step: e.step, reason: String(e.reason ?? ''), shot: last?.shot });
  }
  const days = [...new Set(steps.map((x) => x.day))].sort();
  if (days.length > 1 || steps.some((x) => x.day > 1)) {
    // Came back: on a later day it did at least one thing before ending.
    s.cameBack = acts.some((a) => a.day > 1);
  }
  return s;
}

/** Things on screen in at least `min` runs that no run ever touched, most-seen first. */
export function untouched(runs: Step[][], min = 2): { id: string; runs: number }[] {
  const seenIn = new Map<string, number>();
  const touched = new Set<string>();
  for (const steps of runs) {
    const seen = new Set<string>();
    for (const a of steps) {
      for (const id of a.shown ?? []) seen.add(id);
      if (a.ref && TOUCH.has(a.action) && a.result === 'ok') touched.add(a.ref);
    }
    for (const id of seen) seenIn.set(id, (seenIn.get(id) ?? 0) + 1);
  }
  return [...seenIn].filter(([id, n]) => n >= min && !touched.has(id)).map(([id, n]) => ({ id, runs: n })).sort((a, b) => b.runs - a.runs);
}

/** Every run in a round folder that has a result. */
export function runsIn(base: string): string[] {
  return existsSync(base) ? readdirSync(base).filter((d) => existsSync(join(base, d, 'result.json'))).sort() : [];
}
