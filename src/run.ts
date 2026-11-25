// Jobs and how a run reports them: a line per job for people, JSON for agents.
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';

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
}

export interface Job {
  name: string;
  run(): Promise<Omit<Result, 'name' | 'ms' | 'failing'> & { ok: boolean }>;
}

/**
 * Browser jobs to run at once: one per core, but no more than one per 2 GB of memory. Each job loads
 * and parses the whole app in its own browser context; past that, jobs starve each other and wait
 * steps time out (8 jobs on an 8 GB machine did).
 */
export const jobs = (n = Math.min(cpus().length, Math.floor(totalmem() / 2 ** 31))) => Math.max(1, n);

/** Runs commands and browser jobs together; at most `limit` browser jobs at once. */
async function once(cfg: Loaded, job: Job): Promise<Result> {
  const t = Date.now();
  try {
    const out = await job.run();
    const failing = out.findings.filter((f) => f.level === 'error' && !(cfg.allow ?? []).includes(f.rule)).length;
    return { ...out, name: job.name, ms: Date.now() - t, failing, ok: out.ok && failing === 0 };
  } catch (e) {
    return { name: job.name, ok: false, ms: Date.now() - t, findings: [], failing: 1, output: (e as Error).message.split('\n').slice(0, 12).join('\n') };
  }
}

/**
 * Runs jobs, at most `limit` at once. With `retry`, a job that failed runs once more, alone, after
 * the rest: if it passes then, it passes as flaky (with the first failure kept), so load or a race
 * can't fail a run, and the flake is still reported. A real failure fails both times.
 */
export async function runAll(cfg: Loaded, list: Job[], opts: { limit?: number; retry?: boolean; onDone?: (r: Result) => void } = {}): Promise<Result[]> {
  const limit = opts.limit ?? jobs();
  const results: Result[] = new Array(list.length);
  const failed: number[] = [];
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const i = next++;
      const r = await once(cfg, list[i]);
      results[i] = r;
      if (!r.ok && opts.retry) failed.push(i);
      else opts.onDone?.(r);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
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

export function report(cfg: Loaded, verb: string, results: Result[], started: number, json: boolean, extra: Record<string, unknown> = {}): number {
  const ok = results.every((r) => r.ok || r.skipped);
  const summary = { verb, ok, ms: Date.now() - started, results, ...extra };
  mkdirSync(cfg.stateDir, { recursive: true });
  writeFileSync(join(cfg.stateDir, `last-${verb}.json`), JSON.stringify(summary, null, 2));
  if (json) console.log(JSON.stringify(summary, null, 2));
  else {
    for (const r of results) if (r.findings.length || (!r.ok && r.output) || r.shots?.length) console.log(`\n${r.name}\n${details(r).join('\n')}`);
    const flaky = results.filter((r) => r.flaky).length;
    console.log(`\n${ok ? 'PASS' : 'FAIL'} ${verb} in ${secs(Date.now() - started)}${flaky ? ` (${flaky} flaky: see the ~ lines)` : ''}`);
  }
  return ok ? 0 : 1;
}
