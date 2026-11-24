import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';

import { loadConfig } from '../src/config';
import { planFor } from '../src/plan';
import { parseFlow, parseStep, toMaestro } from '../src/steps';

describe('steps', () => {
  test('parse', () => {
    expect(parseStep('tap start')).toEqual({ kind: 'tap', target: { id: 'start' } });
    expect(parseStep('tap "Light the lamp"')).toEqual({ kind: 'tap', target: { text: 'Light the lamp' } });
    expect(parseStep('see status "Feeding the beacon"')).toEqual({ kind: 'see', target: { id: 'status' }, text: 'Feeding the beacon' });
    expect(parseStep('clock +25m')).toEqual({ kind: 'clock', ms: 25 * 60_000 });
    expect(parseStep('clock 11s')).toEqual({ kind: 'clock', ms: 11_000 });
    expect(parseStep('state {"prefs":{"welcomed":true}}')).toEqual({ kind: 'state', patch: { prefs: { welcomed: true } } });
    expect(() => parseStep('jump high')).toThrow(/Unknown step/);
  });

  test('a flow names its screens', () => {
    const f = parseFlow('# a flow\n# screens: beacon, done\nopen /\ntap start\n');
    expect(f.screens).toEqual(['beacon', 'done']);
    expect(f.lines).toEqual(['open /', 'tap start']);
  });

  test('maestro', () => {
    const y = toMaestro('com.x', 'x', ['open /settings', 'tap reset', 'see "Reset progress?"']);
    expect(y).toContain('openLink: "x://settings"');
    expect(y).toContain('id: "reset"');
    expect(y).toContain('text: "Reset progress?"');
  });
});

describe('plan (on the Driftlight app)', async () => {
  const cfg = await loadConfig(resolve(import.meta.dir, '../../..'));
  const at = (f: string) => resolve(cfg.appDir, f);

  test('a screen file reaches its screens and the flows that cover them, not the rest', () => {
    const p = planFor(cfg, [at('src/app/settings.tsx')]);
    expect(p.screens.sort()).toEqual(['settings', 'settings-pro']);
    expect(p.flows).toContain('settings-reset');
    expect(p.flows).not.toContain('a-purchase-asks-first-and-cancel-keeps-the-lumens');
    expect(p.tests).toEqual([]);
    expect(p.typecheck).toBe(true);
  });

  test('a shared rule reaches its tests and every screen that shows it', () => {
    const p = planFor(cfg, [at('src/state/session.ts')]);
    expect(p.tests.map((t) => t.split('/').pop()).sort()).toEqual(['session.props.test.ts', 'session.test.ts']);
    expect(p.screens).toContain('beacon');
    expect(p.flows).toContain('first-session');
  });

  test('the game data reaches the data tests', () => {
    const p = planFor(cfg, [resolve(cfg.appDir, 'game/items.ts')]);
    expect(p.tests.some((t) => t.endsWith('data/data.test.ts'))).toBe(true);
    expect(p.tests.some((t) => t.endsWith('scene.test.ts'))).toBe(true);
  });

  test('a flow with no screens header runs when a file drawing its test ids changes', () => {
    const shop = planFor(cfg, [at('src/app/(tabs)/workshop.tsx')]);
    expect(shop.flows).toContain('a-purchase-asks-first-and-cancel-keeps-the-lumens');
    expect(shop.reasons['flow a-purchase-asks-first-and-cancel-keeps-the-lumens']).toContain('workshop.tsx');
    const stats = planFor(cfg, [at('src/app/(tabs)/stats.tsx')]);
    expect(stats.flows).not.toContain('a-purchase-asks-first-and-cancel-keeps-the-lumens');
  });

  test('a global file runs everything', () => {
    const p = planFor(cfg, [at('package.json')]);
    expect(p.everything).toBe(true);
    expect(p.screens.length).toBe(Object.keys(cfg.screens).length);
  });

  test('a file outside the app runs nothing', () => {
    const p = planFor(cfg, [resolve(cfg.appDir, 'README.md')]);
    expect(p.typecheck || p.tests.length + p.screens.length + p.flows.length > 0).toBe(false);
  });
});
