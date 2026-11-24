// The app's web dev server, started once and reused by every later run: a warm Metro answers a
// changed file in a second or two, where a cold bundle takes half a minute.
import { mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Loaded } from './config';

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
 * Starts the server unless one answers already. Returns its URL and whether it was already warm.
 * `fresh` (for the gate) never reuses one: a warm server may hold a bundle from before a merge or a
 * checkout its watcher missed, or belong to another checkout on the same port.
 */
export async function ensureServer(cfg: Loaded, log: (s: string) => void, opts: { fresh?: boolean } = {}): Promise<{ url: string; warm: boolean }> {
  const url = serverUrl(cfg);
  const ready = url + (cfg.web.ready ?? '/');
  if (opts.fresh) {
    const stopped = stopServer(cfg);
    if (stopped) log('stopped the warm web server, to bundle the tree as it is now');
    const deadline = Date.now() + 15_000;
    while ((await answers(ready)) && Date.now() < deadline) await Bun.sleep(250);
    if (await answers(ready)) {
      throw new Error(stopped
        ? `The old web server still answers on ${url} after vet stopped it. Stop whatever holds port ${cfg.web.port}, then run again.`
        : `Something vet did not start is serving ${url} (another checkout's dev server?). Stop it so vet can bundle this tree, then run again.`);
    }
  } else if (await answers(ready)) return { url, warm: true };
  mkdirSync(cfg.stateDir, { recursive: true });
  const out = openSync(join(cfg.stateDir, 'server.log'), 'w');
  const cmd = cfg.web.command.map((a) => a.replace('{port}', String(cfg.web.port)));
  log(`starting the web server: ${cmd.join(' ')}`);
  const p = Bun.spawn(cmd, {
    cwd: cfg.appDir,
    // Not CI=1: Expo then turns off its file watcher, and the server would serve stale code.
    env: { ...process.env, BROWSER: 'none', ...cfg.web.env },
    stdout: out,
    stderr: out,
    stdin: 'ignore',
  });
  p.unref();
  writeFileSync(join(cfg.stateDir, 'server.pid'), String(p.pid));
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (await answers(ready)) return { url, warm: false };
    if (p.exitCode !== null) break;
    await Bun.sleep(500);
  }
  throw new Error(`The web server did not answer on ${url}. See ${join(cfg.stateDir, 'server.log')}.`);
}

export function stopServer(cfg: Loaded): boolean {
  const file = join(cfg.stateDir, 'server.pid');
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
