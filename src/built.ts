// The prebuilt web bundle (`web.build`): the app exported once, served as static files. `gate` and
// `proof` check it instead of the dev server: no Metro to start, and a production bundle loads and
// runs faster in every browser job (Driftlight: flows and screens about 22% faster). `affected`
// keeps the warm dev server, whose edits show in a second and whose React dev warnings vet sees.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, normalize, resolve, sep } from 'node:path';

import type { Loaded } from './config';
import type { Result } from './run';

export interface Served {
  url: string;
  stop(): void;
}

/**
 * Runs `web.build.command` from the app, into a fresh `web.build.dir`. With `key` (the content hash
 * of every file in the app, the command and its environment), a build already in `dir` from the
 * same key is used as it is: the same inputs make the same bundle, and an export takes 5 to 40 s.
 */
export async function buildWeb(cfg: Loaded, key?: string): Promise<Result> {
  const b = cfg.web?.build;
  if (!b) throw new Error('No web.build in the config');
  const dir = resolve(cfg.appDir, b.dir);
  const stamp = join(cfg.stateDir, 'web-build.key');
  const t = Date.now();
  const last = key && existsSync(join(dir, 'index.html')) ? readStamp(stamp) : undefined;
  if (last && last.key === key) return { name: 'web build', ok: true, ms: 0, findings: [], failing: 0, cached: { at: last.at, ms: last.ms } };
  rmSync(stamp, { force: true });
  rmSync(dir, { recursive: true, force: true });
  const p = Bun.spawn(b.command, {
    cwd: cfg.appDir,
    env: { ...process.env, FORCE_COLOR: '0', ...cfg.web?.env, ...b.env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited;
  const ok = code === 0 && existsSync(join(dir, 'index.html'));
  if (ok && key) mkdirSync(cfg.stateDir, { recursive: true });
  if (ok && key) writeFileSync(stamp, JSON.stringify({ key, at: Date.now(), ms: Date.now() - t }));
  const why = code === 0 ? `the build passed but wrote no ${join(b.dir, 'index.html')}` : (out + err).trim().split('\n').slice(-40).join('\n');
  return { name: 'web build', ok, ms: Date.now() - t, findings: [], failing: ok ? 0 : 1, output: ok ? undefined : why };
}

function readStamp(path: string): { key: string; at: number; ms: number } | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * Serves a built app: a file when the path names one inside `dir`, else `index.html`, so a
 * single-page app answers every route. On a free port, in this process: it stops when the run ends.
 */
export function serveBuilt(dir: string): Served {
  const root = resolve(dir);
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = decodeURIComponent(new URL(req.url).pathname);
      const file = normalize(join(root, path));
      if (file.startsWith(root + sep) && existsSync(file) && statSync(file).isFile()) return new Response(Bun.file(file));
      return new Response(Bun.file(join(root, 'index.html')), { headers: { 'content-type': 'text/html; charset=utf-8' } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}
