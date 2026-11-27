// A screen job: open its route in a fresh app, run its setup steps, screenshot it, check it.
import { checkScreen } from './checks';
import { close as closeBrowser, open, run } from './browser';
import { type Loaded, type Screen, shipsWeb } from './config';
import type { Job } from './run';
import { parseFlow, parseStep, type Step } from './steps';

export function screenJob(cfg: Loaded, url: string, name: string, screen: Screen): Job {
  return {
    name: `screen ${name}`,
    async run() {
      const s = await open(cfg, url);
      try {
        const steps: Step[] = [{ kind: 'open', route: screen.route }, ...(screen.steps ?? []).map(parseStep), { kind: 'wait', ms: 300 }, { kind: 'shot', name }];
        for (const step of steps) await run(cfg, s, step);
        const findings = await checkScreen(s.page, s.errors, shipsWeb(cfg));
        return { ok: true, findings, shots: s.shots };
      } finally {
        await s.context.close();
      }
    },
  };
}

export function flowJob(cfg: Loaded, url: string, name: string, text: string): Job {
  return {
    name: `flow ${name}`,
    async run() {
      const { steps, lines } = parseFlow(text);
      const s = await open(cfg, url);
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
        return { ok: true, findings: errors, shots: s.shots };
      } finally {
        await s.context.close();
      }
    },
  };
}

export { closeBrowser };
