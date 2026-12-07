// A persona's only way to touch the app: a tiny MCP server (stdio, JSON-RPC, one message a line) that
// `claude -p` starts for one persona session. It forwards look, act, done and give_up to the phone
// that run.ts holds (phone.ts, served at PANEL_PHONE), so the app and its state outlive the session.
// `act` must carry the persona's thought, feeling and its strength, so every action has a thought.
import { createInterface } from 'node:readline';

const phone = process.env.PANEL_PHONE ?? 'http://127.0.0.1:0';

const feeling = {
  thought: { type: 'string', description: 'What goes through your head right now, in your own words, 1 to 3 sentences. React; do not describe the screen back.' },
  feel: { type: 'string', description: 'One word for your feeling (calm, curious, delighted, confused, annoyed, anxious, bored, guilty, relieved, ...)' },
  intensity: { type: 'integer', minimum: 1, maximum: 5, description: '1 barely there, 2 mild, 3 clear, 4 strong (you would tell a friend), 5 overwhelming (you would delete the app or put the phone away)' },
};
const tools = [
  { name: 'look', description: 'Look at the phone screen. Call this first.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  {
    name: 'act',
    description: 'Do one thing on the phone, saying first what you think and feel. Returns what the screen shows next.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['thought', 'feel', 'intensity', 'action'],
      properties: {
        ...feeling,
        looking_at: { type: 'string', description: 'What on the screen holds your attention' },
        action: {
          type: 'string',
          enum: ['tap', 'long_press', 'type', 'drag', 'swipe', 'scroll', 'back', 'leave_app', 'wait', 'relaunch'],
          description: 'tap, long_press, type and drag need a ref. drag and swipe and scroll take a direction (and distance). leave_app: switch to another app for some seconds, then come back. wait: set the phone down with this app open for some minutes. relaunch: close the app and open it again.',
        },
        ref: { type: 'string', description: 'The id of the thing to touch, from the list on the screen' },
        direction: { type: 'string', enum: ['left', 'right', 'up', 'down'] },
        distance: { type: 'string', enum: ['small', 'medium', 'large'] },
        text: { type: 'string', description: 'What to type' },
        seconds: { type: 'number', description: 'For leave_app: how long you are away (up to 3600)' },
        minutes: { type: 'number', description: 'For wait: how many minutes pass (up to 180)' },
      },
    },
  },
  {
    name: 'done',
    description: 'You are finished for now (you got what you came for, or you are happy to stop). Ends this session.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['summary', 'goal_met', ...Object.keys(feeling)], properties: { ...feeling, summary: { type: 'string', description: 'In your own words: how was it, what you liked, what bothered you, would you come back' }, goal_met: { type: 'boolean' }, would_pay: { type: 'string', description: 'If money came up: exactly what you would pay for, or "nothing"' } } },
  },
  {
    name: 'give_up',
    description: 'You are fed up, lost, or not interested, and stop using the app. Ends this session.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['reason', ...Object.keys(feeling)], properties: { ...feeling, reason: { type: 'string' } } },
  },
];

async function call(name: string, args: unknown) {
  const r = (await (await fetch(phone, { method: 'POST', body: JSON.stringify({ name, args }) })).json()) as { text: string; image?: string };
  return [{ type: 'text', text: r.text }, ...(r.image ? [{ type: 'image', data: r.image, mimeType: 'image/png' }] : [])];
}

async function handle(msg: { method: string; params?: any }) {
  switch (msg.method) {
    case 'initialize':
      return { protocolVersion: msg.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'panel', version: '0.1.0' } };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools };
    case 'tools/call': {
      const { name, arguments: args = {} } = msg.params ?? {};
      if (!tools.some((t) => t.name === name)) return { content: [{ type: 'text', text: `unknown tool ${name}` }], isError: true };
      return { content: await call(name, args) };
    }
    default:
      throw Object.assign(new Error(`method not found: ${msg.method}`), { code: -32601 });
  }
}

const send = (o: unknown) => process.stdout.write(`${JSON.stringify(o)}\n`);
let queue = Promise.resolve();
createInterface({ input: process.stdin })
  .on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id === undefined) return; // a notification
    queue = queue.then(async () => {
      try { send({ jsonrpc: '2.0', id: msg.id, result: await handle(msg) }); }
      catch (e) { send({ jsonrpc: '2.0', id: msg.id, error: { code: (e as any).code ?? -32000, message: (e as Error).message } }); }
    });
  })
  .on('close', async () => { await queue; process.exit(0); });
