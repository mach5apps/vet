# Panel spike

Synthetic user feedback: persona agents use the app through the web preview, over one or more days,
and say what they think and feel at every step. Not a vet verb yet; if it earns its place it becomes
`vet panel`. Internal tooling: a source of things to check, not proof of what real users do.

- `phone.ts`: the phone a persona holds, one phone-sized browser page kept for the whole run, so
  saved state, the app's clock and its notifications carry from day to day. Elements get ids that hold
  across screens (the test id, else the label) and are looked up again when acting; a stale id is
  refused; every result names what the finger actually hit. Actions: tap, long_press, type, drag,
  swipe, scroll, back, leave_app (hidden for N seconds while the clock moves), wait (phone set down,
  app open), relaunch. Chaos knobs: `tapStyle: rage` repeats taps, `fat-finger` jitters them.
  Every act goes to `steps.jsonl` as it happens; screenshots to `shots/d<day>-<step>.png` when the
  screen changed.
- `server.ts`: the persona's only tools, a stdio MCP server that forwards look, act (thought,
  feeling and intensity required), done and give_up to the phone.
- `run.ts`: one persona, one run, its days. Each day is a fresh `claude -p` session (Sonnet by
  default) that remembers a short note from earlier days and sees the app's notifications, and may
  decide not to open the app. After each day the app's state is read and the persona's `check:` lines
  are tested, so "I did it" is marked verified, overclaimed, underclaimed or not met.
- `round.ts`: every persona (or those named), `--runs` each (default 3), `-j` at a time (default 3),
  then `summary.md`: verdicts, how each day ended, the strongest moments with screenshots, and
  touches where nothing happened.
- `persona.ts` and `personas/*.md`: front matter knobs (`goal`, `tapStyle`, `reading`, `patience`
  steps a day, `seed`, `days`, repeated `check: path op value | meaning`) and who the person is,
  with style rules and quoted examples of how they write.
- `try.ts`: drives the phone and server with a scripted persona (no model) to check the plumbing.

```sh
# in the app (Driftlight): start the warm web server
bun run vet server                       # http://localhost:8090
# in vet: a whole round, then read .vet/panel/r2/summary.md
bun bench/panel/round.ts --round r2 --url http://localhost:8090
# smaller: two personas, one run each, Haiku
bun bench/panel/round.ts --round r2-small --runs 1 --model haiku p2 p3
# one persona run, its thoughts streaming
bun bench/panel/run.ts bench/panel/personas/p2-rager.md --round r2 --run 1
```

Personas run with your Claude Code login from an empty directory (`--setting-sources local`, no
slash commands, no auto memory), so they can't read the repo. On a Claude plan nothing is billed: the
`$` claude prints is an API-price estimate, and runs count toward the plan's usage limits (Sonnet uses
them faster than Haiku; a full round is 6 personas x 3 runs x 1 to 3 days of sessions). `--budget`
passes `--max-budget-usd`, off by default. Needs Chromium for playwright-core (`VET_CHROME` to point
at one).
