// People and scenarios.
//
// A person (people/*.md) is who uses the app, for any app: front matter knobs (tapStyle, reading,
// patience steps a day, seed), then who they are and how they write, with quoted examples.
//
// A scenario (scenarios/<app>/*.md, or scenarios/any/) is the situation, for one app: front matter
//   people: all | p1-skimmer, p7-buyer      who takes part
//   days: 1,2                               the days they use it (each a fresh session)
//   minutes: 12                             a day's time limit
//   state: {"prefs":{"welcomed":true}}      where the app starts (vet's `state` patch), optional
//   check: save.completed >= 1 | kept a whole watch     may repeat: tested on __vet.state() each day
// then the situation in plain words, told to the person as what they want.
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

export type Check = { path: string; op: string; value: unknown; label: string };
export type Person = { id: string; knobs: Record<string, any>; voice: string };
export type Scenario = { id: string; people: string[] | 'all'; days: number[]; minutes?: number; state?: unknown; checks: Check[]; situation: string };

function split(path: string): { fields: [string, string][]; body: string } {
  const raw = readFileSync(path, 'utf8');
  const [, fm = '', body = raw] = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/) ?? [];
  const fields = fm.split('\n').map((l) => l.match(/^(\w+):\s*(.*)$/)).filter((m): m is RegExpMatchArray => !!m).map((m) => [m[1], m[2].trim()] as [string, string]);
  return { fields, body: body.trim() };
}

export function readPerson(path: string): Person {
  const { fields, body } = split(path);
  const knobs: Record<string, any> = {};
  for (const [k, v] of fields) knobs[k] = /^\d+$/.test(v) ? Number(v) : v;
  return { id: basename(path, '.md'), knobs, voice: body };
}

export function parseCheck(s: string, where = ''): Check {
  const c = s.match(/^(\S+)\s*(==|!=|>=|<=|>|<)\s*(.+?)\s*\|\s*(.+)$/);
  if (!c) throw new Error(`${where}: can't read check "${s}" (want: path op value | meaning)`);
  return { path: c[1], op: c[2], value: JSON.parse(c[3]), label: c[4] };
}

export function readScenario(path: string): Scenario {
  const { fields, body } = split(path);
  const get = (k: string) => fields.find(([f]) => f === k)?.[1];
  const people = get('people') ?? 'all';
  return {
    id: basename(path, '.md'),
    people: people === 'all' ? 'all' : people.split(',').map((p) => p.trim()).filter(Boolean),
    days: (get('days') ?? '1').split(',').map(Number).filter((n) => n > 0),
    minutes: get('minutes') ? Number(get('minutes')) : undefined,
    state: get('state') ? JSON.parse(get('state') as string) : undefined,
    checks: fields.filter(([f]) => f === 'check').map(([, v]) => parseCheck(v, path)),
    situation: body,
  };
}

/** The scenarios for an app: its own folder, else the ones for any app. */
export function scenariosFor(root: string, app: string): string[] {
  for (const dir of [join(root, app), join(root, 'any')]) {
    try {
      const files = readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
      if (files.length) return files.map((f) => join(dir, f));
    } catch {}
  }
  return [];
}

export function holds(state: unknown, c: Check): { ok: boolean; actual: unknown } {
  const actual = c.path.split('.').reduce((o: any, k) => (o == null ? o : o[k]), state);
  const w = c.value as any;
  const v = actual as any;
  if (v === undefined) return { ok: false, actual };
  const ok = c.op === '==' ? JSON.stringify(v) === JSON.stringify(w)
    : c.op === '!=' ? JSON.stringify(v) !== JSON.stringify(w)
    : c.op === '>' ? v > w : c.op === '>=' ? v >= w : c.op === '<' ? v < w : v <= w;
  return { ok, actual };
}
