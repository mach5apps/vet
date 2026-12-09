// One browser for a whole run; a fresh context (its own storage) for every screen and flow.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
// Playwright loads only when a browser is needed: it takes about 0.3 s to import, longer than a run
// whose checks are all cached.
import type { Browser, BrowserContext, Locator, Page } from 'playwright-core';

import type { Loaded } from './config';
import { idle } from './run';
import type { Step, Target } from './steps';

let browser: Promise<Browser> | undefined;

function executable(chromium: typeof import('playwright-core').chromium): string | undefined {
  if (process.env.VET_CHROME) return process.env.VET_CHROME;
  try {
    return chromium.executablePath();
  } catch {
    return undefined;
  }
}

export const launch = () =>
  (browser ??= import('playwright-core').then(({ chromium }) => chromium.launch({ executablePath: executable(chromium), args: ['--no-sandbox'] })));
export async function close() {
  if (browser) await (await browser).close();
  browser = undefined;
}

export interface Session {
  context: BrowserContext;
  page: Page;
  /** Console errors and uncaught exceptions seen so far. */
  errors: string[];
  shots: string[];
  /**
   * Every module the app's bundle held, by Metro's name for it (read from the page before each
   * navigation and at the end): what the result cache keys this job on. null once vet couldn't
   * read them (no dev registry, as in a production bundle).
   */
  modules: Set<string> | null;
  /** Milliseconds spent per kind of step (open, tap, see, check...): where a job's time goes (the "browser time" line). */
  spent: Record<string, number>;
}

/** Adds `ms` to the session's time for `kind`. */
export const spend = (s: Session, kind: string, ms: number) => {
  s.spent[kind] = (s.spent[kind] ?? 0) + ms;
};

/** Adds the modules the page's bundle registered (Metro dev: `__r.getModules()`) to the session's. */
export async function collect(s: Session): Promise<void> {
  if (s.modules === null) return;
  const names = await s.page
    .evaluate(() => {
      const r = (globalThis as unknown as { __r?: { getModules?: () => unknown } }).__r;
      const m = r?.getModules?.() as Map<unknown, { verboseName?: string }> | Record<string, { verboseName?: string }> | undefined;
      if (!m) return null;
      const out: string[] = [];
      for (const v of m instanceof Map ? m.values() : Object.values(m)) {
        if (!v) continue;
        if (typeof v.verboseName !== 'string') return null;
        out.push(v.verboseName);
      }
      return out;
    })
    .catch(() => undefined);
  // undefined: no page to ask (it was navigating, or the app never loaded): keep what was seen.
  if (names === undefined) return;
  if (names === null || names.length === 0) {
    s.modules = null;
    return;
  }
  for (const n of names) s.modules.add(n);
}

export async function open(cfg: Loaded, url: string): Promise<Session> {
  const t = performance.now();
  const b = await launch();
  const context = await b.newContext({ viewport: cfg.viewport, deviceScaleFactor: 1, reducedMotion: 'reduce', timezoneId: cfg.timezone });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`uncaught: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.setDefaultTimeout(8000);
  const s: Session = { context, page, errors, shots: [], modules: new Set(), spent: { context: performance.now() - t } };
  (s as Session & { base: string }).base = url;
  return s;
}

const locate = (page: Page, t: Target): Locator =>
  'id' in t ? page.getByTestId(t.id).first() : page.getByText(t.text, { exact: false }).first();

async function ready(page: Page) {
  await page.waitForFunction(() => (window as unknown as { __vet?: unknown }).__vet !== undefined, null, { timeout: 60_000 });
}

/** Frames the URL must hold still for before a step counts as done. */
const STILL_FRAMES = 4;

/**
 * Lets the app finish what a step started. A tap that navigates changes the URL a frame or two after
 * the click returns (Expo Router's push and replace are client-side), so the next step could act on
 * the old screen: a reload would reload it. Waits until the URL has held still for a few frames,
 * counted in frames rather than milliseconds so a busy machine waits longer. At most 2 s.
 */
async function settle(page: Page) {
  await page.evaluate((still) => new Promise<void>((done) => {
    let href = location.href;
    let frames = 0;
    const until = performance.now() + 2000;
    const tick = () => {
      if (location.href === href) frames++;
      else { href = location.href; frames = 0; }
      if (frames >= still || performance.now() > until) done();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }), STILL_FRAMES).catch(() => {
    // The step navigated the whole page away (the evaluate's context is gone): nothing to wait for here.
  });
}

export async function run(cfg: Loaded, s: Session, step: Step): Promise<void> {
  const t = performance.now();
  try {
    await runStep(cfg, s, step);
  } finally {
    spend(s, step.kind, performance.now() - t);
  }
}

async function runStep(cfg: Loaded, s: Session, step: Step): Promise<void> {
  const { page } = s;
  const base = (s as Session & { base: string }).base;
  switch (step.kind) {
    case 'open':
      if (page.url() !== 'about:blank') await collect(s);
      await page.goto(base + step.route, { waitUntil: 'load', timeout: 60_000 });
      await ready(page);
      return;
    case 'tap':
      await locate(page, step.target).click();
      await settle(page);
      return;
    case 'see': {
      const l = locate(page, step.target);
      await l.waitFor({ state: 'visible' });
      if (step.text !== undefined) {
        const want = step.text;
        await page.waitForFunction(
          ([el, w]) => (el as HTMLElement).innerText.includes(w as string),
          [await l.elementHandle(), want] as const,
        ).catch(async () => {
          throw new Error(`${JSON.stringify(step.target)} shows "${await l.innerText()}", not "${want}"`);
        });
      }
      return;
    }
    case 'swipe':
      // A browser has no swipe (a mouse drag across a button is a click): it checks the element is
      // there, and the app's web stand-in shows what the swipe uncovers on a phone.
      await locate(page, step.target).waitFor({ state: 'visible' });
      return;
    case 'gone':
      await locate(page, step.target).waitFor({ state: 'hidden' });
      return;
    case 'type': {
      const l = locate(page, step.target);
      if ((await l.evaluate((el) => el.tagName)) === 'SELECT') await l.selectOption(step.text);
      else await l.fill(step.text);
      await settle(page);
      return;
    }
    case 'label': {
      const l = locate(page, step.target);
      await l.waitFor({ state: 'attached' });
      await page.waitForFunction(([el, w]) => ((el as HTMLElement).getAttribute('aria-label') ?? '').includes(w as string), [await l.elementHandle(), step.text] as const)
        .catch(async () => {
          throw new Error(`${JSON.stringify(step.target)} is labelled "${await l.getAttribute('aria-label')}", not "${step.text}"`);
        });
      return;
    }
    case 'enabled':
    case 'disabled': {
      const l = locate(page, step.target);
      const want = step.kind === 'disabled';
      await page.waitForFunction(([el, w]) => {
        const e = el as HTMLElement;
        return (e.getAttribute('aria-disabled') === 'true' || (e as HTMLButtonElement).disabled === true) === w;
      }, [await l.elementHandle(), want] as const).catch(() => {
        throw new Error(`${JSON.stringify(step.target)} is ${want ? 'enabled' : 'disabled'}`);
      });
      return;
    }
    case 'checked':
    case 'unchecked': {
      const l = locate(page, step.target);
      const want = step.kind === 'checked';
      await page.waitForFunction(([el, w]) => {
        const e = el as HTMLInputElement;
        const on = e.getAttribute('aria-checked') === 'true' || e.getAttribute('aria-selected') === 'true' || e.checked === true;
        return on === w;
      }, [await l.elementHandle(), want] as const).catch(() => {
        throw new Error(`${JSON.stringify(step.target)} is ${want ? 'not ' : ''}checked`);
      });
      return;
    }
    case 'clockAt':
      await page.evaluate((at) => (window as any).__vet.clock.set(at), step.at);
      await settle(page);
      return;
    case 'clock':
      await page.evaluate((ms) => (window as any).__vet.clock.advance(ms), step.ms);
      await settle(page);
      return;
    case 'hide':
    case 'show':
      await page.evaluate((hidden) => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
        document.dispatchEvent(new Event('visibilitychange'));
      }, step.kind === 'hide');
      await settle(page);
      return;
    case 'wait':
      // A fixed wait lets the app's own timers run: it holds no core, so another job runs meanwhile.
      await idle(() => page.waitForTimeout(step.ms));
      return;
    case 'reload':
      // A navigation the app started a moment ago can abort the reload, or be the page reloaded:
      // let it settle, then retry once.
      await page.waitForLoadState('load');
      await settle(page);
      await collect(s);
      await page.reload({ waitUntil: 'load' }).catch(async () => {
        await page.waitForTimeout(250);
        await page.reload({ waitUntil: 'load' });
      });
      await ready(page);
      return;
    case 'state':
      await page.evaluate((p) => (window as any).__vet.patch(p), step.patch);
      await settle(page);
      return;
    case 'expect': {
      const read = () => page.evaluate((path) => path.split('.').reduce((o: any, k) => (o == null ? o : o[k]), (window as any).__vet.state()), step.path);
      const holds = (v: unknown) => {
        const w = step.value as any;
        switch (step.op) {
          case '==': return JSON.stringify(v) === JSON.stringify(w);
          case '!=': return JSON.stringify(v) !== JSON.stringify(w);
          case '>': return (v as any) > w;
          case '>=': return (v as any) >= w;
          case '<': return (v as any) < w;
          case '<=': return (v as any) <= w;
        }
      };
      // The app settles within a frame or two of a step; give it up to 3 s.
      let v: unknown;
      for (const until = Date.now() + 3000; ; await page.waitForTimeout(50)) {
        v = await read();
        if (holds(v)) return;
        if (Date.now() > until) throw new Error(`expected ${step.path} ${step.op} ${JSON.stringify(step.value)}, but it is ${JSON.stringify(v)}`);
      }
    }
    case 'shot': {
      const dir = join(cfg.stateDir, 'shots');
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `${step.name}.png`);
      await page.screenshot({ path });
      s.shots.push(path);
      return;
    }
  }
}
