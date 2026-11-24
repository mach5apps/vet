// The step language: one action per line, the same in `vet drive`, a screen's setup and a .flow
// file. Web runs them with Playwright; `vet flows --maestro` writes them as Maestro YAML for
// iOS and Android.
//
//   open /settings          go to a route (a fresh app, unless the page is already open)
//   tap start               press the element with that test id
//   tap "Light the lamp"    press the element showing that text
//   see status              wait until a test id (or "text") is visible
//   see status "Feeding"    ... and contains that text
//   gone give-up            wait until it is not on screen
//   type goal 90            type into a field
//   clock +25m              move the app's clock (s, m, h); timers react at once
//   hide / show             leave the app and come back (the page's visibility)
//   wait 500                wait, in ms (prefer `see`)
//   reload                  relaunch: reload the page, keeping its saved state
//   state {"prefs":{"welcomed":true}}   patch the app's state (save, timer, prefs)
//   shot beacon-running     screenshot into .vet/shots/<name>.png
export type Step =
  | { kind: 'open'; route: string }
  | { kind: 'tap'; target: Target }
  | { kind: 'see'; target: Target; text?: string }
  | { kind: 'gone'; target: Target }
  | { kind: 'type'; target: Target; text: string }
  | { kind: 'clock'; ms: number }
  | { kind: 'hide' }
  | { kind: 'show' }
  | { kind: 'wait'; ms: number }
  | { kind: 'reload' }
  | { kind: 'state'; patch: unknown }
  | { kind: 'shot'; name: string };

export type Target = { id: string } | { text: string };

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

function target(word: string): Target {
  return word.startsWith('"') ? { text: word.slice(1, -1) } : { id: word };
}

/** Splits on spaces outside quotes, keeping the quotes on quoted words. */
function words(line: string): string[] {
  return line.match(/"[^"]*"|\S+/g) ?? [];
}

export function parseStep(line: string): Step {
  const trimmed = line.trim();
  const [verb, ...rest] = words(trimmed);
  const arg = rest.join(' ');
  const unquote = (s: string) => (s.startsWith('"') ? s.slice(1, -1) : s);
  switch (verb) {
    case 'open':
      return { kind: 'open', route: arg || '/' };
    case 'tap':
      return { kind: 'tap', target: target(rest[0]) };
    case 'see':
      return { kind: 'see', target: target(rest[0]), text: rest[1] ? unquote(rest.slice(1).join(' ')) : undefined };
    case 'gone':
      return { kind: 'gone', target: target(rest[0]) };
    case 'type':
      return { kind: 'type', target: target(rest[0]), text: unquote(rest.slice(1).join(' ')) };
    case 'clock': {
      const m = /^([+-]?\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(arg);
      if (!m) throw new Error(`clock takes an amount like +25m, got "${arg}"`);
      return { kind: 'clock', ms: Number(m[1]) * UNITS[m[2] ?? 'ms'] };
    }
    case 'hide':
    case 'show':
    case 'reload':
      return { kind: verb };
    case 'wait':
      return { kind: 'wait', ms: Number(arg) };
    case 'state':
      return { kind: 'state', patch: JSON.parse(trimmed.slice('state'.length)) };
    case 'shot':
      return { kind: 'shot', name: arg || 'shot' };
    default:
      throw new Error(`Unknown step "${trimmed}". Steps: open, tap, see, gone, type, clock, hide, show, wait, reload, state, shot.`);
  }
}

/** A .flow file: steps, one per line; "#" starts a comment; "# screens: a, b" names what it covers. */
export function parseFlow(text: string): { steps: Step[]; lines: string[]; screens: string[] } {
  const screens = /^#\s*screens:\s*(.+)$/m.exec(text)?.[1].split(',').map((s) => s.trim()).filter(Boolean) ?? [];
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  return { steps: lines.map(parseStep), lines, screens };
}

/** The same steps for Maestro (iOS and Android). Steps Maestro cannot do become comments to fill in. */
export function toMaestro(appId: string, scheme: string, lines: string[]): string {
  const out = [`appId: ${appId}`, '---', '- launchApp:', '    clearState: true'];
  for (const line of lines) {
    const s = parseStep(line);
    const sel = (t: Target) => ('id' in t ? `id: "${t.id}"` : `text: "${t.text}"`);
    switch (s.kind) {
      case 'open': out.push(`- openLink: "${scheme}://${s.route.replace(/^\//, '')}"`); break;
      case 'tap': out.push(`- tapOn:\n    ${sel(s.target)}`); break;
      case 'see': out.push(`- assertVisible:\n    ${sel(s.target)}`); break;
      case 'gone': out.push(`- assertNotVisible:\n    ${sel(s.target)}`); break;
      case 'type': out.push(`- tapOn:\n    ${sel(s.target)}`, `- inputText: "${s.text}"`); break;
      case 'wait': out.push(`- waitForAnimationToEnd:\n    timeout: ${s.ms}`); break;
      case 'reload': out.push('- stopApp', '- launchApp'); break;
      case 'shot': out.push(`- takeScreenshot: ${s.name}`); break;
      case 'clock': out.push(`- openLink: "${scheme}://vet/clock?ms=${s.ms}"  # dev builds only`); break;
      case 'state': out.push(`# state patch: set up through a dev-build deep link (not yet wired): ${JSON.stringify(s.patch)}`); break;
      case 'hide': out.push('- pressKey: home'); break;
      case 'show': out.push('- launchApp'); break;
    }
  }
  return out.join('\n') + '\n';
}
