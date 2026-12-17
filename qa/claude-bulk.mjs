// Nodes page: "Update Claude Code (N)" installs the latest Claude Code on every outdated node at once.
import { open, go, text, DESKTOP, PHONE } from './lib.mjs';
const doRun = process.argv.includes("--run");
for (const [tag, viewport] of [['phone', PHONE], ['desktop', DESKTOP]]) {
  const { browser, page, errors } = await open({ viewport });
  await go(page, '#/nodes', 5000);
  const btn = page.locator('button', { hasText: /Update Claude Code/ });
  console.log(tag, 'button:', (await btn.count()) ? await btn.first().innerText() : 'none');
  await page.screenshot({ path: `shots/claude-bulk-${tag}.png` });
  const ow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  console.log(tag, 'overflow:', ow);
  if (doRun && tag === 'desktop' && (await btn.count())) {
    await btn.first().click();
    await page.waitForTimeout(800);
    console.log('dialog:', (await text(page.locator('.modal, dialog, [role=dialog]').first())).replace(/\s+/g, ' ').slice(0, 400));
    await page.screenshot({ path: 'shots/claude-bulk-dialog.png' });
    await page.locator('button', { hasText: /^Update$/ }).last().click();
    await page.waitForTimeout(1500);
    console.log('during:', (await text(page.locator('.page-head, header').first())).replace(/\s+/g, ' ').slice(0, 200));
    await page.screenshot({ path: 'shots/claude-bulk-during.png' });
    for (let i = 0; i < 60 && (await page.locator('text=/Updating Claude Code/').count()); i++) await page.waitForTimeout(5000);
    await page.waitForTimeout(3000);
    console.log('toasts:', (await page.locator('.toast').allInnerTexts()).join(' | '));
    console.log('after button:', (await btn.count()) ? await btn.first().innerText() : 'none');
    await page.screenshot({ path: 'shots/claude-bulk-after.png' });
  }
  console.log(tag, 'errors:', errors.length ? errors : 'none');
  await browser.close();
}
