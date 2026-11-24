// One browser for a whole run; a fresh context (its own storage) for every screen and flow.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from 'playwright-core';

import type { Loaded } from './config';
import type { Step, Target } from './steps';

let browser: Promise<Browser> | undefined;

function executable(): string | undefined {
  if (process.env.VET_CHROME) return process.env.VET_CHROME;
  try {
    return chromium.executablePath();
  } catch {
    return undefined;
  }
}

export const launch = () => (browser ??= chromium.launch({ executablePath: executable(), args: ['--no-sandbox'] }));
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
}

export async function open(cfg: Loaded, url: string): Promise<Session> {
  const b = await launch();
  const context = await b.newContext({ viewport: cfg.viewport, deviceScaleFactor: 1, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`uncaught: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.setDefaultTimeout(8000);
  const s: Session = { context, page, errors, shots: [] };
  (s as Session & { base: string }).base = url;
  return s;
}

const locate = (page: Page, t: Target): Locator =>
  'id' in t ? page.getByTestId(t.id).first() : page.getByText(t.text, { exact: false }).first();

async function ready(page: Page) {
  await page.waitForFunction(() => (window as unknown as { __vet?: unknown }).__vet !== undefined, null, { timeout: 60_000 });
}

export async function run(cfg: Loaded, s: Session, step: Step): Promise<void> {
  const { page } = s;
  const base = (s as Session & { base: string }).base;
  switch (step.kind) {
    case 'open':
      await page.goto(base + step.route, { waitUntil: 'load', timeout: 60_000 });
      await ready(page);
      return;
    case 'tap':
      await locate(page, step.target).click();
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
    case 'gone':
      await locate(page, step.target).waitFor({ state: 'hidden' });
      return;
    case 'type':
      await locate(page, step.target).fill(step.text);
      return;
    case 'clock':
      await page.evaluate((ms) => (window as any).__vet.clock.advance(ms), step.ms);
      await page.waitForTimeout(50);
      return;
    case 'hide':
    case 'show':
      await page.evaluate((hidden) => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
        document.dispatchEvent(new Event('visibilitychange'));
      }, step.kind === 'hide');
      await page.waitForTimeout(50);
      return;
    case 'wait':
      await page.waitForTimeout(step.ms);
      return;
    case 'reload':
      // A navigation the app started a moment ago can abort the reload; let it settle, then retry once.
      await page.waitForLoadState('load');
      await page.reload({ waitUntil: 'load' }).catch(async () => {
        await page.waitForTimeout(250);
        await page.reload({ waitUntil: 'load' });
      });
      await ready(page);
      return;
    case 'state':
      await page.evaluate((p) => (window as any).__vet.patch(p), step.patch);
      await page.waitForTimeout(50);
      return;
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
