// Jobs page: free GPUs per node and the job list, at desktop and phone width; nav link present.
import { open, go, text, DESKTOP, PHONE } from './lib.mjs';
for (const [tag, viewport] of [['desktop', DESKTOP], ['phone', PHONE]]) {
  const { browser, page, errors } = await open({ viewport });
  await go(page, '#/jobs', 4000);
  console.log(tag, (await text(page.locator('.page'))).replace(/\s+/g, ' ').slice(0, 400));
  await page.screenshot({ path: `shots/jobs-${tag}.png`, fullPage: true });
  const ow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  console.log(tag, 'overflow:', ow, 'errors:', errors.length ? errors : 'none');
  await browser.close();
}
