// The phone a persona holds: one phone-sized browser page on the app, kept for the persona's whole
// run (every day of it), so saved state, the app's clock and its notification log carry over from day
// to day. run.ts owns it and serves it on localhost; server.ts (the persona's MCP server) forwards the
// persona's tool calls here.
//
// Elements get ids that stay the same from screen to screen (the test id, else the label), are looked
// up again at the moment of acting, and every result names what the finger actually hit.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright-core';

export type Knobs = { id: string; tapStyle?: 'careful' | 'quick' | 'rage' | 'fat-finger'; reading?: 'all' | 'skim' | 'none'; patience?: number; seed?: number };
type El = { id: string; name: string; role: string; x: number; y: number; w: number; h: number };
export type End = { end: 'done' | 'give_up'; goal_met?: boolean; summary?: string; reason?: string; thought?: string; feel?: string; intensity?: number };

const SEL = 'button,a[href],input,textarea,select,[role=button],[role=link],[role=tab],[role=switch],[role=checkbox],[role=radio],[role=slider],[role=adjustable],[data-testid][tabindex]';

/** Runs in the page: what can be touched now, with ids that hold across screens. */
function scan(sel: string): El[] {
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32);
  const seen = new Map<string, number>();
  const out: El[] = [];
  for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel))) {
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.opacity === '0' || el.closest('[aria-hidden=true]')) continue;
    const name = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const base = el.getAttribute('data-testid') || slug(name) || el.getAttribute('role') || el.tagName.toLowerCase();
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    out.push({ id: n > 1 ? `${base}-${n}` : base, name: name || '(no label)', role: el.getAttribute('role') || el.tagName.toLowerCase(), x: r.left, y: r.top, w: r.width, h: r.height });
  }
  return out;
}

/** Runs in the page: the touchable thing under a point, by its label. */
function under([x, y, sel]: [number, number, string]): string {
  const el = document.elementFromPoint(x, y)?.closest<HTMLElement>(sel);
  return el ? (el.getAttribute('aria-label') || el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60) || '(something without a label)' : '(nothing you can touch)';
}

export class Phone {
  browser?: Browser;
  page?: Page;
  errors: string[] = [];
  lastShot = '';
  step = 0;
  day = 1;
  stepsToday = 0;
  ended: End | undefined;
  /** The ids on screen after the last look: what the persona could have touched. */
  shown: string[] = [];
  private seed: number;
  private t0 = Date.now();

  constructor(readonly url: string, readonly out: string, public knobs: Knobs) {
    this.seed = knobs.seed ?? 1;
    mkdirSync(join(out, 'shots'), { recursive: true });
  }

  private rand() {
    this.seed = (this.seed * 1103515245 + 12345) & 0x7fffffff;
    return this.seed / 0x7fffffff;
  }

  async start(at: number, patch?: unknown) {
    const { chromium } = await import('playwright-core');
    let executablePath: string | undefined = process.env.VET_CHROME;
    try { executablePath ??= chromium.executablePath(); } catch {}
    this.browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
    const context = await this.browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, hasTouch: true, isMobile: true, timezoneId: 'UTC' });
    this.page = await context.newPage();
    this.page.on('pageerror', (e) => this.errors.push(`uncaught: ${e.message}`));
    this.page.on('console', (m) => { if (m.type() === 'error') this.errors.push(m.text().slice(0, 300)); });
    await this.page.goto(this.url, { waitUntil: 'load', timeout: 90_000 });
    await this.ready();
    await this.page.evaluate((t) => (window as any).__vet.clock.set(t), at);
    // A scenario can start the app part way in (already welcomed, some progress): vet's `state` step.
    if (patch) await this.page.evaluate((x) => (window as any).__vet.patch(x), patch);
    await this.page.waitForTimeout(800);
  }

  private async ready() {
    await this.page!.waitForFunction(() => (window as any).__vet !== undefined, null, { timeout: 90_000 });
  }

  /** Time passes with the app closed; the phone's notifications are read; the app opens cold. */
  async newDay(day: number, at: number): Promise<string[]> {
    const p = this.page!;
    this.day = day;
    this.stepsToday = 0;
    this.ended = undefined;
    await this.visible(false);
    await p.evaluate((t) => (window as any).__vet.clock.set(t), at);
    await p.waitForTimeout(300);
    const shown = await p.evaluate(() => {
      const n = (window as any).__vet.state().notifications;
      return n ? (n.shown as string[]).map((id) => n.text[id]).filter(Boolean) : [];
    }).catch(() => [] as string[]);
    await p.reload({ waitUntil: 'load' });
    await this.ready();
    await p.evaluate((t) => (window as any).__vet.clock.set(t), at);
    await p.waitForTimeout(800);
    this.lastShot = '';
    return shown;
  }

  async state(): Promise<any> {
    return this.page!.evaluate(() => JSON.parse(JSON.stringify((window as any).__vet.state()))).catch(() => null);
  }

  async close() {
    await this.browser?.close();
  }

  private settle() {
    return this.page!.evaluate(() => new Promise<void>((done) => {
      let href = location.href, frames = 0;
      const until = performance.now() + 2000;
      const tick = () => {
        if (location.href === href) frames++; else { href = location.href; frames = 0; }
        if (frames >= 4 || performance.now() > until) done(); else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    })).catch(() => {});
  }

  private signature() {
    return this.page!.evaluate(() => {
      const s = (window as any).__vet?.state?.();
      return `${location.pathname}|${document.body.innerText}|${JSON.stringify(s?.save ?? null)}`;
    }).catch(() => 'gone');
  }

  private visible(show: boolean) {
    return this.page!.evaluate((v) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (v ? 'visible' : 'hidden') });
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => !v });
      document.dispatchEvent(new Event('visibilitychange'));
    }, show);
  }

  private shotName() {
    return `d${this.day}-${String(this.step).padStart(3, '0')}.png`;
  }

  async look(): Promise<{ text: string; image?: string }> {
    const p = this.page!;
    const els = await p.evaluate(scan, SEL);
    this.shown = els.map((e) => e.id);
    const reading = this.knobs.reading ?? 'all';
    const words = await p.evaluate((r) => {
      const t = document.body.innerText.replace(/\n{2,}/g, '\n').trim();
      return r === 'none' ? '' : r === 'skim' ? t.split('\n').filter((l) => l.length < 40).slice(0, 12).join('\n') : t.slice(0, 1500);
    }, reading);
    const png = await p.screenshot();
    const h = String(Bun.hash(png));
    const changed = h !== this.lastShot;
    this.lastShot = h;
    if (changed) writeFileSync(join(this.out, 'shots', this.shotName()), png);
    const lines = els.map((e) => `${e.id}  ${e.role}  "${e.name}"  at (${Math.round(e.x + e.w / 2)}, ${Math.round(e.y + e.h / 2)})`);
    const text = [
      changed ? 'The screen (picture attached).' : 'The screen looks the same as before (no new picture).',
      words ? `Words you can read on it:\n${words}` : '(You are not reading the words.)',
      `Things you could touch (use the id in act):\n${lines.join('\n') || '(nothing obvious)'}`,
    ].join('\n\n');
    return { text, image: changed ? png.toString('base64') : undefined };
  }

  async act(a: Record<string, any>): Promise<{ text: string; image?: string }> {
    const p = this.page!;
    if (this.ended) return { text: 'This session has ended.' };
    this.step++;
    this.stepsToday++;
    const patience = this.knobs.patience ?? 40;
    if (this.stepsToday > patience) return { text: 'You have run out of patience with this app for now. Call give_up with your reason.' };
    const before = await this.signature();
    const errs = this.errors.length;
    let result = 'ok';
    let hit: string | undefined;
    const chaos: string[] = [];
    const els = await p.evaluate(scan, SEL);
    const target = a.ref ? els.find((e) => e.id === a.ref) : undefined;
    const needsTarget = ['tap', 'long_press', 'type', 'drag'].includes(a.action);
    const dist = ({ small: 60, medium: 150, large: 300 } as Record<string, number>)[a.distance ?? 'medium'] ?? 150;
    const dir = ({ left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] } as Record<string, number[]>)[a.direction ?? 'right'] ?? [1, 0];
    try {
      if (needsTarget && !target) {
        result = `there is no "${a.ref}" on the screen now`;
      } else {
        const j = this.knobs.tapStyle === 'fat-finger' ? 14 : 2;
        const x = target ? target.x + target.w / 2 + (this.rand() - 0.5) * 2 * j : 195;
        const y = target ? target.y + target.h / 2 + (this.rand() - 0.5) * 2 * j : 422;
        if (target) hit = await p.evaluate(under, [x, y, SEL] as [number, number, string]);
        switch (a.action) {
          case 'tap': {
            const times = this.knobs.tapStyle === 'rage' && this.rand() < 0.4 ? 3 : 1;
            if (times > 1) chaos.push(`tapped ${times} times fast`);
            for (let i = 0; i < times; i++) await p.mouse.click(x, y);
            break;
          }
          case 'long_press':
            await p.mouse.move(x, y); await p.mouse.down(); await p.waitForTimeout(700); await p.mouse.up();
            break;
          case 'type':
            await p.mouse.click(x, y); await p.keyboard.type(String(a.text ?? ''));
            break;
          case 'drag':
          case 'swipe': {
            const steps = a.action === 'swipe' ? 6 : 16;
            await p.mouse.move(x, y); await p.mouse.down();
            for (let i = 1; i <= steps; i++) { await p.mouse.move(x + (dir[0] * dist * i) / steps, y + (dir[1] * dist * i) / steps); await p.waitForTimeout(a.action === 'swipe' ? 8 : 25); }
            await p.mouse.up();
            break;
          }
          case 'scroll': await p.mouse.wheel(0, dir[1] * dist * 2 || 500); break;
          case 'back': await p.goBack({ timeout: 3000 }).catch(() => { result = 'nothing to go back to'; }); break;
          case 'leave_app': {
            // Off to another app for a while, then back: the app sees it hidden while its clock moves.
            const s = Math.max(1, Math.min(3600, Number(a.seconds ?? 30)));
            await this.visible(false);
            await p.evaluate((ms) => (window as any).__vet.clock.advance(ms), s * 1000);
            await p.waitForTimeout(Math.min(s, 2) * 1000);
            await this.visible(true);
            break;
          }
          case 'wait': {
            // The phone set down with the app on screen.
            const ms = Math.max(0, Math.min(180, Number(a.minutes ?? 1))) * 60_000;
            await p.evaluate((m) => (window as any).__vet.clock.advance(m), ms);
            await p.waitForTimeout(600);
            break;
          }
          case 'relaunch': await p.reload({ waitUntil: 'load' }); await this.ready(); break;
          default: result = `unknown action ${a.action}`;
        }
      }
    } catch (e) {
      result = `failed: ${(e as Error).message.split('\n')[0]}`;
    }
    await this.settle();
    await p.waitForTimeout(250);
    const changed = before !== (await this.signature());
    const view = await this.look();
    const rec = {
      t: +((Date.now() - this.t0) / 1000).toFixed(1), day: this.day, step: this.step, persona: this.knobs.id, path: new URL(p.url()).pathname,
      thought: a.thought, feel: a.feel, intensity: a.intensity, looking_at: a.looking_at,
      action: a.action, ref: a.ref, target: target?.name, hit, direction: a.direction, distance: a.distance, text: a.text, minutes: a.minutes, seconds: a.seconds,
      result, changed, chaos, errors: this.errors.slice(errs), shown: this.shown, shot: view.image ? `shots/${this.shotName()}` : undefined,
    };
    appendFileSync(join(this.out, 'steps.jsonl'), `${JSON.stringify(rec)}\n`);
    const note = [
      result !== 'ok' ? `(${result})` : '',
      hit && target && hit !== target.name ? `(Your finger landed on "${hit}".)` : '',
      result === 'ok' && !changed ? '(Nothing seemed to happen.)' : '',
    ].filter(Boolean).join(' ');
    return { text: `${note ? `${note}\n\n` : ''}${view.text}`, image: view.image };
  }

  end(e: End) {
    this.ended = e;
    appendFileSync(join(this.out, 'steps.jsonl'), `${JSON.stringify({ t: +((Date.now() - this.t0) / 1000).toFixed(1), day: this.day, step: this.step, persona: this.knobs.id, ...e })}\n`);
    return { text: 'Thanks. That is the end of this session.' };
  }

  /** Serves the phone to server.ts on a free localhost port. */
  serve(): string {
    let queue = Promise.resolve() as Promise<unknown>;
    const srv = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (req) => {
        const { name, args } = (await req.json()) as { name: string; args: Record<string, any> };
        // One call at a time: one phone, one hand.
        const run = queue.then(async () => {
          if (name === 'look') return this.look();
          if (name === 'act') return this.act(args);
          if (name === 'done' || name === 'give_up') return this.end({ end: name, ...args });
          return { text: `unknown tool ${name}` };
        });
        queue = run.catch(() => {});
        try { return Response.json(await run); }
        catch (e) { return Response.json({ text: `The phone glitched: ${(e as Error).message.split('\n')[0]}` }); }
      },
    });
    return `http://127.0.0.1:${srv.port}`;
  }
}
