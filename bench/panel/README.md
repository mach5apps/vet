# Panel

Synthetic user feedback for the apps: people (persona agents) use an app through the web preview,
over one or more days, saying what they think and feel at every step; code reads what they did; a
designer agent turns it into a short ranked fix list; the hillclimb loop builds one and reruns the
same people to compare. Opt-in and internal: nothing in vet's verbs loads it (a test holds that), so
`affected`, `proof` and `gate` never start a model. A source of leads to check, not proof of what real
users do.

## Run a round

```sh
# in the app (Driftlight): the warm web server
bun run vet server                                        # http://localhost:8090
# in vet: see what a round would start, then run it, with the designer step
bun bench/panel/round.ts --app driftlight --round r3 --plan
bun bench/panel/round.ts --app driftlight --round r3 --designer --app-dir ../driftlight
# read .vet/panel/r3/digest.md, then .vet/panel/r3/proposals.md
```

Every person-day is one `claude -p` session on your Claude Code login. On a Claude plan nothing is
billed (the `$` claude prints is an API-price estimate); sessions count toward the plan's usage limits.
`--plan` prints the sessions and starts none. To spend less: `--quick` (first day only, Haiku),
`--scenario two-days`, or `--people p2,p3`. Sessions run one per 8 GB of RAM at a time, at most 3
(each is a `claude -p` and a Chromium, about 2 GB; an 8 GB laptop runs one); `-j n` to choose. Runs default to 1; use `--runs 2` or `3` to confirm
a finding, since one run swings a lot.

## In the hillclimb loop

Every few cycles, or when asked:

1. `round.ts --app <app> --round <name> --designer --app-dir <app>`: a round, its digest and
   `proposals.md` (at most 5 fixes, each with evidence, the change, where, and how to prove it).
2. Pick one fix, build it, `vet gate`, commit, as any other cycle.
3. Rerun only the people and scenario that hit it, on a new round name, then compare:
   `round.ts --app <app> --round <name>-after --scenario <s> --people <p,..> --runs 2` and
   `compare.ts --before <name> --after <name>-after --about "<regex from Prove it>"`.
   Keep the fix if it holds across people; say so in the commit.

## Files

- `people/*.md`: who uses the app, for any app. Knobs (`tapStyle`: careful, quick, rage, fat-finger;
  `reading`: all, skim, none; `patience` steps a day; `seed`) and who they are and how they write,
  with quoted examples. Includes buyers (`p7-buyer`, `p8-skeptic`) for paid offers.
- `scenarios/<app>/*.md`: the situation, per app (`scenarios/any/` for an app without its own):
  `people`, `days`, `minutes`, `state` (where the app starts, a `__vet.patch`), repeated
  `check: path op value | meaning` on `__vet.state()`, then the situation in plain words.
  Driftlight: `first-ten-minutes`, `two-days`, `plus-offer`, `radio-weeks` (three weeks in, the Radio
  unopened for two days; its state comes from Driftlight's `bun run test/pacing/attention.ts save 23 3 3`).
- `phone.ts`: the phone, one phone-sized page kept for a run's days (state, clock and notifications
  carry over). Ids hold across screens (test id, else label), are looked up when acting, stale ones
  are refused, results name what was hit. Actions: tap, long_press, type, drag, swipe, scroll, back,
  leave_app, wait, relaunch.
- `server.ts`: the person's only tools (look, act with a required thought, done, give_up), as a stdio
  MCP server that forwards to the phone.
- `run.ts`: one person in one scenario, its days; each day a fresh `claude -p` with a short memory
  and the app's notifications. Writes `steps.jsonl`, `shots/`, `day<N>.state.json`, `result.json`
  (verified, overclaimed, underclaimed or not met against the checks).
- `signals.ts`: behaviour from the logs, by code: repeated and dead taps, refused and missed
  touches, backs, errors, quits, coming back, things nobody touched.
- `digest.ts`: the round's `digest.md`. `designer.ts`: `proposals.md` via `claude -p` (Opus, Read
  only). `compare.ts`: before and after. `try.ts`: the plumbing with a scripted person, no model.

People run from an empty directory with `--setting-sources local`, no slash commands and no auto
memory, so they can't read the repo. Needs Chromium for playwright-core (`VET_CHROME` to point at
one). Other apps: add `scenarios/<app>/` with checks on that app's `__vet.state()`; until then the
`any` scenarios run with no checks.
