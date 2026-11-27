// The app's dev servers, each started once and reused by every later run: a warm Metro answers a
// changed file in a second or two, where a cold bundle takes half a minute. The web server serves
// the browser checks; the device server (`native.server`) serves a dev build on a phone.
//
// A server is reused only when it is this checkout's: the process listening on its port is the one
// vet started from this checkout (or its child), or runs from this app's directory. Another
// worktree's server, or another app's, on the same port is never reused: vet says whose it is and
// starts this checkout's on a free port, which it records in .vet/<name>.port for later runs.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Loaded } from './config';

export interface ServerSpec {
  /** Names its pid, port and log files in .vet: `<name>.pid`, `<name>.port`, `<name>.log`. */
  name: string;
  label: string;
  command: string[];
  /** The port it wants: the config's, or the environment's override. */
  port: number;
  /** The variable that sets the port for this checkout: a port it names is used or vet fails. */
  portEnv: string;
  env?: Record<string, string>;
  /** The path that answers 200 once it is up. */
  ready: string;
}

const envPort = (v: string) => Number(process.env[v]) || undefined;

export const webSpec = (cfg: Loaded): ServerSpec => {
  if (!cfg.web || !cfg.preview) throw new Error('This app has no web preview (vet.config.ts preview: false): run screens and flows on a device, vet device ios|android.');
  const web = cfg.web;
  return { name: 'server', label: 'web server', command: web.command, port: envPort('VET_PORT') ?? web.port, portEnv: 'VET_PORT', env: web.env, ready: web.ready ?? '/' };
};

/** Metro for a dev build on a device, on its own port so it can run beside the web server. */
export const deviceSpec = (cfg: Loaded, env: Record<string, string> = {}): ServerSpec => {
  const s = cfg.native?.server ?? { command: ['bunx', 'expo', 'start', '--dev-client', '--port', '{port}'], port: 8082 };
  return { name: 'device-server', label: 'device dev server', command: s.command, port: envPort('VET_DEVICE_PORT') ?? s.port, portEnv: 'VET_DEVICE_PORT', env: { ...env, ...s.env }, ready: '/status' };
};

async function answers(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch {
    return false;
  }
}

const readNum = (f: string) => {
  try {
    return Number(readFileSync(f, 'utf8').trim()) || undefined;
  } catch {
    return undefined;
  }
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** The port this checkout's server runs on, from the last start, else the one it wants. */
export const portOf = (cfg: Loaded, spec: ServerSpec) => readNum(join(cfg.stateDir, `${spec.name}.port`)) ?? spec.port;

/**
 * The pids listening on a TCP port: from /proc on Linux, lsof elsewhere. Undefined when this
 * machine can't say (no /proc and no lsof), and empty when nothing here listens (on WSL with
 * mirrored networking, a Windows process may hold it all the same).
 */
export function listeners(port: number): number[] | undefined {
  if (existsSync('/proc/net/tcp')) {
    const hex = port.toString(16).toUpperCase().padStart(4, '0');
    const inodes = new Set<string>();
    for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
      let text = '';
      try {
        text = readFileSync(f, 'utf8');
      } catch {
        continue;
      }
      for (const l of text.split('\n').slice(1)) {
        const c = l.trim().split(/\s+/);
        // local_address is ip:port, st 0A is LISTEN, inode is the 10th column.
        if (c[1]?.endsWith(`:${hex}`) && c[3] === '0A') inodes.add(c[9]);
      }
    }
    if (inodes.size === 0) return [];
    const pids: number[] = [];
    for (const p of readdirSync('/proc')) {
      if (!/^\d+$/.test(p)) continue;
      let fds: string[] = [];
      try {
        fds = readdirSync(`/proc/${p}/fd`);
      } catch {
        continue;
      }
      for (const fd of fds) {
        try {
          const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${p}/fd/${fd}`));
          if (m && inodes.has(m[1])) {
            pids.push(Number(p));
            break;
          }
        } catch {
          // Gone, or not ours to read.
        }
      }
    }
    return pids;
  }
  const r = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8', timeout: 10_000 });
  if (r.error) return undefined;
  return (r.stdout ?? '').split('\n').filter(Boolean).map(Number);
}

/** The working directory of a process: where a dev server's app is. */
export function cwdOf(pid: number): string | undefined {
  try {
    return readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    const r = spawnSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8', timeout: 10_000 });
    return /^n(.+)$/m.exec(r.stdout ?? '')?.[1];
  }
}

const commandOf = (pid: number) => spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 10_000 }).stdout?.trim() || '?';

/** `pid` and the processes it started, and theirs. */
export function processTree(pid: number): Set<number> {
  const out = new Set([pid]);
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: 10_000 });
  const kids = new Map<number, number[]>();
  for (const l of (r.stdout ?? '').split('\n')) {
    const [p, pp] = l.trim().split(/\s+/).map(Number);
    if (p) kids.set(pp, [...(kids.get(pp) ?? []), p]);
  }
  const queue = [pid];
  while (queue.length) {
    for (const k of kids.get(queue.pop()!) ?? []) {
      if (out.has(k)) continue;
      out.add(k);
      queue.push(k);
    }
  }
  return out;
}

export type Holder = { mine: true } | { mine: false; who: string } | undefined;

/**
 * Whose server holds `port`: this checkout's, someone else's (said as pid, command and directory),
 * or nobody's (undefined).
 */
export function holder(cfg: Loaded, spec: ServerSpec, port: number): Holder {
  const pid = readNum(join(cfg.stateDir, `${spec.name}.pid`));
  const ours = pid && alive(pid) && portOf(cfg, spec) === port ? processTree(pid) : new Set<number>();
  const l = listeners(port);
  if (l === undefined) return ours.size ? { mine: true } : { mine: false, who: 'a process vet did not start from this checkout' };
  if (l.length === 0) return undefined;
  if (l.some((p) => ours.has(p) || cwdOf(p) === cfg.appDir)) return { mine: true };
  const p = l[0];
  return { mine: false, who: `pid ${p} (${commandOf(p)}), from ${cwdOf(p) ?? 'a directory vet cannot read'}` };
}

/** Whether something accepts connections on the port, whatever it is. */
async function taken(port: number): Promise<boolean> {
  try {
    const s = Bun.listen({ hostname: '0.0.0.0', port, socket: { data() {} } });
    s.stop(true);
  } catch {
    return true;
  }
  const l = listeners(port);
  return !!l?.length || (await answers(`http://localhost:${port}/`));
}

async function freePort(from: number): Promise<number> {
  for (let p = from + 1; p < from + 50; p++) if (!(await taken(p))) return p;
  throw new Error(`No free port in ${from + 1}–${from + 49} for a dev server.`);
}

/**
 * Starts the web server unless this checkout's answers already. Returns its URL and whether it was
 * already warm. `fresh` (for the gate) never reuses one: a warm server may hold a bundle from
 * before a merge or a checkout its watcher missed.
 */
export const ensureServer = (cfg: Loaded, log: (s: string) => void, opts: { fresh?: boolean } = {}) => ensure(cfg, webSpec(cfg), log, opts);

export async function ensure(cfg: Loaded, spec: ServerSpec, log: (s: string) => void, opts: { fresh?: boolean } = {}): Promise<{ url: string; port: number; warm: boolean }> {
  const last = portOf(cfg, spec);
  if (opts.fresh) {
    if (stop(cfg, spec.name)) {
      log(`stopped the warm ${spec.label}, to bundle the tree as it is now`);
      const deadline = Date.now() + 15_000;
      while (holder(cfg, spec, last) && Date.now() < deadline) await Bun.sleep(250);
    }
  } else if (holder(cfg, spec, last)?.mine) {
    // This checkout's, maybe still starting (another vet run started it a moment ago).
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      if (await answers(`http://localhost:${last}${spec.ready}`)) return { url: `http://localhost:${last}`, port: last, warm: true };
      if (!holder(cfg, spec, last)) break;
      await Bun.sleep(500);
    }
  }

  // A port named by the environment is this checkout's to use; the config's is shared by every
  // checkout of the app, so when another holds it this one moves.
  let port = spec.port;
  const h = holder(cfg, spec, port);
  if (h || (await taken(port))) {
    const who = h && !h.mine ? h.who : 'something else';
    if (envPort(spec.portEnv)) throw new Error(`${spec.portEnv}=${port}, but ${who} holds that port. Stop it, or pick another port.`);
    if (h?.mine) {
      throw new Error(`This checkout's old ${spec.label} still holds port ${port} and doesn't answer. Run vet server stop, then run again.`);
    }
    port = await freePort(port);
    log(`port ${spec.port} is held by ${who}, not this checkout's ${spec.label}; starting this checkout's on ${port} (${spec.portEnv} picks one)`);
  }

  mkdirSync(cfg.stateDir, { recursive: true });
  const out = openSync(join(cfg.stateDir, `${spec.name}.log`), 'w');
  const cmd = spec.command.map((a) => a.replace('{port}', String(port)));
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
  writeFileSync(join(cfg.stateDir, `${spec.name}.port`), String(port));
  const url = `http://localhost:${port}`;
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (await answers(url + spec.ready)) return { url, port, warm: false };
    if (p.exitCode !== null) break;
    await Bun.sleep(500);
  }
  throw new Error(`The ${spec.label} did not answer on ${url}. See ${join(cfg.stateDir, `${spec.name}.log`)}.`);
}

export const stopServer = (cfg: Loaded) => stop(cfg, 'server');

export function stop(cfg: Loaded, name: string): boolean {
  const file = join(cfg.stateDir, `${name}.pid`);
  const pid = readNum(file);
  rmSync(join(cfg.stateDir, `${name}.port`), { force: true });
  if (!pid) return false;
  // The server's children too: `bunx expo start` runs Metro in a node it starts.
  const all = [...processTree(pid)].reverse();
  let any = false;
  try {
    process.kill(-pid, 'SIGTERM');
    any = true;
  } catch {
    // Not a process group leader.
  }
  for (const p of all) {
    try {
      process.kill(p, 'SIGTERM');
      any = true;
    } catch {
      // Already gone.
    }
  }
  rmSync(file, { force: true });
  return any;
}
