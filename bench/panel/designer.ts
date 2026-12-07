// The designer step: a UI/UX designer agent reads the round's digest (and the screenshots it cites, and
// the app's source if given) and writes a short ranked fix list, proposals.md. It proposes; it edits
// nothing. The hillclimb loop picks one, builds it through the usual gate, and reruns the people who
// hit it to compare (compare.ts).
//
//   bun bench/panel/designer.ts --round r3 [--app-dir ../driftlight] [--model opus]
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { writeDigest } from './digest';

const args = process.argv.slice(2);
const opt = (name: string, dflt: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const round = opt('--round', '');
if (!round) throw new Error('usage: bun bench/panel/designer.ts --round <name> [--app-dir <path>] [--model opus]');
const base = resolve('.vet/panel', round);
const digest = existsSync(join(base, 'digest.md')) ? join(base, 'digest.md') : writeDigest(base);
const appDir = opt('--app-dir', '') ? resolve(opt('--app-dir', '')) : '';

const prompt = `You are a senior UI/UX designer for a phone app. Synthetic people just used the app; their thoughts, behaviour and the app's own state are summarised in ${digest}. Read it, and open the screenshots it cites (paths are relative to ${base}) for the moments you rely on.${appDir ? ` The app's source is at ${appDir} (read only): read its CLAUDE.md and README first for rules on what not to change, then find where each fix would go.` : ''}

Write a ranked fix list in Markdown, at most 5 fixes, best first. Rank by how many runs and different people hit the problem, how strong the feeling was, and whether it stopped them (quits, failed goals, not coming back). Use only problems seen in at least 2 runs or 2 people, unless one is a clear defect.

For each fix:
### <n>. <the change, as an instruction>
- Evidence: runs and people (count them), their words quoted exactly, screenshot paths, and signals (repeated or dead taps, quits, untouched things, failed checks).
- Why it matters: one or two sentences.
- The change: concrete (layout, copy with the new words, order, timing), small enough for one commit.${appDir ? '\n- Where: the files and components to change.' : ''}
- Prove it: a vet screen or flow to add or update, and the panel rerun: the scenario, the people to rerun, and a short regex of words that should come up less in their thoughts (for compare.ts --about).

Then a short section "Not app findings": things caused by the browser preview or the panel itself (for example a missing gesture), so nobody fixes the app for them.

Be specific and brief. Don't invent evidence; if the digest is thin, say so and list fewer fixes.`;

const res = spawnSync('claude', [
  '-p', prompt, '--model', opt('--model', 'opus'), '--setting-sources', 'local', '--disable-slash-commands',
  '--tools', 'Read', '--allowedTools', 'Read', ...(appDir ? ['--add-dir', appDir] : []),
  '--output-format', 'text', '--no-session-persistence',
], { cwd: base, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } });
if (res.status !== 0 || !res.stdout.trim()) {
  console.error(res.stderr || res.stdout || `claude exited ${res.status}`);
  process.exit(1);
}
writeFileSync(join(base, 'proposals.md'), `${res.stdout.trim()}\n`);
console.log(join(base, 'proposals.md'));
