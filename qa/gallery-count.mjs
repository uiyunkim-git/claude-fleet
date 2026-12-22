// Counts the gallery's keys and images per step on a run page (no screenshots).
import { open, go, DESKTOP, PHONE } from './lib.mjs';
const RUN = process.argv[2];
for (const [tag, viewport] of [['desktop', DESKTOP], ['phone', PHONE]]) {
  const { browser, page, errors } = await open({ viewport });
  await go(page, `#/jobs/${RUN}`, 1500);
  await page.locator('.seg button', { hasText: /^Images/ }).click();
  await page.waitForTimeout(1500);
  const keys = await page.locator('select.input option').allTextContents().catch(() => []);
  const label = await page.locator('.gallery').locator('xpath=..').locator('span.small').first().textContent().catch(() => '');
  const n = await page.locator('.gallery img').count();
  const ow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  console.log(tag, { keys, label, imagesShown: n, overflow: ow, errors });
  await browser.close();
}
