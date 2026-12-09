// Settings → Drive card at desktop and phone width.
import { open, go, overflow, text, PHONE, DESKTOP } from './lib.mjs';
let fail = 0;
for (const [label, viewport] of [['desktop', DESKTOP], ['phone', PHONE]]) {
  const { browser, page, errors } = await open({ viewport });
  await go(page, '#/settings', 3000);
  const card = page.locator('.card', { has: page.locator('h2', { hasText: /^Drive$/ }) });
  if (!(await card.count())) { console.log(label, 'FAIL: no Drive card'); fail++; await browser.close(); continue; }
  await card.scrollIntoViewIfNeeded();
  const t = await text(card);
  const boxes = await card.locator('.codebox').allTextContents();
  const win = boxes.find((b) => b.includes('net use')) || '';
  const lin = boxes.find((b) => b.includes('drive.sh')) || '';
  console.log(label, 'nodes listed:', (t.match(/Online/g) || []).length, '| windows UNC ok:', /net use W: \\\\[\d.]+\\fleet /.test(win), '| linux cmd:', !!lin);
  await card.screenshot({ path: `shots/drive-${label}.png` });
  const ov = await overflow(page);
  console.log(label, 'overflow:', ov.length ? ov : 'none', 'errors:', errors.length ? errors : 'none');
  if (!win || !lin || ov.length || errors.length) fail++;
  await browser.close();
}
process.exit(fail ? 1 : 0);
