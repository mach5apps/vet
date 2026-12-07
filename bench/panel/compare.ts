// Before and after: the same people and scenarios in two rounds, side by side, so a fix the loop
// shipped can be seen to help (or not). Counts come from code; --about counts the thoughts that
// mention the problem (a regex, from the designer's "Prove it").
//
//   bun bench/panel/compare.ts --before r3 --after r4 [--about "intro|slides|story"]
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { NEGATIVE, readSteps, runSignals, runsIn } from './signals';

const args = process.argv.slice(2);
const opt = (name: string, dflt: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const [a, b] = [opt('--before', ''), opt('--after', '')];
if (!a || !b) throw new Error('usage: bun bench/panel/compare.ts --before <round> --after <round> [--about regex]');
const about = opt('--about', '') ? new RegExp(opt('--about', ''), 'i') : undefined;

type Agg = { runs: number; met: number; quits: number; cameBack: number; laterDays: number; dead: number; repeated: number; missed: number; negative: number; negSum: number; about: number; aboutBad: number };
function load(round: string): Map<string, Agg> {
  const base = resolve('.vet/panel', round);
  const out = new Map<string, Agg>();
  for (const run of runsIn(base)) {
    const key = run.replace(/-\d+$/, '');
    const r = JSON.parse(readFileSync(join(base, run, 'result.json'), 'utf8'));
    const steps = readSteps(join(base, run));
    const s = runSignals(run, steps);
    const g = out.get(key) ?? { runs: 0, met: 0, quits: 0, cameBack: 0, laterDays: 0, dead: 0, repeated: 0, missed: 0, negative: 0, negSum: 0, about: 0, aboutBad: 0 };
    g.runs++;
    if (r.verdict === 'verified' || r.verdict === 'underclaimed' || r.verdict === 'met (its word only)') g.met++;
    g.quits += s.quits.length;
    if (s.cameBack !== undefined) { g.laterDays++; if (s.cameBack) g.cameBack++; }
    g.dead += s.dead; g.repeated += s.repeated; g.missed += s.missed;
    g.negative += s.negative; g.negSum += s.meanNegative * s.negative;
    if (about) for (const st of steps) {
      const text = `${st.thought ?? ''} ${st.summary ?? ''} ${st.reason ?? ''}`;
      if (!about.test(text)) continue;
      g.about++;
      if (NEGATIVE.test(String(st.feel ?? ''))) g.aboutBad++;
    }
    out.set(key, g);
  }
  return out;
}

const before = load(a), after = load(b);
const keys = [...new Set([...before.keys(), ...after.keys()])].sort();
const per = (g: Agg | undefined, f: (g: Agg) => number) => (g && g.runs ? (f(g) / g.runs).toFixed(1) : '-');
const cell = (x: Agg | undefined, y: Agg | undefined, f: (g: Agg) => number) => `${per(x, f)} → ${per(y, f)}`;
const rate = (g: Agg | undefined, n: (g: Agg) => number, d: (g: Agg) => number) => (g && d(g) ? `${n(g)}/${d(g)}` : '-');
const md = [
  `# Panel: ${a} → ${b}`,
  '',
  `Per run averages, before → after.${about ? ` "About" counts thoughts matching /${about.source}/ (bad: with a negative feeling).` : ''}`,
  '',
  `| Scenario.person | Runs | Goal met | Came back | Quits | Dead taps | Repeated | Missed | Negative feelings |${about ? ' About (bad) |' : ''}`,
  `| --- | --- | --- | --- | --- | --- | --- | --- | --- |${about ? ' --- |' : ''}`,
  ...keys.map((k) => {
    const x = before.get(k), y = after.get(k);
    return `| ${k} | ${x?.runs ?? 0} → ${y?.runs ?? 0} | ${rate(x, (g) => g.met, (g) => g.runs)} → ${rate(y, (g) => g.met, (g) => g.runs)} | ${rate(x, (g) => g.cameBack, (g) => g.laterDays)} → ${rate(y, (g) => g.cameBack, (g) => g.laterDays)} | ${cell(x, y, (g) => g.quits)} | ${cell(x, y, (g) => g.dead)} | ${cell(x, y, (g) => g.repeated)} | ${cell(x, y, (g) => g.missed)} | ${cell(x, y, (g) => g.negative)} |${about ? ` ${cell(x, y, (g) => g.about)} (${cell(x, y, (g) => g.aboutBad)}) |` : ''}`;
  }),
  '',
  'Few runs swing a lot: read a change as real only when it holds across people, or across a second rerun.',
  '',
].join('\n');
writeFileSync(join(resolve('.vet/panel', b), `compare-${a}.md`), md);
console.log(md);
