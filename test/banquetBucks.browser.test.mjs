import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const enabled = process.env.BANQUET_BUCKS_BROWSER_TEST === '1';
const base = process.env.BANQUET_BUCKS_TEST_URL || 'http://localhost:3000';
const screenshotDirectory = process.env.BANQUET_BUCKS_SCREENSHOTS;

async function checkBoard(page, count) {
  const list = page.getByRole('list', { name: 'Employee balances' });
  await page.waitForFunction(expected => document.querySelector('ol[aria-label="Employee balances"]')?.children.length === expected, count);
  const metrics = await list.evaluate(async element => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const box = element.getBoundingClientRect();
    return {
      width: innerWidth, height: innerHeight, top: box.top, bottom: box.bottom, left: box.left, right: box.right,
      fontSize: parseFloat(getComputedStyle(element).fontSize),
      documentWidth: document.documentElement.scrollWidth, documentHeight: document.documentElement.scrollHeight,
      cells: Array.from(element.children, item => {
        const cell = item.getBoundingClientRect();
        const name = item.children[0].getBoundingClientRect();
        const balance = item.children[1].getBoundingClientRect();
        return {
          top: cell.top, bottom: cell.bottom, left: cell.left, right: cell.right,
          textFits: name.left >= cell.left && balance.right <= cell.right + 1
            && name.right + 8 <= balance.left && name.top >= cell.top - 1 && name.bottom <= cell.bottom + 1
            && balance.top >= cell.top - 1 && balance.bottom <= cell.bottom + 1,
        };
      }),
    };
  });
  const size = `${metrics.width}x${metrics.height}, ${count} employees`;
  assert.ok(metrics.documentWidth <= metrics.width && metrics.documentHeight <= metrics.height, `no page scrolling at ${size}`);
  assert.ok(metrics.left <= 25 && metrics.right >= metrics.width - 25, `board fills the available width at ${size}`);
  assert.ok(metrics.bottom >= metrics.height - 25 && metrics.bottom - metrics.top >= metrics.height * 0.7,
    `board fills the available height at ${size}`);
  assert.ok(Math.max(...metrics.cells.map(cell => cell.bottom)) >= metrics.bottom - 1, `employee rows extend to the bottom at ${size}`);
  assert.ok(metrics.cells.every(cell => cell.top >= metrics.top && cell.bottom <= metrics.bottom + 1
    && cell.left >= metrics.left && cell.right <= metrics.right + 1 && cell.textFits),
  `all complete names and balances fit their cells at ${size}: ${JSON.stringify(metrics)}`);
  return metrics;
}

async function checkAnnouncement(page) {
  const card = page.getByRole('region', { name: 'Auction winner announcement' });
  await card.waitFor();
  const metrics = await card.evaluate(element => {
    const box = element.getBoundingClientRect();
    return {
      width: box.width, height: box.height, top: box.top, bottom: box.bottom, left: box.left, right: box.right,
      viewportWidth: innerWidth, viewportHeight: innerHeight,
      nameFont: parseFloat(getComputedStyle(element.querySelector('p')).fontSize),
      balanceFont: parseFloat(getComputedStyle(element.querySelector('strong')).fontSize),
      scrollHeight: element.scrollHeight, clientHeight: element.clientHeight,
    };
  });
  assert.ok(metrics.width >= metrics.viewportWidth * 0.8 && metrics.height >= metrics.viewportHeight * 0.7,
    `winner announcement must dominate the projector screen: ${JSON.stringify(metrics)}`);
  assert.ok(metrics.nameFont >= 60 && metrics.balanceFont >= 80, 'winner name and balance must be readable from a distance');
  assert.ok(metrics.top >= 0 && metrics.left >= 0 && metrics.bottom <= metrics.viewportHeight && metrics.right <= metrics.viewportWidth,
    'the large announcement stays on the projector screen');
  assert.ok(metrics.scrollHeight <= metrics.clientHeight, 'winner content fits without scrolling');
  return card;
}

async function screenshot(page, name) {
  if (screenshotDirectory) await page.screenshot({ path: join(screenshotDirectory, `${name}.png`) });
}

test('projector view shows all employee balances, retains awards, and updates for a winner', { skip: !enabled, timeout: 120_000 }, async () => {
  const url = new URL(base);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'browser tests must stay local');
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, reducedMotion: 'reduce' });
  let state = {
    year: 2025, years: [2025], nextAuctionItem: 1, updatedAt: null,
    participants: Array.from({ length: 29 }, (_, index) => ({
      id: `person-${index}`,
      name: index === 0 ? 'Alexandria Montgomery Example'
        : index === 2 ? 'employee 03 Example' : `Employee ${String(index + 1).padStart(2, '0')} Example`,
      hireDate: null, yearsEmployed: null, bucks: index === 2 ? 6000 : 5000 - index * 10, games: {}, votes: {}, items: [],
    })),
  };
  await context.route('**/api/banquet-bucks?*', route => route.fulfill({ json: state }));
  await context.route('**/api/banquet-bucks', async route => {
    assert.equal(route.request().method(), 'POST');
    const { action } = route.request().postDataJSON();
    assert.equal(action.type, 'awardItem');
    state = {
      ...state,
      nextAuctionItem: action.itemNumber + 1,
      participants: state.participants.map(person => person.id === action.participantId
        ? { ...person, bucks: person.bucks - action.price, items: [...person.items, { itemNumber: action.itemNumber, price: action.price, awardedAt: new Date().toISOString() }] }
        : person),
    };
    await route.fulfill({ json: { state, message: 'Test sale saved.' } });
  });
  try {
    const points = await context.newPage();
    await points.goto(`${base}/banquet-bucks?year=2025`);
    await points.getByRole('row').filter({ hasText: 'Employee 02 Example' }).waitFor();
    const nameCells = points.locator('section[aria-label="Employee points"] tbody tr td:first-child');
    assert.deepEqual((await nameCells.allTextContents()).slice(0, 3), [
      '1. Alexandria Montgomery Example', '2. Employee 02 Example', '3. employee 03 Example',
    ], 'the points table sorts by name rather than balance');
    const appHeader = points.locator('body > header');
    await appHeader.evaluate(element => { element.style.minHeight = '220px'; });
    assert.ok(await appHeader.isVisible());
    await points.getByRole('searchbox', { name: 'Find employee' }).fill('Employee 02');
    assert.equal(await points.getByRole('row').filter({ hasText: 'Employee 03 Example' }).count(), 0);
    await points.getByRole('button', { name: 'Projector View' }).click();
    const balances = points.getByRole('list', { name: 'Employee balances' });
    await balances.waitFor();
    assert.equal(await appHeader.isVisible(), false, 'projector view hides the app navigation');
    assert.equal(await points.getByRole('navigation', { name: 'Page help' }).count(), 0);
    assert.equal(await balances.getByRole('listitem').count(), 29, 'projector view ignores the editing search filter');
    assert.match(await balances.getByRole('listitem').first().innerText(), /Alexandria Montgomery Example\s+5,000/);
    assert.match(await balances.getByRole('listitem').nth(1).innerText(), /Employee 02 Example\s+4,990/);
    assert.match(await balances.getByRole('listitem').nth(2).innerText(), /employee 03 Example\s+6,000/);
    assert.equal(await points.getByRole('button', { name: 'Award', exact: true }).count(), 0);
    assert.equal(await points.getByRole('heading', { name: 'Add Participant' }).count(), 0);

    const sizes = new Map();
    for (const viewport of [{ width: 1280, height: 720 }, { width: 1024, height: 768 }, { width: 1920, height: 1080 }]) {
      await points.setViewportSize(viewport);
      sizes.set(viewport.width, await checkBoard(points, 29));
      await screenshot(points, `projector-board-${viewport.width}`);
    }
    assert.ok(sizes.get(1920).fontSize > sizes.get(1280).fontSize + 5, 'employee text grows with the projector screen');
    assert.ok(sizes.get(1920).fontSize > sizes.get(1024).fontSize + 5, 'employee text is not fixed at a breakpoint size');

    const original = state;
    state = { ...original, participants: original.participants.slice(0, 9) };
    await points.getByRole('button', { name: 'Refresh', exact: true }).click();
    const smallRoster = await checkBoard(points, 9);
    assert.ok(smallRoster.fontSize > sizes.get(1920).fontSize + 5, 'fewer employees use larger text');

    state = { ...original, participants: Array.from({ length: 58 }, (_, index) => ({
      ...original.participants[index % 29], id: `dense-${index}`,
      name: index === 0 ? 'Christopher Alexandria Montgomery Example-Surname' : `Employee ${index + 1} Example`,
      bucks: index === 0 ? 1_234_567 : 5000 - index * 10,
    })) };
    await points.setViewportSize({ width: 1280, height: 720 });
    await points.getByRole('button', { name: 'Refresh', exact: true }).click();
    const denseRoster = await checkBoard(points, 58);
    assert.ok(denseRoster.fontSize < sizes.get(1280).fontSize, 'more employees and longer names are fitted without truncation');

    state = original;
    await points.getByRole('button', { name: 'Refresh', exact: true }).click();
    await checkBoard(points, 29);
    assert.equal(await points.getByRole('region', { name: 'Auction winner announcement' }).count(), 0, 'loading rosters does not announce a winner');
    await points.setViewportSize({ width: 1024, height: 768 });
    await checkBoard(points, 29);

    const auction = await context.newPage();
    await auction.goto(`${base}/banquet-bucks/auction?year=2025`);
    await points.clock.install();
    await points.clock.pauseAt(new Date(Date.now() + 1000));
    await auction.getByLabel('Winning price').fill('100');
    await auction.getByLabel('Auction winner', { exact: true }).fill('Employee 02 Example');
    const updatedPoints = points.waitForResponse(response => response.url().includes('/api/banquet-bucks?'));
    await auction.getByLabel('Auction winner', { exact: true }).press('Enter');
    await updatedPoints;
    await points.clock.runFor(100);
    const announcement = await checkAnnouncement(points);
    assert.match(await announcement.innerText(), /Employee 02 Example/);
    assert.match(await balances.getByRole('listitem').filter({ hasText: 'Employee 02 Example' }).innerText(), /4,890/);
    assert.equal(await auction.getByRole('region', { name: 'Auction winner announcement' }).count(), 0, 'auction entry stays free of announcements');
    await screenshot(points, 'projector-winner');

    await points.clock.fastForward(29_000);
    assert.ok(await announcement.isVisible(), 'announcement remains up for 29 seconds');
    await points.clock.fastForward(1000);
    await announcement.waitFor({ state: 'hidden' });
    await points.clock.resume();
    await checkBoard(points, 29);

    await points.bringToFront();
    await points.getByRole('button', { name: 'Enter full screen' }).click();
    await points.getByRole('button', { name: 'Exit full screen' }).waitFor();
    assert.ok(await points.evaluate(() => document.fullscreenElement !== null));
    await checkBoard(points, 29);
    await auction.getByLabel('Winning price').fill('50');
    await auction.getByLabel('Auction winner', { exact: true }).fill('Alexandria Montgomery Example');
    await auction.getByLabel('Auction winner', { exact: true }).press('Enter');
    await checkAnnouncement(points);
    assert.ok(await points.evaluate(() => document.fullscreenElement?.contains(document.querySelector('section[aria-label="Auction winner announcement"]'))),
      'the winner announcement is inside the active fullscreen display');
    await screenshot(points, 'projector-winner-fullscreen');
    await points.getByRole('button', { name: 'Dismiss winner announcement' }).click();
    await announcement.waitFor({ state: 'hidden' });
    await points.getByRole('button', { name: 'Exit full screen' }).click();
    await points.getByRole('button', { name: 'Enter full screen' }).waitFor();

    for (const viewport of [{ width: 1280, height: 720 }, { width: 1920, height: 1080 }]) {
      await points.setViewportSize(viewport);
      await auction.getByLabel('Winning price').fill('10');
      await auction.getByLabel('Auction winner', { exact: true }).fill('Alexandria Montgomery Example');
      await auction.getByLabel('Auction winner', { exact: true }).press('Enter');
      await checkAnnouncement(points);
      await screenshot(points, `projector-winner-${viewport.width}`);
      await points.getByRole('button', { name: 'Dismiss winner announcement' }).click();
      await announcement.waitFor({ state: 'hidden' });
      await checkBoard(points, 29);
    }

    await points.setViewportSize({ width: 390, height: 844 });
    await checkBoard(points, 29);
    await points.getByRole('button', { name: 'Show Awards & Editing' }).click();
    assert.equal(await appHeader.isVisible(), true, 'editing view restores the app navigation');
    assert.equal(await points.getByRole('searchbox', { name: 'Find employee' }).inputValue(), 'Employee 02');
    assert.ok(await points.getByRole('button', { name: 'Award', exact: true }).count() > 0, 'returning restores award controls');
    assert.ok(await points.getByRole('heading', { name: 'Add Participant' }).isVisible());
  } catch (error) {
    for (const [index, page] of context.pages().entries()) {
      await screenshot(page, `projector-failure-${index}`);
      console.error(`Page ${index}: ${(await page.locator('main').innerText()).slice(0, 2500)}`);
    }
    throw error;
  } finally {
    await context.close();
    await browser.close();
  }
});
