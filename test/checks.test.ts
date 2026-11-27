// The layout checks, on a small page in a real browser.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { Browser } from 'playwright-core';

import { close, launch } from '../src/browser';
import { checkScreen } from '../src/checks';

let browser: Browser;
beforeAll(async () => { browser = await launch(); });
afterAll(close);

const offScreen = async (body: string) => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.setContent(`<html lang="en"><title>t</title><body style="margin:0">${body}</body></html>`);
  const found = await checkScreen(page, []);
  await page.close();
  return found.filter((f) => f.rule === 'off-screen').map((f) => f.where);
};

const tiles = Array.from({ length: 8 }, (_, i) => `<div style="flex:0 0 110px"><span>Tile ${i}</span></div>`).join('');

test('items past the edge of a row that scrolls sideways are not off screen', async () => {
  expect(await offScreen(`<div style="display:flex;gap:8px;overflow-x:auto;width:390px">${tiles}</div>`)).toEqual([]);
});

test('text pushed past the edge with no way to scroll to it is off screen', async () => {
  expect(await offScreen(`<div style="display:flex;gap:8px;width:390px;overflow:hidden">${tiles}</div>`)).toContain('Tile 7');
});
