// A persona file: `key: value` front matter (the knobs; `check:` may repeat), then who they are and how
// they write, as plain words with quoted examples.
//
//   check: save.completed >= 1 | kept a whole watch
//
// A check is a path into the app's `__vet.state()`, a comparison and a JSON value, then what it means.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

export type Check = { path: string; op: string; value: unknown; label: string };
export type Persona = { knobs: Record<string, any>; voice: string; checks: Check[]; days: number[] };

export function readPersona(path: string): Persona {
  const raw = readFileSync(path, 'utf8');
  const [, fm = '', body = raw] = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/) ?? [];
  const knobs: Record<string, any> = { id: basename(path, '.md') };
  const checks: Check[] = [];
  for (const line of fm.split('\n')) {
    const m = line.match(/^(\w+):\s*(.*)$/);
    if (!m) continue;
    if (m[1] === 'check') {
      const c = m[2].match(/^(\S+)\s*(==|!=|>=|<=|>|<)\s*(.+?)\s*\|\s*(.+)$/);
      if (!c) throw new Error(`${path}: can't read check "${m[2]}" (want: path op value | meaning)`);
      checks.push({ path: c[1], op: c[2], value: JSON.parse(c[3]), label: c[4] });
    } else knobs[m[1]] = /^\d+$/.test(m[2]) ? Number(m[2]) : m[2];
  }
  const days = String(knobs.days ?? '1').split(',').map(Number).filter((n) => n > 0);
  return { knobs, voice: body.trim(), checks, days };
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
