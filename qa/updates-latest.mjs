// Control plane and agent cards: "Latest" is the newest commit that changes the image, unrelated newer commits on a line below.
import { open, go, text, DESKTOP, PHONE } from './lib.mjs';
for (const [tag, viewport] of [['desktop', DESKTOP], ['phone', PHONE]]) {
  const { browser, page, errors } = await open({ viewport });
  await go(page, '#/settings', 4000);
  const cp = page.locator('.card', { has: page.locator('h2', { hasText: /^Control plane$/ }) });
  console.log(tag, 'control plane:', (await text(cp)).replace(/\s+/g, ' ').slice(0, 260));
  await cp.screenshot({ path: `shots/latest-cp-${tag}.png` });
  await go(page, '#/n/ba6d99a8-29c6-42a8-9d1b-5b63d4671222', 5000);
  const ag = page.locator('.card', { has: page.locator('h2', { hasText: /Agent & updates/ }) });
  console.log(tag, 'agent:', (await text(ag)).replace(/\s+/g, ' ').slice(0, 300));
  await ag.screenshot({ path: `shots/latest-agent-${tag}.png` });
  const ow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  console.log(tag, 'overflow:', ow, 'errors:', errors.length ? errors : 'none');
  await browser.close();
}
