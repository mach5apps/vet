// Runs one persona on the app through `claude -p`, printing its thoughts live.
//
//   bun bench/panel/run.ts bench/panel/personas/p1-skimmer.md [--url http://localhost:8090] [--model haiku] [--budget 0.25]
//
// The persona gets no file, shell or web tools and none of your Claude Code setup (CLAUDE.md, skills,
// plugins, hooks, memory): its only tools are server.ts's look, act, done and give_up. It does not use
// --bare, which never reads a Claude login (it needs ANTHROPIC_API_KEY); instead it runs from an empty
// directory with --setting-sources local and --disable-slash-commands, so an ordinary login works. Output in .vet/panel/<round>/<persona>/:
// steps.jsonl (one line per act, written as it happens), shots/, claude.jsonl (the raw stream).
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const opt = (name: string, dflt: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
const file = args.find((a) => a.endsWith('.md'));
if (!file) throw new Error('usage: bun bench/panel/run.ts <persona.md> [--url u] [--model m] [--budget usd] [--round name]');

// A persona file: `key: value` front matter (the knobs), then the voice in plain words.
const raw = readFileSync(file, 'utf8');
const [, fm = '', body = raw] = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/) ?? [];
const knobs: Record<string, string | number> = { id: basename(file, '.md') };
for (const line of fm.split('\n')) {
  const m = line.match(/^(\w+):\s*(.*)$/);
  if (m) knobs[m[1]] = /^\d+$/.test(m[2]) ? Number(m[2]) : m[2];
}
const id = String(knobs.id);
const round = opt('round', new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-'));
const out = resolve('.vet/panel', round, id);
mkdirSync(out, { recursive: true });

const system = `You are a person trying a phone app for the first time. You are not a tester, designer or developer, and you know nothing about how the app was made.

Who you are:
${body.trim()}

How this works:
- You hold the phone. Call look first, then use act for every single thing you do. Each act returns the next screen.
- Before every action, say what goes through your head in the thought field: first person, present tense, in your own everyday words, 1 to 3 sentences. React to what you actually see: colours, words, pictures, how it makes you feel, what you expect will happen, what surprised you. Be honest, including when you are bored, confused, annoyed or delighted. No UX jargon, no politeness.
- Act like yourself, not like an ideal user: skip what you would skip, tap what catches your eye, give up when you would give up.
- "wait" means you set the phone down and time passes (give minutes). "leave_app" and "come_back" mean switching to another app and back.
- Stop with done when you are finished or satisfied, or give_up when you have had enough. Then end your turn.`;

writeFileSync(join(out, 'prompt.md'), system);
const mcp = join(out, 'mcp.json');
writeFileSync(mcp, JSON.stringify({
  mcpServers: {
    panel: {
      command: 'bun',
      args: [new URL('./server.ts', import.meta.url).pathname],
      env: { PANEL_URL: opt('url', 'http://localhost:8090'), PANEL_OUT: out, PANEL_PERSONA: JSON.stringify(knobs), ...(process.env.VET_CHROME ? { VET_CHROME: process.env.VET_CHROME } : {}) },
    },
  },
}));

const claude = spawn('claude', [
  '-p', '--setting-sources', 'local', '--disable-slash-commands', '--model', opt('model', 'haiku'),
  '--system-prompt-file', join(out, 'prompt.md'),
  '--tools', '', '--mcp-config', mcp, '--strict-mcp-config', '--allowedTools', 'mcp__panel__look,mcp__panel__act,mcp__panel__done,mcp__panel__give_up',
  '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--max-budget-usd', opt('budget', '0.25'), '--no-session-persistence',
], {
  stdio: ['pipe', 'pipe', 'inherit'],
  cwd: mkdtempSync(join(tmpdir(), 'vet-panel-')), // empty, so no project CLAUDE.md or .claude/ is found
  env: { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
});

const say = (s: string) => process.stdout.write(`${s}\n`);
say(`[${id}] ${knobs.goal ?? ''}`);
claude.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: `You just installed this app. ${knobs.goal ? `What you want: ${knobs.goal}. ` : ''}Pick up the phone.` }] } })}\n`);

const deadline = setTimeout(() => { say(`[${id}] time is up`); claude.kill('SIGTERM'); }, Number(opt('minutes', '15')) * 60_000);
createInterface({ input: claude.stdout }).on('line', (line) => {
  appendFileSync(join(out, 'claude.jsonl'), `${line}\n`);
  let ev: any;
  try { ev = JSON.parse(line); } catch { return; }
  if (ev.type === 'assistant') {
    for (const c of ev.message?.content ?? []) {
      if (c.type !== 'tool_use') continue;
      const a = c.input ?? {};
      const what = c.name.replace('mcp__panel__', '');
      if (what === 'look') say(`[${id}] (looks at the phone)`);
      else if (what === 'act') say(`[${id}] ${a.feel ?? ''} ${a.intensity ?? ''}: "${a.thought ?? ''}"  -> ${a.action}${a.ref ? ` ${a.ref}` : ''}${a.minutes ? ` ${a.minutes} min` : ''}`);
      else say(`[${id}] ${what.toUpperCase()}: "${a.summary ?? a.reason ?? ''}" (${a.feel ?? ''} ${a.intensity ?? ''})`);
    }
  } else if (ev.type === 'result') {
    say(`[${id}] finished: ${ev.terminal_reason && ev.terminal_reason !== 'completed' ? ev.terminal_reason : ev.subtype}, ${ev.num_turns ?? '?'} turns, $${(ev.total_cost_usd ?? 0).toFixed(3)}, ${Math.round((ev.duration_ms ?? 0) / 1000)} s`);
    claude.stdin.end();
  }
});
claude.on('exit', (code) => { clearTimeout(deadline); say(`[${id}] out: ${out}`); process.exit(code ?? 0); });
