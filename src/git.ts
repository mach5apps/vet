// What changed: commits since the base, plus staged, unstaged and untracked files.
import { relative, resolve } from 'node:path';

const git = (repo: string, args: string[]) => {
  const p = Bun.spawnSync(['git', ...args], { cwd: repo, stderr: 'pipe' });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${p.stderr.toString().trim()}`);
  return p.stdout.toString().split('\n').filter(Boolean);
};

/** The base to diff against: the given ref, else origin/main or main, whichever exists. */
export function defaultBase(repo: string): string {
  for (const ref of ['origin/main', 'main']) {
    if (Bun.spawnSync(['git', 'rev-parse', '--verify', '-q', ref], { cwd: repo }).exitCode === 0) return ref;
  }
  return 'HEAD';
}

/** Absolute paths of every file that differs from `base`, deleted files included. */
export function changedFiles(repo: string, base: string): string[] {
  const mergeBase = mergeBaseOf(repo, base);
  const files = new Set([
    ...git(repo, ['diff', '--name-only', mergeBase]),
    ...git(repo, ['ls-files', '--others', '--exclude-standard']),
  ]);
  return [...files].map((f) => resolve(repo, f));
}

/** The commit `changedFiles` diffs against. */
export const mergeBaseOf = (repo: string, base: string) => (base === 'HEAD' ? 'HEAD' : git(repo, ['merge-base', base, 'HEAD'])[0]);

/** A file's text at a commit, or undefined when it didn't exist there. */
export function showAt(repo: string, rev: string, file: string): string | undefined {
  const p = Bun.spawnSync(['git', 'show', `${rev}:${relative(repo, file)}`], { cwd: repo, stderr: 'pipe' });
  return p.exitCode === 0 ? p.stdout.toString() : undefined;
}
