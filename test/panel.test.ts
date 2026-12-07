// The panel (bench/panel) is opt-in: none of vet's verbs may load it, so `affected`, `proof` and `gate`
// never start a model. And its behaviour signals are plain code, checked here.
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { holds, parseCheck } from '../bench/panel/persona';
import { runSignals, untouched } from '../bench/panel/signals';

const root = join(import.meta.dir, '..');
const files = (dir: string): string[] => readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));

test('no verb loads the panel', () => {
  for (const f of [...files('src'), ...files('bin')]) expect(readFileSync(join(root, f), 'utf8')).not.toMatch(/bench\/panel|from ['"]\.\.?\/.*panel/);
  expect(JSON.stringify(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts)).not.toContain('panel');
});

describe('signals', () => {
  const step = (o: Record<string, unknown>) => ({ day: 1, result: 'ok', changed: true, ...o });
  test('repeats, dead taps, refusals and misses', () => {
    const s = runSignals('r', [
      step({ step: 1, action: 'tap', ref: 'length-time', changed: false, feel: 'annoyed', intensity: 3 }),
      step({ step: 2, action: 'tap', ref: 'length-time', changed: false, feel: 'annoyed', intensity: 4 }),
      step({ step: 3, action: 'tap', ref: 'gone', result: 'there is no "gone" on the screen now', changed: false }),
      step({ step: 4, action: 'tap', ref: 'start', target: 'Start', hit: 'Settings', feel: 'calm', intensity: 1 }),
      step({ step: 5, action: 'wait', changed: false }),
      { day: 1, step: 5, end: 'give_up', reason: 'too slow' },
    ]);
    expect(s).toMatchObject({ steps: 5, repeated: 1, dead: 2, refused: 1, missed: 1, negative: 2, meanNegative: 3.5 });
    expect(s.quits).toEqual([{ day: 1, step: 5, reason: 'too slow', shot: undefined }]);
    expect(s.cameBack).toBeUndefined();
  });
  test('coming back on a later day', () => {
    expect(runSignals('r', [step({ step: 1, action: 'tap', ref: 'a' }), { day: 2, step: 1, end: 'give_up', reason: 'meh' }]).cameBack).toBe(false);
    expect(runSignals('r', [step({ step: 1, action: 'tap', ref: 'a' }), step({ day: 2, step: 2, action: 'tap', ref: 'a' })]).cameBack).toBe(true);
  });
  test('untouched: on screen in two runs, touched in none', () => {
    const a = [step({ action: 'tap', ref: 'start', shown: ['start', 'tab-radio', 'plus'] })];
    const b = [step({ action: 'wait', shown: ['start', 'tab-radio'] })];
    expect(untouched([a, b])).toEqual([{ id: 'tab-radio', runs: 2 }]);
  });
});

test('checks read the app state', () => {
  const c = parseCheck('save.completed >= 1 | kept a watch');
  expect(holds({ save: { completed: 1 } }, c)).toEqual({ ok: true, actual: 1 });
  expect(holds({ save: {} }, c).ok).toBe(false);
});
