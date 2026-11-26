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
| `vet flows --maestro <dir>` | Write the flows as Maestro YAML, for iOS and Android (to look at or hand on; to run them, `vet device`) |
| `vet device ios\|android [<flow>...]` | Run the flows on a simulator or emulator with Maestro (see Device runs) |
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
`src/state/store.ts`); on a device they are deep links instead (see Device runs). `expect` waits up to 3 s for the state to match, then fails with what it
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

## Device runs

`vet device android` (or `ios`) runs the same `.flow` files on a booted emulator or simulator with
[Maestro](https://docs.maestro.dev), plus any hand-written Maestro flows the app keeps. It's the
slow check, minutes rather than seconds, for what the web can't show: native tabs and sheets,
SwiftUI and Compose controls, the keyboard, a real backend. `affected` and `gate` never run it.

```sh
vet device android                      # every flow, on the one emulator that is up
vet device ios check-in relaunch        # two flows, on the booted simulator (macOS)
vet device android --record             # write screenshot baselines instead of comparing
vet device android --release            # an installed release build: no dev server
vet device android --device emulator-5556
```

It runs from macOS or Linux (WSL included), not Windows. Android needs `adb` (on PATH, or under
`ANDROID_HOME`); iOS needs macOS with Xcode. Both need Maestro
(`curl -fsSL https://get.maestro.mobile.dev | bash`) and a JDK 17+; vet looks past a `JAVA_HOME`
that points at an older one (macOS `java_home`, `/usr/lib/jvm`, Android Studio's JBR).

A run:

1. finds the device: the one that is up, or `--device <adb serial | simulator UDID>`;
2. runs `native.before` from the app (reset a test account, seed a local backend); failing stops the run;
3. steadies the device for screenshots: Android's demo-mode status bar (12:00, full battery, no
   notifications), animations off, the soft keyboard always shown; the simulator's status bar at 9:41;
4. on Android, `adb reverse`s Metro's port and `native.reverse` (a local backend's), so the
   emulator reaches this machine as `localhost`;
5. starts Metro for the dev build (`native.server`, by default
   `bunx expo start --dev-client --port 8082`, beside the web server), reused like the web server
   (`vet server stop` stops both), and bundles once before the app asks;
6. writes the flows as Maestro YAML into `.vet/device/<platform>/flows/` and runs them, with the
   hand-written ones, in one `maestro test`; each flow's result comes from Maestro's JUnit report.
   Maestro's screenshots and logs are in `.vet/device/<platform>/out/` and `maestro.log`.

Each flow starts from a clean install: `clearState` (and the keychain on iOS), then the dev
client's link to Metro (`exp+<slug>://expo-development-client/?url=…&disableOnboarding=1&__expo_disable_fab=1&__expo_disable_auto_launch=1`: no intro sheet, and no floating tools button or dev menu over the app), which
also skips the dev menu's intro sheet. Launching first and linking second races the dev launcher,
which then drops the link, so the link is the launch. It waits for `native.ready` and retries a
launch that hangs. `reload` stops the app and starts it the same way without clearing it.

```ts
native: {
  ready: 'streak-card',                       // a test id on screen once the app has started
  app: ({ release }) => (release ? {} : { appId: 'com.example.app.dev', scheme: 'app-dev' }),
  server: { command: ['bunx', 'expo', 'start', '--dev-client', '--port', '{port}'], port: 8082 },
  before: ['bun', 'scripts/e2e/reset.ts'],
  reverse: [54321],                           // a local Supabase API, say
  env: { E2E_EMAIL: 'e2e@example.test' },     // `-e` for every flow, and before's environment
  maestro: '.maestro',                         // hand-written flows (not subflows/, not config.yaml)
  baselines: 'flows/baselines',               // default
  threshold: 97,                              // default, in percent
},
```

`app` defaults to app.json's bundle id (iOS) or package (Android), its scheme and slug.

**Steps on a device.** Most steps map straight to Maestro (`tap` → `tapOn`, `see` → `assertVisible`,
`hide` → the home button, `show` → back to the app). `see x "text"` and `label x "text"` match an
element with that id whose text or accessibility label contains the text. `wait` only waits for
animations to end. `shot <name>` compares the screen against `<baselines>/<platform>/<name>.png`
(below `threshold` fails); with `--record` it writes that file, and with no baseline yet it only
captures. Baselines depend on the device, so record and compare on the same emulator or simulator.

**`clock`, `state` and `expect` need the app's help.** On the web they call `window.__vet`; on a
phone vet can't, so they reach the app's dev build as deep links on its own scheme. The app
handles links under `vet/` (with Expo Router, in `src/app/+native-intent.tsx`, returning `null` so
it stays on its screen) and never in a release build:

| Link | The app |
| --- | --- |
| `<scheme>://vet/clock?advance=<ms>` | moves its clock |
| `<scheme>://vet/clock?at=<epoch ms>` | sets its clock |
| `<scheme>://vet/state?patch=<URI-encoded JSON>` | patches its state, as `__vet.patch` |
| `<scheme>://vet/expect?id=<id>&path=<p>&op=<op>&value=<JSON>&to=<url>` | checks that `state()` at `path` compares so to `value` (`==`, `!=`, `>`, `>=`, `<`, `<=`, as on the web), for up to 3 s, then POSTs `{"ok": true}` or `{"ok": false, "message": "expected … but it is …"}` to `<url>/expect/<id>` |

For `expect`, vet serves `<url>` during the run (on Android through `adb reverse`), and the flow
waits for the app's answer in a script, failing with the app's message. Nothing is drawn on screen.

Give the dev build a scheme of its own when it installs beside the store build, or Android may
ask which app should open the link.

**Hand-written flows** get these parameters, so they can start the same build the same way:
`APP_ID`, `APP_SCHEME`, `DEV_SERVER` and `DEV_CLIENT_LINK` (empty for `--release`), `VET_READY`,
`VET_PLATFORM`, `VET_URL`, `RECORD_BASELINES`, plus `native.env`. A screenshot they take at
`vet-baselines/<platform>/<name>` is copied into the baselines on `--record`.

## Not yet

- iOS on a device without a Mac: an EAS Workflow `type: maestro` job could run the same YAML.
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
