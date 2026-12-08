// Phone-size browser run of the whole app: two separate "phones" set up, play the puzzles, and swap budget files.
// Optional. Needs Playwright (npm i -D playwright) and Chrome. Run: node test/browser.mjs
// Set CHROME to the browser's path if it is not found, and SHOTS to a folder to keep screenshots.
import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const DOCS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../docs');
const SHOTS = process.env.SHOTS || '';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'afv-'));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const BASE = '/ammon-family-values/'; // served from a sub-folder, the way GitHub Pages does it
const srv = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (!url.pathname.startsWith(BASE)) return res.writeHead(404).end();
  const file = path.join(DOCS, path.normalize(url.pathname.slice(BASE.length) || 'index.html'));
  if (!file.startsWith(DOCS) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' }).end(fs.readFileSync(file));
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const URL0 = `http://localhost:${srv.address().port}${BASE}`;
const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), args: ['--no-sandbox'] });
const requests = [];
const errors = [];
let passed = 0;
const ok = (name) => { passed++; console.log('  PASS ', name); };

// `installed: true` (the default) makes the page believe it was opened from the installed app's icon: the question
// "is this a browser tab?" is answered no, which is what Android answers for an installed app. Chrome's test tools
// cannot switch a page into real installed mode, so that one answer is simulated here. `installed: false` is a plain tab.
async function newPhone(name, { installed = true, ...opts } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 800 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, acceptDownloads: true, ...opts });
  const page = await ctx.newPage();
  if (installed) {
    await page.addInitScript(() => {
      const real = window.matchMedia.bind(window);
      window.matchMedia = (q) => (/display-mode:\s*browser/.test(q) ? { matches: false, media: q, addEventListener() {}, removeEventListener() {} } : real(q));
    });
  }
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${name}: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  page.on('request', (r) => requests.push({ url: r.url(), method: r.method() }));
  page.on('dialog', (d) => d.accept());
  return { ctx, page, name };
}
const shot = (p, n) => (SHOTS ? p.page.screenshot({ path: path.join(SHOTS, `${n}.png`) }) : null);
async function noOverflow(p, where) {
  const o = await p.page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth, wide: [...document.querySelectorAll('body *')].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && e.offsetParent !== null && r.right > window.innerWidth + 1; }).slice(0, 3).map((e) => e.className || e.id || e.tagName) }));
  assert.ok(o.sw <= o.iw + 1 && o.wide.length === 0, `sideways overflow on ${where}: ${JSON.stringify(o)}`);
}

async function solveGame(p) {
  const page = p.page;
  const kind = await page.locator('#wiz-body .game, #game-host .game').first().getAttribute('data-game');
  const root = page.locator(`.game[data-game="${kind}"]`);
  if (kind === 'sudoku') {
    // Squares are drawn box by box; each one's label says its row and column.
    const sq = root.locator('.sudoku9 .sq');
    const read = await sq.evaluateAll((els) => els.map((e) => { const m = e.getAttribute('aria-label').match(/Row (\d), column (\d): (\d|empty)/); return [Number(m[1]) - 1, Number(m[2]) - 1, Number(m[3]) || 0]; }));
    assert.equal(read.length, 81);
    const g = Array.from({ length: 9 }, () => Array(9).fill(0));
    const domIndex = Array.from({ length: 9 }, () => Array(9).fill(-1));
    read.forEach(([r, c, v], i) => { g[r][c] = v; domIndex[r][c] = i; });
    const givens = g.map((row) => [...row]);
    const okAt = (r, c, v) => { for (let i = 0; i < 9; i++) { if (g[r][i] === v || g[i][c] === v) return false; } const br = r - (r % 3), bc = c - (c % 3); for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) if (g[br + i][bc + j] === v) return false; return true; };
    const solve = () => {
      let best = null;
      for (let r = 0; r < 9; r++) for (let c = 0; c < 9; c++) {
        if (g[r][c]) continue;
        const opts = [1, 2, 3, 4, 5, 6, 7, 8, 9].filter((v) => okAt(r, c, v));
        if (!best || opts.length < best.opts.length) best = { r, c, opts };
      }
      if (!best) return true;
      for (const v of best.opts) { g[best.r][best.c] = v; if (solve()) return true; }
      g[best.r][best.c] = 0;
      return false;
    };
    assert.ok(solve());
    const empties = [];
    for (let r = 0; r < 9; r++) for (let c = 0; c < 9; c++) if (!givens[r][c]) empties.push([r, c]);
    // first a deliberate mistake: a number already in that row (hard puzzles can have a row with nothing given, so pick one that has)
    const [r0, c0] = empties.find(([r]) => givens[r].some((v) => v));
    const wrong = givens[r0].find((v) => v);
    await sq.nth(domIndex[r0][c0]).click();
    await root.locator('.keys .key', { hasText: new RegExp(`^${wrong}$`) }).click();
    assert.ok((await root.locator('.sq.bad').count()) >= 1, 'no red square after a wrong number');
    assert.match(await root.locator('.game-status').textContent(), /repeated/);
    // notes: pencil marks go in small, and a real number replaces them
    await root.locator('.key-note').click();
    const [r1, c1] = empties.find(([r, c]) => r !== r0 || c !== c0);
    await sq.nth(domIndex[r1][c1]).click();
    await root.locator('.keys .key', { hasText: /^1$/ }).click();
    await root.locator('.keys .key', { hasText: /^2$/ }).click();
    assert.match(await sq.nth(domIndex[r1][c1]).getAttribute('aria-label'), /notes 1 2/);
    await root.locator('.key-note').click();
    for (const [r, c] of empties) {
      await sq.nth(domIndex[r][c]).click();
      await root.locator('.keys .key', { hasText: new RegExp(`^${g[r][c]}$`) }).click();
    }
  } else if (kind === 'scramble') {
    const easy = (await root.getAttribute('data-level')) === 'easy';
    const answers = await page.evaluate(async (e) => { const m = await import('./puzzles.js'); return (e ? m.SCRAMBLE_EASY : m.SCRAMBLE_WORDS).map((w) => w[0]); }, easy);
    const rounds = easy ? 1 : 3;
    for (let round = 0; round < rounds; round++) {
      if (!easy) assert.match(await root.locator('.scr-progress').textContent(), new RegExp(`Word ${round + 1} of 3`));
      const tiles = await root.locator('.tiles .tile').evaluateAll((els) => els.map((e) => e.textContent));
      const answer = answers.find((w) => w.replace(/ /g, '').split('').sort().join('') === [...tiles].sort().join(''));
      assert.ok(answer, 'scramble word not in list');
      if (round === 0) {
        // wrong first: tap tiles in the order shown (it is scrambled, so it is wrong)
        for (let i = 0; i < tiles.length; i++) await root.locator('.tiles .tile').nth(i).click();
        assert.match(await root.locator('.game-status').textContent(), /Not quite/);
        await root.locator('.chip', { hasText: 'Start over' }).click();
      }
      const used = new Set();
      for (const ch of answer.replace(/ /g, '')) {
        const i = tiles.findIndex((t, k) => t === ch && !used.has(k));
        used.add(i);
        await root.locator('.tiles .tile').nth(i).click();
      }
      if (round < rounds - 1) await root.locator('.scr-done li').nth(round).waitFor();
    }
  } else {
    // Each clue in the list is unique, so it says which word goes there. Tap the clue, then fill its squares.
    const easy = (await root.getAttribute('data-level')) === 'easy';
    const list = await page.evaluate(async (e) => { const m = await import('./puzzles.js'); return e ? m.CROSSWORD_EASY : m.CROSSWORD_WORDS; }, easy);
    const byClue = new Map(list.map(([w, c]) => [c, w]));
    const clueButtons = root.locator('.xlists .clues li button');
    const n = await clueButtons.count();
    assert.ok(n >= (easy ? 5 : 16), `only ${n} clues`);
    let firstWrong = true;
    for (let i = 0; i < n; i++) {
      if (await root.locator('.game-win').count()) break; // crossing words can finish the grid before the last clue
      const text = await clueButtons.nth(i).locator('span').textContent();
      const word = byClue.get(text.replace(/ \(\d+\)$/, ''));
      assert.ok(word, `unknown clue ${text}`);
      await clueButtons.nth(i).click();
      const squares = root.locator('.xword .sq.inword');
      assert.equal(await squares.count(), word.length);
      for (let j = 0; j < word.length; j++) {
        if (await root.locator('.game-win').count()) break;
        const s = squares.nth(j);
        const cls = await s.getAttribute('class');
        if (!/\bsel\b/.test(cls)) await s.click();
        let letter = word[j];
        if (firstWrong) { letter = letter === 'Q' ? 'Z' : 'Q'; } // one wrong letter, to see "Check my answers" find it
        await root.locator('.qwerty .key', { hasText: new RegExp(`^${letter}$`) }).click();
        if (firstWrong) {
          firstWrong = false;
          await root.locator('.game-check').click();
          assert.equal(await root.locator('.xword .sq.bad').count(), 1);
          assert.match(await root.locator('.game-status').textContent(), /1 letter is wrong/);
          await root.locator('.xword .sq.bad').click();
          if (!/\bsel\b/.test(await root.locator('.xword .sq.bad').getAttribute('class'))) await root.locator('.xword .sq.bad').click();
          await root.locator('.qwerty .key', { hasText: new RegExp(`^${word[j]}$`) }).click();
          assert.equal(await root.locator('.xword .sq.bad').count(), 0);
          await clueButtons.nth(i).click();
        }
      }
    }
  }
  await root.locator('.game-win').waitFor();
  return kind;
}

async function hintThrough(p) {
  for (let i = 0; i < 200 && !(await p.page.locator('.game-win').count()); i++) await p.page.locator('.game-hint').click();
  await p.page.locator('.game-win').waitFor();
}

async function answer(p, amount) {
  await p.page.locator('#wiz-body .wiz-input').fill(String(amount));
  await p.page.locator('#wiz-body button', { hasText: /^Next$/ }).click();
}
async function saveExport(p, firstPassword) {
  await p.page.click('#btn-menu');
  await p.page.click('#m-export');
  if (firstPassword) {
    await p.page.locator('#dlg-pw[open]').waitFor();
    await p.page.fill('#pw-input', 'short');
    await p.page.click('#pw-go');
    assert.match(await p.page.textContent('#pw-error'), /at least 8/);
    await p.page.fill('#pw-input', firstPassword);
    await p.page.click('#pw-go');
  }
  await p.page.locator('#dlg-export[open]').waitFor({ timeout: 20000 });
  const [dl] = await Promise.all([p.page.waitForEvent('download'), p.page.click('#ex-save')]);
  const file = path.join(TMP, `${p.name}-${Date.now()}-${dl.suggestedFilename()}`);
  await dl.saveAs(file);
  return { file, name: dl.suggestedFilename() };
}
const heroLeft = (p) => p.page.textContent('#sum-left');
const spent = (p, name) => p.page.locator('.item', { has: p.page.locator('.name-text', { hasText: new RegExp(`^${name}$`) }) }).locator('input.amt').nth(1).inputValue();
async function addSpending(p, name, amt) {
  await p.page.locator('.item', { has: p.page.locator('.name-text', { hasText: new RegExp(`^${name}$`) }) }).locator('.quick').click();
  await p.page.fill('#add-amt', String(amt));
  await p.page.click('#add-go');
  await p.page.locator('#dlg-add[open]').waitFor({ state: 'detached' }).catch(() => {});
  await p.page.waitForTimeout(150);
}

try {
  /* ---------------- a browser tab only gets the install page ---------------- */
  const T = await newPhone('tab', { installed: false });
  await T.page.goto(URL0);
  await T.page.locator('#install:not([hidden])').waitFor();
  assert.match(await T.page.textContent('#install'), /only installs the app/);
  for (const id of ['welcome', 'lock', 'budget']) assert.equal(await T.page.locator(`#${id}`).isVisible(), false, `${id} is showing in a browser tab`);
  assert.equal(await T.page.locator('#btn-new').isVisible(), false);
  await noOverflow(T, 'install page');
  await shot(T, '00-install-page');
  ok('opened in a browser tab, the address shows only the install page');

  /* ---------------- phone A: set up with puzzles ---------------- */
  const A = await newPhone('A');
  await A.page.goto(URL0);
  await A.page.evaluate(() => localStorage.setItem('fb.gameN', '0'));
  await A.page.locator('#welcome:not([hidden])').waitFor();
  assert.match(await A.page.textContent('#welcome-backup'), /saved a backup file/); // web version: where a backup would be
  await noOverflow(A, 'welcome');
  await shot(A, '01-welcome');
  await A.page.click('#btn-new');
  await A.page.locator('#wizard:not([hidden])').waitFor();
  assert.match(await A.page.textContent('#wiz-body'), /Solve it to move on/);
  await shot(A, '02-setup-intro');
  await A.page.click('text=Let\'s go');
  ok('welcome screen and guided setup open');

  // The explanation is on the screen for every question, with nothing to press.
  assert.ok(await A.page.locator('#wiz-body .ask').isVisible());
  assert.match(await A.page.textContent('#wiz-body .ask'), /Net income: the first paycheck, after taxes/);
  assert.match(await A.page.textContent('#wiz-body .help'), /not the bigger "gross" amount/);
  assert.equal(await A.page.locator('#wiz-body .info-btn').count(), 0);
  await noOverflow(A, 'first question');
  await shot(A, '02-first-question');

  // One small question at a time. Every answer must be followed by a solved puzzle.
  const plan = { 'Paycheck 1': 4000, 'Other income': 250, 'Rent or mortgage': 1500, Groceries: 600, 'Dining out': 300 };
  const asked = [];
  const kinds = [];
  for (let i = 0; i < 40 && (await A.page.locator('#wiz-body .wiz-input').count()); i++) {
    const title = await A.page.textContent('#wiz-body .wiz-title');
    const name = title.match(/“(.+)”/)[1];
    asked.push(name);
    assert.ok(await A.page.locator('#wiz-body .help').isVisible(), `no explanation showing for ${name}`);
    const moved = () => A.page.waitForFunction((t) => document.querySelector('#wiz-body .wiz-title')?.textContent !== t, title);
    if (name === 'Paycheck 2') {
      await A.page.locator('#wiz-body button', { hasText: "We don't have this one" }).click();
      await moved();
      continue;
    }
    if (!(name in plan)) {
      await A.page.locator('#wiz-body button', { hasText: /^Skip for now$/ }).click();
      await moved();
      assert.equal(await A.page.locator('#wiz-body .game').count(), 0); // no answer, no puzzle
      continue;
    }
    await answer(A, plan[name]);
    await A.page.locator('#wiz-body .game').waitFor();
    assert.equal(await A.page.textContent('#wiz-step'), 'Puzzle break');
    assert.equal(await A.page.locator('#wiz-body .game-skip').count(), 0, 'first-time setup must not offer a skip');
    assert.match(await A.page.textContent('#wiz-body .game-must'), /Solve this one to move on/);
    assert.equal(await A.page.locator('#wiz-body .wiz-input').count(), 0); // the next question is not reachable yet
    await noOverflow(A, `game ${kinds.length}`);
    if (kinds.length < 3) {
      await shot(A, `03-game-${kinds.length}-start`);
      kinds.push(await solveGame(A)); // solved by tapping, the way a person would
      await A.page.waitForTimeout(450);
      await shot(A, `03-game-${kinds.length - 1}-solved`);
    } else if (kinds.length === 3) {
      const before = await A.page.locator('#wiz-body .game').getAttribute('data-game');
      await A.page.click('.game-swap'); // stuck? a different puzzle, but still a puzzle
      assert.notEqual(await A.page.locator('#wiz-body .game').getAttribute('data-game'), before);
      assert.equal(await A.page.locator('#wiz-body .game-skip').count(), 0);
      await hintThrough(A);
      kinds.push('swapped');
    } else if (kinds.length === 4) {
      // Too hard? Easy mode swaps it right away for an easier puzzle of the same kind, still required.
      const before = await A.page.locator('#wiz-body .game').getAttribute('data-game');
      assert.equal(await A.page.locator('#wiz-body .game').getAttribute('data-level'), 'hard');
      await shot(A, '03-game-4-hard');
      await A.page.click('#wiz-body .game-level');
      await A.page.locator('#wiz-body .game[data-level="easy"]').waitFor();
      assert.equal(await A.page.locator('#wiz-body .game').getAttribute('data-game'), before);
      assert.match(await A.page.textContent('#wiz-body .eyebrow'), /Easy|Word scramble|Small crossword/);
      assert.equal(await A.page.locator('#wiz-body .game-skip').count(), 0);
      assert.match(await A.page.textContent('#wiz-body .game-must'), /Solve this one to move on/);
      assert.match(await A.page.textContent('#wiz-body .game-level'), /Back to hard mode/);
      await noOverflow(A, 'easy game');
      await shot(A, '03-game-4-easy');
      await solveGame(A);
      kinds.push('easy');
    } else {
      assert.equal(await A.page.locator('#wiz-body .game').getAttribute('data-level'), 'easy'); // the choice is remembered
      await hintThrough(A); // hints alone can finish any puzzle, so nobody is locked out
      kinds.push('hints');
    }
    assert.match(await A.page.textContent('.game-win'), new RegExp(`Puzzles solved: ${kinds.length}`));
    await noOverflow(A, `game ${kinds.length} solved`);
    await A.page.click('.game-next');
    await A.page.locator('#wiz-body .game').waitFor({ state: 'detached' });
  }
  assert.deepEqual(kinds, ['sudoku', 'scramble', 'crossword', 'swapped', 'easy']);
  assert.deepEqual(asked.slice(0, 5), ['Paycheck 1', 'Paycheck 2', 'Other income', 'Rent or mortgage', 'Electricity']);
  assert.equal(asked.length, 15);
  ok('first-time setup: one small question at a time, the explanation always showing, and a puzzle that must be solved after every answer');
  ok('a question left blank has no puzzle; hints, "a different puzzle" and "Easy mode" get anyone unstuck without a skip');

  await A.page.click("text=No, that's everything");
  await A.page.click('text=Not now');
  assert.match(await A.page.textContent('#wiz-body'), /Puzzles solved so far: 5/);
  await noOverflow(A, 'setup done');
  await shot(A, '04-setup-done');
  await A.page.click('text=Open my budget');
  await A.page.locator('#budget:not([hidden])').waitFor();
  assert.match(await A.page.textContent('#status-text'), /only on this phone/);
  await noOverflow(A, 'budget');
  assert.equal(await A.page.locator('.name-text', { hasText: /^Paycheck 2$/ }).count(), 0); // "We don't have this one" removed it
  const card = A.page.locator('.item', { has: A.page.locator('.name-text', { hasText: /^Paycheck 1$/ }) });
  assert.equal(await card.locator('.help').isVisible(), false);
  await card.locator('.info-btn').click();
  assert.match(await card.locator('.help').textContent(), /Net income: the first paycheck, after taxes.*not the bigger "gross" amount.*"Expected" is your estimate/s);
  await noOverflow(A, 'item help');
  await shot(A, '05-item-help');
  await card.locator('.info-btn').click();
  ok('every item on the main screen has an (i) that explains what goes in it');

  // Setup run again later: puzzles are offered but never required.
  await A.page.click('#btn-menu');
  await A.page.click('#m-setup');
  assert.ok(await A.page.locator('#wiz-body .help').isVisible());
  await answer(A, 4100);
  await A.page.locator('#wiz-body .game').waitFor();
  assert.equal(await A.page.locator('#wiz-body .game-must').count(), 0);
  await A.page.click('.game-skip');
  await A.page.locator('#wiz-body .wiz-input').waitFor();
  await A.page.evaluate(() => localStorage.setItem('fb.games', 'off'));
  await answer(A, 260);
  await A.page.waitForTimeout(100);
  assert.equal(await A.page.locator('#wiz-body .game').count(), 0);
  await A.page.evaluate(() => localStorage.setItem('fb.games', 'on'));
  await A.page.click('#wiz-exit');
  ok('after first-time setup, puzzles can be skipped or turned off');

  await addSpending(A, 'Groceries', '82.50');
  assert.equal(await spent(A, 'Groceries'), '82.50');
  await shot(A, '05-budget');
  await A.page.reload();
  await A.page.locator('#budget:not([hidden])').waitFor();
  assert.equal(await spent(A, 'Groceries'), '82.50');
  // web version: no backup file yet, so the main screen says so; "Later" puts it off, even after a restart
  await A.page.locator('#backup-note:not([hidden])').waitFor();
  assert.match(await A.page.textContent('#backup-text'), /No backup yet/);
  await shot(A, '05-web-no-backup');
  await A.page.click('#backup-later');
  assert.equal(await A.page.isVisible('#backup-note'), false);
  await A.page.reload();
  await A.page.locator('#budget:not([hidden])').waitFor();
  assert.equal(await A.page.isVisible('#backup-note'), false);
  ok('budget screen works and survives a reload');

  /* ---------------- A sends, B opens ---------------- */
  const PW = 'purple river toast';
  const first = await saveExport(A, PW);
  assert.match(first.name, /^ammon-budget-\d{4}-\d\d-\d\d\.txt$/);
  const text1 = fs.readFileSync(first.file, 'utf8');
  for (const leak of ['Groceries', 'Paycheck', '8250', '400000']) assert.ok(!text1.includes(leak), `file shows ${leak}`);
  await noOverflow(A, 'export dialog');
  await shot(A, '06-send');
  await A.page.click('#ex-close');
  ok('"Send my budget" asks for a sharing password once and makes a locked file');

  const B = await newPhone('B');
  await B.page.goto(URL0);
  await B.page.click('#btn-open');
  await B.page.locator('#dlg-import[open]').waitFor();
  await noOverflow(B, 'import dialog');
  await shot(B, '07-open-file');
  // a file that is not a budget
  const notes = path.join(TMP, 'notes.txt');
  fs.writeFileSync(notes, 'grocery list: eggs');
  await B.page.setInputFiles('#im-file', notes);
  await B.page.locator('#im-error:not([hidden])').waitFor();
  await B.page.setInputFiles('#im-file', first.file);
  await B.page.locator('#dlg-pw[open]').waitFor();
  await B.page.fill('#pw-input', 'wrong password here');
  await B.page.click('#pw-go');
  await B.page.locator('#pw-error:not([hidden])').waitFor({ timeout: 20000 });
  assert.match(await B.page.textContent('#pw-error'), /did not open/);
  await B.page.fill('#pw-input', 'Purple River Toast');
  await B.page.click('#pw-go');
  await B.page.locator('#budget:not([hidden])').waitFor({ timeout: 20000 });
  await B.page.waitForTimeout(300);
  assert.equal(await heroLeft(B), await heroLeft(A));
  assert.equal(await spent(B, 'Groceries'), '82.50');
  assert.equal(await B.page.locator('#wizard:not([hidden])').count(), 0);
  ok('a second phone opens the file (wrong password and wrong file are refused) and shows the same budget');

  /* ---------------- B updates and sends back; A also changed something ---------------- */
  await addSpending(B, 'Groceries', '30');
  await B.page.locator('.item', { has: B.page.locator('.name-text', { hasText: /^Electricity$/ }) }).locator('input.amt').nth(1).fill('140');
  await B.page.locator('.item', { has: B.page.locator('.name-text', { hasText: /^Electricity$/ }) }).locator('input.amt').nth(1).blur();
  await B.page.locator('.add-btn[data-kind="e"]').click();
  await B.page.fill('#cat-name', 'Pet care');
  await B.page.click('#cat-form button[type=submit]');
  await B.page.waitForTimeout(200);
  await addSpending(A, 'Dining out', '25'); // A changes something B did not touch
  await addSpending(A, 'Groceries', '20'); // ...and something B also changed
  await B.page.waitForTimeout(50);
  await addSpending(B, 'Groceries', '5'); // B's Groceries is now the newest: 82.50+30+5 = 117.50
  const second = await saveExport(B, null); // no password question: B remembers it from opening the file
  await B.page.click('#ex-close');
  ok('the second phone sends an update without being asked for the password again');

  await A.page.click('#btn-menu');
  await noOverflow(A, 'menu');
  await shot(A, '08-menu');
  await A.page.click('#m-import');
  await A.page.setInputFiles('#im-file', second.file);
  await A.page.locator('#dlg-preview[open]').waitFor({ timeout: 20000 });
  const preview = await A.page.textContent('#dlg-preview');
  assert.match(preview, /3 changes/);
  assert.match(preview, /New item\s*Pet care/);
  assert.match(preview, /Groceries · Spent/);
  assert.match(preview, /\$102\.50 → \$117\.50/);
  assert.match(preview, /You changed this too/);
  assert.match(preview, /Electricity · Spent/);
  assert.ok(!/Dining out/.test(preview));
  assert.equal(await spent(A, 'Groceries'), '102.50'); // nothing applied yet
  await noOverflow(A, 'preview');
  await shot(A, '09-preview');
  await A.page.click('#pv-cancel');
  assert.equal(await spent(A, 'Groceries'), '102.50');
  // again, and accept this time (pasted as text, wrapped the way email does)
  await A.page.click('#btn-menu');
  await A.page.click('#m-import');
  await A.page.fill('#im-paste', `Here you go:\n${fs.readFileSync(second.file, 'utf8').replace(/(.{70})/g, '$1\n')}\nxo`);
  await A.page.click('#im-read');
  await A.page.locator('#dlg-preview[open]').waitFor({ timeout: 20000 });
  await A.page.click('#pv-go');
  await A.page.waitForTimeout(400);
  assert.equal(await spent(A, 'Groceries'), '117.50');
  assert.equal(await spent(A, 'Electricity'), '140');
  assert.equal(await spent(A, 'Dining out'), '25');
  assert.equal(await A.page.locator('.name-text', { hasText: /^Pet care$/ }).count(), 1);
  await A.page.reload();
  await A.page.locator('#budget:not([hidden])').waitFor();
  assert.equal(await spent(A, 'Groceries'), '117.50');
  // same file again: nothing to do
  await A.page.click('#btn-menu');
  await A.page.click('#m-import');
  await A.page.setInputFiles('#im-file', second.file);
  await A.page.locator('#toast.show').waitFor({ timeout: 20000 });
  assert.match(await A.page.textContent('#toast'), /already/i);
  assert.equal(await A.page.locator('#dlg-preview[open]').count(), 0);
  ok('bringing in an update shows a preview first (with the both-changed warning), Cancel changes nothing, Update applies it, and it sticks');

  /* ---------------- "Repeat monthly" and "Use last month's" (phone B) ---------------- */
  {
    const item = (name) => B.page.locator('.item', { has: B.page.locator('.name-text', { hasText: new RegExp(`^${name}$`) }) });
    const rent = item('Rent or mortgage');
    const box = (it, n) => it.locator('input.amt').nth(n);
    const settle = () => B.page.waitForTimeout(400);
    await box(rent, 0).fill('1200');
    await box(rent, 0).blur();
    await rent.locator('.keep input').nth(0).check();
    await settle();
    assert.equal(await rent.locator('.use-last').nth(0).isVisible(), false); // only shown while Repeat is off
    assert.equal(await rent.locator('.keep input').nth(1).isChecked(), false); // Spent has its own switch, still off
    assert.equal(await rent.locator('.use-last').nth(1).isVisible(), false); // and last month had nothing to use
    await noOverflow(B, 'keep controls');
    await shot(B, '06-keep-on');
    await B.page.click('#next-month');
    assert.equal(await box(rent, 0).inputValue(), '1200');
    assert.equal(await rent.locator('.keep input').nth(0).isChecked(), true);
    assert.match(await rent.locator('.carried').nth(0).textContent(), /^From [A-Z][a-z]+\.? 20\d\d$/);
    assert.equal(await box(rent, 1).inputValue(), ''); // Spent was not kept
    await shot(B, '07-keep-next-month');
    // a new number two months on carries from there
    await B.page.click('#next-month');
    assert.equal(await box(rent, 0).inputValue(), '1200');
    await box(rent, 0).fill('1250');
    await box(rent, 0).blur();
    await settle();
    // switched off the month after: that month keeps 1250, the months after it are empty
    await B.page.click('#next-month');
    assert.equal(await box(rent, 0).inputValue(), '1250');
    await rent.locator('.keep input').nth(0).uncheck();
    await settle();
    assert.equal(await box(rent, 0).inputValue(), '1250');
    assert.equal(await rent.locator('.carried').nth(0).isVisible(), false);
    await B.page.click('#next-month');
    assert.equal(await box(rent, 0).inputValue(), '');
    // "Use last month's" copies it in once
    const use = rent.locator('.use-last').nth(0);
    assert.equal(await use.isVisible(), true);
    assert.match(await use.textContent(), /Use last month's.*1,250\.00/);
    await use.click();
    await settle();
    assert.equal(await box(rent, 0).inputValue(), '1250');
    assert.equal(await use.isDisabled(), true); // the same number now: nothing more to copy
    assert.match(await use.textContent(), /Same/);
    await B.page.click('#next-month');
    assert.equal(await box(rent, 0).inputValue(), ''); // copied once, not kept
    // after a restart the same numbers show
    await B.page.reload();
    await B.page.locator('#budget:not([hidden])').waitFor();
    await B.page.click('#next-month');
    assert.equal(await box(rent, 0).inputValue(), '1200');
    assert.equal(await rent.locator('.keep input').nth(0).isChecked(), true);
    for (let i = 0; i < 3; i++) await B.page.click('#next-month');
    assert.equal(await box(rent, 0).inputValue(), '1250');
    assert.equal(await rent.locator('.keep input').nth(0).isChecked(), false);
  }
  ok('"Repeat monthly" carries a box into the following months until switched off, and "Use last month\'s" copies last month\'s number once');

  /* ---------------- Entertainment: services, Other, and the breakdown (phone B) ---------------- */
  {
    const settle = () => B.page.waitForTimeout(400);
    const item = (name) => B.page.locator('.item', { has: B.page.locator('.name-text', { hasText: new RegExp(`^${name}$`) }) });
    const ent = item('Entertainment');
    const total = (n) => ent.locator('.field-total .total-amt').nth(n).textContent();
    const svc = (name) => B.page.locator('#enta-list .svc', { has: B.page.locator('.svc-label', { hasText: new RegExp(`^${name.replace(/[+()]/g, '\\$&')}$`) }) });
    assert.equal(await ent.locator('.ent-add').isVisible(), true);
    assert.equal(await item('Groceries').locator('.ent-add').isVisible(), false); // only on Entertainment
    await ent.locator('.ent-add').click();
    await B.page.locator('#dlg-ent-add[open]').waitFor();
    for (const name of ['Netflix', 'Hulu', 'Disney+', 'HBO Max', 'Spotify', 'Other']) assert.equal(await svc(name).count(), 1, name);
    await B.page.click('#enta-go');
    assert.match(await B.page.textContent('#enta-error'), /Check one/);
    await svc('Netflix').locator('input[type=checkbox]').check();
    await svc('Netflix').locator('input.amt').fill('15.49');
    await svc('Spotify').locator('input[type=checkbox]').check();
    await svc('Spotify').locator('input.amt').fill('11.99');
    await svc('Other').locator('input[type=checkbox]').check();
    await B.page.click('#enta-go');
    assert.match(await B.page.textContent('#enta-error'), /what the other one is called/);
    await svc('Other').locator('.svc-name').fill('Choir tickets');
    await svc('Other').locator('input.amt').fill('5');
    await noOverflow(B, 'add entertainment');
    await shot(B, '08-add-entertainment');
    await B.page.click('#enta-go');
    await B.page.waitForFunction(() => !document.querySelector('#dlg-ent-add').open);
    await settle();
    // the amounts show services (+ Other) in Planned and in Spent
    assert.equal(await total(0), '32.48');
    assert.equal(await total(1), '32.48');
    // "See breakdown" shows what makes it up, and so does tapping an amount
    assert.equal(await ent.locator('.ent-show').textContent(), 'See breakdown · 3 services');
    assert.equal(await item('Groceries').locator('.ent-show').isVisible(), false);
    await ent.locator('.ent-show').click();
    await B.page.locator('#dlg-ent[open]').waitFor();
    assert.equal(await B.page.locator('#ent-list .ent-svc').count(), 3);
    await B.page.click('#ent-close');
    await ent.locator('.field-total').nth(1).click();
    await B.page.locator('#dlg-ent[open]').waitFor();
    assert.deepEqual(await B.page.locator('#ent-list .ent-name').allTextContents(), ['Choir tickets', 'Netflix', 'Spotify']);
    assert.match(await B.page.textContent('#ent-svc-p'), /32\.48/);
    const other = (n) => B.page.locator('#ent-other input.amt').nth(n);
    await other(0).fill('20');
    await other(0).blur();
    await other(1).fill('12.50');
    await other(1).blur();
    await settle();
    assert.match(await B.page.textContent('#ent-oth-a'), /12\.50/);
    assert.match(await B.page.textContent('#ent-tot-p'), /52\.48/);
    assert.match(await B.page.textContent('#ent-tot-a'), /44\.98/);
    await noOverflow(B, 'entertainment breakdown');
    await shot(B, '09-entertainment-breakdown');
    // a new price counts from this month on; Remove takes one out from this month on
    const nf = B.page.locator('#ent-list .ent-svc', { hasText: 'Netflix' }).locator('input.amt');
    await nf.fill('17.99');
    await nf.blur();
    await B.page.locator('#ent-list .ent-svc', { hasText: 'Spotify' }).locator('.ent-remove').click();
    await settle();
    assert.deepEqual(await B.page.locator('#ent-list .ent-name').allTextContents(), ['Choir tickets', 'Netflix']);
    assert.match(await B.page.textContent('#ent-svc-p'), /22\.99/);
    // "+ Add entertainment" from inside the breakdown shows what is already added
    await B.page.click('#ent-add');
    await B.page.locator('#dlg-ent-add[open]').waitFor();
    assert.equal(await svc('Netflix').locator('input[type=checkbox]').isDisabled(), true);
    assert.match(await svc('Netflix').textContent(), /Added · \$17\.99/);
    await B.page.click('#enta-cancel');
    await B.page.click('#ent-close');
    assert.equal(await total(0), '42.99');
    assert.equal(await total(1), '35.49');
    // "+ Add spending" goes into Other, and the amount shows the whole
    await addSpending(B, 'Entertainment', '8');
    assert.equal(await total(1), '43.49');
    // next month: the services carry, Other does not (its Repeat monthly is off)
    await B.page.click('#next-month');
    assert.equal(await total(0), '22.99');
    assert.equal(await total(1), '22.99');
    await B.page.click('#prev-month');
    // after a restart (the app opens on this month: step forward to the month the services were added in)
    const shown = await B.page.textContent('#month-label');
    await B.page.reload();
    await B.page.locator('#budget:not([hidden])').waitFor();
    for (let i = 0; i < 24 && (await B.page.textContent('#month-label')) !== shown; i++) await B.page.click('#next-month');
    assert.equal(await B.page.textContent('#month-label'), shown);
    assert.equal(await total(0), '42.99');
    await B.page.click('#next-month');
    assert.equal(await total(0), '22.99');
    // a budget from before this has "Fun": opening the new version renames it Entertainment, once
    await ent.locator('.item-name').click();
    await B.page.fill('#cat-name', 'Fun');
    await B.page.click('#cat-form button[type=submit]');
    await settle();
    assert.equal(await item('Fun').count(), 1);
    await B.page.evaluate(() => localStorage.removeItem('fb.ent'));
    await B.page.reload();
    await B.page.locator('#budget:not([hidden])').waitFor();
    await settle();
    assert.equal(await item('Fun').count(), 0);
    assert.equal(await item('Entertainment').count(), 1);
  }
  ok('"+ Add entertainment" lists common services and Other; the amounts add up in Planned and Spent, every month until removed; "See breakdown" or tapping an amount shows the breakdown; Fun becomes Entertainment');

  /* ---------------- web version: an old backup file with changes since (phone B) ---------------- */
  {
    await B.page.evaluate(() => {
      localStorage.setItem('fb.saved', String(Date.now() - 10 * 24 * 3600e3));
      localStorage.removeItem('fb.backupLater');
    });
    await B.page.reload();
    await B.page.locator('#budget:not([hidden])').waitFor();
    await B.page.locator('#backup-note:not([hidden])').waitFor();
    assert.match(await B.page.textContent('#backup-text'), /Last backup file: 10 days ago/);
    await noOverflow(B, 'backup reminder');
    await shot(B, '12-web-backup-reminder');
    const [dl] = await Promise.all([B.page.waitForEvent('download'), B.page.click('#backup-go')]); // B remembers the password
    assert.match(dl.suggestedFilename(), /^ammon-budget-\d{4}-\d\d-\d\d\.txt$/);
    const saved = path.join(TMP, `B-backup-${Date.now()}.txt`);
    await dl.saveAs(saved);
    const text = fs.readFileSync(saved, 'utf8');
    assert.ok(await B.page.evaluate(async ([t]) => { const m = await import('./share.js'); return !!(await m.openFile('purple river toast', m.parseFile(t))); }, [text]));
    await B.page.locator('#backup-note').waitFor({ state: 'hidden' });
    await B.page.click('#btn-menu');
    assert.equal(await B.page.textContent('#m-backup'), 'Save a backup file now');
    const [dl2] = await Promise.all([B.page.waitForEvent('download'), B.page.click('#m-backup')]);
    assert.match(dl2.suggestedFilename(), /^ammon-budget-/);
  }
  ok('web version: the main screen asks for a backup file (none yet, or an old one with changes since), "Later" puts it off, and one tap saves a locked file that opens again');

  /* ---------------- puzzles from the menu ---------------- */
  // Easy mode chosen during setup shows in the menu; switching it off there brings hard puzzles back.
  await A.page.click('#btn-menu');
  assert.equal(await A.page.isChecked('#m-easy'), true);
  await A.page.click('label[for="m-easy"]');
  assert.equal(await A.page.evaluate(() => localStorage.getItem('fb.level')), 'hard');
  await A.page.click('#m-close');
  await A.page.click('#btn-play');
  await A.page.locator('#dlg-game[open] .game[data-level="hard"]').waitFor();
  const kindBefore = await A.page.locator('#dlg-game .game').getAttribute('data-game');
  await A.page.click('#dlg-game .game-level'); // "Too hard? Easy mode"
  await A.page.locator('#dlg-game[open] .game[data-level="easy"]').waitFor();
  assert.equal(await A.page.locator('#dlg-game .game').getAttribute('data-game'), kindBefore);
  await solveGame(A);
  await A.page.click('.game-next');
  await A.page.locator('#dlg-game[open] .game[data-level="easy"]:not(.won)').waitFor(); // still easy
  await A.page.click('#dlg-game .game-level'); // "Back to hard mode"
  await A.page.locator('#dlg-game[open] .game[data-level="hard"]').waitFor();
  await A.page.click('#game-close');
  await A.page.click('#btn-menu');
  assert.equal(await A.page.isChecked('#m-easy'), false);
  await A.page.click('#m-close');
  ok('"Easy mode" swaps a puzzle for an easier one right away, is remembered, and the menu switch matches');
  await A.page.click('#btn-play');
  await A.page.locator('#dlg-game[open] .game').waitFor();
  assert.equal(await A.page.locator('#dlg-game .game-must').count(), 0);
  const k1 = await solveGame(A);
  await shot(A, '10-menu-puzzle');
  await A.page.click('.game-next');
  await A.page.locator('#dlg-game[open] .game:not(.won)').waitFor();
  await solveGame(A);
  await A.page.click('#game-close');
  await A.page.click('#btn-menu');
  await A.page.click('#m-game');
  await A.page.locator('#dlg-game[open] .game').waitFor();
  await A.page.click('.game-skip'); // "Try a different puzzle"
  await hintThrough(A);
  await A.page.click('#game-close');
  assert.ok(k1);
  ok('"Play a puzzle" works from the main screen and the menu, with nothing required');

  /* ---------------- PIN lock, then offline ---------------- */
  await A.page.click('#btn-menu');
  await A.page.click('#m-lock');
  await A.page.fill('#pin-input', '4821');
  await A.page.fill('#pin-confirm', '4821');
  await A.page.click('#pin-go');
  await A.page.waitForTimeout(1500);
  assert.equal(await A.page.evaluate(() => localStorage.getItem('fb.key')), null);
  await A.page.evaluate(() => navigator.serviceWorker.ready);
  await A.page.waitForTimeout(800);
  await A.ctx.setOffline(true);
  await A.page.reload();
  await A.page.locator('#lock:not([hidden])').waitFor();
  await A.page.fill('#lock-pin', '1111');
  await A.page.click('#lock-go');
  await A.page.locator('#lock-error:not([hidden])').waitFor({ timeout: 15000 });
  await A.page.fill('#lock-pin', '4821');
  await A.page.click('#lock-go');
  await A.page.locator('#budget:not([hidden])').waitFor({ timeout: 15000 });
  assert.equal(await spent(A, 'Groceries'), '117.50');
  await addSpending(A, 'Entertainment', '12');
  const third = await saveExport(A, null); // sending still works with no internet and the lock on
  assert.ok(fs.readFileSync(third.file, 'utf8').includes('ammon-family-values'));
  await A.page.click('#ex-close');
  await A.ctx.setOffline(false);
  ok('PIN lock (wrong PIN refused), and everything including making a file works with the network off');

  /* ---------------- dark mode + extra large text layout ---------------- */
  const D = await newPhone('D', { colorScheme: 'dark', viewport: { width: 360, height: 740 } });
  await D.page.goto(URL0);
  await D.page.evaluate(() => { localStorage.setItem('fb.gameN', '0'); localStorage.setItem('fb.size', 'xl'); });
  await D.page.reload();
  await D.page.click('#btn-new');
  await D.page.click('text=Let\'s go');
  for (let i = 0; i < 3; i++) {
    await answer(D, 100 + i);
    await D.page.locator('#wiz-body .game').waitFor();
    await noOverflow(D, `dark xl game ${i}`);
    await shot(D, `11-dark-xl-game-${i}`);
    await solveGame(D);
    await D.page.click('.game-next');
  }
  ok('puzzles fit a small phone with extra-large text, in dark mode');
  await noOverflow(D, 'dark xl question');
  await shot(D, '12-dark-xl-question');
  await D.page.reload();
  await D.page.locator('#wizard:not([hidden])').waitFor();
  assert.match(await D.page.textContent('#wiz-body .wiz-title'), /Rent or mortgage/);
  await answer(D, 900);
  await D.page.locator('#wiz-body .game').waitFor();
  assert.equal(await D.page.locator('#wiz-body .game-skip').count(), 0);
  ok('closing the app part-way through first-time setup picks up at the next unanswered question, puzzles still required');

  /* ---------------- the same phone, opened in the browser instead of the app ---------------- */
  const tab = await A.ctx.newPage(); // same storage as phone A, but a plain tab
  tab.on('pageerror', (e) => errors.push(`A-tab: ${e.message}`));
  await tab.goto(URL0);
  await tab.locator('#install:not([hidden])').waitFor();
  assert.equal(await tab.locator('#budget').isVisible(), false);
  assert.equal(await tab.locator('#lock').isVisible(), false);
  assert.equal(await tab.locator('.name-text').count(), 0); // none of the budget is put on the page
  await tab.close();
  ok('a phone that already has a budget still gets only the install page in a browser tab');

  /* ---------------- demo mode for reviewers: made-up numbers in a browser tab, nothing saved ---------------- */
  {
    const tab = await A.ctx.newPage(); // a plain tab, on a phone that has a real budget (and the PIN lock on)
    tab.on('pageerror', (e) => errors.push(`demo: ${e.message}`));
    tab.on('console', (m) => { if (m.type() === 'error') errors.push(`demo: ${m.text()}`); });
    tab.on('request', (r) => requests.push({ url: r.url(), method: r.method() }));
    tab.on('dialog', (d) => d.accept());
    await tab.goto(URL0);
    await tab.locator('#install:not([hidden])').waitFor();
    const real = () => tab.evaluate(() => JSON.stringify(Object.keys(localStorage).sort().map((k) => [k, localStorage.getItem(k)])));
    const before = await real();
    assert.ok(before.includes('fb.cache'));
    await shot({ page: tab }, '10-install-page-demo');
    await tab.click('#btn-demo');
    await tab.locator('#budget:not([hidden])').waitFor();
    assert.ok(new URL(tab.url()).searchParams.has('demo'));
    assert.equal(await tab.isVisible('#demo-bar'), true);
    assert.equal(await tab.isVisible('#lock'), false); // the real budget's PIN lock is not involved
    assert.equal(await tab.isVisible('#backup-note'), false); // no backup reminder for made-up numbers
    const D = { page: tab, name: 'demo' };
    const item = (name) => tab.locator('.item', { has: tab.locator('.name-text', { hasText: new RegExp(`^${name}$`) }) });
    assert.equal(await item('Rent or mortgage').locator('input.amt').nth(0).inputValue(), '1450');
    assert.match(await item('Rent or mortgage').locator('.carried').nth(0).textContent(), /^From /);
    assert.equal(await item('Entertainment').locator('.ent-show').textContent(), 'See breakdown · 3 services');
    assert.match(await item('Water and gas').locator('.use-last').nth(1).textContent(), /79\.80/);
    assert.equal(await spent(D, 'Groceries'), '412.38');
    await noOverflow(D, 'demo');
    await shot(D, '11-demo');
    // everything works in the demo, and nothing reaches this phone's real storage
    await addSpending(D, 'Groceries', '10');
    assert.equal(await spent(D, 'Groceries'), '422.38');
    await item('Entertainment').locator('.ent-show').click();
    await tab.locator('#dlg-ent[open]').waitFor();
    await tab.click('#ent-close');
    await tab.click('#prev-month');
    assert.equal(await spent(D, 'Groceries'), '712.10');
    assert.equal(await real(), before);
    // a reload starts the demo fresh
    await tab.reload();
    await tab.locator('#budget:not([hidden])').waitFor();
    assert.equal(await spent(D, 'Groceries'), '412.38');
    assert.equal(await real(), before);
    await tab.click('#demo-exit');
    await tab.locator('#install:not([hidden])').waitFor();
    assert.equal(await real(), before);
    await tab.close();
  }
  ok('demo mode: "Try the demo" in a browser tab opens a made-up budget that works but never touches the phone\'s real budget, and starts fresh each time');

  /* ---------------- the installed Android app (APK): a pretend Android shell with a pretend disk ---------------- */
  // The real shell cannot run here, so the page is given the same calls it offers (Capacitor's Filesystem and Share),
  // backed by a "disk" that outlives reloads. What is checked is everything the app does with them.
  const N = await newPhone('N', { installed: false });
  await N.page.addInitScript(() => {
    const load = () => JSON.parse(sessionStorage.getItem('__disk') || '{}');
    const save = (d) => sessionStorage.setItem('__disk', JSON.stringify(d));
    window.__shared = [];
    window.Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        Filesystem: {
          async readFile({ path, directory }) { const d = load(); const k = `${directory}/${path}`; if (!(k in d)) throw new Error('File does not exist'); return { data: d[k] }; },
          async writeFile({ path, data, directory }) { const d = load(); d[`${directory}/${path}`] = data; save(d); return { uri: `file:///${directory}/${path}` }; },
        },
        Share: { async share(o) { window.__shared.push(o); return {}; } },
      },
    };
  });
  const disk = () => N.page.evaluate(() => JSON.parse(sessionStorage.getItem('__disk') || '{}'));
  await N.page.goto(URL0);
  await N.page.locator('#welcome:not([hidden])').waitFor(); // not the install page: the APK is the app
  assert.equal(await N.page.isVisible('#welcome-backup'), true);
  await N.page.click('#btn-new');
  await N.page.click('text=Close setup');
  await N.page.locator('#backup-note:not([hidden])').waitFor();
  assert.match(await N.page.textContent('#backup-text'), /Backup copy is off/);
  await noOverflow(N, 'apk backup off');
  await shot(N, '13-apk-backup-off');
  await N.page.click('#backup-go');
  await N.page.fill('#pw-input', 'purple river toast');
  await N.page.click('#pw-go');
  await N.page.waitForFunction(() => /Backup copy saved/.test(document.querySelector('#backup-text').textContent), null, { timeout: 30000 });
  await shot(N, '13-apk-backup-on');
  let d = await disk();
  const names = Object.keys(d).sort();
  assert.ok(names.includes('DATA/budget-a.json') && names.includes('DATA/budget-b.json'), names.join());
  const backupFile = names.find((k) => /^DOCUMENTS\/AmmonFamilyValues\/ammon-budget-backup-[0-9a-f]{6}\.txt$/.test(k));
  assert.ok(backupFile, names.join());
  assert.ok(!/Rent|Groceries|Paycheck/.test(JSON.stringify(d)), 'the files on the phone hold readable labels');
  assert.equal(await N.page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('fb.')).length), 0); // nothing is in web storage
  // a change is followed by a fresh backup copy
  const before = d[backupFile];
  await N.page.click('#btn-menu');
  await N.page.click('#m-backup');
  await N.page.waitForFunction(([k, old]) => JSON.parse(sessionStorage.getItem('__disk'))[k] !== old, [backupFile, before], { timeout: 30000 });
  // send: the share sheet gets the file
  await N.page.click('#btn-menu').catch(() => {});
  if (!(await N.page.isVisible('#m-export'))) await N.page.click('#btn-menu');
  await N.page.click('#m-export');
  await N.page.locator('#dlg-export[open]').waitFor({ timeout: 30000 });
  await N.page.click('#ex-share');
  await N.page.waitForFunction(() => window.__shared.length === 1);
  assert.match((await N.page.evaluate(() => window.__shared[0].files[0])), /^file:\/\/\/CACHE\/share\/ammon-budget-.*\.txt$/);
  await N.page.click('#ex-save');
  await N.page.waitForFunction(() => /Saved in Documents/.test(document.querySelector('#toast').textContent));
  await N.page.click('#ex-close');
  // "cache clear and restart": wipe all web storage except the pretend disk, then reopen
  await N.page.evaluate(() => { localStorage.clear(); return caches.keys().then((ks) => Promise.all(ks.map((k) => caches.delete(k)))); });
  await N.page.reload();
  await N.page.locator('#budget:not([hidden])').waitFor();
  assert.equal(await N.page.isVisible('#welcome'), false);
  assert.match(await N.page.textContent('#backup-text'), /Backup copy saved/);
  assert.equal(await N.page.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length)), 0);
  // the backup copy opens as an ordinary budget file with the password
  d = await disk();
  assert.ok(await N.page.evaluate(async ([text]) => { const m = await import('./share.js'); return !!(await m.openFile('purple river toast', m.parseFile(text))); }, [d[backupFile]]));
  ok('as an Android app: the budget is kept in files on the phone, survives a full web-storage wipe and restart, and a locked backup copy lands in Documents');

  /* ---------------- nothing left the phone ---------------- */
  const bad = requests.filter((r) => !r.url.startsWith(URL0) && !r.url.startsWith('blob:') || r.method !== 'GET');
  assert.deepEqual(bad, []);
  const files = new Set(requests.filter((r) => r.url.startsWith(URL0)).map((r) => r.url.slice(URL0.length).split('?')[0]));
  for (const f of files) assert.ok(/^(|index\.html|[a-z]+\.(js|css|webmanifest)|icons\/[a-z0-9-]+\.png)$/.test(f), `unexpected request: ${f}`);
  ok(`the only requests were for the app's own ${files.size} files (no data sent anywhere)`);
  assert.deepEqual(errors, []);
  ok('no errors in the browser console');
  console.log(`\n${passed} browser checks passed`);
} catch (e) {
  console.log('\nFAILED:', e.message);
  console.log(e.stack.split('\n').slice(1, 4).join('\n'));
  console.log('console errors:', errors);
  process.exitCode = 1;
} finally {
  await browser.close();
  srv.close();
}
