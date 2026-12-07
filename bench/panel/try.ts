// Drives server.ts with a scripted "persona" (no model), to check the MCP plumbing and the driver.
// bun bench/panel/try.ts [url]
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const out = '.vet/panel/try';
const srv = spawn('bun', [new URL('./server.ts', import.meta.url).pathname], {
  env: { ...process.env, PANEL_URL: process.argv[2] ?? 'http://localhost:8090', PANEL_OUT: out, PANEL_PERSONA: '{"id":"try","tapStyle":"rage","seed":3}' },
  stdio: ['pipe', 'pipe', 'inherit'],
});
const waiting = new Map<number, (r: any) => void>();
createInterface({ input: srv.stdout! }).on('line', (l) => {
  const m = JSON.parse(l);
  waiting.get(m.id)?.(m);
});
let id = 0;
const call = (method: string, params?: unknown) => new Promise<any>((done) => {
  waiting.set(++id, done);
  srv.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
});
const show = (r: any) => {
  if (r.error) return console.log('ERROR', r.error);
  for (const c of r.result.content ?? []) console.log(c.type === 'text' ? c.text : `[image ${c.data.length} b64 chars]`);
};
const first = (r: any, word: RegExp) => /(e\d+)\s+\S+\s+"([^"]*)"/g.exec([...(r.result.content[0].text as string).matchAll(/(e\d+)\s+\S+\s+"([^"]*)"/g)].find((m) => word.test(m[2]))?.[0] ?? '')?.[1];

console.log((await call('initialize', { protocolVersion: '2025-06-18' })).result.serverInfo);
console.log((await call('tools/list')).result.tools.map((t: any) => t.name));
let r = await call('tools/call', { name: 'look', arguments: {} });
show(r);
for (const word of [/next|continue|begin/i, /next|continue/i, /skip|continue/i]) {
  const ref = first(r, word) ?? 'e1';
  r = await call('tools/call', { name: 'act', arguments: { thought: `Scripted: tapping ${ref}.`, feel: 'curious', intensity: 2, action: 'tap', ref } });
  console.log('---');
  show(r);
}
r = await call('tools/call', { name: 'act', arguments: { thought: 'Phone down for a bit.', feel: 'calm', intensity: 1, action: 'wait', minutes: 5 } });
show(r);
show(await call('tools/call', { name: 'done', arguments: { thought: 'ok', feel: 'calm', intensity: 1, summary: 'scripted', goal_met: true } }));
srv.stdin!.end();
console.log(await Bun.file(`${out}/steps.jsonl`).text());
