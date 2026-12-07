// A persona's only way to touch the app: a tiny MCP server (stdio, JSON-RPC, one message a line)
// that `claude -p` starts for one persona. It holds that persona's browser page and offers four
// tools: look, act, done, give_up. `act` must carry the persona's thought, so a thought is recorded
// before every action, and the chaos knobs (repeat taps, jitter) are applied here, where the persona
// can't skip them. Every act is appended to <out>/steps.jsonl as it happens.
//
// Spike (bench/, not part of vet's verbs): env PANEL_URL, PANEL_OUT, PANEL_PERSONA (JSON knobs).
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Browser, Page } from 'playwright-core';

type Knobs = { id: string; tapStyle?: 'careful' | 'quick' | 'rage' | 'fat-finger'; reading?: 'all' | 'skim' | 'none'; patience?: number; seed?: number };

const url = process.env.PANEL_URL ?? 'http://localhost:8090';
const out = process.env.PANEL_OUT ?? '.vet/panel/spike';
const knobs: Knobs = JSON.parse(process.env.PANEL_PERSONA ?? '{"id":"p0"}');
const maxSteps = knobs.patience ?? 40;
mkdirSync(join(out, 'shots'), { recursive: true });
const log = (...a: unknown[]) => console.error('[panel]', ...a); // stdout is the protocol

// A small seeded random, so a persona's chaos is the same on a re-run.
let seed = knobs.seed ?? 1;
const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

let browser: Browser | undefined;
let page: Page | undefined;
const errors: string[] = [];
let refs = new Map<string, { x: number; y: number; w: number; h: number; name: string }>();
let lastShot = '';
let step = 0;
const t0 = Date.now();
let ended = false;

async function start(): Promise<Page> {
  if (page) return page;
  const { chromium } = await import('playwright-core');
  let executablePath: string | undefined = process.env.VET_CHROME;
  try { executablePath ??= chromium.executablePath(); } catch {}
  browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, hasTouch: true, isMobile: true, timezoneId: 'UTC' });
  page = await context.newPage();
  page.on('pageerror', (e) => errors.push(`uncaught: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
  await page.goto(url, { waitUntil: 'load', timeout: 90_000 });
  await page.waitForFunction(() => (window as any).__vet !== undefined, null, { timeout: 90_000 });
  await page.waitForTimeout(800);
  return page;
}

/** Waits for the URL to hold still a few frames (as vet's steps do), at most 2 s. */
const settle = (p: Page) => p.evaluate(() => new Promise<void>((done) => {
  let href = location.href, frames = 0;
  const until = performance.now() + 2000;
  const tick = () => {
    if (location.href === href) frames++; else { href = location.href; frames = 0; }
    if (frames >= 4 || performance.now() > until) done(); else requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
})).catch(() => {});

/** What changed on screen and in the app's state: the dead-tap test. */
const signature = (p: Page) => p.evaluate(() => {
  const s = (window as any).__vet?.state?.();
  return `${location.pathname}|${document.body.innerText.length}|${document.body.innerText.slice(0, 400)}|${JSON.stringify(s ?? null).length}`;
}).catch(() => 'gone');

async function observe(p: Page): Promise<{ text: string; image?: string }> {
  const seen = await p.evaluate((reading) => {
    const sel = 'button,a[href],input,textarea,select,[role=button],[role=link],[role=tab],[role=switch],[role=checkbox],[role=radio],[role=slider],[data-testid][tabindex]';
    const items: { x: number; y: number; w: number; h: number; name: string; role: string }[] = [];
    for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel))) {
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.opacity === '0' || el.closest('[aria-hidden=true]')) continue;
      const name = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      items.push({ x: r.left, y: r.top, w: r.width, h: r.height, name: name || '(no label)', role: el.getAttribute('role') || el.tagName.toLowerCase() });
    }
    const text = document.body.innerText.replace(/\n{2,}/g, '\n').trim();
    const shown = reading === 'none' ? '' : reading === 'skim' ? text.split('\n').filter((l) => l.length < 40).slice(0, 12).join('\n') : text.slice(0, 1500);
    return { items, text: shown };
  }, knobs.reading ?? 'all');
  refs = new Map();
  const lines = seen.items.map((it, i) => {
    const ref = `e${i + 1}`;
    refs.set(ref, it);
    return `${ref}  ${it.role}  "${it.name}"  at (${Math.round(it.x + it.w / 2)}, ${Math.round(it.y + it.h / 2)})`;
  });
  const png = await p.screenshot();
  const h = String(Bun.hash(png));
  const changed = h !== lastShot;
  lastShot = h;
  if (changed) writeFileSync(join(out, 'shots', `${String(step).padStart(3, '0')}.png`), png);
  const text = [
    changed ? 'The screen (picture attached).' : 'The screen looks the same as before (no new picture).',
    seen.text ? `Words you can read on it:\n${seen.text}` : '(You are not reading the words.)',
    `Things you could touch:\n${lines.join('\n') || '(nothing obvious)'}`,
  ].join('\n\n');
  return { text, image: changed ? png.toString('base64') : undefined };
}

type Act = { action: string; ref?: string; text?: string; minutes?: number; thought: string; feel: string; intensity: number; looking_at?: string };

async function act(a: Act) {
  const p = await start();
  step++;
  if (step > maxSteps) return { text: 'You have run out of patience with this app. Call give_up now with your reason.' };
  const before = await signature(p);
  const errs = errors.length;
  let result = 'ok';
  const chaos: string[] = [];
  const target = a.ref ? refs.get(a.ref) : undefined;
  try {
    switch (a.action) {
      case 'tap':
      case 'long_press': {
        if (!target) { result = `no ${a.ref} on screen`; break; }
        const j = knobs.tapStyle === 'fat-finger' ? 14 : 2;
        const x = target.x + target.w / 2 + (rand() - 0.5) * 2 * j;
        const y = target.y + target.h / 2 + (rand() - 0.5) * 2 * j;
        if (a.action === 'long_press') { await p.mouse.move(x, y); await p.mouse.down(); await p.waitForTimeout(700); await p.mouse.up(); }
        else {
          const times = knobs.tapStyle === 'rage' && rand() < 0.4 ? 3 : 1;
          if (times > 1) chaos.push(`tapped ${times} times fast`);
          for (let i = 0; i < times; i++) await p.mouse.click(x, y);
        }
        break;
      }
      case 'type':
        if (!target) { result = `no ${a.ref} on screen`; break; }
        await p.mouse.click(target.x + target.w / 2, target.y + target.h / 2);
        await p.keyboard.type(a.text ?? '');
        break;
      case 'scroll_down': await p.mouse.wheel(0, 500); break;
      case 'scroll_up': await p.mouse.wheel(0, -500); break;
      case 'back': await p.goBack({ timeout: 3000 }).catch(() => { result = 'nothing to go back to'; }); break;
      case 'leave_app':
      case 'come_back':
        await p.evaluate((hidden) => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
          Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
          document.dispatchEvent(new Event('visibilitychange'));
        }, a.action === 'leave_app');
        break;
      case 'wait': {
        const ms = Math.max(0, Math.min(180, a.minutes ?? 1)) * 60_000;
        await p.evaluate((m) => (window as any).__vet.clock.advance(m), ms);
        await p.waitForTimeout(600);
        break;
      }
      case 'relaunch': await p.reload({ waitUntil: 'load' }); await p.waitForFunction(() => (window as any).__vet !== undefined); break;
      default: result = `unknown action ${a.action}`;
    }
  } catch (e) {
    result = `failed: ${(e as Error).message.split('\n')[0]}`;
  }
  await settle(p);
  await p.waitForTimeout(250);
  const after = await signature(p);
  const changed = before !== after;
  const view = await observe(p);
  const rec = {
    t: +((Date.now() - t0) / 1000).toFixed(1), step, persona: knobs.id, path: new URL(p.url()).pathname,
    thought: a.thought, feel: a.feel, intensity: a.intensity, looking_at: a.looking_at,
    action: a.action, ref: a.ref, target: target?.name, text: a.text, minutes: a.minutes,
    result, changed, chaos, errors: errors.slice(errs), shot: view.image ? `shots/${String(step).padStart(3, '0')}.png` : undefined,
  };
  appendFileSync(join(out, 'steps.jsonl'), `${JSON.stringify(rec)}\n`);
  const note = result !== 'ok' ? `(${result}) ` : changed ? '' : '(Nothing seemed to happen.) ';
  return { text: `${note}${view.text}`, image: view.image };
}

const end = (kind: 'done' | 'give_up', a: Record<string, unknown>) => {
  ended = true;
  appendFileSync(join(out, 'steps.jsonl'), `${JSON.stringify({ t: +((Date.now() - t0) / 1000).toFixed(1), step, persona: knobs.id, end: kind, ...a })}\n`);
  return { text: 'Thanks. That is the end of your session.' };
};

const feeling = {
  thought: { type: 'string', description: 'What goes through your head right now, first person, present tense, 1 to 3 sentences, honest and emotional. Say what you look at and how it makes you feel.' },
  feel: { type: 'string', description: 'One word for your feeling (calm, curious, delighted, confused, annoyed, anxious, bored, ...)' },
  intensity: { type: 'integer', minimum: 1, maximum: 5, description: 'How strong the feeling is, 1 mild to 5 overwhelming' },
};
const tools = [
  { name: 'look', description: 'Look at the phone screen. Call this first.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  {
    name: 'act',
    description: 'Do one thing on the phone, saying first what you think and feel. Returns what the screen shows next.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['thought', 'feel', 'intensity', 'action'],
      properties: {
        ...feeling,
        looking_at: { type: 'string', description: 'What on the screen holds your attention' },
        action: { type: 'string', enum: ['tap', 'long_press', 'type', 'scroll_down', 'scroll_up', 'back', 'leave_app', 'come_back', 'wait', 'relaunch'] },
        ref: { type: 'string', description: 'The thing to touch, e.g. e3, for tap, long_press, type' },
        text: { type: 'string', description: 'What to type, for type' },
        minutes: { type: 'number', description: 'For wait: how many minutes pass with the phone set down (up to 180)' },
      },
    },
  },
  { name: 'done', description: 'You got what you came for, or you are happy to stop. Ends your session.', inputSchema: { type: 'object', additionalProperties: false, required: ['summary', 'goal_met', ...Object.keys(feeling)], properties: { ...feeling, summary: { type: 'string', description: 'In your own words: how was it, what you liked, what bothered you' }, goal_met: { type: 'boolean' } } } },
  { name: 'give_up', description: 'You are fed up or lost and stop using the app. Ends your session.', inputSchema: { type: 'object', additionalProperties: false, required: ['reason', ...Object.keys(feeling)], properties: { ...feeling, reason: { type: 'string' } } } },
];

const content = (r: { text: string; image?: string }) => [{ type: 'text', text: r.text }, ...(r.image ? [{ type: 'image', data: r.image, mimeType: 'image/png' }] : [])];

async function handle(msg: { id?: number | string; method: string; params?: any }) {
  switch (msg.method) {
    case 'initialize':
      return { protocolVersion: msg.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'panel', version: '0.0.1' } };
    case 'ping': return {};
    case 'tools/list': return { tools };
    case 'tools/call': {
      const { name, arguments: a = {} } = msg.params ?? {};
      if (ended) return { content: [{ type: 'text', text: 'Your session has ended.' }] };
      if (name === 'look') { const p = await start(); return { content: content(await observe(p)) }; }
      if (name === 'act') return { content: content(await act(a)) };
      if (name === 'done' || name === 'give_up') return { content: content(end(name, a)) };
      return { content: [{ type: 'text', text: `unknown tool ${name}` }], isError: true };
    }
    default:
      throw Object.assign(new Error(`method not found: ${msg.method}`), { code: -32601 });
  }
}

const send = (o: unknown) => process.stdout.write(`${JSON.stringify(o)}\n`);
let queue = Promise.resolve();
createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return; // a notification
  // One call at a time: the page is a single phone in one hand.
  queue = queue.then(async () => {
    try { send({ jsonrpc: '2.0', id: msg.id, result: await handle(msg) }); }
    catch (e) { log(e); send({ jsonrpc: '2.0', id: msg.id, error: { code: (e as any).code ?? -32000, message: (e as Error).message } }); }
  });
}).on('close', async () => { await queue; await browser?.close(); process.exit(0); });
