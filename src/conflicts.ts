// Merge conflicts left in the tree: unmerged index entries, and conflict markers in files.
// Checked before anything else runs, because the type check and the web bundle can both miss
// them (a stale incremental build, a server that bundled the tree before the merge).
import { relative, resolve } from 'node:path';

export interface Conflicts {
  /** Files git still holds as unmerged (`UU` and friends in `git status`). */
  unmerged: string[];
  /** Files with a line starting with a conflict marker, as `file:line`. */
  markers: string[];
}

const MARKER = '^(<<<<<<<|>>>>>>>)( |$)';

const lines = (p: ReturnType<typeof Bun.spawnSync>) => (p.stdout ?? '').toString().split('\n').filter(Boolean);

/** Conflicts under `dir` (paths relative to `dir`), in tracked and untracked, non-ignored text files. */
export function findConflicts(repo: string, dir = repo): Conflicts {
  const rel = (f: string) => relative(dir, resolve(repo, f));
  const scope = relative(repo, dir) || '.';
  const unmerged = Bun.spawnSync(['git', 'diff', '--name-only', '--diff-filter=U', '--', scope], { cwd: repo, stderr: 'pipe' });
  // -I skips binary files; --untracked also searches new files, still honouring .gitignore.
  const grep = Bun.spawnSync(['git', 'grep', '-n', '-I', '--untracked', '--full-name', '-E', MARKER, '--', scope], { cwd: repo, stderr: 'pipe' });
  // git grep exits 1 when nothing matches; anything above that is git failing.
  for (const p of [unmerged, grep]) {
    if (p.exitCode !== 0 && !(p === grep && p.exitCode === 1)) {
      throw new Error(`git could not check for merge conflicts: ${(p.stderr ?? '').toString().trim()}`);
    }
  }
  const markers = lines(grep).map((l) => {
    const m = l.match(/^(.+?):(\d+):/);
    return m ? `${rel(m[1])}:${m[2]}` : rel(l);
  });
  return { unmerged: [...new Set(lines(unmerged))].map(rel), markers };
}

/** A one-paragraph account for people, or undefined when the tree is clean. */
export function describeConflicts(c: Conflicts): string | undefined {
  if (c.unmerged.length + c.markers.length === 0) return undefined;
  const files = [...new Set([...c.unmerged, ...c.markers.map((m) => m.replace(/:\d+$/, ''))])];
  const out = [`Merge conflicts in ${files.length} file(s): ${files.join(', ')}`];
  if (c.unmerged.length) out.push(`  unmerged in git: ${c.unmerged.join(', ')}`);
  if (c.markers.length) out.push(`  conflict markers at: ${c.markers.join(', ')}`);
  out.push('Resolve them (and `git add` the files) before vet checks anything else.');
  return out.join('\n');
}
