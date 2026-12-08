// Shared helpers for qa/*.mjs scripts (run them through qa/run.sh).
import { chromium } from 'playwright';

export const URL = process.env.QA_URL;
export const PHONE = { width: 390, height: 844 };
export const DESKTOP = { width: 1280, height: 900 };

// A signed-in page. `errors` collects uncaught page errors and failed API calls.
export async function open({ viewport = DESKTOP, colorScheme = 'dark' } = {}) {
  const browser = await chromium.launch();
  const u = new globalThis.URL(URL);
  const ctx = await browser.newContext({ viewport, colorScheme, isMobile: viewport.width < 600, hasTouch: viewport.width < 600 });
  await ctx.addCookies([{ name: 'fleet_session', value: process.env.QA_TOKEN, domain: u.hostname, path: '/', secure: u.protocol === 'https:', httpOnly: true }]);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('response', (r) => { if (r.url().includes('/api/') && r.status() >= 500) errors.push(`${r.status()} ${r.url()}`); });
  return { browser, ctx, page, errors };
}

export const go = async (page, hash, wait = 1500) => { await page.goto(`${URL}/${hash}`); await page.waitForTimeout(wait); };
export const text = async (loc) => (await loc.textContent({ timeout: 3000 }).catch(() => '') || '').replace(/\s+/g, ' ').trim();

// Elements wider than the viewport (horizontal scroll on phones).
export const overflow = (page) => page.evaluate(() => {
  const w = document.documentElement.clientWidth;
  return [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > w + 1 && getComputedStyle(e).position !== 'fixed')
    .slice(0, 5).map((e) => `${e.tagName.toLowerCase()}.${[...e.classList].join('.')}`);
});
