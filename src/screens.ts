// A screen job: open its route in a fresh app, run its setup steps, screenshot it, check it.
import { checkScreen } from './checks';
import { close as closeBrowser, collect, open, run, spend, type Session } from './browser';
import { type Loaded, type Screen, shipsWeb } from './config';
import type { Job } from './run';
import { parseFlow, parseStep, type Step } from './steps';

/** `url`: the app's address, asked for only when the job runs (a cached job needs no server). */
export type Url = string | (() => Promise<string>);
const at = (u: Url) => (typeof u === 'string' ? Promise.resolve(u) : u());

async function timed<T>(s: Session, kind: string, f: () => Promise<T>): Promise<T> {
  const t = performance.now();
  try {
    return await f();
  } finally {
    spend(s, kind, performance.now() - t);
  }
}

export function screenJob(cfg: Loaded, url: Url, name: string, screen: Screen): Job {
  return {
    name: `screen ${name}`,
    async run() {
      const s = await open(cfg, await at(url));
      try {
        const steps: Step[] = [{ kind: 'open', route: screen.route }, ...(screen.steps ?? []).map(parseStep), // A moment for what the last step started (a sheet closing) to finish; as a `wait`, it holds no core.
          { kind: 'wait', ms: 300 }, { kind: 'shot', name }];
        for (const step of steps) await run(cfg, s, step);
        const findings = await timed(s, 'check', () => checkScreen(s.page, s.errors, shipsWeb(cfg)));
        await timed(s, 'collect', () => collect(s));
        return { ok: true, findings, shots: s.shots, modules: s.modules ? [...s.modules] : null, spent: s.spent };
      } finally {
        await s.context.close();
      }
    },
  };
}

export function flowJob(cfg: Loaded, url: Url, name: string, text: string): Job {
  return {
    name: `flow ${name}`,
    async run() {
      const { steps, lines, platforms } = parseFlow(text);
      // A flow for phones only (`# platforms: android`, say) has nothing to check in the browser.
      if (platforms && !platforms.includes('web')) return { ok: true, findings: [], skipped: `its # platforms: header is ${platforms.join(', ')}: run it with vet device` };
      const s = await open(cfg, await at(url));
      try {
        if (steps[0]?.kind !== 'open') await run(cfg, s, { kind: 'open', route: '/' });
        for (let i = 0; i < steps.length; i++) {
          try {
            await run(cfg, s, steps[i]);
          } catch (e) {
            const shot = { kind: 'shot', name: `${name}-failed` } as const;
            await run(cfg, s, shot).catch(() => {});
            throw new Error(`step ${i + 1} "${lines[i]}": ${(e as Error).message.split('\n')[0]}\n    shot: ${s.shots.at(-1) ?? ''}`);
          }
        }
        const errors = s.errors.map((e) => ({ rule: 'console', level: 'error' as const, message: e.slice(0, 300) }));
        await timed(s, 'collect', () => collect(s));
        return { ok: true, findings: errors, shots: s.shots, modules: s.modules ? [...s.modules] : null, spent: s.spent };
      } finally {
        await s.context.close();
      }
    },
  };
}

export { closeBrowser };
