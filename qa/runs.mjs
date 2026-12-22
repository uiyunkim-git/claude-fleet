// Run pages: the Jobs list grouped by project, one run's tabs (charts with hover, images, logs,
// artifacts, details) and a project's comparison view, at desktop and phone width.
import { open, go, text, overflow, DESKTOP, PHONE } from './lib.mjs';
const RUN = process.argv[2] || 'abcd1234';
const PROJECT = process.argv[3] || 'mnist';
for (const [tag, viewport] of [['desktop', DESKTOP], ['phone', PHONE]]) {
  const { browser, page, errors } = await open({ viewport });
  await go(page, '#/jobs', 2500);
  await page.screenshot({ path: `shots/runs-list-${tag}.png`, fullPage: true });
  console.log(tag, 'list overflow:', await overflow(page));
  for (const t of ['Charts', 'Images', 'Logs', 'Artifacts', 'Details']) {
    await go(page, `#/jobs/${RUN}`, 1200);
    await page.locator('.seg button', { hasText: new RegExp(`^${t}`) }).click();
    await page.waitForTimeout(1500);
    if (t === 'Charts') {
      const svg = page.locator('.chart-svg').first();
      const b = await svg.boundingBox();
      if (b) { await page.mouse.move(b.x + b.width * 0.6, b.y + b.height / 2); await page.waitForTimeout(200); }
      console.log(tag, 'charts:', await page.locator('.chart').count(), 'tooltip:', await text(page.locator('.chart-tip').first()));
    }
    if (t === 'Logs') console.log(tag, 'log chars:', (await page.locator('pre.runlog').first().textContent()).length);
    await page.screenshot({ path: `shots/run-${t.toLowerCase()}-${tag}.png`, fullPage: true });
    console.log(tag, t, 'overflow:', await overflow(page));
  }
  await go(page, `#/jobs/p/${PROJECT}`, 2500);
  console.log(tag, 'compare charts:', await page.locator('.chart').count(), 'legend:', await text(page.locator('.chart-legend')));
  await page.screenshot({ path: `shots/runs-compare-${tag}.png`, fullPage: true });
  console.log(tag, 'compare overflow:', await overflow(page), 'errors:', errors.length ? errors : 'none');
  await browser.close();
}
