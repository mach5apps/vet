// The step language as Maestro YAML, so a .flow file written once runs on the web (Playwright) and
// on an iOS simulator or Android emulator (Maestro). `vet device` writes and runs these files;
// `vet flows --maestro <dir>` only writes them.
//
// On a phone vet can't call `window.__vet`, so `clock`, `state` and `expect` reach the app's dev
// build as deep links on its own scheme (the app handles them; see "Device runs" in the README):
//
//   <scheme>://vet/clock?advance=<ms>      move the clock
//   <scheme>://vet/clock?at=<epoch ms>     set the clock
//   <scheme>://vet/state?patch=<json>      patch the state (URI-encoded JSON)
//   <scheme>://vet/expect?id=<id>&path=<p>&op=<op>&value=<json>&to=<url>
//                                          check the state at <path> compares so (for up to 3 s), then
//                                          POST {"ok":bool,"message":"..."} to <url>/expect/<id>
//
// `vet device` serves <url> for the run; the flow waits for the app's answer in a script
// (_vet/expect.js) and fails with the app's message. Nothing is drawn on screen.
import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';

import { LOCAL_NETWORK } from './android';
import { parseStep, type Target } from './steps';

export type Platform = 'ios' | 'android';

export interface MaestroTarget {
  /** The bundle id (iOS) or package (Android) of the build on the device. */
  appId: string;
  /** The URL scheme that build answers: routes and vet's links go to it. */
  scheme: string;
  /** The app's slug: a dev client answers `exp+<slug>://expo-development-client/`. */
  slug: string;
  /** Metro's URL as the device reaches it, for a dev build. Without it, the build is a release build. */
  devServer?: string;
  /** A test id that is on screen once the app has started: launches wait for it. */
  ready?: string;
  /** Screenshot baselines (`shot <name>` on a device): the directory per platform, and whether to record. */
  baselines?: { dir: string; record: boolean; threshold: number };
  /** Where the flow files are written: baseline paths are relative to it. */
  flowDir?: string;
  /** vet's answer server, as the device reaches it: without it `expect` can't run and says so. */
  vetUrl?: string;
  platform?: Platform;
}

const q = (s: string) => JSON.stringify(s);
const regex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Dot-all, so text that wraps onto more lines still matches, as it does on the web.
const holding = (text: string) => q(`(?s).*${regex(text)}.*`);
const sel = (t: Target, contains?: string, indent = 4) => {
  const lines = 'id' in t ? [`id: ${q(t.id)}`] : [`text: ${holding(t.text)}`];
  if (contains !== undefined) lines.push(`text: ${holding(contains)}`);
  return lines.map((l) => `${' '.repeat(indent)}${l}`).join('\n');
};

/**
 * `see <id> "<text>"`: the element holds the text itself, or one of its children does. On the web
 * an element's text includes its children's; on Android a React Native View with a testID has no
 * text of its own, and the text is on a child. Maestro has no "or", so the element's own text is
 * checked first, with a condition that returns as soon as it's true, and a child's only when it
 * isn't. (Checking "not on the element itself" first waits ~7 s for it to go away, and a message
 * shown for a few seconds is gone by then: vet#34.)
 */
const seeWithin = (id: string, text: string) => [
  '- runFlow:',
  '    when:',
  '      visible:',
  `        id: ${q(id)}`,
  `        text: ${holding(text)}`,
  '    commands:',
  '      - evalScript: ${output.vetSaw = true}',
  '- runFlow:',
  '    when:',
  '      true: ${!output.vetSaw}',
  '    commands:',
  '      - assertVisible:',
  `          id: ${q(id)}`,
  '          containsDescendants:',
  `            - text: ${holding(text)}`,
  '- evalScript: ${output.vetSaw = false}',
];

/**
 * Scrolls until the target is on screen, as Playwright does before it acts on an element: Maestro
 * only finds what is on screen, so a button below the fold (or under the keyboard) is "not found".
 * First it waits up to 3 s for the target where it is: a screen still opening after a tap would
 * otherwise be scrolled before it draws, past a target at its top (Maestro only scrolls down). The
 * scroll stops as soon as the target shows, so its timeout only bounds a long way down: on an
 * emulator's debug build each swipe and look takes about 2 s, and a list's 50th row took over 30 s
 * (vet#27).
 */
const reachOnly = (t: Target) =>
  [
    '- extendedWaitUntil:',
    '    visible:',
    sel(t, undefined, 6),
    '    timeout: 3000',
    '    optional: true',
    '- scrollUntilVisible:',
    '    element:',
    sel(t, undefined, 6),
    '    timeout: 60000',
  ].join('\n');

/**
 * Before scrolling, after the flow has typed: Maestro swipes from the middle of the screen, where an
 * Android keyboard is, so the swipe lands on its keys and the page never moves (vet#35). vet device
 * hides the keyboard, when it is up, with Escape: Maestro's hideKeyboard presses Back, which also
 * left the screen in a React Native app.
 */
/** How many characters `type` erases before it types: more than a field in a flow holds. */
const ERASE = 500;

/** Before `type` erases: vet device moves the cursor to the end of the field (Ctrl+End). */
const FIELD_END = ['- runFlow:', '    when:', '      platform: Android', '    commands:', '      - runScript: _vet/field-end.js'];

const HIDE_KEYBOARD = ['- runFlow:', '    when:', '      platform: Android', '    commands:', '      - runScript: _vet/keyboard.js'];

/** A vet link: the app's dev build acts on it and stays on the screen it was on. */
export const vetLink = (scheme: string, command: string, params: Record<string, string | number> = {}) => {
  const query = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');
  return `${scheme}://vet/${command}${query ? `?${query}` : ''}`;
};

/**
 * The dev client's link that loads the app from Metro, set up for a test run: no intro sheet
 * (`disableOnboarding`), no floating tools button over the app's own header buttons, and no dev menu
 * opening at launch. The `__expo_*` switches last for that process only, so a person using the
 * same build keeps their settings.
 */
export const devClientLink = (slug: string, server: string) =>
  `exp+${slug}://expo-development-client/?url=${encodeURIComponent(server)}&disableOnboarding=1&__expo_disable_fab=1&__expo_disable_auto_launch=1`;

function waitReady(t: MaestroTarget, timeout: number): string[] {
  return t.ready ? ['- extendedWaitUntil:', '    visible:', `      id: ${q(t.ready)}`, `    timeout: ${timeout}`] : ['- waitForAnimationToEnd:', '    timeout: 15000'];
}

/**
 * Opening a link. An iOS 26 simulator asks "Open in “App”?" over the app on every custom-scheme
 * link (`simctl openurl`, as Maestro and agemu open them) and doesn't keep the answer, even after
 * Open is tapped, so each link is followed by tapping Open when that alert shows. With no alert
 * the check is skipped, costing about 1.4 s.
 */
export const openLink = (url: string): string[] => [`- openLink: ${q(url)}`, ...ACCEPT_OPEN];
/** The iOS alert's title, as a regex Maestro matches the whole of. */
const OPEN_ALERT = 'Open in .*';
const ACCEPT_OPEN = ['- runFlow:', '    when:', '      platform: iOS', `      visible: '${OPEN_ALERT}'`, '    commands:', "      - tapOn: 'Open'"];

/**
 * Starting the app. A dev build is started by its dev-client link, not launchApp: clearState also
 * wipes the dev client's remembered server, and launching first then linking races the launcher,
 * which drops the link. A dev build can hang on "Loading from…" when a streamed bundle arrives
 * broken, so the launch is retried.
 */
function start(t: MaestroTarget): string[] {
  if (!t.devServer) return ['- launchApp:', '    stopApp: true', ...waitReady(t, 30_000)];
  return [
    '- retry:',
    '    maxRetries: 2',
    '    commands:',
    '      - stopApp',
    ...openLink(devClientLink(t.slug, t.devServer)).map((l) => `      ${l}`),
    ...waitReady(t, 60_000).map((l) => `      ${l}`),
  ];
}

/** Subflows every generated flow uses, by file name (they sit in `_vet/` beside the flows). */
export function supportFlows(t: MaestroTarget): Record<string, string> {
  const head = [`appId: ${t.appId}`, '---'];
  return {
    // A clean install's state, then started.
    'launch.yaml': [
      ...head,
      '- stopApp',
      '- clearState',
      '- runFlow:',
      '    when:',
      '      platform: iOS',
      '    commands:',
      '      - clearKeychain',
      // clearState revokes Android 17's local-network permission, and without it the dev launcher
      // asks in a dialog over the app (see LOCAL_NETWORK in android.ts). Needs Maestro 2.1+.
      ...(t.devServer
        ? ['- runFlow:', '    when:', '      platform: Android', '    commands:', '      - setPermissions:', '          permissions:', `            ${LOCAL_NETWORK}: allow`]
        : []),
      ...start(t),
      '',
    ].join('\n'),
    // Stopped and started again, keeping what the app saved: `reload`.
    'relaunch.yaml': [...head, '- stopApp', ...start(t), ''].join('\n'),
  };
}

/** A .flow file's steps as a Maestro flow. Steps Maestro can't do say so in a comment. */
export function maestroFlow(name: string, lines: string[], t: MaestroTarget): string {
  const out = [`appId: ${t.appId}`, `name: ${q(name)}`, '---', '- runFlow: _vet/launch.yaml'];
  let expects = 0;
  /** The route last opened, for `reload` to come back to ('' for the first screen). */
  let route = '';
  /** Whether a keyboard may be up: the flow has typed since it last opened a screen. */
  let typed = false;
  const link = (command: string, params?: Record<string, string | number>) => out.push(...openLink(vetLink(t.scheme, command, params)));
  const reach = (target: Target) => {
    if (typed && t.vetUrl) out.push(...HIDE_KEYBOARD);
    return reachOnly(target);
  };
  for (const [i, line] of lines.entries()) {
    const s = parseStep(line);
    out.push(`# ${line}`);
    switch (s.kind) {
      case 'open': {
        const path = s.route.replace(/^\//, '');
        route = path;
        typed = false;
        // The launch has already opened the first screen.
        if (path !== '' || i > 0) out.push(...openLink(`${t.scheme}://${path}`));
        break;
      }
      case 'tap': out.push(reach(s.target), '- tapOn:', sel(s.target)); break;
      case 'swipe': out.push(reach(s.target), '- swipe:', '    from:', sel(s.target, undefined, 6), `    direction: ${s.dir.toUpperCase()}`); break;
      // A phone shows one screenful: scroll to the element first, as the browser's page shows it all.
      case 'see':
        out.push(reach(s.target));
        if ('id' in s.target && s.text !== undefined) out.push(...seeWithin(s.target.id, s.text));
        else out.push('- assertVisible:', sel(s.target, s.text));
        break;
      case 'gone': out.push('- assertNotVisible:', sel(s.target)); break;
      case 'label': out.push(reach(s.target), '- assertVisible:', sel(s.target, s.text)); break;
      case 'type':
        // Maestro erases backwards from the cursor, which the tap put where it landed, and 50
        // characters unless told more: the cursor goes to the end first (vet device, on Android).
        out.push(reach(s.target), '- tapOn:', sel(s.target));
        if (t.vetUrl) out.push(...FIELD_END);
        out.push('- eraseText:', `    charactersToErase: ${ERASE}`, `- inputText: ${q(s.text)}`);
        typed = true;
        break;
      case 'enabled':
      case 'disabled':
        out.push(reach(s.target), '- assertVisible:', sel(s.target), `    enabled: ${s.kind === 'enabled'}`);
        break;
      case 'checked':
      case 'unchecked':
        out.push(reach(s.target), '- assertVisible:', sel(s.target), `    checked: ${s.kind === 'checked'}`);
        break;
      case 'wait': out.push('- waitForAnimationToEnd:', `    timeout: ${s.ms}`); break;
      // A page reload keeps its route; a relaunch starts on the first screen, so the flow's last
      // route opens again (vet#16). A screen reached by taps since can't be known: open it.
      case 'reload':
        out.push('- runFlow: _vet/relaunch.yaml');
        if (route !== '') out.push(...openLink(`${t.scheme}://${route}`));
        typed = false;
        break;
      case 'hide': out.push('- pressKey: home'); break;
      case 'show': out.push('- launchApp:', '    stopApp: false'); break;
      case 'clock': link('clock', { advance: s.ms }); break;
      case 'clockAt': link('clock', { at: s.at }); break;
      case 'state': link('state', { patch: JSON.stringify(s.patch) }); break;
      case 'expect': {
        if (!t.vetUrl) {
          out.push(`# expect needs vet device, which answers it: ${s.path} ${s.op} ${JSON.stringify(s.value)}`);
          break;
        }
        const id = `${name}.${++expects}`;
        link('expect', { id, path: s.path, op: s.op, value: JSON.stringify(s.value), to: t.vetUrl });
        out.push('- runScript:', '    file: _vet/expect.js', '    env:', `      EXPECT_ID: ${q(id)}`);
        break;
      }
      case 'shot': out.push('- waitForAnimationToEnd:', '    timeout: 5000', ...shot(s.name, t)); break;
    }
  }
  return `${out.join('\n')}\n`;
}

/**
 * Waits for the app's answer to one expect (vet's server holds the request until it comes) and
 * fails the flow with the app's message. Maestro runs it with its own `http` and `json`.
 */
/** Asks vet device to put the keyboard away, if it is up, before a scroll (see HIDE_KEYBOARD). */
const KEYBOARD_SCRIPT = `// Written by vet: vet device hides the device's keyboard, if it is up. VET_URL comes from vet device.
http.post(VET_URL + '/keyboard/hide', { body: '{}' });
`;

/** Asks vet device to move the cursor to the end of the field, before `type` erases (see FIELD_END). */
const FIELD_END_SCRIPT = `// Written by vet: vet device moves the cursor to the end of the focused field. VET_URL comes from vet device.
http.post(VET_URL + '/field/end', { body: '{}' });
`;

const EXPECT_SCRIPT = `// Written by vet: the app's answer to an expect step. VET_URL comes from vet device, EXPECT_ID from the step.
const res = http.get(VET_URL + '/expect/' + encodeURIComponent(EXPECT_ID));
const answer = json(res.body);
if (!answer.ok) throw new Error(answer.message);
`;

/**
 * `shot <name>` on a device. With baselines: recording writes one (vet copies it out of Maestro's
 * output afterwards); otherwise the screen must match the baseline, or, with none yet, is captured.
 */
function shot(name: string, t: MaestroTarget): string[] {
  const b = t.baselines;
  const platform = t.platform ?? 'device';
  if (!b) return [`- takeScreenshot: ${q(name)}`];
  const file = join(b.dir, platform, `${name}.png`);
  if (b.record || !existsSync(file)) {
    return [
      ...(b.record ? [] : [`# no baseline yet for ${name} on ${platform}: record one with vet device ${platform} --record`]),
      `- takeScreenshot: ${q(`vet-baselines/${platform}/${name}`)}`,
    ];
  }
  const path = t.flowDir ? relative(t.flowDir, file) : file;
  return ['- assertScreenshot:', `    path: ${q(path)}`, `    thresholdPercentage: ${b.threshold}`];
}

/**
 * The flows as Maestro YAML without a device in mind (`vet flows --maestro <dir>`): flow files plus
 * the `_vet/` subflows they run. A dev server URL makes them start a dev build.
 */
export function maestroFiles(flows: Record<string, string[]>, t: MaestroTarget): Record<string, string> {
  const files: Record<string, string> = {};
  for (const [f, text] of Object.entries(supportFlows(t))) files[join('_vet', f)] = text;
  files[join('_vet', 'expect.js')] = EXPECT_SCRIPT;
  files[join('_vet', 'keyboard.js')] = KEYBOARD_SCRIPT;
  files[join('_vet', 'field-end.js')] = FIELD_END_SCRIPT;
  for (const [name, lines] of Object.entries(flows)) files[`${name}.yaml`] = maestroFlow(name, lines, t);
  return files;
}
