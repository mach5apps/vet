// The app's dev servers, each started once and reused by every later run: a warm Metro answers a
// changed file in a second or two, where a cold bundle takes half a minute. The web server serves
// the browser checks; the device server (`native.server`) serves a dev build on a phone.
import { mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Loaded } from './config';

export interface ServerSpec {
  /** Names its pid and log files in .vet: `<name>.pid`, `<name>.log`. */
  name: string;
  label: string;
  command: string[];
  port: number;
  env?: Record<string, string>;
  /** The path that answers 200 once it is up. */
  ready: string;
}

const webSpec = (cfg: Loaded): ServerSpec => ({ name: 'server', label: 'web server', command: cfg.web.command, port: cfg.web.port, env: cfg.web.env, ready: cfg.web.ready ?? '/' });

/** Metro for a dev build on a device, on its own port so it can run beside the web server. */
export const deviceSpec = (cfg: Loaded, env: Record<string, string> = {}): ServerSpec => {
  const s = cfg.native?.server ?? { command: ['bunx', 'expo', 'start', '--dev-client', '--port', '{port}'], port: 8082 };
  return { name: 'device-server', label: 'device dev server', command: s.command, port: s.port, env: { ...env, ...s.env }, ready: '/status' };
};

export const serverUrl = (cfg: Loaded) => `http://localhost:${cfg.web.port}`;

async function answers(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch {
    return false;
  }
}

/**
 * Starts the web server unless one answers already. Returns its URL and whether it was already warm.
 * `fresh` (for the gate) never reuses one: a warm server may hold a bundle from before a merge or a
 * checkout its watcher missed, or belong to another checkout on the same port.
 */
export const ensureServer = (cfg: Loaded, log: (s: string) => void, opts: { fresh?: boolean } = {}) => ensure(cfg, webSpec(cfg), log, opts);

export async function ensure(cfg: Loaded, spec: ServerSpec, log: (s: string) => void, opts: { fresh?: boolean } = {}): Promise<{ url: string; warm: boolean }> {
  const url = `http://localhost:${spec.port}`;
  const ready = url + spec.ready;
  if (opts.fresh) {
    const stopped = stop(cfg, spec.name);
    if (stopped) log(`stopped the warm ${spec.label}, to bundle the tree as it is now`);
    const deadline = Date.now() + 15_000;
    while ((await answers(ready)) && Date.now() < deadline) await Bun.sleep(250);
    if (await answers(ready)) {
      throw new Error(stopped
        ? `The old ${spec.label} still answers on ${url} after vet stopped it. Stop whatever holds port ${spec.port}, then run again.`
        : `Something vet did not start is serving ${url} (another checkout's dev server?). Stop it so vet can bundle this tree, then run again.`);
    }
  } else if (await answers(ready)) return { url, warm: true };
  mkdirSync(cfg.stateDir, { recursive: true });
  const out = openSync(join(cfg.stateDir, `${spec.name}.log`), 'w');
  const cmd = spec.command.map((a) => a.replace('{port}', String(spec.port)));
  log(`starting the ${spec.label}: ${cmd.join(' ')}`);
  const p = Bun.spawn(cmd, {
    cwd: cfg.appDir,
    // Not CI=1: Expo then turns off its file watcher, and the server would serve stale code.
    env: { ...process.env, BROWSER: 'none', ...spec.env },
    stdout: out,
    stderr: out,
    stdin: 'ignore',
  });
  p.unref();
  writeFileSync(join(cfg.stateDir, `${spec.name}.pid`), String(p.pid));
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (await answers(ready)) return { url, warm: false };
    if (p.exitCode !== null) break;
    await Bun.sleep(500);
  }
  throw new Error(`The ${spec.label} did not answer on ${url}. See ${join(cfg.stateDir, `${spec.name}.log`)}.`);
}

export const stopServer = (cfg: Loaded) => stop(cfg, 'server');

export function stop(cfg: Loaded, name: string): boolean {
  const file = join(cfg.stateDir, `${name}.pid`);
  try {
    const pid = Number(readFileSync(file, 'utf8'));
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(Number(readFileSync(file, 'utf8')), 'SIGTERM');
    } catch {
      return false;
    }
  }
  rmSync(file, { force: true });
  return true;
}
