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

Then, from the app's directory, set it up and say where it ships:

```sh
bunx vet init             # iOS and Android (the default): a phone app
bunx vet init --web       # it ships on the web too
```

`vet init` writes a starter `vet.config.ts` from what the app has (its source folder, tsconfig
aliases, Biome, tests, a home screen), adds a `vet` script and ignores `.vet/`. Run on an app that
has a config, it changes only the choice. It never asks: the flags decide, so an agent can run it,
and without one it keeps the app's choice. See [Where the app ships](#where-the-app-ships).

A `vet.config.ts` sits beside the app's `package.json` (Driftlight's: `vet.config.ts` at the repo root):

```ts
import { defineConfig } from '@mach5apps/vet';

export default defineConfig({
  platforms: ['ios', 'android'],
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
| `vet init [--web \| --no-web] [--no-preview]` | Set the app up for vet, and record where it ships (`--dry-run` says what would change) |
| `vet plan` | What `affected` would run, and why, without running it |
| `vet affected` | Type check, plus the tests, screens and flows the change reaches (diff against `origin/main`) |
| `vet screen <name>... \| --all` | Open screens, screenshot them, check them |
| `vet drive "<step>"...` | Drive the app step by step, then check where it ends up |
| `vet flows [<name>...]` | Run user flows on the web |
| `vet flows --maestro <dir>` | Write the flows as Maestro YAML, for iOS and Android (to look at or hand on; to run them, `vet device`) |
| `vet device ios\|android [<flow>...]` | Run the flows on a simulator or emulator with Maestro (see Device runs) |
| `vet device build ios\|android` | Build and install the dev build, and record its native fingerprint |
| `vet test [<file>...]` | Unit and property tests |
| `vet proof` | `affected`, then `.vet/proof/proof.md` and screenshots for the PR |
| `vet gate` | Everything, from cold (fresh web server or a fresh `web.build`, no `.vet/*tsbuildinfo`), except passes whose inputs are unchanged; run before a PR is ready |
| `vet server [stop]` | The warm web server vet reuses (`stop` stops the device server too, after closing the app on the device) |
| `vet note "<text>"` | Log tooling friction to `.vet/notes.md` |

Every verb that runs checks takes `--no-cache`: run them all, even those whose inputs match an
earlier pass (see [Cached passes](#cached-passes)).

`affected`, `proof` and `gate` first check the app for merge conflicts: a file git still holds as
unmerged, or a line starting with `<<<<<<< ` or `>>>>>>> ` in any tracked or untracked text file
that isn't ignored. Either fails the run at once, naming the files, before anything else runs.

`--json` prints a machine-readable report on every verb; every run also writes
`.vet/last-<verb>.json`. Exit codes: 0 pass, 1 a check failed, 2 vet itself could not run.

Screens and flows run in parallel: on the dev server one browser job per core, but no more than
one per 2 GB of memory, since each loads the whole app; on the prebuilt bundle (below) two per core,
one per 1.5 GB, since a job there mostly waits on frames (`-j <n>` overrides). A fixed `wait` step
holds no place meanwhile: another job runs while the app's timers do. Every run that drove the
browser ends with where that time went, by kind of step (`browser time 575s across jobs: tap 32%,
open 13%, ...`); each result's `spent` in `--json` and `.vet/last-<verb>.json` has it per job.
A screen or flow that fails runs once
more, alone, after the rest. If it passes then, it passes as **flaky**: a `~` line, a count after
PASS, `flaky` in `--json`, "pass (flaky)" in the proof. Fix flaky ones: load or a race in the flow
or the app made it fail. One that fails twice fails.

## Cached passes

A check that passed is not run again while everything it read is the same: it shows as
`✓ <name> cached (same inputs passed 4 min ago, in 2.3s)`, its screenshots are put back in
`.vet/shots`, and PASS says how many ran and how many were cached. On Driftlight (4 cores) a
`gate` with nothing changed takes 0.25 s instead of about 2 minutes, and `affected` run again on the
same branch 0.5 s instead of 20 s. What each check is keyed on, all by content hash:

- **Type check and lint**: every TypeScript, JavaScript and JSON file git sees in the app, and the lockfile.
- **Tests**: every file git sees in the app (a test can read any of them).
- **A screen or flow**: the exact files its bundle held. After each job vet reads the page's module
  registry (Metro's `__r.getModules()` in the dev bundle: every module it was served, the app's and
  node_modules', not only the ones that ran), and keeps them with their hashes, like a compiler's
  depfile. Also in the key: the job's own steps or flow text, which files exist under `sources` (a
  route added or removed), the `global` files with `.env*`, `babel.config.js` and `patches/`, the
  web server's command and env, `EXPO_PUBLIC_*`, the viewport, `platforms` and `allow`, vet's own
  source, Playwright's version and the browser. Where vet can't read the registry (a production
  bundle), the job is keyed on every file git sees in the app.

Expo Router loads every route, so a change to any app source reruns every screen and flow; a change
to a test, a flow, a doc or a screenshot reruns only what reads it. Each check keeps its last 4
passes, so undoing an edit finds its pass again.

What it never does: keep a failure, a flaky pass (one that needed its retry), or a pass whose files
changed while it ran (each file is hashed as the run starts and again when the check passes).
`gate` takes only passes seen on a web server started fresh for their run, as its own is; a pass
on a warm server (its watcher could have missed an edit) counts for `affected`, `proof`, `screen`
and `flows`. A pass older than a day is not used (`VET_CACHE_HOURS`), since a screen that doesn't
pin the clock draws the time of day. `--no-cache` (or `VET_NO_CACHE=1`) runs everything and keeps
the new passes. The cache lives in `.vet/cache` (`VET_CACHE_DIR` moves it); deleting it is always
safe. A file's hash is reused while its size, mtime, ctime and inode match (as git's index does).

When nothing has to run, vet starts no web server and no browser. Jobs that do run start longest
first, by their last run's time, so a long flow doesn't run alone at the end.

## Where the app ships

Every screenshot and flow `affected`, `proof` and `gate` run is taken on the **web**: the app's
Expo web dev server, in a phone-sized headless Chromium. That's a preview of the phone app, not a
check of a website: the same React Native code, drawn by react-native-web. It's the only UI check
that runs in seconds, and the only one a Linux cloud container can run at all (no simulator, no
emulator without KVM). Native UI (tabs, sheets, SwiftUI and Compose controls, the keyboard) shows
only in `vet device`, minutes per run.

So the choice is about the product, not the preview. `platforms` in `vet.config.ts`:

| | `platforms` | The browser | Browser-only findings |
| --- | --- | --- | --- |
| A phone app (default) | `['ios', 'android']` | vet's preview; proof says so | listed, not failing |
| Ships on the web too (`--web`) | `['ios', 'android', 'web']` | a shipped platform | fail, as any finding |
| No preview (`--no-preview`) | `['ios', 'android']`, `preview: false` | none | — |

Browser-only findings are the ones nobody meets on a phone: a scrolling box a keyboard can't focus,
the HTML document's language or frames. Everything else (contrast, labels, text cut off or off
screen, console errors) counts either way: it's the same on the phone.

**Keep the preview for a phone app.** Expo serves the web only when `app.json`'s `platforms` lists
`web` (or has no list), so `vet init` keeps `web` there while the preview is on. Dropping it is
what `--no-preview` does: Expo then won't build for the web at all, and `affected`, `proof` and
`gate` check types, lint and tests, with one `-` line naming the screens and flows to run with
`vet device`. Choose it only for an app whose code can't draw on the web.

## The prebuilt web bundle

With `web.build` in the config, `gate` and `proof` export the app once and check the static
files instead of the dev server (`affected`, `screen` and `flows` take `--built` to do the same):

```ts
web: {
  command: ['bunx', 'expo', 'start', '--web', '--port', '{port}'],
  port: 8081,
  build: { command: ['bunx', 'expo', 'export', '--platform', 'web', '--output-dir', '.vet/web-build'], dir: '.vet/web-build', env: { EXPO_PUBLIC_VET: '1' } },
},
```

`command` runs from the app with `web.env` and then `build.env`, into a `dir` vet empties first
(unless the build there came from the same files: every file git sees in the app, the command and
its environment; then it's used as it is, `✓ web build cached`, and `--no-cache` builds anyway);
vet serves `dir` itself on a free port, answering every route that names no file with
`index.html`. The build is a result of its own (`web build`); when it fails, no screen or flow
runs. A production bundle needs no Metro to start and loads faster in every browser job:
Driftlight's gate went from 64-67 s to 49 s, flows and screens about 22% faster (a 4-core
container, Metro's cache warm; a cold cache adds about 20 s to the export). Later, with 192 screens
and flows: 213 s on the dev server, 96 s on the prebuilt bundle with 8 jobs (each job's app load
1.5 s → 0.65 s with 4 at once).

What changes: React's development warnings don't exist in a production build, so vet's
console-error check no longer sees them; `affected` still runs on the dev server and does. The
app's test hooks must be on in this build too, keyed on a variable from `build.env` rather than on
`NODE_ENV` alone (Driftlight's: `src/state/store.ts`):

```ts
if (process.env.NODE_ENV !== 'production' || process.env.EXPO_PUBLIC_VET === '1') window.__vet = { ... };
```

Never ship that variable in a store build: `EXPO_PUBLIC_*` values are inlined into the bundle.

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
swipe row-0 left
expect game.lumens == 6  expect timer.away == false   expect radio.unread > 0
```

`clock`, `state` and `expect` need hooks in the app's dev build, on `window.__vet`:
`clock.advance(ms)`, `clock.set(at)`, `patch(partial)` and `state()` (Driftlight's:
`src/state/store.ts`); on a device they are deep links instead (see Device runs). `expect` waits up to 3 s for the state to match, then fails with what it
found. `swipe <target> left|right|up|down` drags a finger across the element's middle on a device: `swipe
row-0 left` uncovers an action a row keeps under it. The browser has no swipe (a mouse drag across
a button is a click), so there it only checks the element is there: the app's web stand-in should
show what the swipe uncovers. After each action (`tap`, `swipe`, `type`, `state`, `clock`, `hide`, `show`) and before a `reload`,
vet waits for the app's URL to hold still for a few frames, so a tap that navigates has landed
before the next step: a `reload` reloads the screen the tap went to. A flow may start with `# screens: a, b` to run whenever those screens do; without it, vet
runs the flow when a file that draws one of its test ids is affected. `# platforms: web` keeps a
flow off `vet device`: use it for one that checks what a browser stand-in draws (a camera's
placeholder, a fake answer), and say why on the next line. A device run lists the flows it left out.
The other way round, `# platforms: android, ios` (or one of them) keeps a flow out of the browser,
for what only a phone has: a native map's markers, tapped by their label (`tap "Zuni Café, 8.4"`).

Everything vet runs is in one time zone, `timezone` in `vet.config.ts` (an IANA name, default
`UTC`): the preview's browser, and `TZ` for the tests, the dev server and the build. So
`clock at 2026-11-24T09:00:00` (no zone: local time) and a fixed epoch in a `state` step mean the
same moment on a laptop at UTC−5 as in the cloud, and a day that rolls over at local midnight rolls
over at the same step everywhere. On a device the phone's own zone applies.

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

**Files the config imports** (shared test fixtures, say, that screens' `state` steps are built
from) are followed too: vet loads `vet.config.ts` as it was at the base, with those files as they
were there, and runs the screens whose setup (route, file or steps) changed, and the flows that
name them. Adding a fixture nothing uses yet runs no screen. Tests are followed by import as
usual. Don't list such a file in `global`: that runs everything, and `plan` says it could be
traced. When vet can't load the old config, it runs every screen and says why (`?` in `plan`).

## Worktrees side by side

Each checkout runs its own dev servers. vet reuses a server only when it is this checkout's: the
process listening on the port is the one vet started here (or its child), or runs from this app's
directory. When another checkout or app holds the configured port, vet says whose it is (pid,
command, directory) and starts this checkout's on the next free port, remembered in
`.vet/<server>.port` until `vet server stop`. So two worktrees can run `vet affected` and
`vet device android` one after the other without stopping each other's servers, and neither tests
the other's code. To pin a checkout's ports, set `VET_PORT` (web) and `VET_DEVICE_PORT` (Metro for
the dev build); vet fails rather than move off a port you named. Android emulators are shared, and
a device run reverses whatever port this checkout's Metro is on.

## Device runs

`vet device android` (or `ios`) runs the same `.flow` files on a booted emulator or simulator with
[Maestro](https://docs.maestro.dev), plus any hand-written Maestro flows the app keeps. It's the
slow check, minutes rather than seconds, for what the web can't show: native tabs and sheets,
SwiftUI and Compose controls, the keyboard, a real backend. `affected` and `gate` never run it.

```sh
vet device build android                # once, and after a native change: build, install, record
vet device android                      # every flow, on the emulator that is up (or one vet boots)
vet device ios check-in relaunch        # two flows, on the booted simulator (macOS)
vet device android --record             # write screenshot baselines instead of comparing
vet device android --release            # an installed release build: no dev server
vet device android --device emulator-5556
vet device android --no-boot            # stop, rather than boot an AVD, when none is up
```

It runs from macOS or Linux (WSL included), not Windows. Android needs `adb` (on PATH, or under
`ANDROID_HOME`); iOS needs macOS with Xcode. Both need Maestro
(`curl -fsSL https://get.maestro.mobile.dev | bash`) and a JDK 17+; vet looks past a `JAVA_HOME`
that points at an older one (macOS `java_home`, `/usr/lib/jvm`, Android Studio's JBR, a JDK
unpacked in `~/.local/share` or `~/.local/lib`). A fresh shell often lacks what a login shell sets,
so vet sets `ANDROID_HOME` from the SDK it finds (Gradle fails "SDK location not found" without
it) and puts a `node` on PATH when there is none (`~/.local/share/node-*`, nvm, fnm, mise, Volta),
for everything it starts.

A run:

1. finds the device: the one that is up, or `--device <adb serial | simulator UDID>`. On Android it
   first makes sure adb answers (see WSL below), and when no device is up it boots one (unless
   `--no-boot`): `VET_AVD`, else `native.android.avd`, else the first AVD, with
   `-no-snapshot-save -no-boot-anim`, waiting for Android to finish booting. It warns when the
   AVD has less than 4 GB of RAM: with Android Studio's 2 GB default, a dev build starts so slowly
   that Android kills it at launch, and every flow fails;
2. checks the dev build on the device was built from this tree's native code (below), in seconds;
3. runs `native.before` from the app (reset a test account, seed a local backend); failing stops the run;
3. steadies the device for screenshots: Android's demo-mode status bar (12:00, full battery, no
   notifications), animations off, the soft keyboard always shown; the simulator's status bar at 9:41;
4. starts this checkout's Metro for the dev build (`native.server`, by default
   `bunx expo start --dev-client --port 8082`, beside the web server), reused like the web server
   (`vet server stop` stops both), and bundles once before the app asks;
5. on Android, `adb reverse`s Metro's port, vet's answer server and `native.reverse` (a local
   backend's), so the emulator reaches this machine as `localhost`;
6. writes the flows as Maestro YAML into `.vet/device/<platform>/flows/` and runs them, with the
   hand-written ones, in one `maestro test`; each flow's result comes from Maestro's JUnit report.
   Maestro's screenshots and logs are in `.vet/device/<platform>/out/` and `maestro.log`;
7. then, pass or fail, closes the app and removes every forward it made. Left behind, the dev
   client keeps reconnecting through a forward to a stopped server, and each refused connection
   blocks adb's server for about two minutes: every adb command, and the next run, hangs.
   `vet server stop` does the same for the device server's forward before stopping it.

**Two drivers.** Maestro runs the steps by default. With `native.driver: 'agemu'` (or
`--driver agemu`, or `VET_DRIVER=agemu`), vet runs each flow's steps itself through
[agentic-emulator](https://github.com/piotr-graczyk-dev/agentic-emulator) (`agemu`), which reads
the screen in milliseconds where Maestro takes hundreds, and needs no JVM. Everything around the
steps stays vet's (the device found, the fingerprint, `before`, Metro, `adb reverse`, the
teardown), and so does the step language: the same `.flow` files run on either driver. What's
different under agemu:

- It drives only devices agemu made: `agemu create --platform android --name pixel`, then
  `agemu boot agemu-pixel` (a new Android device prepares once, 7-8 minutes), then
  `vet device build android` onto it. agemu needs an Apple Silicon Mac for iOS, and macOS, or
  Linux with `/dev/kvm` (WSL2 with nested virtualization), for Android. No real phones.
- Hand-written Maestro flows (`native.maestro`) don't run; `shot` captures and records baselines
  but doesn't compare them yet.
- Each flow starts from `agemu clear-data` (and no keychain wipe on iOS), then the dev-client link.
- On iOS, agemu's screen lists only accessibility elements (buttons, text, inputs). A test ID on
  a plain container view (a screen's root, say) isn't on it, so a `native.ready` or `see` on one
  never holds under agemu, while Maestro finds it. Point them at an accessible element instead.

To measure both on one device, from the app's directory:
`bun node_modules/@mach5apps/vet/bench/device-drivers.ts android` (or `ios`). It makes and boots
an `agemu-vet` device if none is up, installs the dev build, times a screenshot, a screen read and
one more step both ways, runs the same flows with each driver, and writes `.vet/device-bench.md`.

**Nothing waits forever.** Every adb call has a time limit (15 s, `VET_ADB_TIMEOUT_MS`): a wedged
adb ends the run saying so, and what to do. Maestro is stopped when it prints nothing for
`native.idleMinutes` (default 5), and the run says which flow it was on.

**A stale dev build stops the run.** A dev build carries the native code it was built with; Metro
only serves JavaScript. Add a native module after the build and the app crashes at launch, so every
flow fails at its first step. `vet device build <platform>` runs `native.build` (default
`bunx expo run:<platform> --no-bundler`) and records the tree's native fingerprint
([`@expo/fingerprint`](https://docs.expo.dev/versions/latest/sdk/fingerprint/), honouring the app's
`fingerprint.config.js`) beside the build: on the device for Android
(`/data/local/tmp/<appId>.fingerprint`), in `~/.vet/fingerprints/` for a simulator. Every run
compares it with the tree's first, and on a mismatch stops with both hashes and the rebuild
command. `vet device record <platform>` records it for a build made from this tree some other way;
`native.fingerprint: false` turns the check off. The app's `fingerprint.config.js` should skip
`PackageJsonScriptsAll` (and `ExpoConfigVersions`), or adding a package script counts as a native
change. With no config, vet skips both itself. If a flow still fails and logcat shows
`Cannot find native module`, the failure says to rebuild.

**WSL.** The emulator is the Windows one (`/mnt/c/Users/*/AppData/Local/Android/Sdk/emulator/emulator.exe`),
which WSL starts directly. With mirrored networking (`networkingMode=mirrored` in `.wslconfig`), the
Linux adb sees it. `adb start-server` can hang forever on WSL, waiting on a USB scan that never ends.
When adb doesn't answer in 5 s, vet restarts its server in the foreground, detached
(`adb nodaemon server`, logged to `.vet/adb-server.log`), and warns about a Windows `adb.exe`
holding port 5037 (`taskkill.exe /F /IM adb.exe`).

Each flow starts from a clean install: `clearState` (and the keychain on iOS), then the dev
client's link to Metro (`exp+<slug>://expo-development-client/?url=…&disableOnboarding=1&__expo_disable_fab=1&__expo_disable_auto_launch=1`: no intro sheet, and no floating tools button or dev menu over the app), which
also skips the dev menu's intro sheet. Launching first and linking second races the dev launcher,
which then drops the link, so the link is the launch. It waits for `native.ready` and retries a
launch that hangs. `reload` stops the app and starts it the same way without clearing it, then
opens the flow's last `open` route again, as a page reload keeps its route. A screen the flow
reached by taps since can't be known: `open` it after the `reload`.

Before it acts on or checks an element, a step waits up to 3 s for it where it is (a screen still
opening after a tap would otherwise be scrolled past a target at its top), then scrolls down until
it is on screen (up to 60 s: each swipe and look takes about 2 s on an emulator's debug build).
`type` moves the cursor to the end of the field (Ctrl+End, from vet device on Android: a tap leaves
it where it landed), then erases up to 500 characters before it types (Maestro's own default is 50). Maestro swipes from the middle
of the screen, where an Android keyboard sits, so after a `type` each scroll first has vet device put the keyboard away
when it's up (`dumpsys input_method`), with Escape: Maestro's `hideKeyboard` presses Back, which
also leaves the screen. `see <id> "text"` checks the element's own text first,
then its children's.

On Android 17 (SDK 37, the image agemu makes), a debug build can't reach Metro without
`ACCESS_LOCAL_NETWORK`, and the dev launcher asks for it in a dialog over the app. Clearing the
app's data revokes it, so after each clear both drivers grant it again before the link: Maestro
with `setPermissions` (Maestro 2.1 or later), agemu with `adb shell pm grant`. Older Android has
no such permission and ignores the grant.

On an iOS 26 simulator, every custom-scheme link (the dev-client link, and each `open`, `state`,
`clock` and `expect` link) raises "Open in “App”?" over the app, and the simulator doesn't keep
the answer. Both drivers tap Open when it shows: Maestro with a conditional step after each
`openLink` (about 1.4 s when there's no alert), agemu by reading the screen after each `open`.
The dev build's recorded identity on iOS is a hash of its Info.plist, executable and debug dylib,
not its install time, because Maestro's `clearState` reinstalls the same `.app` on iOS.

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
  android: { avd: 'Pixel_9_Pro_E2E' },        // booted when no device is up: the baselines' device
  build: { android: ['bunx', 'expo', 'run:android', '--no-bundler'], env: { APP_VARIANT: 'development' } },
  idleMinutes: 5,                             // default
},
```

`app` defaults to app.json's bundle id (iOS) or package (Android), its scheme and slug.

**Steps on a device.** Most steps map straight to Maestro (`tap` → `tapOn`, `see` → `assertVisible`,
`hide` → the home button, `show` → back to the app). `see x "text"` and `label x "text"` match an
element with that id whose text or accessibility label contains the text. For `see`, as on the
web, the text may be on one of the element's children: on Android a View with a test id has no
text of its own. Text matches across lines. A phone shows one screenful, so `see`, `label`,
`enabled`, `disabled`, `checked` and `unchecked` scroll to their element first, as `tap` and `type`
do (`gone` doesn't). `wait` only waits for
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
