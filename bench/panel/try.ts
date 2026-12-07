// Checks the panel's plumbing with a scripted "persona" (no model): the phone, the MCP server in front
// of it, stable ids, drag, leaving the app, a second day and a goal check against app state.
//   bun bench/panel/try.ts [url]
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { createInterface } from 'node:readline';

import { holds } from './persona';
import { Phone } from './phone';

const out = '.vet/panel/try';
rmSync(out, { recursive: true, force: true });
const phone = new Phone(process.argv[2] ?? 'http://localhost:8090', out, { id: 'try', tapStyle: 'careful', seed: 3 });
const DAY1 = Date.UTC(2026, 10, 1, 19, 0);
await phone.start(DAY1);
const srv = spawn('bun', [new URL('./server.ts', import.meta.url).pathname], { env: { ...process.env, PANEL_PHONE: phone.serve() }, stdio: ['pipe', 'pipe', 'inherit'] });
const waiting = new Map<number, (r: any) => void>();
createInterface({ input: srv.stdout! }).on('line', (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m); });
let id = 0;
const call = (method: string, params?: unknown) => new Promise<any>((done) => {
  waiting.set(++id, done);
  srv.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
});
const text = (r: any): string => r.result.content.map((c: any) => (c.type === 'text' ? c.text : `[image ${c.data.length} b64]`)).join('\n');
const act = async (a: Record<string, unknown>) => {
  const r = await call('tools/call', { name: 'act', arguments: { thought: `scripted ${a.action} ${a.ref ?? ''}`, feel: 'curious', intensity: 2, ...a } });
  const t = text(r);
  console.log(`--- ${a.action} ${a.ref ?? a.direction ?? ''}\n${t.split('\n').filter((l) => /^\(|^\S+\s+(button|slider|tab|adjustable)/.test(l)).slice(0, 14).join('\n')}`);
  return t;
};

console.log((await call('initialize', { protocolVersion: '2025-06-18' })).result.serverInfo);
console.log((await call('tools/list')).result.tools.map((t: any) => t.name));
console.log(text(await call('tools/call', { name: 'look', arguments: {} })).split('\n').slice(-4).join('\n'));
await act({ action: 'tap', ref: 'prologue-skip' });
await act({ action: 'tap', ref: 'prologue-skip' }); // gone now: must be refused, not tapped by position
await act({ action: 'tap', ref: 'welcome-continue' });
const dial = () => phone.page!.evaluate(() => document.querySelector('[aria-label="Session length"]')?.getAttribute('aria-valuenow'));
const before = await dial();
await act({ action: 'drag', ref: 'length-time', direction: 'left', distance: 'medium' });
console.log('length before/after drag:', before, await dial());
await act({ action: 'tap', ref: 'start' });
await act({ action: 'leave_app', seconds: 5 });
await act({ action: 'wait', minutes: 30 });
console.log(text(await call('tools/call', { name: 'done', arguments: { thought: 'ok', feel: 'calm', intensity: 1, summary: 'scripted', goal_met: true } })));
const check = { path: 'save.completed', op: '>=', value: 1, label: 'kept a whole watch' };
console.log('day 1 check:', holds(await phone.state(), check));
console.log('day 2 notifications:', await phone.newDay(2, DAY1 + 86_400_000));
console.log(text(await call('tools/call', { name: 'look', arguments: {} })).split('\n').slice(0, 3).join('\n'));
srv.stdin!.end();
await phone.close();
console.log((await Bun.file(`${out}/steps.jsonl`).text()).trim().split('\n').map((l) => { const s = JSON.parse(l); return `${s.day}/${s.step} ${s.action ?? s.end} ${s.ref ?? ''} -> ${s.result ?? ''} changed=${s.changed} hit=${s.hit ?? ''}`; }).join('\n'));
process.exit(0);
