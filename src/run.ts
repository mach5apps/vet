// Jobs and how a run reports them: a line per job for people, JSON for agents.
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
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
}

export interface Job {
  name: string;
  run(): Promise<Omit<Result, 'name' | 'ms' | 'failing'> & { ok: boolean }>;
}

export const jobs = (n = cpus().length) => Math.max(1, n);

/** Runs commands and browser jobs together; at most `limit` browser jobs at once. */
export async function runAll(cfg: Loaded, list: Job[], opts: { limit?: number; onDone?: (r: Result) => void } = {}): Promise<Result[]> {
  const limit = opts.limit ?? jobs();
  const results: Result[] = new Array(list.length);
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const i = next++;
      const t = Date.now();
      let r: Result;
      try {
        const out = await list[i].run();
        const failing = out.findings.filter((f) => f.level === 'error' && !(cfg.allow ?? []).includes(f.rule)).length;
        r = { ...out, name: list[i].name, ms: Date.now() - t, failing, ok: out.ok && failing === 0 };
      } catch (e) {
        r = { name: list[i].name, ok: false, ms: Date.now() - t, findings: [], failing: 1, output: (e as Error).message.split('\n').slice(0, 12).join('\n') };
      }
      results[i] = r;
      opts.onDone?.(r);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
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
  const mark = r.skipped ? '-' : r.ok ? '✓' : '✗';
  const extra = r.skipped ? ` (${r.skipped})` : r.findings.length ? ` · ${r.failing} failing, ${r.findings.length - r.failing} noted` : '';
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
    console.log(`\n${ok ? 'PASS' : 'FAIL'} ${verb} in ${secs(Date.now() - started)}`);
  }
  return ok ? 0 : 1;
}
