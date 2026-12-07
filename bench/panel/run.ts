// Runs one persona on the app through `claude -p`, over one or more days, printing its thoughts live.
//
//   bun bench/panel/run.ts bench/panel/people/p2-rager.md --scenario bench/panel/scenarios/driftlight/two-days.md
//       [--url http://localhost:8090] [--model sonnet] [--round r3] [--run 1] [--days 1,2] [--minutes 15] [--budget <usd>]
//
// The phone (phone.ts: one browser page on the app) lives for the whole run, so saved state, the
// app's clock and its notifications carry from day to day. Each day is a fresh `claude -p` session
// that remembers only a short note from the days before, as a person would.
//
// The persona gets no file, shell or web tools and none of your Claude Code setup (CLAUDE.md, skills,
// plugins, hooks, memory): its only tools are server.ts's look, act, done and give_up. It does not use
// --bare, which never reads a Claude login (it needs ANTHROPIC_API_KEY); instead it runs from an empty
// directory with --setting-sources local and --disable-slash-commands, so an ordinary login works.
//
// On a Claude plan nothing is billed: the cost claude -p reports is an API-price estimate, and runs
// count against the plan's usage limits. --budget (claude's --max-budget-usd, which stops a session
// when that estimate reaches it) is off unless given.
//
// Output in .vet/panel/<round>/<scenario>.<person>-<run>/: steps.jsonl (one line per act, as it happens),
// shots/, day<N>.claude.jsonl (the raw stream), day<N>.state.json, result.json (days, goal checks).
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

import { holds, readPerson, readScenario, type Scenario } from './persona';
import { type End, Phone } from './phone';

const args = process.argv.slice(2);
const opt = (name: string, dflt: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
const file = args.find((a) => a.endsWith('.md'));
if (!file) throw new Error('usage: bun bench/panel/run.ts <person.md> [--scenario s.md] [--url u] [--model m] [--round name] [--run n] [--days 1,2] [--budget usd]');

const person = readPerson(file);
const scenario: Scenario = opt('scenario', '')
  ? readScenario(opt('scenario', ''))
  : { id: 'free', people: 'all', days: [1], checks: [], situation: 'You just installed this app. Try it out.' };
const run = Number(opt('run', '1'));
const knobs: Record<string, any> = { ...person.knobs, id: person.id, seed: (person.knobs.seed ?? 1) + run * 1000 };
const id = `${scenario.id}.${person.id}-${run}`;
const model = opt('model', 'sonnet');
const round = opt('round', new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-'));
const out = resolve('.vet/panel', round, id);
mkdirSync(out, { recursive: true });
const days = opt('days', '') ? opt('days', '1').split(',').map(Number) : scenario.days;
const minutes = Number(opt('minutes', String(scenario.minutes ?? 15)));
const DAY1 = Date.UTC(2026, 10, 1, 19, 0); // an autumn evening, 7 pm; the weather follows the clock
const at = (day: number) => DAY1 + (day - 1) * 86_400_000;

const system = `You are a person trying a phone app. You are not a tester, designer or developer, and you know nothing about how the app was made.

Who you are, and how you write:
${person.voice}

How this works:
- You hold the phone. Call look first, then use act for every single thing you do. Each act returns the next screen.
- Before every action, put what goes through your head in the thought field, 1 to 3 sentences, the way you would text a friend. Write like the person above: their words, their spelling, their mood. Do not clean up your writing.
- React, don't narrate. Don't describe the screen back. Say how it lands on you and why: what you like, what bugs you, what you expect, what surprised you. Only mention what you actually notice; it's fine to not notice things.
- Intensity: 1 barely there, 2 mild, 3 clear, 4 strong (you'd tell a friend), 5 overwhelming (you'd delete the app). Use the whole range when it's honest.
- Act like yourself, not like an ideal user: skip what you'd skip, tap what catches your eye, give up when you'd give up. Use drag for things you slide, and leave_app when you'd check another app.
- Stop with done when you're finished for now, or give_up when you've had enough. Then end your turn.`;
writeFileSync(join(out, 'prompt.md'), system);

const phone = new Phone(opt('url', 'http://localhost:8090'), out, knobs as any);
await phone.start(at(days[0]), scenario.state);
const phoneUrl = phone.serve();
const mcp = join(out, 'mcp.json');
writeFileSync(mcp, JSON.stringify({ mcpServers: { panel: { command: 'bun', args: [new URL('./server.ts', import.meta.url).pathname], env: { PANEL_PHONE: phoneUrl } } } }));

const say = (s: string) => process.stdout.write(`${s}\n`);
type DayResult = { day: number; ended: End | { end: 'timeout' | 'error'; reason?: string }; steps: number; cost: number; seconds: number; notifications: string[]; checks: { label: string; ok: boolean; actual: unknown }[] };
const results: DayResult[] = [];
const memory: string[] = [];
const steps = () => (existsSync(join(out, 'steps.jsonl')) ? readFileSync(join(out, 'steps.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

function session(day: number, opening: string): Promise<{ cost: number; seconds: number; reason?: string }> {
  const tag = `[${id} d${day}]`;
  const budget = opt('budget', '');
  const claude = spawn('claude', [
    '-p', '--setting-sources', 'local', '--disable-slash-commands', '--model', model,
    '--system-prompt-file', join(out, 'prompt.md'),
    '--tools', '', '--mcp-config', mcp, '--strict-mcp-config', '--allowedTools', 'mcp__panel__look,mcp__panel__act,mcp__panel__done,mcp__panel__give_up',
    '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
    ...(budget ? ['--max-budget-usd', budget] : []),
  ], {
    stdio: ['pipe', 'pipe', 'inherit'],
    cwd: mkdtempSync(join(tmpdir(), 'vet-panel-')), // empty, so no project CLAUDE.md or .claude/ is found
    env: { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
  });
  say(`${tag} ${opening.split('\n')[0]}`);
  claude.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: opening }] } })}\n`);
  return new Promise((done) => {
    let cost = 0, seconds = 0, reason: string | undefined;
    const deadline = setTimeout(() => { reason = 'time is up'; say(`${tag} time is up`); claude.kill('SIGTERM'); }, minutes * 60_000);
    createInterface({ input: claude.stdout }).on('line', (line) => {
      appendFileSync(join(out, `day${day}.claude.jsonl`), `${line}\n`);
      let ev: any;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.type === 'assistant') {
        for (const c of ev.message?.content ?? []) {
          if (c.type !== 'tool_use') continue;
          const a = c.input ?? {};
          const what = String(c.name).replace('mcp__panel__', '');
          if (what === 'look') say(`${tag} (looks at the phone)`);
          else if (what === 'act') say(`${tag} ${a.feel ?? ''} ${a.intensity ?? ''}: "${a.thought ?? ''}"  -> ${a.action}${a.ref ? ` ${a.ref}` : ''}${a.direction ? ` ${a.direction}` : ''}${a.minutes ? ` ${a.minutes} min` : ''}${a.seconds ? ` ${a.seconds} s` : ''}`);
          else say(`${tag} ${what.toUpperCase()}: "${a.summary ?? a.reason ?? ''}" (${a.feel ?? ''} ${a.intensity ?? ''})`);
        }
      } else if (ev.type === 'result') {
        cost = ev.total_cost_usd ?? 0;
        seconds = Math.round((ev.duration_ms ?? 0) / 1000);
        if (ev.terminal_reason && ev.terminal_reason !== 'completed') reason = ev.terminal_reason;
        say(`${tag} finished: ${reason ?? ev.subtype}, ${ev.num_turns ?? '?'} turns, ${seconds} s (API-price estimate $${cost.toFixed(3)})`);
        claude.stdin.end();
      }
    });
    claude.on('exit', () => { clearTimeout(deadline); done({ cost, seconds, reason }); });
  });
}

for (const day of days) {
  const shown = day === days[0] ? [] : await phone.newDay(day, at(day));
  const before = steps().length;
  const opening = day === days[0]
    ? `${scenario.situation}\n\nPick up the phone.`
    : [
      `It's day ${day}, about 7 pm. Why you have this app: ${scenario.situation.split('\n')[0]}`,
      `What you remember from before:\n${memory.join('\n')}`,
      shown.length ? `Your phone shows ${shown.length === 1 ? 'a notification' : 'notifications'} from the app:\n${shown.map((s) => `"${s}"`).join('\n')}` : 'There are no notifications from the app.',
      'Do you open the app? If you would, look at the phone and use it. If you would not, call give_up and say why.',
    ].join('\n\n');
  const s = await session(day, opening);
  const state = await phone.state();
  const today = steps().slice(before);
  const strongest = today.filter((r) => r.thought && r.action).sort((a, b) => (b.intensity ?? 0) - (a.intensity ?? 0)).slice(0, 3);
  const ended: DayResult['ended'] = phone.ended ?? { end: s.reason === 'time is up' ? 'timeout' : 'error', reason: s.reason };
  results.push({
    day, ended, steps: today.filter((r) => r.action).length, cost: s.cost, seconds: s.seconds, notifications: shown,
    checks: scenario.checks.map((c) => ({ label: c.label, ...holds(state, c) })),
  });
  const how = ended.end === 'done' ? `stopped. ${(ended as End).summary ?? ''}` : `gave up. ${ended.reason ?? ''}`;
  memory.push(`Day ${day}: you ${how}${strongest.length ? ` You remember thinking: ${strongest.map((r) => `"${r.thought}"`).join(' ')}` : ''}`);
  if (state) writeFileSync(join(out, `day${day}.state.json`), JSON.stringify(state, null, 1));
}

// Did it get what it said it got? The persona's word against the app's saved state, at the end.
const claimed = results.some((r) => (r.ended as End).goal_met === true);
const last = results.at(-1)?.checks ?? [];
const passed = last.length > 0 && last.every((c) => c.ok);
const ran = results.some((r) => r.steps > 0 || r.ended.end === 'done' || r.ended.end === 'give_up');
const verdict = !ran ? 'no run (the session failed)' : last.length === 0 ? (claimed ? 'met (its word only)' : 'not met (its word only)') : claimed ? (passed ? 'verified' : 'overclaimed') : passed ? 'underclaimed' : 'not met';
writeFileSync(join(out, 'result.json'), JSON.stringify({ scenario: scenario.id, person: person.id, run, model, situation: scenario.situation, verdict, days: results, memory }, null, 1));
say(`[${id}] verdict: ${verdict}; out: ${out}`);
await phone.close();
process.exit(0);
