import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import * as XLSX from 'xlsx';

const enabled = process.env.BANQUET_BUCKS_BROWSER_TEST === '1';
const base = process.env.BANQUET_BUCKS_TEST_URL || 'http://localhost:3000';
const screenshotDirectory = process.env.BANQUET_BUCKS_SCREENSHOTS;

test('reset keeps the roster and returns an open auction to item 1 after confirmation', { skip: !enabled, timeout: 65_000 }, async () => {
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(base).hostname));
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext();
  const version = '2026-12-22T10:00:00.000Z';
  const state = { year: 2026, years: [2026], nextAuctionItem: 3, updatedAt: version, participants: [
    { id: 'pat', name: 'Pat Example', bucks: 200, hireDate: null, yearsEmployed: null, games: {}, items: [{ itemNumber: 1, price: 100 }], votes: {} },
    { id: 'sam', name: 'Sam Example', bucks: 50, hireDate: null, yearsEmployed: null, games: {}, items: [], votes: {} },
  ] };
  const posts = [];
  await context.route('**/api/banquet-bucks?*', route => route.fulfill({
    headers: { 'X-Banquet-Account': 'operator%40example.test', 'X-Banquet-Access': 'auction' }, json: state,
  }));
  await context.route('**/api/banquet-bucks', route => {
    posts.push(route.request().postDataJSON());
    state.updatedAt = '2026-12-22T10:05:00.000Z';
    state.nextAuctionItem = 1;
    state.participants[0].items = [];
    state.participants[0].bucks = 300;
    return route.fulfill({ json: { state, message: 'Restored starting points.' } });
  });
  try {
    const auction = await context.newPage();
    await auction.goto(`${base}/banquet-bucks/auction?year=2026`);
    const points = await context.newPage();
    await points.goto(`${base}/banquet-bucks?year=2026`);
    await points.getByText(/2 participants · 250 bucks remaining/).waitFor();
    const reset = points.getByRole('button', { name: 'Reset Points & Items' });
    await context.setOffline(true);
    await points.getByText(/Offline · Last sync/).waitFor();
    assert.ok(await reset.isDisabled());
    await context.setOffline(false);
    await points.getByText(/^Online · (Ready offline|Backup saved)/).waitFor();
    const item = auction.getByLabel('Auction item number');
    await item.fill('25');
    await points.getByLabel('Find employee').fill('Pat');
    let prompt;
    points.once('dialog', dialog => { prompt = dialog.message(); return dialog.dismiss(); });
    await reset.click();
    assert.match(prompt, /2026.*Keep all 2 employees.*original starting points.*item #1/s);
    assert.equal(posts.length, 0);
    points.once('dialog', dialog => dialog.accept());
    await reset.click();
    await points.getByText('Restored starting points.').waitFor();
    assert.deepEqual(posts, [{ year: 2026, action: { type: 'resetPointsAndItems', expectedUpdatedAt: version } }]);
    await points.getByText(/2 participants · 350 bucks remaining/).waitFor();
    assert.equal(await points.getByRole('cell').filter({ hasText: /Example/ }).count(), 2);
    await auction.getByText(/Ready for the first winner/).waitFor();
    assert.equal(await item.inputValue(), '1');
    await context.setOffline(true);
    await points.getByText(/Offline · Last sync/).waitFor();
    await points.getByText(/2 participants · 350 bucks remaining/).waitFor();
  } finally {
    await browser.close();
  }
});

test('offline sales survive a lost acknowledgement and sync once, with conflicts held for review', { skip: !enabled, timeout: 65_000 }, async () => {
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(base).hostname));
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext();
  const account = 'operator%40example.test';
  const initialVersion = '2026-12-22T10:00:00.000Z';
  const appliedAt = '2026-12-22T10:05:00.000Z';
  const state = { year: 2026, years: [2026], nextAuctionItem: 1, updatedAt: initialVersion, participants: [
    { id: 'pat', name: 'Pat Example', bucks: 300, hireDate: null, yearsEmployed: null, games: {}, items: [], votes: {} },
  ] };
  const posts = [];
  await context.route('**/api/banquet-bucks?*', route => route.fulfill({
    headers: { 'X-Banquet-Account': account, 'X-Banquet-Access': 'auction' }, json: state,
  }));
  await context.route('**/api/banquet-bucks', async route => {
    const { action, change } = route.request().postDataJSON();
    posts.push({ action, change });
    if (posts.length === 1) {
      state.updatedAt = appliedAt;
      state.nextAuctionItem = 2;
      state.participants[0].bucks -= action.price;
      state.participants[0].items.push({ itemNumber: 1, price: action.price, awardedAt: appliedAt });
      return route.abort();
    }
    if (posts.length === 2) return route.fulfill({ json: { state, appliedAt, message: 'Already saved.' } });
    return route.fulfill({ status: 409, json: { error: 'Another device updated this banquet.' } });
  });
  try {
    const page = await context.newPage();
    await page.goto(`${base}/banquet-bucks/auction?year=2026`);
    await page.getByText(/^Online · (Ready offline|Backup saved)/).waitFor();
    await context.setOffline(true);
    await page.getByText(/Offline · Last sync/).waitFor();
    const sell = async price => {
      await page.getByLabel('Winning price').fill(price);
      await page.getByLabel('Auction winner', { exact: true }).fill('Pat Example');
      await page.getByRole('button', { name: 'Sold! Enter Winner' }).click();
    };
    await sell('100');
    await page.getByRole('button', { name: 'Undo item 1', exact: true }).waitFor();
    await page.getByText(/1 pending on this device/).waitFor();
    assert.equal(posts.length, 0);
    assert.equal(await page.getByLabel('Auction item number').inputValue(), '2');
    await sell('250');
    await page.getByText(/only 200 bucks/).waitFor();
    await context.setOffline(false);
    await page.getByText('Changes synced.').waitFor();
    assert.equal(posts.length, 2);
    assert.deepEqual(posts[0], posts[1]);
    assert.equal(posts[0].change.account, account);
    assert.equal(posts[0].change.expectedUpdatedAt, initialVersion);
    await context.setOffline(true);
    await page.getByText(/Offline · Last sync/).waitFor();
    await sell('25');
    await page.getByRole('button', { name: 'Undo item 2', exact: true }).waitFor();
    await context.setOffline(false);
    await page.getByText('Review pending changes').click();
    await page.getByText('Sell #2 to Pat Example for 25 bucks').waitFor();
    assert.equal(posts[2].change.expectedUpdatedAt, appliedAt);
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: 'Discard pending changes and reload' }).click();
    await page.getByText('Loaded the server copy.').waitFor();
    assert.equal(await page.getByLabel('Auction item number').inputValue(), '2');
    assert.equal(posts.length, 3);
  } finally {
    await browser.close();
  }
});

test('employee workbook previews before replacement and shows a failed save through the next poll', { skip: !enabled, timeout: 60_000 }, async () => {
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(base).hostname));
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext();
  let state = { year: 2026, years: [2026], nextAuctionItem: 1, updatedAt: null, participants: [] };
  const posts = [];
  await context.route('**/api/banquet-bucks?*', route => route.fulfill({ json: state }));
  await context.route('**/api/banquet-bucks', async route => {
    const { year, action } = route.request().postDataJSON();
    posts.push({ year, action });
    if (posts.length === 1) return route.fulfill({ status: 503, json: { error: 'Save temporarily unavailable.' } });
    state = { ...state, participants: action.participants.map((p, index) => ({ ...p, id: String(index), games: {}, votes: {}, items: [] })) };
    await route.fulfill({ json: { state, message: 'Loaded 1 employee.' } });
  });
  try {
    const page = await context.newPage();
    await page.goto(`${base}/banquet-bucks?year=2026`);
    await page.getByText('No employees loaded for 2026').waitFor();
    const picker = page.getByLabel('Upload employee file');
    const review = page.getByRole('region', { name: 'Review employee file' });
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
      ['Name', 'Banquet Beginning Points', 'Rebar Pieces Competition', 'Available Banquet Bucks'],
      ['Roster Example', 200, 20, 220],
    ]), 'Banquet');
    const file = { name: 'banquet.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) };
    await picker.setInputFiles(file);
    await review.getByText(/1 employees? ready for 2026 using Banquet Beginning Points/).waitFor();
    await review.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(await review.count(), 0);
    assert.equal(posts.length, 0);
    await picker.setInputFiles(file);
    const load = review.getByRole('button', { name: 'Load employees for 2026' });
    await load.click();
    const error = page.getByRole('alert').filter({ hasText: 'Save temporarily unavailable.' });
    await error.waitFor();
    await page.waitForResponse(response => response.url().includes('/api/banquet-bucks?year='));
    assert.ok(await error.isVisible());
    await load.click();
    await page.getByRole('row').filter({ hasText: 'Roster Example' }).waitFor();
    assert.equal(await review.count(), 0);
    assert.equal(posts.length, 2);
    assert.deepEqual(posts[1], { year: 2026, action: { type: 'importParticipants', participants: [{ name: 'Roster Example', bucks: 200, hireDate: null, yearsEmployed: null }] } });
    for (const game of ['Concrete Unscramble Challenge', 'Rebar Pieces Competition']) {
      assert.ok(await page.getByRole('columnheader', { name: game }).isVisible());
      assert.ok(await page.getByTitle(`${game} bucks for Roster Example`).isVisible());
    }
  } finally {
    await browser.close();
  }
});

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
    // Compile both routes before setting up the projector so a dev reload cannot reset the board mid-sale.
    const auction = await context.newPage();
    await auction.goto(`${base}/banquet-bucks/auction?year=2025`);
    const points = await context.newPage();
    await points.goto(`${base}/banquet-bucks?year=2025`);
    await points.getByRole('row').filter({ hasText: 'Employee 02 Example' }).waitFor();
    const nameCells = points.locator('section[aria-label="Employee points"] tbody tr td:first-child');
    assert.deepEqual((await nameCells.allTextContents()).slice(0, 3), [
      '1. employee 03 Example', '2. Alexandria Montgomery Example', '3. Employee 02 Example',
    ], 'the points table shows the highest balances first');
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
    assert.match(await balances.getByRole('listitem').first().innerText(), /employee 03 Example\s+6,000/);
    assert.match(await balances.getByRole('listitem').nth(1).innerText(), /Alexandria Montgomery Example\s+5,000/);
    assert.match(await balances.getByRole('listitem').nth(2).innerText(), /Employee 02 Example\s+4,990/);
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
    assert.match(await balances.getByRole('listitem').nth(10).innerText(), /Employee 02 Example\s+4,890/,
      'the sale moves the winner down the board, ahead of the next name with the same balance');
    assert.match(await balances.getByRole('listitem').nth(11).innerText(), /Employee 12 Example\s+4,890/);
    assert.equal(await auction.getByRole('region', { name: 'Auction winner announcement' }).count(), 0, 'auction entry stays free of announcements');
    await screenshot(points, 'projector-winner');

    await points.clock.fastForward(3_000);
    assert.ok(await announcement.isVisible(), 'announcement is still visible after 3 seconds');
    await points.clock.fastForward(1_000);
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

test('mobile auction offers touch and keyboard winner suggestions without horizontal scrolling', { skip: !enabled, timeout: 60_000 }, async () => {
  const url = new URL(base);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'browser tests must stay local');
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const makePerson = (id, name, bucks, items = []) => ({
    id, name, bucks, items, hireDate: null, yearsEmployed: null, games: {}, votes: {},
  });
  let state = {
    year: 2025, years: [2025], nextAuctionItem: 13, updatedAt: null,
    participants: [
      makePerson('alex', 'Alex', 500),
      makePerson('carter', 'Alex Carter', 400),
      makePerson('morgan', 'Alex Morgan', 300),
      makePerson('beth', 'Beth Zoom', 200),
      makePerson('long', 'Christopher Alexandria Montgomery Example-Surname', 100,
        [{ itemNumber: 12, price: 1000000, awardedAt: '2026-12-03T10:00:00.000Z' }]),
      makePerson('longword', 'ExtraordinarilyLongUnbrokenEmployeeSurnameForTesting', 50),
    ],
  };
  const actions = [];
  const email = 'auction-operator@example.test';
  await context.route('**/api/auth/me', route => route.fulfill({ json: { email, name: 'Auction operator' } }));
  await context.route('**/api/permissions/me', route => route.fulfill({
    json: { success: true, data: { email, permissions: ['OWNER'] } },
  }));
  await context.route('**/api/banquet-bucks?*', route => route.fulfill({ json: state }));
  await context.route('**/api/banquet-bucks', async route => {
    const { action } = route.request().postDataJSON();
    actions.push(action);
    if (action.type === 'awardItem') {
      state = {
        ...state, nextAuctionItem: action.itemNumber + 1,
        participants: state.participants.map(person => person.id === action.participantId
          ? { ...person, bucks: person.bucks - action.price, items: [...person.items, {
            itemNumber: action.itemNumber, price: action.price, awardedAt: new Date().toISOString(),
          }] } : person),
      };
    } else if (action.type === 'undoItem') {
      state = {
        ...state, nextAuctionItem: action.itemNumber,
        participants: state.participants.map(person => {
          const item = person.items.find(entry => entry.itemNumber === action.itemNumber);
          return item ? { ...person, bucks: person.bucks + item.price, items: person.items.filter(entry => entry !== item) } : person;
        }),
      };
    } else {
      throw new Error(`Unexpected auction action: ${action.type}`);
    }
    await route.fulfill({ json: { state, message: 'Test change saved.' } });
  });
  try {
    const page = await context.newPage();
    await page.goto(`${base}/banquet-bucks/auction?year=2025`);
    const winner = page.getByLabel('Auction winner', { exact: true });
    await winner.waitFor();
    await page.getByRole('button', { name: 'Sold! Enter Winner' }).waitFor({ state: 'visible' });

    const navigation = page.getByRole('navigation', { name: 'Main navigation' });
    await page.waitForFunction(() => document.querySelectorAll('nav[aria-label="Main navigation"] a').length >= 15);
    await screenshot(page, 'auction-navigation-closed-390');
    for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 844 }, { width: 768, height: 1024 }]) {
      await page.setViewportSize(viewport);
      const height = await navigation.evaluate(element => element.closest('header').getBoundingClientRect().height);
      assert.ok(height <= 80, `mobile navigation stays compact at ${viewport.width}px, but was ${height}px tall`);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    const menuButton = navigation.getByRole('button', { name: 'Navigation menu' });
    const employeesLink = navigation.getByRole('link', { name: 'Employees', exact: true });
    assert.equal(await menuButton.getAttribute('aria-expanded'), 'false');
    assert.equal(await employeesLink.isVisible(), false, 'navigation links start collapsed on phones');
    await menuButton.tap();
    assert.equal(await menuButton.getAttribute('aria-expanded'), 'true');
    assert.equal(await employeesLink.isVisible(), true, 'permitted links remain available in the menu');
    assert.equal(await navigation.getByRole('button', { name: 'Sign Out' }).isVisible(), true);
    const menuSize = await menuButton.evaluate(element => {
      const panel = document.getElementById(element.getAttribute('aria-controls'));
      return { height: panel.getBoundingClientRect().height, viewport: innerHeight, scrollHeight: panel.scrollHeight };
    });
    assert.ok(menuSize.height <= menuSize.viewport * 0.7 + 1 && menuSize.scrollHeight > menuSize.height,
      'the expanded menu is bounded and scrollable');
    const linkHeights = await navigation.locator('a').evaluateAll(links => links.map(link => link.getBoundingClientRect().height));
    assert.ok(linkHeights.every(height => height >= 44), 'mobile navigation links have usable touch targets');
    await screenshot(page, 'auction-navigation-open-390');
    const signOut = navigation.getByRole('button', { name: 'Sign Out' });
    await signOut.scrollIntoViewIfNeeded();
    const signOutPosition = await signOut.evaluate(element => {
      const panel = element.parentElement.getBoundingClientRect();
      const button = element.getBoundingClientRect();
      return { panelTop: panel.top, panelBottom: panel.bottom, top: button.top, bottom: button.bottom };
    });
    assert.ok(signOutPosition.top >= signOutPosition.panelTop && signOutPosition.bottom <= signOutPosition.panelBottom,
      'the bottom of the mobile menu can be reached by scrolling');
    await page.touchscreen.tap(8, 150);
    assert.equal(await menuButton.getAttribute('aria-expanded'), 'false', 'tapping the page closes the menu');
    await menuButton.focus();
    await menuButton.press('Enter');
    await menuButton.press('Escape');
    assert.equal(await menuButton.getAttribute('aria-expanded'), 'false', 'Escape closes the menu');
    assert.equal(await menuButton.evaluate(element => element === document.activeElement), true);
    await menuButton.press('Enter');
    await signOut.focus();
    await page.keyboard.press('Tab');
    assert.equal(await menuButton.getAttribute('aria-expanded'), 'false', 'leaving the menu with Tab closes it');

    await winner.tap();
    await winner.fill('alex');
    const suggestions = page.getByRole('listbox', { name: 'Matching employees' });
    assert.equal(await suggestions.getByRole('option').count(), 4);
    await screenshot(page, 'auction-mobile-suggestions');
    await suggestions.getByRole('option', { name: /Alex Morgan/ }).tap();
    assert.equal(await winner.inputValue(), 'Alex Morgan', 'tapping a suggestion fills the complete name');
    assert.equal(await page.getByRole('listbox', { name: 'Matching employees' }).count(), 0);
    assert.equal(await winner.evaluate(element => element === document.activeElement), false, 'touch selection dismisses input focus');
    assert.equal(actions.length, 0, 'selecting a name does not save a sale');

    await page.getByLabel('Winning price').fill('45');
    await page.getByRole('button', { name: 'Sold! Enter Winner' }).tap();
    await page.getByRole('button', { name: 'Undo item 13' }).waitFor();
    assert.deepEqual(actions[0], { type: 'awardItem', participantId: 'morgan', itemNumber: 13, price: 45 });
    assert.equal(state.participants.find(person => person.id === 'morgan').bucks, 255);
    assert.equal(await page.getByLabel('Auction item number').inputValue(), '14');

    for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 844 }, { width: 600, height: 800 }, { width: 768, height: 1024 }, { width: 1280, height: 800 }]) {
      await page.setViewportSize(viewport);
      const metrics = await page.evaluate(() => {
        const tableContainer = document.querySelector('section[aria-label="Auction sales"] table').parentElement;
        const item = document.querySelector('input[aria-label="Auction item number"]');
        const price = document.querySelector('input[aria-label="Winning price"]');
        const priceCell = document.querySelector('button[aria-label="Undo item 12"]').closest('tr').children[1];
        const priceRange = document.createRange();
        priceRange.selectNodeContents(priceCell);
        const controls = document.querySelectorAll('nav[aria-label="Auction controls"] button, nav[aria-label="Auction controls"] a, nav[aria-label="Auction controls"] select, form[aria-label="Award auction item"] input, form[aria-label="Award auction item"] button, button[aria-label="Undo item 13"]');
        return {
          width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth,
          tableWidth: tableContainer.clientWidth, tableScrollWidth: tableContainer.scrollWidth,
          itemTop: item.getBoundingClientRect().top, priceTop: price.getBoundingClientRect().top,
          priceLines: priceRange.getClientRects().length,
          inputFont: parseFloat(getComputedStyle(item).fontSize),
          targets: Array.from(controls, element => {
            const box = element.getBoundingClientRect();
            return { label: element.getAttribute('aria-label') || element.textContent.trim(), width: box.width, height: box.height };
          }),
        };
      });
      assert.ok(metrics.scrollWidth <= metrics.width, `no page overflow at ${viewport.width}px: ${JSON.stringify(metrics)}`);
      if (viewport.width <= 600) {
        assert.ok(metrics.tableScrollWidth <= metrics.tableWidth + 1, `sold items fit without sideways scrolling at ${viewport.width}px`);
        assert.equal(metrics.itemTop, metrics.priceTop, `item and price share a row at ${viewport.width}px`);
        assert.equal(metrics.priceLines, 1, `prices stay readable on one line at ${viewport.width}px`);
        assert.ok(metrics.inputFont >= 16, 'mobile input text is at least 16px');
        assert.ok(metrics.targets.every(target => target.width >= 44 && target.height >= 44),
          `mobile controls have usable touch targets: ${JSON.stringify(metrics.targets)}`);
      }
      if (viewport.width === 1280) {
        assert.equal(await menuButton.isVisible(), false, 'desktop keeps the full navigation');
        assert.equal(await employeesLink.isVisible(), true);
      }
      if ([320, 390, 1280].includes(viewport.width)) await screenshot(page, `auction-layout-${viewport.width}`);
      if (viewport.width === 320) {
        await page.getByRole('region', { name: 'Auction sales' }).scrollIntoViewIfNeeded();
        await screenshot(page, 'auction-sales-320');
        await page.evaluate(() => window.scrollTo(0, 0));
      }
    }

    await page.setViewportSize({ width: 320, height: 568 });
    await winner.fill('extraordinarily');
    const suggestionSize = await suggestions.evaluate(element => ({
      width: element.parentElement.clientWidth, scrollWidth: element.parentElement.scrollWidth,
    }));
    assert.ok(suggestionSize.scrollWidth <= suggestionSize.width,
      `long names fit the suggestion list without horizontal scrolling: ${JSON.stringify(suggestionSize)}`);
    await suggestions.scrollIntoViewIfNeeded();
    await screenshot(page, 'auction-long-name-320');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByLabel('Winning price').fill('7');
    await winner.fill('nobody');
    assert.match(await page.getByRole('status').last().innerText(), /No matching employees/);
    await winner.press('Enter');
    assert.match(await page.getByRole('alert').filter({ hasText: 'Choose an employee' }).innerText(), /Choose an employee/);
    assert.equal(actions.length, 1, 'an unmatched name cannot be sold');
    await winner.fill('Alex');
    await winner.press('ArrowDown');
    await winner.press('Escape');
    assert.equal(await winner.getAttribute('aria-expanded'), 'false');
    await winner.press('ArrowDown');
    await winner.press('ArrowDown');
    await winner.press('Enter');
    assert.equal(await winner.inputValue(), 'Alex Carter', 'keyboard selection overrides an exact shorter name');
    assert.equal(actions.length, 1, 'choosing a suggestion with Enter does not submit a sale');
    await winner.fill('mor');
    await winner.press('Tab');
    assert.equal(await winner.inputValue(), 'Alex Morgan', 'Tab still completes a partial name');
    assert.equal(actions.length, 1);

    await page.getByLabel('Auction item number').fill('25');
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: 'Undo item 13' }).tap();
    await page.getByRole('button', { name: 'Undo item 13' }).waitFor({ state: 'hidden' });
    assert.deepEqual(actions[1], { type: 'undoItem', itemNumber: 13 });
    assert.equal(state.participants.find(person => person.id === 'morgan').bucks, 300);
    assert.equal(await page.getByLabel('Auction item number').inputValue(), '13', 'undo restores the returned number over a manual entry');

    await winner.fill('Alex');
    await winner.press('Enter');
    await page.getByRole('button', { name: 'Undo item 13' }).waitFor();
    assert.deepEqual(actions[2], { type: 'awardItem', participantId: 'alex', itemNumber: 13, price: 7 },
      'Enter resells the returned item to the new winner');
    assert.equal(await page.getByLabel('Auction item number').inputValue(), '14');
  } finally {
    await context.close();
    await browser.close();
  }
});

test('mobile auction navigation shows access errors and only permitted links', { skip: !enabled, timeout: 60_000 }, async () => {
  const url = new URL(base);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'browser tests must stay local');
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true });
  const email = 'limited-auction-operator@example.test';
  let permissionStatus = 503;
  await context.route('**/api/auth/me', route => route.fulfill({ json: { email, name: 'Auction operator' } }));
  await context.route('**/api/permissions/me', route => route.fulfill({
    status: permissionStatus,
    json: { success: permissionStatus === 200, data: { email, permissions: ['page:/banquet-bucks'] } },
  }));
  await context.route('**/api/banquet-bucks?*', route => route.fulfill({
    json: { year: 2025, years: [2025], nextAuctionItem: 1, updatedAt: null, participants: [] },
  }));
  try {
    const page = await context.newPage();
    await page.goto(`${base}/banquet-bucks/auction?year=2025`);
    const navigation = page.getByRole('navigation', { name: 'Main navigation' });
    const menuButton = navigation.getByRole('button', { name: 'Navigation menu' });
    await navigation.getByRole('status').filter({ hasText: 'Navigation unavailable' }).waitFor();
    assert.ok(await navigation.evaluate(element => element.closest('header').getBoundingClientRect().height) <= 80,
      'permission errors remain visible without expanding the header');
    await menuButton.tap();
    assert.equal(await navigation.getByRole('link', { name: 'Help', exact: true }).isVisible(), true);
    assert.equal(await navigation.getByRole('button', { name: 'Sign Out' }).isVisible(), true);
    assert.equal(await navigation.locator('a[href="/employees"]').count(), 0, 'failed reads do not expose restricted links');

    permissionStatus = 200;
    await page.reload();
    await navigation.locator('a[href="/banquet-bucks"]').waitFor({ state: 'attached' });
    await menuButton.tap();
    assert.equal(await navigation.getByRole('link', { name: 'Banquet Bucks', exact: true }).isVisible(), true);
    assert.equal(await navigation.getByRole('link', { name: 'Help', exact: true }).isVisible(), true);
    assert.equal(await navigation.locator('a[href="/employees"]').count(), 0, 'the menu respects page permissions');
  } finally {
    await context.close();
    await browser.close();
  }
});
