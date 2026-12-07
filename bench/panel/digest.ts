// The round's digest, built by code from what the runs left: goals against app state, behaviour
// signals, where people quit, what nobody touched, and the strongest moments in people's own words
// with the screenshot each was about. The designer step (designer.ts) reads this, not the raw logs.
//
//   bun bench/panel/digest.ts --round r3     (round.ts runs it at the end of a round)
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { NEGATIVE, readSteps, runSignals, runsIn, type Step, untouched } from './signals';

/** The screenshot a thought was about: the screen before the act (the last one saved before it). */
const before = (steps: Step[], i: number) => {
  for (let j = i - 1; j >= 0; j--) if (steps[j].shot && steps[j].day === steps[i].day) return steps[j].shot as string;
  return 'the first screen';
};

export function writeDigest(base: string): string {
  const runs = runsIn(base);
  const results = runs.map((r) => JSON.parse(readFileSync(join(base, r, 'result.json'), 'utf8')));
  const logs = runs.map((r) => readSteps(join(base, r)));
  const signals = runs.map((r, i) => runSignals(r, logs[i]));
  const moments: { n: number; neg: boolean; line: string }[] = [];
  logs.forEach((steps, k) => steps.forEach((a, i) => {
    if (!a.action || !a.thought) return;
    const neg = NEGATIVE.test(String(a.feel ?? ''));
    if ((neg && a.intensity >= 3) || a.intensity >= 4) {
      moments.push({ n: a.intensity, neg, line: `- **${runs[k]}** d${a.day} step ${a.step}, ${a.feel} ${a.intensity}: "${a.thought}" (then ${a.action}${a.target ? ` "${a.target}"` : ''}${a.result !== 'ok' ? `, ${a.result}` : a.changed === false ? ', nothing happened' : ''}; screen: ${runs[k]}/${before(steps, i)})` });
    }
  }));
  const words = results.flatMap((r, k) => r.days.map((d: any) => `- **${runs[k]}** d${d.day} ${d.ended.end}: "${d.ended.summary ?? d.ended.reason ?? ''}"${d.ended.would_pay ? ` Would pay for: ${d.ended.would_pay}.` : ''}`));
  const md = [
    `# Panel digest: ${base.split('/').at(-1)}`,
    '',
    `${runs.length} runs. Model: ${[...new Set(results.map((r) => r.model))].join(', ')}. Scenarios: ${[...new Set(results.map((r) => r.scenario))].join(', ')}.`,
    'Synthetic people on the web preview: leads to check, not proof of what real users do.',
    '',
    '## Goals against app state',
    '',
    '| Run | Verdict | Days | Checks at the end |',
    '| --- | --- | --- | --- |',
    ...results.map((r, k) => `| ${runs[k]} | ${r.verdict} | ${r.days.map((d: any) => `d${d.day} ${d.ended.end}, ${d.steps} steps`).join('; ')} | ${(r.days.at(-1)?.checks ?? []).map((c: any) => `${c.ok ? 'yes' : 'no'}: ${c.label}`).join('; ') || '-'} |`),
    '',
    '## Behaviour signals',
    '',
    'repeated: touched the same thing again after it did nothing; dead: a touch that changed nothing; refused: aimed at something no longer on screen; missed: the finger landed on something else; chaos: injected repeat taps.',
    '',
    '| Run | Steps | Repeated | Dead | Refused | Missed | Backs | Errors | Chaos | Negative feelings (mean strength) | Came back |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...signals.map((s) => `| ${s.run} | ${s.steps} | ${s.repeated} | ${s.dead} | ${s.refused} | ${s.missed} | ${s.backs} | ${s.errors} | ${s.chaos} | ${s.negative} (${s.meanNegative}) | ${s.cameBack === undefined ? '-' : s.cameBack ? 'yes' : 'no'} |`),
    '',
    '## Where people quit',
    '',
    ...(signals.flatMap((s) => s.quits.map((q) => `- **${s.run}** d${q.day} after step ${q.step}: "${q.reason}" (last screen: ${s.run}/${q.shot ?? '-'})`)).concat(signals.some((s) => s.quits.length) ? [] : ['- nobody gave up'])),
    '',
    '## Things nobody touched',
    '',
    'On screen in at least two runs, touched in none.',
    '',
    ...(untouched(logs).slice(0, 25).map((u) => `- ${u.id} (seen in ${u.runs} runs)`).concat(untouched(logs).length ? [] : ['- none'])),
    '',
    '## Strongest bad moments',
    '',
    ...moments.filter((m) => m.neg).sort((a, b) => b.n - a.n).slice(0, 40).map((m) => m.line),
    '',
    '## Strongest good moments',
    '',
    ...moments.filter((m) => !m.neg).sort((a, b) => b.n - a.n).slice(0, 15).map((m) => m.line),
    '',
    '## In their own words, at the end of each day',
    '',
    ...words,
    '',
  ].join('\n');
  writeFileSync(join(base, 'digest.md'), md);
  return join(base, 'digest.md');
}

if (import.meta.main) {
  const i = process.argv.indexOf('--round');
  if (i < 0) throw new Error('usage: bun bench/panel/digest.ts --round <name>');
  console.log(writeDigest(resolve('.vet/panel', process.argv[i + 1])));
}
