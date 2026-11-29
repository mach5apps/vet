// The per-screen checks Exact's verify made: accessibility (axe), contrast, text cut off or
// pushed off screen, touch targets, and errors in the console.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Page } from 'playwright-core';

export interface Finding {
  rule: string;
  level: 'error' | 'warn';
  message: string;
  /** What it is about: a test id, a selector or a text. */
  where?: string;
}

/**
 * Rules that judge a browser, not a phone: keyboard focus, and the HTML document around the app.
 * A phone app (no 'web' in the config's platforms) gets them listed, not failing: nobody meets
 * them on iOS or Android. An app that ships on the web gets them as usual.
 */
export const BROWSER_ONLY = new Set([
  'scrollable-region-focusable', 'frame-focusable-content', 'frame-title', 'bypass',
  'meta-viewport', 'meta-refresh', 'html-lang-valid', 'html-xml-lang-mismatch', 'valid-lang', 'server-side-image-map',
]);

/** Downgrades browser-only findings to notes for an app that doesn't ship on the web. */
export function forPlatforms(findings: Finding[], web: boolean): Finding[] {
  if (web) return findings;
  return findings.map((f) => (BROWSER_ONLY.has(f.rule) && f.level === 'error' ? { ...f, level: 'warn', message: `${f.message} (browser only: this app doesn't ship on the web)` } : f));
}

const axeSource = () => readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');

export async function checkScreen(page: Page, errors: string[], web = true): Promise<Finding[]> {
  const findings: Finding[] = errors.map((e) => ({ rule: 'console', level: 'error' as const, message: e.slice(0, 300) }));

  await page.addScriptTag({ content: axeSource() });
  const axe = (await page.evaluate(async () => {
    // RN-web draws a page of divs; these rules judge the document, not what a person meets.
    const r = await (window as any).axe.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] },
      rules: { 'html-has-lang': { enabled: false }, 'document-title': { enabled: false } },
    });
    return r.violations.map((v: any) => ({
      id: v.id,
      impact: v.impact,
      help: v.help,
      // Name each node as a person would find it: its test id, else its text, then axe's reason.
      where: v.nodes.slice(0, 3).map((n: any) => {
        const el = document.querySelector(n.target.join(' ')) as HTMLElement | null;
        const id = el?.closest('[data-testid]')?.getAttribute('data-testid');
        const text = (el?.innerText ?? '').trim().slice(0, 40);
        const why = (n.failureSummary ?? '').split('\n').slice(1, 2).join('').trim();
        return `${id ? `#${id}` : n.target.join(' ')}${text ? ` "${text}"` : ''}${why ? ` (${why})` : ''}`;
      }).join('; '),
    }));
  })) as { id: string; impact: string; help: string; where: string }[];
  for (const v of axe) {
    findings.push({ rule: v.id, level: v.impact === 'critical' || v.impact === 'serious' ? 'error' : 'warn', message: v.help, where: v.where });
  }

  const layout = (await page.evaluate(() => {
    const out: { rule: string; message: string; where: string }[] = [];
    const W = window.innerWidth;
    const name = (el: Element) => el.getAttribute('data-testid') ?? (el.textContent ?? '').trim().slice(0, 40);
    if (document.scrollingElement && document.scrollingElement.scrollWidth > W + 1) {
      out.push({ rule: 'page-scrolls-sideways', message: `The page is ${document.scrollingElement.scrollWidth}px wide on a ${W}px screen`, where: 'page' });
    }
    // A row that scrolls sideways (a shelf, a carousel) puts its later items past the edge on
    // purpose: they're one swipe away, not cut off. Its own box must still be on the screen.
    const inShelf = (el: Element) => {
      for (let a = el.parentElement; a; a = a.parentElement) {
        const ox = getComputedStyle(a).overflowX;
        if ((ox === 'auto' || ox === 'scroll') && a.scrollWidth > a.clientWidth + 1) {
          const box = a.getBoundingClientRect();
          return box.left >= -1 && box.right <= W + 1;
        }
      }
      return false;
    };
    for (const el of Array.from(document.querySelectorAll('div, span'))) {
      const h = el as HTMLElement;
      if (!h.innerText || h.children.length > 0) continue;
      const r = h.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const cs = getComputedStyle(h);
      const clamps = cs.webkitLineClamp !== 'none' && cs.webkitLineClamp !== '';
      if (!clamps && (h.scrollWidth > h.clientWidth + 1 || h.scrollHeight > h.clientHeight + 2) && cs.overflow !== 'visible') {
        out.push({ rule: 'text-clipped', message: `"${h.innerText.slice(0, 40)}" does not fit its box`, where: name(h) });
      }
      if ((r.right > W + 1 || r.left < -1) && !inShelf(h)) out.push({ rule: 'off-screen', message: `"${h.innerText.slice(0, 40)}" runs off the screen`, where: name(h) });
    }
    for (const el of Array.from(document.querySelectorAll('[role=button],[role=tab],[role=radio],[role=switch],button,a[href]'))) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.width < 44 || r.height < 44) out.push({ rule: 'touch-target', message: `${Math.round(r.width)}×${Math.round(r.height)} is under 44×44`, where: name(el) });
    }
    return out;
  })) as { rule: string; message: string; where: string }[];
  for (const l of layout) findings.push({ ...l, level: l.rule === 'touch-target' ? 'warn' : 'error' });
  return forPlatforms(findings, web);
}
