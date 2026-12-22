import { test, expect } from './fixtures.js';
import { readFileSync } from 'node:fs';

// The settings modal must stay fully usable on mobile when a tall section is
// expanded. Two coupled fixes are guarded here:
//
//  1. min-height:0 on every flex ancestor of the scroll chain (.modal-body and
//     .modal-settings-scrollable) so the middle flex child can shrink and the
//     inner element is the one that scrolls (WebKit refuses otherwise).
//  2. On mobile the modal fills the *dynamic* viewport (100dvh) and anchors to
//     the top (align-items:stretch). With 100vh + vertical centering, a tall
//     expanded section pushes the fixed header above the visible area (mobile
//     100vh = the larger address-bar-hidden viewport) and it can't be reached.
//
// Chromium (Playwright) doesn't reproduce the on-device geometry break — dvh==vh
// and there's no browser chrome — so we assert the computed CSS + the pinned
// header/footer layout rather than rely on the visual bug appearing.

test('scroll chain keeps min-height:0 on every flex ancestor', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => {
    document.getElementById('modal-settings').classList.remove('hidden');
  });
  const mins = await page.evaluate(() => {
    const cs = (s) => getComputedStyle(document.querySelector('#modal-settings ' + s));
    return {
      body: cs('.modal-body').minHeight,
      scroll: cs('.modal-settings-scrollable').minHeight,
      overflowY: cs('.modal-settings-scrollable').overflowY,
    };
  });
  expect(mins.body).toBe('0px');
  expect(mins.scroll).toBe('0px');
  expect(mins.overflowY).toBe('auto');
});

test('mobile: header/footer stay pinned and the middle scrolls with a big section open', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 660 });
  await page.goto('/');
  await page.evaluate(() => {
    document.getElementById('modal-settings').classList.remove('hidden');
    // Below 640px .modal-content is a bottom sheet that rests translateY(100%)
    // until showSettingsModal() adds this class — add it directly since this
    // test is asserting final rendered geometry, not the open transition.
    document.querySelector('#modal-settings .modal-content').classList.add('modal-sheet-open');
    if (typeof initModalSettingsSidebar === 'function') initModalSettingsSidebar();
    const d = document.getElementById('turn-details'); // Advanced — the tall section
    if (d) d.open = true;
  });

  const g = await page.evaluate(() => {
    const q = (s) => document.querySelector('#modal-settings ' + s);
    const rect = (el) => el.getBoundingClientRect();
    const modalAlign = getComputedStyle(q('.modal') || document.getElementById('modal-settings')).alignItems;
    const content = rect(q('.modal-content'));
    const header = rect(q('.modal-header'));
    const footer = rect(q('.modal-footer'));
    const scroll = q('.modal-settings-scrollable');
    return {
      vh: window.innerHeight,
      modalAlign,
      contentHeight: Math.round(content.height),
      headerTop: Math.round(header.top),
      headerBottom: Math.round(header.bottom),
      footerBottom: Math.round(footer.bottom),
      scrollH: scroll.scrollHeight,
      clientH: scroll.clientHeight,
    };
  });

  // The modal is anchored (not centered) and fills the visible viewport.
  expect(g.modalAlign).toBe('stretch');
  expect(Math.abs(g.contentHeight - g.vh)).toBeLessThanOrEqual(1);
  // Header pinned at the very top and fully visible; footer within the viewport.
  expect(g.headerTop).toBeLessThanOrEqual(1);
  expect(g.headerBottom).toBeLessThanOrEqual(g.vh);
  expect(g.footerBottom).toBeLessThanOrEqual(g.vh + 1);
  // The expanded content overflows the inner scroller (not the modal itself).
  expect(g.scrollH).toBeGreaterThan(g.clientH);

  // And the top of that scroller is reachable.
  await page.evaluate(() => { const s = document.querySelector('#modal-settings .modal-settings-scrollable'); s.scrollTop = s.scrollHeight; });
  await page.evaluate(() => { const s = document.querySelector('#modal-settings .modal-settings-scrollable'); s.scrollTop = 0; });
  const top = await page.evaluate(() => document.querySelector('#modal-settings .modal-settings-scrollable').scrollTop);
  expect(top).toBe(0);
});

// The bug-report link is the footer's last item: an ellipsis used to cut it off
// on a phone in every language whose wording is longer than English.
for (const lang of ['en', 'fr', 'es', 'de', 'pt', 'ro', 'ru', 'uk', 'id', 'zh', 'ja', 'ar']) {
  test(`mobile: the footer shows the whole bug-report link (${lang})`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 660 });
    await page.addInitScript((l) => localStorage.setItem('language', l), lang);
    await page.goto('/');
    const label = JSON.parse(readFileSync(new URL(`../../src/locales/${lang}.json`, import.meta.url), 'utf8'))['ui.bug_report'];
    const link = page.locator('#modal-settings [data-i18n="ui.bug_report"]');
    await expect(link).toHaveText(label);
    const g = await page.evaluate(() => {
      document.getElementById('modal-settings').classList.remove('hidden');
      document.querySelector('#modal-settings .modal-content').classList.add('modal-sheet-open');
      // What a deployed build prints: a short sha and a date.
      document.getElementById('about-version-modal').textContent = '925669e';
      document.getElementById('about-build-date-modal').textContent = '22 Dec 2026';
      const meta = document.querySelector('#modal-settings .settings-footer-meta');
      const a = meta.querySelector('[data-i18n="ui.bug_report"]').getBoundingClientRect();
      const m = meta.getBoundingClientRect();
      const btn = document.getElementById('btn-close-settings-footer').getBoundingClientRect();
      return { left: a.left - m.left, right: m.right - a.right, bottom: m.bottom - a.bottom, gap: btn.left - a.right, btnRight: window.innerWidth - btn.right };
    });
    expect(g.left).toBeGreaterThanOrEqual(-1);
    expect(g.right).toBeGreaterThanOrEqual(-1);
    expect(g.bottom).toBeGreaterThanOrEqual(-1);
    expect(g.gap).toBeGreaterThanOrEqual(0);
    expect(g.btnRight).toBeGreaterThanOrEqual(0);
  });
}
