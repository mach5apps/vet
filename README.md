# vet

Fast, scoped verification for Expo apps, made for agents. An agent changes a file, runs
`vet affected`, and in a few seconds learns whether everything that change can reach still
works: the type check, the tests that import it, and every screen and user flow it shows up in,
opened in a real browser, screenshotted and checked for accessibility and layout.

It keeps the ideas that made Exact's `verify` worth having (one step language for driving the
app, a property search, per-screen layout and accessibility checks, a relaunch check, a
friction log) and drops what made it slow: no Rust or wasm build, a warm dev server reused
between runs, jobs in parallel, and only the checks a change can affect.

## Use it in an app

Install it from git, tracking `main` (bun reads the repo's `bin` and its dependencies, Playwright
and axe-core, come with it):

```sh
bun add -d "@mach5apps/vet@github:mach5apps/vet#main"
bunx playwright-core install chromium-headless-shell   # once per machine, if no Chromium is there
```

The app's `bun.lock` pins the `main` commit it installed, so `bun install` (and
`--frozen-lockfile`) keeps that commit. To take newer vet commits, run
`bun update @mach5apps/vet` in the app, run its `vet gate`, and commit `bun.lock`.

Add a `vet.config.ts` beside the app's `package.json` (Driftlight's: `vet.config.ts` at the repo root):

```ts
import { defineConfig } from '@mach5apps/vet';

export default defineConfig({
  sources: ['src'],
  aliases: { '@/': 'src/' },
  typecheck: ['bunx', 'tsc', '--noEmit'],
  tests: { files: ['test/**/*.test.ts'], command: ['bun', 'test'] },
  web: { command: ['bunx', 'expo', 'start', '--web', '--port', '{port}'], port: 8081 },
  screens: {
    home: { route: '/', file: 'src/app/index.tsx', steps: ['see start'] },
  },
  flows: 'flows',
});
```

Then, from the app's directory, `bunx vet <verb>`, or add `"vet": "vet"` to the app's scripts and
use `bun run vet <verb>`.

| Verb | What it does |
| --- | --- |
| `vet plan` | What `affected` would run, and why, without running it |
| `vet affected` | Type check, plus the tests, screens and flows the change reaches (diff against `origin/main`) |
| `vet screen <name>... \| --all` | Open screens, screenshot them, check them |
| `vet drive "<step>"...` | Drive the app step by step, then check where it ends up |
| `vet flows [<name>...]` | Run user flows on the web |
| `vet flows --maestro <dir>` | Write the flows as Maestro YAML, for iOS and Android |
| `vet test [<file>...]` | Unit and property tests |
| `vet proof` | `affected`, then `.vet/proof/proof.md` and screenshots for the PR |
| `vet gate` | Everything, from cold (fresh web server, no `.vet/*tsbuildinfo`); run before a PR is ready |
| `vet server [stop]` | The warm web server vet reuses |
| `vet note "<text>"` | Log tooling friction to `.vet/notes.md` |

`affected`, `proof` and `gate` first check the app for merge conflicts: a file git still holds as
unmerged, or a line starting with `<<<<<<< ` or `>>>>>>> ` in any tracked or untracked text file
that isn't ignored. Either fails the run at once, naming the files, before anything else runs.

`--json` prints a machine-readable report on every verb; every run also writes
`.vet/last-<verb>.json`. Exit codes: 0 pass, 1 a check failed, 2 vet itself could not run.

Screens and flows run in parallel: one browser job per core, but no more than one per 2 GB of
memory, since each loads the whole app (`-j <n>` overrides). A screen or flow that fails runs once
more, alone, after the rest. If it passes then, it passes as **flaky**: a `~` line, a count after
PASS, `flaky` in `--json`, "pass (flaky)" in the proof. Fix flaky ones: load or a race in the flow
or the app made it fail. One that fails twice fails.

## Steps

The same language drives `vet drive`, a screen's setup and a `.flow` file:

```
open /settings          tap start               tap "Light the lamp"
see status              see status "Feeding"    gone give-up
type goal 90            clock +25m              hide / show
wait 500                reload                  state {"prefs":{"welcomed":true}}
shot beacon-running      clock at 2026-03-02T09:00:00Z
label scene "beacon at"  enabled buy-kettle      disabled buy-kettle
checked offer-yearly     unchecked offer-yearly
expect game.lumens == 6  expect timer.away == false   expect radio.unread > 0
```

`clock`, `state` and `expect` need hooks in the app's dev build, on `window.__vet`:
`clock.advance(ms)`, `clock.set(at)`, `patch(partial)` and `state()` (Driftlight's:
`src/state/store.ts`). `expect` waits up to 3 s for the state to match, then fails with what it
found. After each action (`tap`, `type`, `state`, `clock`, `hide`, `show`) and before a `reload`,
vet waits for the app's URL to hold still for a few frames, so a tap that navigates has landed
before the next step: a `reload` reloads the screen the tap went to. A flow may start with `# screens: a, b` to run whenever those screens do; without it, vet
runs the flow when a file that draws one of its test ids is affected.

## What a screen check finds

- axe-core accessibility violations (WCAG 2.1 A and AA), contrast included. Serious and critical
  ones fail; the rest are listed.
- Text that does not fit its box, text running off the screen, a page that scrolls sideways.
- Touch targets under 44×44 (listed, not failing).
- Console errors and uncaught exceptions (failing).

Rules named in the config's `allow` are listed but never fail a run.

## How it decides what is affected

It builds the import graph of the app's sources with Bun's transpiler (a few milliseconds),
follows it backwards from every changed file, and runs:

- the type check, if any source changed, and the linter on the changed files;
- each test file that imports a changed file, directly or not;
- each screen whose route file, or one of the `_layout` files around it, imports one;
- each flow that changed, that names an affected screen, or that uses a test id drawn by an
  affected file (`"start"` literally, or a template such as `` `buy-${item.id}` ``).

A change to a global file (`package.json`, `app.json`, `vet.config.ts`, `tsconfig.json`,
`metro.config.js`, the lockfile) runs everything. Platform files count together: a change to
`storage.web.ts` reaches whatever imports `./storage`.

## Not yet

- iOS and Android: `vet flows --maestro` writes the flows, but running them needs a Mac or a
  device with Maestro. `clock` and `state` need a dev-build deep link there that isn't wired yet.
- The largest text size (deferred with the post-1.0 accessibility epic).

## Gotchas

- Metro doesn't always notice a new platform file (`foo.web.tsx` next to `foo.tsx`) while it runs. If a
  screen still shows the old component, run `vet server stop` and check again.

## Working on vet

```sh
bun install
bun run check   # biome lint, tsc, bun test (about a second)
```

`test/fixture/` is a tiny app the plan tests run against; give it a file when a test needs one.
Apps track `main`, so every merge to `main` is a release: the next `bun update @mach5apps/vet`
in any app takes it. Check a change against a real app before merging: in the app, point the
dependency at your branch (`github:mach5apps/vet#<branch>`), `bun install`, and run its
`vet gate`; don't commit that pointer. Bump `version` in `package.json` when behaviour changes,
so an app's `node_modules/@mach5apps/vet` says which vet it has. CI is manual-only (Actions →
check → Run workflow), because the repo is private and runs are billed.
