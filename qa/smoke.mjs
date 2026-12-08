// Visit every main page at desktop and phone size: screenshot, check for page
// errors, server errors and horizontal overflow.  qa/run.sh qa/smoke.mjs
import { open, go, overflow, DESKTOP, PHONE } from './lib.mjs';

const pages = ['#/', '#/nodes', '#/sessions', '#/settings'];
let bad = 0;
for (const [name, viewport] of [['desktop', DESKTOP], ['phone', PHONE]]) {
  const { browser, page, errors } = await open({ viewport });
  await go(page, '#/');
  const node = await page.locator('a[href^="#/n/"]').first().getAttribute('href').catch(() => null);
  for (const hash of node ? [...pages, node] : pages) {
    await go(page, hash);
    const slug = hash.replace(/[#/]+/g, '_').replace(/^_|_$/g, '') || 'overview';
    await page.screenshot({ path: `shots/${name}-${slug.slice(0, 40)}.png`, fullPage: true });
    const over = await overflow(page);
    const msg = over.length ? `overflow: ${over.join(', ')}` : 'ok';
    if (over.length) bad++;
    console.log(`${name.padEnd(7)} ${hash.padEnd(16)} ${msg}`);
  }
  if (errors.length) { bad += errors.length; console.log(`${name} errors:\n  ${errors.join('\n  ')}`); }
  await browser.close();
}
console.log(bad ? `FAIL (${bad})` : 'PASS');
process.exit(bad ? 1 : 0);
