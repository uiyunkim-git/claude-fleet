// Add worker page: the no-sudo install command, at desktop and phone width.
import { open, go, overflow, PHONE, DESKTOP } from './lib.mjs';
let fail = 0;
for (const [label, viewport] of [['desktop', DESKTOP], ['phone', PHONE]]) {
  const { browser, page, errors } = await open({ viewport });
  await go(page, '#/add', 2500);
  const sum = page.locator('summary', { hasText: 'No sudo' });
  if (!(await sum.count())) { console.log(label, 'FAIL: no "No sudo" section (is a token selected?)'); fail++; await browser.close(); continue; }
  await sum.click();
  await page.waitForTimeout(300);
  const boxes = await page.locator('details[open] .codebox').allTextContents();
  const nosudo = boxes.filter((t) => t.includes('| bash -s --'));
  console.log(label, 'no-sudo commands:', nosudo.length, nosudo.every((t) => !t.includes('sudo bash')) ? '(no sudo)' : 'HAS SUDO');
  await sum.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `shots/addworker-${label}.png`, fullPage: true });
  const ov = await overflow(page);
  console.log(label, 'overflow:', ov.length ? ov : 'none', 'errors:', errors.length ? errors : 'none');
  if (nosudo.length !== 2 || ov.length || errors.length) fail++;
  await browser.close();
}
process.exit(fail ? 1 : 0);
