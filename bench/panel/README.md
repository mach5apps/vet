# Panel spike

A first try at synthetic user feedback: a persona agent uses the app through the web preview and
says what it thinks and feels at every step. Not a vet verb yet; if it earns its place it becomes
`vet panel`.

- `server.ts`: the persona's only tools, as a stdio MCP server holding one browser page:
  `look`, `act` (a thought, a feeling and its intensity are required on every act), `done`, `give_up`.
  Chaos knobs (`tapStyle: rage` repeats taps, `fat-finger` jitters them) are applied here.
  Each act is appended to `steps.jsonl` as it happens; screenshots go to `shots/` when the screen changed.
- `run.ts`: runs one persona with `claude -p --bare --model haiku`, no file, shell or web tools, and
  prints its thoughts live.
- `personas/*.md`: front matter knobs (`goal`, `tapStyle`, `reading`, `patience`, `seed`) and a voice.
- `try.ts`: drives the server with a scripted persona (no model), to check the plumbing.

```sh
# in the app (Driftlight): start the warm web server
bun run vet server                       # http://localhost:8090
# in vet: one persona, then read .vet/panel/<round>/<persona>/steps.jsonl
bun bench/panel/run.ts bench/panel/personas/p2-rager.md --round r1
# all six at once
for p in bench/panel/personas/*.md; do bun bench/panel/run.ts "$p" --round r1 & done; wait
```

Needs Claude Code signed in (`claude` on PATH, a Claude plan or `ANTHROPIC_API_KEY`), and Chromium for
playwright-core (`VET_CHROME` to point at one).
