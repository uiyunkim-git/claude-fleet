// Settings → Control plane and Nodes: no "Update available" when newer commits don't touch an image.
import { open, go, text, DESKTOP } from './lib.mjs';
const { browser, page, errors } = await open({ viewport: DESKTOP });
await go(page, '#/settings', 3500);
const cp = page.locator('.card', { has: page.locator('h2', { hasText: /^Control plane$/ }) });
console.log('control plane:', (await text(cp)).replace(/Checked.*/, '').slice(0, 220));
await cp.screenshot({ path: 'shots/updates-cp.png' });
await go(page, '#/nodes', 3500);
console.log('nodes page "Update available" badges:', await page.locator('text=Update available').count());
console.log('errors:', errors.length ? errors : 'none');
await browser.close();
