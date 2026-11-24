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
//   label scene "beacon at"  wait until its accessible name (aria-label) contains that text
//   enabled buy-x / disabled buy-x   wait until it can (or can't) be pressed
//   checked offer-x / unchecked offer-x   wait until a radio, switch or tab is (or isn't) on
//   type goal 90            type into a field
//   clock +25m              move the app's clock (s, m, h); timers react at once
//   clock at 2026-03-02T09:00:00Z   set the app's clock to that moment
//   hide / show             leave the app and come back (the page's visibility)
//   wait 500                wait, in ms (prefer `see`)
//   reload                  relaunch: reload the page, keeping its saved state
//   state {"prefs":{"welcomed":true}}   patch the app's state (save, timer, prefs)
//   shot beacon-running     screenshot into .vet/shots/<name>.png
//   expect save.lumens == 6 wait until the app's state (window.__vet.state()) at that path
//                           compares so: ==, !=, >, >=, <, <= against a JSON value
export type Step =
  | { kind: 'open'; route: string }
  | { kind: 'tap'; target: Target }
  | { kind: 'see'; target: Target; text?: string }
  | { kind: 'gone'; target: Target }
  | { kind: 'label'; target: Target; text: string }
  | { kind: 'enabled' | 'disabled' | 'checked' | 'unchecked'; target: Target }
  | { kind: 'clockAt'; at: number }
  | { kind: 'type'; target: Target; text: string }
  | { kind: 'clock'; ms: number }
  | { kind: 'hide' }
  | { kind: 'show' }
  | { kind: 'wait'; ms: number }
  | { kind: 'reload' }
  | { kind: 'state'; patch: unknown }
  | { kind: 'shot'; name: string }
  | { kind: 'expect'; path: string; op: Op; value: unknown };

export type Op = '==' | '!=' | '>' | '>=' | '<' | '<=';
const OPS: Op[] = ['==', '!=', '>', '>=', '<', '<='];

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
    case 'label':
      return { kind: 'label', target: target(rest[0]), text: unquote(rest.slice(1).join(' ')) };
    case 'enabled':
    case 'disabled':
    case 'checked':
    case 'unchecked':
      return { kind: verb, target: target(rest[0]) };
    case 'type':
      return { kind: 'type', target: target(rest[0]), text: unquote(rest.slice(1).join(' ')) };
    case 'clock': {
      if (rest[0] === 'at') {
        const at = Date.parse(rest[1] ?? '');
        if (Number.isNaN(at)) throw new Error(`clock at takes an ISO time, got "${rest[1]}"`);
        return { kind: 'clockAt', at };
      }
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
    case 'expect': {
      const [path, op, ...v] = rest;
      if (!path || !OPS.includes(op as Op) || v.length === 0) throw new Error(`expect takes a path, an operator and a value, like "expect save.lumens == 6", got "${trimmed}"`);
      const raw = v.join(' ');
      let value: unknown;
      try { value = JSON.parse(raw); } catch { value = unquote(raw); }
      return { kind: 'expect', path, op: op as Op, value };
    }
    default:
      throw new Error(`Unknown step "${trimmed}". Steps: open, tap, see, gone, label, enabled, disabled, checked, unchecked, type, clock, hide, show, wait, reload, state, shot, expect.`);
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
      case 'label': out.push(`- assertVisible:\n    ${sel(s.target)}  # label contains "${s.text}"`); break;
      case 'enabled': out.push(`- assertVisible:\n    ${sel(s.target)}\n    enabled: true`); break;
      case 'disabled': out.push(`- assertVisible:\n    ${sel(s.target)}\n    enabled: false`); break;
      case 'checked': out.push(`- assertVisible:\n    ${sel(s.target)}\n    checked: true`); break;
      case 'unchecked': out.push(`- assertVisible:\n    ${sel(s.target)}\n    checked: false`); break;
      case 'clockAt': out.push(`# clock at ${new Date(s.at).toISOString()}: dev builds only`); break;
      case 'expect': out.push(`# expect ${s.path} ${s.op} ${JSON.stringify(s.value)}: web only (needs the app's state)`); break;
    }
  }
  return out.join('\n') + '\n';
}
