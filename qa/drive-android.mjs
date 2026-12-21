// Settings → Drive: the Android section (server, share, user, masked password) at desktop and phone width.
import { open, go, text, DESKTOP, PHONE } from './lib.mjs';
for (const [tag, viewport] of [['desktop', DESKTOP], ['phone', PHONE]]) {
  const { browser, page, errors } = await open({ viewport });
  await go(page, '#/settings', 4000);
  const card = page.locator('.card', { has: page.locator('h2', { hasText: /^Drive$/ }) });
  await card.scrollIntoViewIfNeeded();
  const t = (await text(card)).replace(/\s+/g, ' ');
  console.log(tag, 'android:', t.slice(t.indexOf('Android'), t.indexOf('Android') + 330));
  const sec = card.locator('div', { has: page.locator('h3', { hasText: /^Android$/ }) }).last();
  await sec.scrollIntoViewIfNeeded(); await page.screenshot({ path: `shots/drive-android-${tag}.png` });
  const ow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  console.log(tag, 'overflow:', ow, 'errors:', errors.length ? errors : 'none');
  await browser.close();
}
