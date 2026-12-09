// Jobs and how a run reports them: a line per job for people, JSON for agents.
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';

import { ago } from './cache';
import type { Finding } from './checks';
import type { Loaded } from './config';

export interface Result {
  name: string;
  ok: boolean;
  ms: number;
  findings: Finding[];
  /** Findings that count against `ok` (allowed rules excluded). */
  failing: number;
  output?: string;
  shots?: string[];
  skipped?: string;
  /** Failed, then passed when run again alone: it passes, and is reported so someone fixes it. */
  flaky?: string;
  /** Not run: the same inputs passed before (see cache.ts). When, and how long it took then. */
  cached?: { at: number; ms: number };
  /** Browser jobs: milliseconds per kind of step (open, tap, see, check, ...). */
  spent?: Record<string, number>;
}

export interface Job {
  name: string;
  /** About how long it takes (the last run's time): the longest start first, so none is left to run alone at the end. */
  est?: number;
  run(): Promise<Omit<Result, 'name' | 'ms' | 'failing'> & { ok: boolean; modules?: string[] | null }>;
}

/** What a job's run hands back besides its result: the modules a browser job's bundle held. */
export const modulesOf = new WeakMap<Result, string[] | null>();

/**
 * Browser jobs to run at once. On the dev server: one per core, but no more than one per 2 GB of
 * memory. Each job loads and parses the whole dev bundle in its own browser context; past that, jobs
 * starve each other and wait steps time out (8 jobs on an 8 GB machine did). On the prebuilt
 * production bundle (`built`): two per core, one per 1.5 GB. A job there spends much of its time
 * waiting on frames (a tap waits for the page to hold still), not computing, and the bundle is a
 * third of the size: Driftlight's gate on 4 cores and 16 GB took 124 s with 4 jobs, 105 s with 6, 96 s with 8.
 */
export const jobs = (built = false, cores = cpus().length, mem = totalmem()) =>
  Math.max(1, built ? Math.min(cores * 2, Math.floor(mem / (1.5 * 2 ** 30))) : Math.min(cores, Math.floor(mem / 2 ** 31)));

/** Runs commands and browser jobs together; at most `limit` browser jobs at once. */
async function once(cfg: Loaded, job: Job): Promise<Result> {
  const t = Date.now();
  try {
    const { modules, ...out } = await job.run();
    const failing = out.findings.filter((f) => f.level === 'error' && !(cfg.allow ?? []).includes(f.rule)).length;
    const r: Result = { ...out, name: job.name, ms: out.cached ? 0 : Date.now() - t, failing, ok: out.ok && failing === 0 };
    if (modules !== undefined) modulesOf.set(r, modules);
    return r;
  } catch (e) {
    return { name: job.name, ok: false, ms: Date.now() - t, findings: [], failing: 1, output: (e as Error).message.split('\n').slice(0, 12).join('\n') };
  }
}

/**
 * Places for jobs that are working. A job that only waits (a `wait` step, while the app's own timers
 * run) gives its place up meanwhile, so the next job can use the core; it takes a place back, ahead of
 * jobs not yet started, when the wait is over. At most `limit` jobs work at once either way.
 */
export class Slots {
  private free: number;
  private queue: { first: boolean; go: () => void }[] = [];
  constructor(limit: number) {
    this.free = limit;
  }
  /** `again`: a job coming back from a wait, which goes ahead of jobs not yet started. */
  take(again = false): Promise<void> {
    if (this.free > 0) {
      this.free--;
      return Promise.resolve();
    }
    return new Promise((go) => {
      const w = { first: again, go };
      if (again) {
        const i = this.queue.findIndex((q) => !q.first);
        this.queue.splice(i < 0 ? this.queue.length : i, 0, w);
      } else this.queue.push(w);
    });
  }
  give() {
    const next = this.queue.shift();
    if (next) next.go();
    else this.free++;
  }
  /** Runs `idle` (a wait) without holding a place. */
  async idle<T>(idle: () => Promise<T>): Promise<T> {
    this.give();
    try {
      return await idle();
    } finally {
      await this.take(true);
    }
  }
}

const slotOf = new AsyncLocalStorage<Slots>();
/**
 * Waits without holding the job's place (see Slots), when it runs inside runAll; otherwise just waits.
 * Only for waits that use no CPU in vet or the browser worth counting: fixed `wait` steps.
 */
export const idle = <T>(f: () => Promise<T>): Promise<T> => {
  const s = slotOf.getStore();
  return s ? s.idle(f) : f();
};

/**
 * Runs jobs, at most `limit` working at once. With `retry`, a job that failed runs once more, alone, after
 * the rest: if it passes then, it passes as flaky (with the first failure kept), so load or a race
 * can't fail a run, and the flake is still reported. A real failure fails both times.
 */
export async function runAll(cfg: Loaded, list: Job[], opts: { limit?: number; retry?: boolean; onDone?: (r: Result) => void } = {}): Promise<Result[]> {
  const limit = opts.limit ?? jobs();
  const results: Result[] = new Array(list.length);
  const failed: number[] = [];
  // Longest first (by the last run's times); ties keep the list's order.
  const order = list.map((_, i) => i).sort((a, b) => (list[b].est ?? 0) - (list[a].est ?? 0) || a - b);
  const slots = new Slots(Math.max(1, limit));
  await Promise.all(order.map(async (i) => {
    await slots.take();
    try {
      const r = await slotOf.run(slots, () => once(cfg, list[i]));
      results[i] = r;
      if (!r.ok && opts.retry) failed.push(i);
      else opts.onDone?.(r);
    } finally {
      slots.give();
    }
  }));
  for (const i of failed) {
    const first = results[i];
    const again = await once(cfg, list[i]);
    results[i] = again.ok ? { ...again, flaky: (first.output ?? `${first.failing} failing`).split('\n')[0] } : first;
    opts.onDone?.(results[i]);
  }
  return results;
}

export function command(name: string, cwd: string, cmd: string[], env: Record<string, string> = {}): Job {
  return {
    name,
    async run() {
      const p = Bun.spawn(cmd, { cwd, env: { ...process.env, FORCE_COLOR: '0', ...env }, stdout: 'pipe', stderr: 'pipe' });
      const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      const code = await p.exited;
      const text = (out + err).trim();
      return { ok: code === 0, findings: [], output: code === 0 ? undefined : text.split('\n').slice(-40).join('\n') };
    },
  };
}

const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

export function line(r: Result): string {
  const mark = r.skipped ? '-' : r.ok ? (r.flaky ? '~' : '✓') : '✗';
  const notes = r.findings.length ? ` · ${r.failing} failing, ${r.findings.length - r.failing} noted` : '';
  if (r.cached) return `${mark} ${r.name.padEnd(28)} cached (same inputs passed ${ago(r.cached.at)}, in ${secs(r.cached.ms)})${notes}`;
  const extra = r.skipped ? ` (${r.skipped})` : r.flaky ? ` (flaky: failed, then passed alone: ${r.flaky})` : r.findings.length ? ` · ${r.failing} failing, ${r.findings.length - r.failing} noted` : '';
  return `${mark} ${r.name.padEnd(28)} ${secs(r.ms).padStart(6)}${extra}`;
}

export function details(r: Result): string[] {
  const out: string[] = [];
  for (const f of r.findings) out.push(`    ${f.level === 'error' ? '✗' : '·'} ${f.rule}: ${f.message}${f.where ? ` (${f.where})` : ''}`);
  if (r.output && !r.ok) out.push(...r.output.split('\n').map((l) => `    ${l}`));
  for (const s of r.shots ?? []) out.push(`    shot: ${s}`);
  return out;
}

/** Where the browser jobs that ran spent their time, by kind of step: "tap 34%, open 14%, ...". */
export function spentLine(results: Result[]): string {
  const by: Record<string, number> = {};
  for (const r of results) for (const [k, ms] of Object.entries(r.spent ?? {})) by[k] = (by[k] ?? 0) + ms;
  const total = Object.values(by).reduce((a, b) => a + b, 0);
  if (total < 1000) return '';
  const top = Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 6);
  return `browser time ${secs(total)} across jobs: ${top.map(([k, ms]) => `${k} ${Math.round((100 * ms) / total)}%`).join(', ')}`;
}

export function report(cfg: Loaded, verb: string, results: Result[], started: number, json: boolean, extra: Record<string, unknown> = {}): number {
  const ok = results.every((r) => r.ok || r.skipped);
  const summary = { verb, ok, ms: Date.now() - started, results, ...extra };
  mkdirSync(cfg.stateDir, { recursive: true });
  writeFileSync(join(cfg.stateDir, `last-${verb}.json`), JSON.stringify(summary, null, 2));
  if (json) console.log(JSON.stringify(summary, null, 2));
  else {
    for (const r of results) if (r.findings.length || (!r.ok && r.output) || r.shots?.length) console.log(`\n${r.name}\n${details(r).join('\n')}`);
    const flaky = results.filter((r) => r.flaky).length;
    const cached = results.filter((r) => r.cached).length;
    const ran = results.length - cached;
    const parts = [flaky && `${flaky} flaky: see the ~ lines`, cached && `${ran} ran, ${cached} cached: same inputs as an earlier pass; --no-cache runs them`].filter(Boolean);
    const where = spentLine(results);
    if (where) console.log(`\n${where}`);
    console.log(`\n${ok ? 'PASS' : 'FAIL'} ${verb} in ${secs(Date.now() - started)}${parts.length ? ` (${parts.join('; ')})` : ''}`);
  }
  return ok ? 0 : 1;
}
