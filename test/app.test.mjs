// Automated checks for the stand-alone app. Uses the real app code (everything except the screens).
// Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { newFamilyKey, deriveVault, recordId, randomRecordId } from '../docs/vault.js';
import { Budget, valLabel, valPayload, catPayload, helpFor, HELP, DEFAULT_CATEGORIES, exportData, cleanImport, planMerge, planRecords, keepRecords, parseMoney, shiftMonth, subLabel, subPayload, SERVICES, SERVICE_KEY, isEntertainment, demoRecords, backupReminder } from '../docs/model.js';
import { LocalBook } from '../docs/local.js';
import { createMemoryStore, store as appStore, initStore, flushStore, onStoreProblem, resetStoreForTests, useMemoryOnly } from '../docs/store.js';
import { isNative, writeDocument, shareTextFile, versionLabel } from '../docs/native.js';
import { APP_VERSION } from '../docs/version.js';
import { wrapKey, unwrapKey, validPin } from '../docs/lock.js';
import { sealFile, parseFile, openFile, validPassword, fileName } from '../docs/share.js';
import { makeSudoku, sudokuSolved, sudokuClashes, gradeSudoku, SCRAMBLE_WORDS, SCRAMBLE_EASY, SCRAMBLE_ROUND, makeScramble, CROSSWORD_WORDS, CROSSWORD_EASY, CROSSWORD_SIZE, CROSSWORD_EASY_SIZE, makeCrossword, layCrossword, GAME_KINDS, LEVELS } from '../docs/puzzles.js';

const DOCS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../docs');
const MONTH = '2026-11';
const FAST = 2000; // PBKDF2 rounds for tests (the app uses far more)
let passed = 0;
const failures = [];
async function step(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (e) {
    failures.push(name);
    console.log(`  FAIL  ${name}\n        ${String(e.message).split('\n')[0]}`);
  }
}

/** A pretend phone: its own key, its own storage. */
async function phone(st = createMemoryStore(), key = newFamilyKey()) {
  const vault = await deriveVault(key);
  const budget = new Budget();
  const book = new LocalBook({ vault, store: st, onRecord: (rid, p) => budget.apply(rid, p) });
  await book.start();
  const p = { key, vault, budget, book, st };
  p.addCat = async (name, kind, u) => {
    const id = randomRecordId();
    const payload = catPayload(name, kind, budget.nextOrder(kind), false, u);
    budget.apply(id, payload);
    await book.put(id, payload);
    return id;
  };
  p.set = async (cat, field, cents, u, m = MONTH) => {
    const rid = await recordId(vault, valLabel(cat, m, field));
    const payload = valPayload(cat, m, field, cents, u);
    budget.apply(rid, payload);
    await book.put(rid, payload);
  };
  p.bringIn = async (data, lastShared = 0) => {
    const plan = planMerge(budget, cleanImport(data), lastShared);
    const entries = [];
    for (const r of planRecords(plan)) { const rid = r.id ?? (await recordId(vault, r.label)); budget.apply(rid, r.payload); entries.push([rid, r.payload]); }
    await book.putMany(entries);
    return plan;
  };
  p.service = async (cat, svc, name, m, cents, u) => {
    const rid = await recordId(vault, subLabel(cat, svc, m));
    const payload = subPayload(cat, svc, name, m, cents, u);
    budget.apply(rid, payload);
    await book.put(rid, payload);
  };
  p.keep = async (cat, field, on, m = MONTH, u) => {
    const entries = [];
    for (const r of keepRecords(budget, cat, m, field, on, u)) { const rid = await recordId(vault, r.label); budget.apply(rid, r.payload); entries.push([rid, r.payload]); }
    await book.putMany(entries);
  };
  return p;
}
const catByName = (b, name) => [...b.cats.values()].find((c) => c.name === name && !c.deleted);

console.log('Saving on the phone');
await step('a budget survives closing and reopening the app, and is sealed in storage', async () => {
  const a = await phone();
  const g = await a.addCat('Groceries', 'e');
  await a.set(g, 'p', 60000);
  await a.set(g, 'a', 12345);
  const raw = [...['fb.cache']].map((k) => a.st.get(k)).join('');
  assert.ok(raw.length > 50);
  for (const leak of ['Groceries', '60000', '12345', a.key]) assert.ok(!raw.includes(leak), `storage contains ${leak}`);
  const again = await phone(a.st, a.key);
  assert.equal(again.budget.get(g, MONTH, 'p'), 60000);
  assert.equal(again.budget.get(g, MONTH, 'a'), 12345);
  assert.equal(catByName(again.budget, 'Groceries').id, g);
});
await step('the wrong key opens nothing', async () => {
  const a = await phone();
  await a.addCat('Groceries', 'e');
  const other = await phone(a.st);
  assert.equal(other.budget.cats.size, 0);
});
await step('data saved by the older server-based version still opens (including edits it had not sent yet)', async () => {
  const a = await phone();
  const g = await a.addCat('Fun', 'e');
  await a.set(g, 'p', 5000);
  const cache = JSON.parse(a.st.get('fb.cache'));
  const rid = await recordId(a.vault, valLabel(g, MONTH, 'p'));
  const newer = (await phone(createMemoryStore(), a.key));
  await newer.book.put(rid, { t: 'val', c: g, m: MONTH, f: 'p', v: 7500 }); // old format: no change time
  const st = createMemoryStore();
  for (const r of Object.values(cache.records)) r.seq = 3;
  st.set('fb.cache', JSON.stringify({ room: a.vault.bookId, seq: 9, records: cache.records }));
  st.set('fb.outbox', JSON.stringify({ room: a.vault.bookId, items: { [rid]: newer.book.records[rid] } }));
  const b = await phone(st, a.key);
  assert.equal(b.budget.get(g, MONTH, 'p'), 7500);
  assert.equal(st.get('fb.outbox'), null);
  assert.equal((await phone(st, a.key)).budget.get(g, MONTH, 'p'), 7500);
});
await step('the app code has no network calls and no leftovers from the server version', () => {
  for (const f of fs.readdirSync(DOCS).filter((x) => x.endsWith('.js') && x !== 'sw.js')) {
    const src = fs.readFileSync(path.join(DOCS, f), 'utf8');
    for (const word of ['fetch(', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'sendBeacon', '/api/', 'onrender']) assert.ok(!src.includes(word), `${f} mentions ${word}`);
  }
  const html = fs.readFileSync(path.join(DOCS, 'index.html'), 'utf8');
  assert.ok(!/https?:\/\//.test(html), 'index.html links to another site');
});
await step('every file the app needs is in the offline list, and every listed file exists', () => {
  const sw = fs.readFileSync(path.join(DOCS, 'sw.js'), 'utf8');
  const shell = [...sw.slice(sw.indexOf('const SHELL'), sw.indexOf('];')).matchAll(/'\.\/([^']*)'/g)].map((m) => m[1]).filter(Boolean);
  for (const f of shell) assert.ok(fs.existsSync(path.join(DOCS, f)), `${f} is listed but missing`);
  for (const f of fs.readdirSync(DOCS).filter((x) => /\.(js|css|html|webmanifest)$/.test(x) && x !== 'sw.js')) assert.ok(shell.includes(f), `${f} is not in the offline list`);
  const html = fs.readFileSync(path.join(DOCS, 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(DOCS, 'app.js'), 'utf8');
  const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  for (const m of app.matchAll(/\$\('#([A-Za-z0-9_-]+)'\)/g)) assert.ok(ids.has(m[1]), `app.js uses #${m[1]} but index.html has no such element`);
});

console.log('\nBudget files (send and bring in)');
await step('a budget file is locked: unreadable without the password, opens with it', async () => {
  const a = await phone();
  const g = await a.addCat('Groceries', 'e');
  await a.set(g, 'a', 4321);
  const text = await sealFile('purple river toast', exportData(a.budget), FAST);
  for (const leak of ['Groceries', '4321', a.key]) assert.ok(!text.includes(leak));
  const file = parseFile(text);
  assert.ok(file);
  assert.equal(await openFile('purple river toasty', file), null);
  const data = await openFile('  Purple River  Toast ', file); // capitals and stray spaces are forgiven
  assert.equal(data.cats[0].n, 'Groceries');
  const names = Object.keys(data).sort().join();
  assert.equal(names, 'at,cats,keeps,subs,v,vals'); // labels, numbers, Repeat switches and services only: nothing about the person or the phone
});
await step('a file that was altered, cut short, or is something else is refused', async () => {
  const text = await sealFile('purple river toast', { v: 1, at: 1, cats: [], vals: [] }, FAST);
  const f = parseFile(text);
  const flip = (str) => str.slice(0, 5) + (str[5] === 'A' ? 'B' : 'A') + str.slice(6);
  assert.equal(await openFile('purple river toast', { ...f, ct: flip(f.ct) }), null);
  assert.equal(await openFile('purple river toast', { ...f, iv: flip(f.iv) }), null);
  assert.equal(parseFile(text.slice(0, 40)), null);
  assert.equal(parseFile('hello'), null);
  assert.equal(parseFile('{"app":"something-else"}'), null);
  assert.equal(parseFile(''), null);
  assert.throws(() => cleanImport({ v: 2, cats: [], vals: [] }));
  assert.throws(() => cleanImport(null));
  const cleaned = cleanImport({ v: 1, at: 1, cats: [{ id: 'nope', n: 'X', k: 'e', o: 0 }, { id: 'a'.repeat(32), n: 'Ok', k: 'e', o: 0, extra: 'ignored' }], vals: [{ c: 'a'.repeat(32), m: '2026-13', f: 'p', v: 1 }, { c: 'a'.repeat(32), m: MONTH, f: 'p', v: 1.5 }, { c: 'a'.repeat(32), m: MONTH, f: 'p', v: 100 }] });
  assert.equal(cleaned.cats.length, 1);
  assert.deepEqual(Object.keys(cleaned.cats[0]).sort(), ['id', 'k', 'n', 'o', 'u', 'x']);
  assert.equal(cleaned.vals.length, 1);
});
await step('text pasted from an email (wrapped lines, words around it) still opens', async () => {
  const text = await sealFile('purple river toast', { v: 1, at: 1, cats: [], vals: [] }, FAST);
  const wrapped = `Hi honey, here it is:\n\n${text.replace(/(.{60})/g, '$1\r\n')}\n\nLove you`;
  assert.ok(await openFile('purple river toast', parseFile(wrapped)));
});
await step('sharing passwords and file names', () => {
  assert.ok(validPassword('purple river toast'));
  assert.ok(!validPassword('short'));
  assert.ok(!validPassword('       a'));
  assert.equal(fileName(new Date(2026, 10, 6)), 'ammon-budget-2026-11-06.txt');
});
await step('a second phone that opens the file gets the whole budget', async () => {
  const a = await phone();
  const g = await a.addCat('Groceries', 'e');
  const pay = await a.addCat('Paycheck', 'i');
  await a.set(g, 'p', 60000);
  await a.set(pay, 'p', 400000);
  const b = await phone();
  const plan = await b.bringIn(exportData(a.budget));
  assert.equal(plan.total, 4);
  assert.deepEqual(b.budget.totals(MONTH), a.budget.totals(MONTH));
  assert.equal(catByName(b.budget, 'Groceries').id, g);
  const reopened = await phone(b.st, b.key);
  assert.deepEqual(reopened.budget.totals(MONTH), a.budget.totals(MONTH));
  assert.equal((await b.bringIn(exportData(a.budget))).total, 0); // bringing the same file in twice changes nothing
});
await step('an update emailed back changes only what is newer', async () => {
  const me = await phone();
  const g = await me.addCat('Groceries', 'e', 1000);
  const fun = await me.addCat('Fun', 'e', 1000);
  await me.set(g, 'p', 60000, 1000);
  await me.set(fun, 'p', 10000, 1000);
  const wife = await phone();
  await wife.bringIn(exportData(me.budget));
  // she updates spending and adds an item; meanwhile I change the Fun plan after she did
  await wife.set(g, 'a', 8250, 2000);
  await wife.set(fun, 'p', 12000, 2000);
  const pets = await wife.addCat('Pet care', 'e', 2000);
  await wife.set(pets, 'p', 4000, 2000);
  await me.set(fun, 'p', 15000, 3000);
  const plan = await me.bringIn(exportData(wife.budget), 1500);
  assert.equal(me.budget.get(g, MONTH, 'a'), 8250);
  assert.equal(me.budget.get(fun, MONTH, 'p'), 15000); // mine was newer: kept
  assert.equal(plan.kept, 1);
  assert.equal(me.budget.get(pets, MONTH, 'p'), 4000);
  assert.equal(catByName(me.budget, 'Pet care').id, pets);
  assert.equal(me.budget.get(g, MONTH, 'p'), 60000);
  // and when I send mine back, she ends up identical to me
  await wife.bringIn(exportData(me.budget));
  for (const k of ['p', 'a']) for (const c of [g, fun, pets]) assert.equal(wife.budget.get(c, MONTH, k), me.budget.get(c, MONTH, k));
});
await step('the preview flags an amount both phones changed, and nothing changes until it is applied', async () => {
  const me = await phone();
  const g = await me.addCat('Groceries', 'e', 1000);
  await me.set(g, 'a', 2000, 1000);
  const wife = await phone();
  await wife.bringIn(exportData(me.budget));
  await me.set(g, 'a', 4000, 5000); // I add $20
  await wife.set(g, 'a', 5000, 6000); // she adds $30 to the old total, a little later
  const plan = planMerge(me.budget, cleanImport(exportData(wife.budget)), 1500);
  assert.equal(me.budget.get(g, MONTH, 'a'), 4000);
  assert.equal(plan.vals.length, 1);
  assert.deepEqual([plan.vals[0].from, plan.vals[0].to, plan.vals[0].both, plan.vals[0].name], [4000, 5000, true, 'Groceries']);
  const calm = planMerge(me.budget, cleanImport(exportData(wife.budget)), 5500); // nothing of mine changed since we last swapped
  assert.equal(calm.vals[0].both, false);
});
await step('renames, removals and cleared amounts travel in the file', async () => {
  const me = await phone();
  const fun = await me.addCat('Fun', 'e', 1000);
  const other = await me.addCat('Other', 'e', 1000);
  await me.set(fun, 'p', 10000, 1000);
  const wife = await phone();
  await wife.bringIn(exportData(me.budget));
  wife.budget.apply(fun, catPayload('Entertainment', 'e', 0, false, 2000));
  wife.budget.apply(other, catPayload('Other', 'e', 1, true, 2000));
  await wife.set(fun, 'p', null, 2000);
  const plan = await me.bringIn(exportData(wife.budget));
  assert.deepEqual(plan.cats.map((c) => c.change).sort(), ['removed', 'renamed']);
  assert.equal(me.budget.cats.get(fun).name, 'Entertainment');
  assert.equal(me.budget.categories('e').length, 1);
  assert.equal(me.budget.get(fun, MONTH, 'p'), null);
});
await step('two phones that were set up separately still line up by item name', async () => {
  const me = await phone();
  const wife = await phone();
  const mine = await me.addCat('Groceries', 'e', 1000);
  const hers = await wife.addCat('groceries ', 'e', 1500);
  assert.notEqual(mine, hers);
  await me.set(mine, 'p', 60000, 1000);
  await wife.set(hers, 'a', 9900, 2000);
  const plan = await me.bringIn(exportData(wife.budget));
  assert.equal(plan.cats.length, 0); // no duplicate "Groceries"
  assert.equal(me.budget.categories('e').length, 1);
  assert.equal(me.budget.get(mine, MONTH, 'a'), 9900);
  assert.equal(me.budget.get(mine, MONTH, 'p'), 60000);
});

console.log('\nApp lock');
await step('PIN lock: right PIN opens, wrong PIN and tampering do not', async () => {
  const key = newFamilyKey();
  const w = await wrapKey('4821', key, FAST);
  assert.ok(!JSON.stringify(w).includes(key));
  assert.equal(await unwrapKey('4821', w), key);
  assert.equal(await unwrapKey('4822', w), null);
  assert.equal(await unwrapKey('4821', { ...w, ct: w.ct.slice(0, -2) + (w.ct.endsWith('AA') ? 'BB' : 'AA') }), null);
  assert.ok(validPin('1234') && validPin('12345678') && !validPin('123') && !validPin('12a4') && !validPin('123456789'));
});
await step('the remembered sharing password is sealed, and only the budget key reads it', async () => {
  const a = await phone();
  await a.book.setNote('sharepw', 'purple river toast');
  assert.ok(!a.st.get('fb.note.sharepw').includes('purple'));
  assert.equal(await a.book.getNote('sharepw'), 'purple river toast');
  assert.equal(await (await phone(a.st)).book.getNote('sharepw'), null);
  await a.book.setNote('sharepw', null);
  assert.equal(await a.book.getNote('sharepw'), null);
});

console.log('\nGuided setup and puzzles');
await step('every starting item has its own "I\'m asking for" help', () => {
  for (const kind of ['i', 'e']) {
    for (const name of DEFAULT_CATEGORIES[kind]) {
      assert.ok(HELP[name.toLowerCase()], `no help for ${name}`);
      const info = helpFor(name, kind, 'p');
      assert.ok(info.ask.length > 10 && info.what.length > 30);
    }
  }
  assert.match(helpFor('Paycheck', 'i', 'p').ask, /net income/i);
  assert.match(helpFor('Pet care', 'e', 'a').ask, /Pet care/);
  assert.deepEqual(parseMoney('$1,200.50'), { ok: true, cents: 120050 });
});
await step('sudoku: 80 fresh 9 x 9 puzzles each have exactly one answer, 20 to 32 givens, and need more than the easy moves', () => {
  // An independent answer counter (plain backtracking), so the app's own solver is not checking itself.
  const count = (g, limit = 2) => {
    let best = -1;
    let bestOpts = null;
    for (let i = 0; i < 81; i++) {
      if (g[i]) continue;
      const r = Math.floor(i / 9), c = i % 9, br = r - (r % 3), bc = c - (c % 3);
      const opts = [];
      for (let v = 1; v <= 9; v++) {
        let ok = true;
        for (let k = 0; k < 9 && ok; k++) if (g[r * 9 + k] === v || g[k * 9 + c] === v || g[(br + Math.floor(k / 3)) * 9 + bc + (k % 3)] === v) ok = false;
        if (ok) opts.push(v);
      }
      if (!bestOpts || opts.length < bestOpts.length) { best = i; bestOpts = opts; }
      if (opts.length === 0) return 0;
    }
    if (best < 0) return 1;
    let n = 0;
    for (const v of bestOpts) { g[best] = v; n += count(g, limit - n); if (n >= limit) break; }
    g[best] = 0;
    return n;
  };
  for (let i = 0; i < 80; i++) {
    const { puzzle, solution } = makeSudoku();
    assert.equal(puzzle.length, 9);
    assert.ok(sudokuSolved(solution));
    assert.ok(!sudokuSolved(puzzle));
    const givens = puzzle.flat().filter((v) => v).length;
    assert.ok(givens >= 20 && givens <= 32, `givens: ${givens}`);
    for (let r = 0; r < 9; r++) for (let c = 0; c < 9; c++) if (puzzle[r][c]) assert.equal(puzzle[r][c], solution[r][c]);
    assert.equal(count(puzzle.flat()), 1);
    const grade = gradeSudoku(puzzle.flat());
    assert.ok(grade.solved, 'needs guessing');
    assert.ok(grade.level >= 2, 'too easy');
    assert.deepEqual(grade.cells, solution.flat());
  }
  const g = Array.from({ length: 9 }, () => Array(9).fill(0));
  g[4][1] = 5;
  g[4][7] = 5;
  const bad = sudokuClashes(g);
  assert.ok(bad.has('4,1') && bad.has('4,7') && bad.size === 2);
  assert.ok(sudokuClashes([[1, 1, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]]).has('0,1'));
});
await step('word scramble: three long words or phrases a round, each mixed up, with a clue that does not give it away', () => {
  assert.equal(SCRAMBLE_ROUND, 3);
  SCRAMBLE_WORDS.forEach(([answer, clue]) => {
    assert.match(answer, /^[A-Z]+( [A-Z]+)?$/);
    const letters = answer.replace(/ /g, '').length;
    assert.ok(letters >= 8 && letters <= 16, `${answer}: ${letters} letters`);
    for (const part of answer.split(' ')) assert.ok(!clue.toUpperCase().includes(part), `clue gives away ${answer}`);
    assert.ok(clue.length > 10);
  });
  assert.equal(new Set(SCRAMBLE_WORDS.map((w) => w[0])).size, SCRAMBLE_WORDS.length);
  const seen = new Set();
  for (let n = 0; n < SCRAMBLE_WORDS.length; n++) {
    const { items } = makeScramble(Math.random, n);
    assert.equal(items.length, 3);
    for (const it of items) {
      seen.add(it.answer);
      assert.equal(it.word, it.answer.replace(/ /g, ''));
      assert.deepEqual(it.lengths, it.answer.split(' ').map((w) => w.length));
      assert.notEqual(it.tiles.join(''), it.word);
      assert.equal([...it.tiles].sort().join(''), it.word.split('').sort().join(''));
    }
  }
  assert.equal(seen.size, SCRAMBLE_WORDS.length, 'some words never come up');
});
await step('crossword: 150 fresh grids fit a phone, have 16+ words that all link up, and form no stray words', () => {
  CROSSWORD_WORDS.forEach(([w, clue]) => {
    assert.match(w, /^[A-Z]{3,11}$/);
    assert.ok(!clue.toUpperCase().includes(w), `clue gives away ${w}`);
  });
  assert.equal(new Set(CROSSWORD_WORDS.map((x) => x[0])).size, CROSSWORD_WORDS.length, 'a word is listed twice');
  assert.equal(new Set(CROSSWORD_WORDS.map((x) => x[1])).size, CROSSWORD_WORDS.length, 'a clue is used twice');
  for (let i = 0; i < 150; i++) {
    const x = makeCrossword();
    assert.ok(x.rows <= CROSSWORD_SIZE.rows && x.cols <= CROSSWORD_SIZE.cols, `too big for a phone: ${x.rows} x ${x.cols}`);
    assert.ok(x.clues.length >= 16, `only ${x.clues.length} words`);
    assert.equal(new Set(x.clues.map((c) => c.word)).size, x.clues.length, 'a word appears twice');
    for (const c of x.clues) {
      assert.equal(c.cells.map((k) => x.cells.get(k)).join(''), c.word);
      assert.ok(x.clues.some((o) => o !== c && o.cells.some((k) => c.cells.includes(k))), `${c.word} crosses nothing`);
    }
    // every word can be reached from every other through crossings
    const reached = new Set([0]);
    for (let grew = true; grew;) {
      grew = false;
      x.clues.forEach((c, j) => {
        if (reached.has(j)) return;
        if ([...reached].some((r) => x.clues[r].cells.some((k) => c.cells.includes(k)))) { reached.add(j); grew = true; }
      });
    }
    assert.equal(reached.size, x.clues.length, 'grid falls apart into pieces');
    // no accidental extra words: squares that touch must belong to the same word
    for (const k of x.cells.keys()) {
      const [r, c] = k.split(',').map(Number);
      for (const n of [`${r},${c + 1}`, `${r + 1},${c}`]) {
        if (x.cells.has(n)) assert.ok(x.clues.some((cl) => cl.cells.includes(k) && cl.cells.includes(n)), `stray neighbours at ${k}`);
      }
    }
    // numbering: each word starts on its number, numbers run in reading order
    const nums = [...x.numbers.entries()].sort((a, b) => a[1] - b[1]).map((e) => e[0].split(',').map(Number));
    for (let j = 1; j < nums.length; j++) assert.ok(nums[j][0] > nums[j - 1][0] || (nums[j][0] === nums[j - 1][0] && nums[j][1] > nums[j - 1][1]));
    for (const c of x.clues) assert.equal(x.numbers.get(c.cells[0]), c.num);
  }
  assert.throws(() => layCrossword([{ w: 'AB', r: 0, c: 0, d: 'a', clue: '' }, { w: 'XY', r: 0, c: 0, d: 'd', clue: '' }]));
  assert.deepEqual(GAME_KINDS, ['sudoku', 'scramble', 'crossword']);
  assert.deepEqual(LEVELS, ['hard', 'easy']);
});
await step('easy mode: 9 x 9 sudoku with 41 givens that singles alone finish, one short scramble word, a small crossword', () => {
  for (let i = 0; i < 60; i++) {
    const { puzzle, solution } = makeSudoku(Math.random, 'easy');
    assert.ok(sudokuSolved(solution));
    assert.equal(puzzle.flat().filter((v) => v).length, 41);
    for (let r = 0; r < 9; r++) for (let c = 0; c < 9; c++) if (puzzle[r][c]) assert.equal(puzzle[r][c], solution[r][c]);
    const grade = gradeSudoku(puzzle.flat());
    assert.ok(grade.solved && grade.level === 1, 'easy sudoku needs more than singles');
    assert.deepEqual(grade.cells, solution.flat()); // solved by sound steps, so this is the only answer
  }
  SCRAMBLE_EASY.forEach(([word, clue]) => {
    assert.match(word, /^[A-Z]{5,8}$/);
    assert.ok(!clue.toUpperCase().includes(word), `clue gives away ${word}`);
  });
  for (let n = 0; n < SCRAMBLE_EASY.length; n++) {
    const { items } = makeScramble(Math.random, n, 'easy');
    assert.equal(items.length, 1);
    assert.equal(items[0].answer, SCRAMBLE_EASY[n][0]);
    assert.notEqual(items[0].tiles.join(''), items[0].word);
  }
  CROSSWORD_EASY.forEach(([w, clue]) => {
    assert.match(w, /^[A-Z]{3,7}$/);
    assert.ok(!clue.toUpperCase().includes(w), `clue gives away ${w}`);
  });
  assert.equal(new Set(CROSSWORD_EASY.map((x) => x[0])).size, CROSSWORD_EASY.length);
  assert.equal(new Set(CROSSWORD_EASY.map((x) => x[1])).size, CROSSWORD_EASY.length);
  for (let i = 0; i < 150; i++) {
    const x = makeCrossword(Math.random, 'easy');
    assert.ok(x.rows <= CROSSWORD_EASY_SIZE.rows && x.cols <= CROSSWORD_EASY_SIZE.cols);
    assert.ok(x.clues.length >= 5 && x.clues.length <= 8, `${x.clues.length} words`);
    for (const c of x.clues) {
      assert.equal(c.cells.map((k) => x.cells.get(k)).join(''), c.word);
      assert.ok(CROSSWORD_EASY.some(([w]) => w === c.word));
    }
    for (const k of x.cells.keys()) {
      const [r, c] = k.split(',').map(Number);
      for (const nb of [`${r},${c + 1}`, `${r + 1},${c}`]) {
        if (x.cells.has(nb)) assert.ok(x.clues.some((cl) => cl.cells.includes(k) && cl.cells.includes(nb)), `stray neighbours at ${k}`);
      }
    }
  }
});

console.log('\nInstalled Android app: the budget file on the phone');
/** A pretend phone disk with the same calls the Android shell offers. */
function fakeDisk(files = new Map()) {
  const disk = { files, failWrites: false, writes: 0 };
  disk.fs = {
    async readFile({ path: p, directory }) {
      const k = `${directory}/${p}`;
      if (!files.has(k)) throw new Error('File does not exist');
      return { data: files.get(k) };
    },
    async writeFile({ path: p, data, directory }) {
      if (disk.failWrites) throw new Error('No space left');
      disk.writes++;
      files.set(`${directory}/${p}`, data);
      return { uri: `file:///${directory}/${p}` };
    },
  };
  return disk;
}
await step('in a browser (and these tests) nothing native is used', async () => {
  assert.equal(isNative(), false);
  assert.equal(await initStore(), 'browser');
  await assert.rejects(() => writeDocument('x.txt', 'x'));
});
await step('the budget is kept in a file in the app\'s private storage and comes back after a restart', async () => {
  const disk = fakeDisk();
  assert.equal(await initStore(disk.fs), 'file');
  appStore.set('fb.key', 'k1');
  appStore.set('fb.cache', '{"room":"r","records":{}}');
  appStore.set('fb.size', 'xl');
  appStore.del('fb.size');
  await flushStore();
  assert.deepEqual([...disk.files.keys()].sort(), ['DATA/budget-a.json', 'DATA/budget-b.json']);
  assert.equal(disk.files.get('DATA/budget-a.json'), disk.files.get('DATA/budget-b.json'));
  // "restart": everything in memory is gone, only the disk is left
  resetStoreForTests();
  assert.equal(appStore.get('fb.key'), null);
  await initStore(disk.fs);
  assert.equal(appStore.get('fb.key'), 'k1');
  assert.equal(appStore.get('fb.cache'), '{"room":"r","records":{}}');
  assert.equal(appStore.get('fb.size'), null);
  // a whole budget saved through the real code path survives too
  const a = await phone(appStore);
  const g = await a.addCat('Groceries', 'e');
  await a.set(g, 'p', 43210);
  await flushStore();
  resetStoreForTests();
  await initStore(disk.fs);
  assert.equal((await phone(appStore, a.key)).budget.get(g, MONTH, 'p'), 43210);
  resetStoreForTests();
});
await step('a half-written or damaged copy of the file is ignored and repaired from the other copy', async () => {
  const disk = fakeDisk();
  await initStore(disk.fs);
  appStore.set('fb.key', 'old');
  await flushStore();
  appStore.set('fb.key', 'new');
  await flushStore();
  const good = disk.files.get('DATA/budget-b.json');
  for (const broken of [good.slice(0, 40), '', 'not json']) {
    disk.files.set('DATA/budget-a.json', broken); // the phone died while writing this copy
    resetStoreForTests();
    await initStore(disk.fs);
    assert.equal(appStore.get('fb.key'), 'new');
    await flushStore();
    assert.equal(JSON.parse(disk.files.get('DATA/budget-a.json')).values['fb.key'], 'new'); // repaired
  }
  // one copy older than the other: the newer one wins
  const older = JSON.parse(good);
  older.n -= 1;
  older.values['fb.key'] = 'stale';
  disk.files.set('DATA/budget-b.json', JSON.stringify(older));
  resetStoreForTests();
  await initStore(disk.fs);
  assert.equal(appStore.get('fb.key'), 'new');
  disk.files.delete('DATA/budget-a.json');
  disk.files.delete('DATA/budget-b.json');
  resetStoreForTests();
  await initStore(disk.fs);
  assert.equal(appStore.get('fb.key'), null); // nothing there: a clean start, not a crash
  resetStoreForTests();
});
await step('deleting the budget empties the file, and a failed save is reported instead of hidden', async () => {
  const disk = fakeDisk();
  await initStore(disk.fs);
  appStore.set('fb.key', 'k');
  appStore.clearAll();
  await flushStore();
  assert.deepEqual(JSON.parse(disk.files.get('DATA/budget-a.json')).values, {});
  const problems = [];
  onStoreProblem((m) => problems.push(m));
  disk.failWrites = true;
  appStore.set('fb.key', 'k2');
  await flushStore();
  assert.equal(problems.length, 1);
  assert.match(problems[0], /Could not save/);
  onStoreProblem(() => {});
  resetStoreForTests();
});
await step('backup and shared files go to Documents and the share sheet, as locked text', async () => {
  const disk = fakeDisk();
  const a = await phone();
  const g = await a.addCat('Groceries', 'e');
  await a.set(g, 'a', 999);
  const text = await sealFile('purple river toast', exportData(a.budget), FAST);
  const made = await writeDocument('ammon-budget-backup-abc123.txt', text, disk.fs);
  assert.match(made.place, /Documents/);
  const onDisk = disk.files.get('DOCUMENTS/AmmonFamilyValues/ammon-budget-backup-abc123.txt');
  assert.ok(!onDisk.includes('Groceries') && !onDisk.includes('999'));
  assert.ok(await openFile('purple river toast', parseFile(onDisk))); // "Open a budget file" can bring it back
  const shared = [];
  assert.equal(await shareTextFile('f.txt', text, { title: 't', message: 'm' }, disk.fs, { share: async (o) => shared.push(o) }), true);
  assert.deepEqual(shared[0].files, ['file:///CACHE/share/f.txt']);
  assert.equal(await shareTextFile('f.txt', text, { title: 't', message: 'm' }, disk.fs, { share: async () => { throw new Error('Share canceled'); } }), false);
});

await step('"Repeat monthly" carries a box forward until it is switched off; each box has its own', async () => {
  const a = await phone();
  const rent = await a.addCat('Rent', 'e');
  const food = await a.addCat('Groceries', 'e');
  const b = a.budget;
  await a.set(rent, 'p', 120000, undefined, '2026-01');
  await a.set(rent, 'a', 120000, undefined, '2026-01');
  await a.set(food, 'p', 60000, undefined, '2026-01');
  await a.keep(rent, 'p', true, '2026-01');
  // Planned carries; Spent (its own switch, still off) and other items do not
  for (const m of ['2026-02', '2026-03', '2026-06', '2027-01']) assert.equal(b.get(rent, m, 'p'), 120000, m);
  assert.equal(b.get(rent, '2026-02', 'a'), null);
  assert.equal(b.get(food, '2026-02', 'p'), null);
  assert.equal(b.get(rent, '2025-12', 'p'), null); // never backwards
  assert.equal(b.source(rent, '2026-03', 'p'), '2026-01');
  assert.equal(b.kept(rent, '2026-03', 'p'), true);
  assert.equal(b.totals('2026-04').expenseP, 120000); // the totals count carried numbers
  // a new number in a later month carries from there; earlier months keep the old one
  await a.set(rent, 'p', 125000, undefined, '2026-04');
  assert.equal(b.get(rent, '2026-03', 'p'), 120000);
  assert.equal(b.get(rent, '2026-05', 'p'), 125000);
  // switched off in June: June keeps what it showed, July on gets nothing
  await a.keep(rent, 'p', false, '2026-06');
  assert.equal(b.get(rent, '2026-06', 'p'), 125000);
  assert.equal(b.has(rent, '2026-06', 'p'), true);
  assert.equal(b.kept(rent, '2026-06', 'p'), false);
  assert.equal(b.get(rent, '2026-07', 'p'), null);
  assert.equal(b.get(rent, '2026-05', 'p'), 125000); // months before it are unchanged
  // switched on in a month with no number: nothing is pulled in from before it
  await a.keep(rent, 'p', true, '2026-09');
  assert.equal(b.get(rent, '2026-09', 'p'), null);
  assert.equal(b.get(rent, '2026-10', 'p'), null);
  await a.set(rent, 'p', 130000, undefined, '2026-09');
  assert.equal(b.get(rent, '2026-12', 'p'), 130000);
  // clearing a box while Keep is on carries the empty box
  await a.set(rent, 'p', null, undefined, '2026-11');
  assert.equal(b.get(rent, '2026-12', 'p'), null);
  // Spent has its own switch
  await a.keep(rent, 'a', true, '2026-01');
  assert.equal(b.get(rent, '2026-02', 'a'), 120000);
  // "Use last month's" is last month's shown number (carried or its own)
  assert.equal(b.get(rent, shiftMonth('2026-08', -1), 'p'), null);
  assert.equal(b.get(rent, shiftMonth('2026-06', -1), 'p'), 125000);
  // all of it comes back after the app is closed and opened again
  const again = await phone(a.st, a.key);
  for (const [m, f, v] of [['2026-03', 'p', 120000], ['2026-05', 'p', 125000], ['2026-07', 'p', null], ['2026-12', 'p', null], ['2026-10', 'p', 130000], ['2026-02', 'a', 120000]]) {
    assert.equal(again.budget.get(rent, m, f), v, `${m} ${f}`);
  }
});
await step('Repeat monthly switches travel in budget files, newest wins, and files from before Repeat still open', async () => {
  const a = await phone();
  const rent = await a.addCat('Rent', 'e');
  await a.set(rent, 'p', 120000, undefined, '2026-01');
  const b = await phone();
  await b.bringIn(exportData(a.budget));
  await a.keep(rent, 'p', true, '2026-01');
  // the other phone sees the switch in the preview and then carries the same numbers
  const plan = await b.bringIn(exportData(a.budget));
  assert.equal(plan.keeps.length, 1);
  assert.equal(plan.keeps[0].on, true);
  assert.equal(plan.total, 1);
  assert.equal(b.budget.get(rent, '2026-05', 'p'), 120000);
  // switched off in March on phone A: March is kept as a number, so both phones agree month by month
  await a.keep(rent, 'p', false, '2026-03');
  const off = await b.bringIn(exportData(a.budget));
  assert.equal(off.keeps.length, 1);
  assert.equal(off.vals.length, 0); // March already showed 1200 on B: stored quietly, not listed as a change
  assert.equal(off.quiet.length, 1);
  for (const m of ['2026-02', '2026-03', '2026-04', '2026-09']) assert.equal(b.budget.get(rent, m, 'p'), a.budget.get(rent, m, 'p'), m);
  // a carried number that the file clears is listed, and cleared
  await a.set(rent, 'p', null, undefined, '2026-02');
  const cleared = await b.bringIn(exportData(a.budget));
  assert.equal(cleared.vals.length, 1);
  assert.equal(cleared.vals[0].from, 120000);
  assert.equal(b.budget.get(rent, '2026-02', 'p'), null);
  // the same file again: nothing to do
  assert.equal((await b.bringIn(exportData(a.budget))).total, 0);
  // an older switch in the file loses to a newer one here
  await b.keep(rent, 'p', true, '2026-03', Date.now() + 5000);
  assert.equal((await b.bringIn(exportData(a.budget))).keeps.length, 0);
  assert.equal(b.budget.kept(rent, '2026-03', 'p'), true);
  // a file from before Keep existed has no "keeps" and still opens
  const old = exportData(a.budget);
  delete old.keeps;
  assert.deepEqual(cleanImport(old).keeps, []);
  // broken switches in a file are dropped
  const bad = { ...exportData(a.budget), keeps: [{ c: rent, m: '2026-13', f: 'p', on: 1 }, { c: rent, m: '2026-01', f: 'x', on: 1 }, { c: rent, m: '2026-01', f: 'p', on: 2 }, null] };
  assert.deepEqual(cleanImport(bad).keeps, []);
  assert.throws(() => cleanImport({ ...exportData(a.budget), keeps: 'yes' }));
});

await step('services on Entertainment: added once, counted in Planned and Spent every month until removed, plus Other', async () => {
  const a = await phone();
  const ent = await a.addCat('Entertainment', 'e');
  const b = a.budget;
  await a.service(ent, 'netflix', 'Netflix', '2026-01', 1549);
  await a.service(ent, 'spotify', 'Spotify', '2026-01', 1199);
  assert.deepEqual(b.services(ent, '2026-03').map((x) => [x.n, x.v]), [['Netflix', 1549], ['Spotify', 1199]]);
  assert.equal(b.amount(ent, '2026-03', 'p'), 2748);
  assert.equal(b.amount(ent, '2026-03', 'a'), 2748);
  assert.equal(b.amount(ent, '2025-12', 'p'), null); // not before it was added
  assert.equal(b.get(ent, '2026-03', 'p'), null); // "Other" is a number of its own
  await a.set(ent, 'p', 2000, undefined, '2026-03');
  await a.set(ent, 'a', 1250, undefined, '2026-03');
  assert.equal(b.amount(ent, '2026-03', 'p'), 4748);
  assert.equal(b.amount(ent, '2026-03', 'a'), 3998);
  assert.equal(b.totals('2026-03').expenseP, 4748);
  assert.equal(b.totals('2026-03').expenseA, 3998);
  // a price change from April on, and Spotify removed from June on
  await a.service(ent, 'netflix', 'Netflix', '2026-04', 1799);
  await a.service(ent, 'spotify', 'Spotify', '2026-06', null);
  assert.equal(b.serviceTotal(ent, '2026-03'), 2748);
  assert.equal(b.serviceTotal(ent, '2026-05'), 1799 + 1199);
  assert.deepEqual(b.services(ent, '2026-07').map((x) => x.n), ['Netflix']);
  // Repeat monthly on Other still works beside the services
  await a.keep(ent, 'p', true, '2026-03');
  assert.equal(b.amount(ent, '2026-07', 'p'), 2000 + 1799);
  assert.equal(b.amount(ent, '2026-07', 'a'), 1799);
  // after a restart
  const again = await phone(a.st, a.key);
  assert.equal(again.budget.amount(ent, '2026-07', 'p'), 3799);
  assert.equal(again.budget.serviceTotal(ent, '2026-05'), 2998);
  // records that are not right are refused
  assert.equal(b.apply('x', subPayload(ent, 'Bad Key', 'X', '2026-01', 1)), false);
  assert.equal(b.apply('x', subPayload(ent, 'ok', '  ', '2026-01', 1)), false);
  assert.equal(b.apply('x', subPayload(ent, 'ok', 'X', '2026-01', -5)), false);
});
await step('new budgets have Entertainment instead of Fun; the service list has the common ones, each once', () => {
  assert.ok(DEFAULT_CATEGORIES.e.includes('Entertainment') && !DEFAULT_CATEGORIES.e.includes('Fun'));
  assert.equal(isEntertainment(' entertainment '), true);
  assert.equal(isEntertainment('Fun'), false);
  assert.match(helpFor('Entertainment', 'e', 'p').what, /Add entertainment/);
  assert.match(helpFor('Phone and internet', 'e', 'p').what, /Entertainment/);
  const all = SERVICES.flatMap(([, list]) => list);
  assert.equal(new Set(all.map(([k]) => k)).size, all.length);
  assert.equal(new Set(all.map(([, n]) => n)).size, all.length);
  for (const [k, n] of all) {
    assert.match(k, SERVICE_KEY);
    assert.ok(n.length <= 40 && !k.startsWith('my-')); // "my-..." keys are for the ones typed in under Other
  }
  for (const name of ['Netflix', 'Prime Video (Amazon)', 'Hulu', 'Disney+', 'HBO Max', 'Peacock', 'Paramount+', 'Apple TV', 'YouTube Premium', 'ESPN', 'Spotify']) {
    assert.ok(all.some(([, n]) => n === name), name);
  }
});
await step('services travel in budget files: added, changed and removed ones show in the preview; newest wins', async () => {
  const a = await phone();
  const ent = await a.addCat('Entertainment', 'e');
  const b = await phone();
  await b.bringIn(exportData(a.budget));
  await a.service(ent, 'netflix', 'Netflix', '2026-01', 1549);
  await a.service(ent, 'my-1a2b3c4d', 'Church choir CDs', '2026-01', 500);
  let plan = await b.bringIn(exportData(a.budget));
  assert.equal(plan.subs.length, 2);
  const nf = plan.subs.find((x) => x.service === 'Netflix');
  assert.equal(nf.from, null);
  assert.equal(nf.to, 1549);
  assert.equal(b.budget.amount(ent, '2026-05', 'a'), 2049);
  assert.deepEqual(b.budget.services(ent, '2026-05').map((x) => x.n), ['Church choir CDs', 'Netflix']);
  await a.service(ent, 'netflix', 'Netflix', '2026-03', null);
  plan = await b.bringIn(exportData(a.budget));
  assert.equal(plan.subs.length, 1);
  assert.equal(plan.subs[0].to, null);
  assert.equal(plan.subs[0].from, 1549);
  assert.equal(b.budget.serviceTotal(ent, '2026-05'), 500);
  assert.equal(b.budget.serviceTotal(ent, '2026-02'), 2049);
  assert.equal((await b.bringIn(exportData(a.budget))).total, 0);
  // a newer change on this phone beats an older one in the file
  await b.service(ent, 'netflix', 'Netflix', '2026-03', 1799, Date.now() + 5000);
  assert.equal((await b.bringIn(exportData(a.budget))).subs.length, 0);
  assert.equal(b.budget.serviceTotal(ent, '2026-05'), 2299);
  // a file from before services still opens, and broken ones are dropped
  const old = exportData(a.budget);
  delete old.subs;
  assert.deepEqual(cleanImport(old).subs, []);
  const bad = { ...exportData(a.budget), subs: [{ c: ent, s: 'BAD', n: 'x', m: '2026-01', v: 1 }, { c: ent, s: 'ok', n: '', m: '2026-01', v: 1 }, { c: ent, s: 'ok', n: 'x', m: '2026-01', v: -1 }, null] };
  assert.deepEqual(cleanImport(bad).subs, []);
  assert.throws(() => cleanImport({ ...exportData(a.budget), subs: {} }));
});

await step('demo mode: three months of made-up numbers, using Repeat monthly and Entertainment services', () => {
  let n = 0;
  const newId = () => (++n).toString(16).padStart(32, '0');
  for (const month of ['2026-12', '2027-01']) { // also across the turn of a year
    const recs = demoRecords(month, newId, 1000);
    const b = new Budget();
    for (const r of recs) assert.ok(b.apply(r.id ?? '', r.payload), JSON.stringify(r.payload));
    assert.ok(recs.every((r) => ['cat', 'val', 'keep', 'sub'].includes(r.payload.t)));
    assert.deepEqual(b.categories('i').map((c) => c.name), DEFAULT_CATEGORIES.i);
    assert.deepEqual(b.categories('e').map((c) => c.name), DEFAULT_CATEGORIES.e);
    const id = (name) => [...b.cats.values()].find((c) => c.name === name).id;
    const [m2, m1] = [shiftMonth(month, -2), shiftMonth(month, -1)];
    assert.equal(b.get(id('Rent or mortgage'), month, 'p'), 145000);
    assert.equal(b.source(id('Rent or mortgage'), month, 'p'), m2); // carried by Repeat monthly
    assert.equal(b.services(id('Entertainment'), month).length, 3);
    assert.equal(b.get(id('Water and gas'), month, 'a'), null); // so "Use last month's" has something to show
    assert.equal(b.get(id('Water and gas'), m1, 'a'), 7980);
    for (const m of [m2, m1, month]) {
      const t = b.totals(m);
      assert.ok(t.incomeP > t.expenseP && t.expenseA > 0, m);
    }
    assert.equal(b.totals(shiftMonth(month, -3)).expenseA, 0); // nothing before the three months
  }
});
await step('demo mode keeps everything in memory: the phone\'s storage is never read or written', async () => {
  const real = new Map([['fb.key', 'my-real-key'], ['fb.cache', '{"room":"x","records":{}}']]);
  const fake = { getItem: (k) => real.get(k) ?? null, setItem: (k, v) => real.set(k, String(v)), removeItem: (k) => real.delete(k), key: () => null, get length() { return real.size; } };
  const had = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: fake, configurable: true });
  try {
    assert.equal(appStore.get('fb.key'), 'my-real-key'); // normally the browser's storage is used
    useMemoryOnly();
    assert.equal(await initStore(), 'memory');
    assert.equal(appStore.get('fb.key'), null); // the real budget is not read
    appStore.set('fb.key', 'demo-key');
    appStore.set('fb.size', 'xl');
    assert.equal(appStore.get('fb.key'), 'demo-key');
    appStore.clearAll();
    assert.deepEqual([...real.entries()], [['fb.key', 'my-real-key'], ['fb.cache', '{"room":"x","records":{}}']]); // untouched
  } finally {
    resetStoreForTests();
    if (had) Object.defineProperty(globalThis, 'localStorage', had);
    else delete globalThis.localStorage;
  }
});
await step('web backup reminder: right away until a backup file is saved, then when it is over a week old with changes since', () => {
  const now = Date.UTC(2026, 11, 7);
  const day = 24 * 3600e3;
  assert.equal(backupReminder({ hasNumbers: false, lastChange: now, now }), null); // nothing typed yet
  assert.equal(backupReminder({ hasNumbers: true, lastChange: now, now }), 'never');
  assert.equal(backupReminder({ hasNumbers: true, lastChange: now, later: now + day, now }), null); // "Later"
  assert.equal(backupReminder({ hasNumbers: true, lastChange: now, later: now - 1, now }), 'never'); // ...for a while only
  assert.equal(backupReminder({ hasNumbers: true, lastChange: now - 1, saved: now - 2 * day, now }), null); // a recent one
  assert.equal(backupReminder({ hasNumbers: true, lastChange: now - 1, saved: now - 8 * day, now }), 'stale');
  assert.equal(backupReminder({ hasNumbers: true, lastChange: now - 9 * day, saved: now - 8 * day, now }), null); // no change since
  const id = 'a'.repeat(32);
  const b = new Budget();
  assert.equal(b.lastChange(), 0);
  assert.equal(b.hasNumbers(), false);
  b.apply(id, catPayload('Rent', 'e', 0, false, 500));
  assert.equal(b.hasNumbers(), false); // items alone are not worth a reminder
  assert.equal(b.lastChange(), 500);
  b.apply('', valPayload(id, '2026-12', 'p', 145000, 900));
  assert.equal(b.hasNumbers(), true);
  assert.equal(b.lastChange(), 900);
  b.apply('', subPayload(id, 'netflix', 'Netflix', '2026-12', 1799, 1200));
  assert.equal(b.lastChange(), 1200);
});
await step('the version line: the APK number in the Android app, "Web version" in the web app', () => {
  assert.equal(APP_VERSION, ''); // the repo's copy stays empty: only the Android build fills it in
  assert.equal(versionLabel('1.4', true), 'Version 1.4');
  assert.match(versionLabel('', false), /^Web version/);
  assert.match(versionLabel('1.4', false), /^Web version/); // a browser never claims an APK number
  assert.equal(versionLabel('', true), 'Version: test build');
  const html = fs.readFileSync(path.join(DOCS, 'index.html'), 'utf8');
  for (const id of ['welcome', 'budget', 'dlg-menu']) {
    const start = html.indexOf(`id="${id}"`);
    const end = html.indexOf(id === 'dlg-menu' ? '</dialog>' : id === 'budget' ? '<!-- Guided setup' : '</main>', start);
    assert.ok(html.slice(start, end).includes('app-version'), `no version line in #${id}`);
  }
});
await step('the Android build puts the same number in the APK, the app, and the release', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afv-build-'));
  try {
    const res = path.join(tmp, 'android/app/src/main/res');
    fs.mkdirSync(path.join(res, 'mipmap-hdpi'), { recursive: true });
    fs.mkdirSync(path.join(res, 'mipmap-anydpi-v26'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'android/app/build.gradle'), 'android {\n  defaultConfig {\n    versionCode 1\n    versionName "1.0"\n  }\n}\n');
    fs.writeFileSync(path.join(tmp, 'android/app/src/main/AndroidManifest.xml'), '<manifest>\n  <application android:allowBackup="true">\n  </application>\n</manifest>\n');
    fs.mkdirSync(path.join(tmp, 'docs/icons'), { recursive: true });
    fs.copyFileSync(path.join(DOCS, 'icons/icon-192.png'), path.join(tmp, 'docs/icons/icon-192.png'));
    fs.copyFileSync(path.join(DOCS, 'version.js'), path.join(tmp, 'docs/version.js'));
    const script = path.resolve(DOCS, '../tools/android-setup.mjs');
    execFileSync(process.execPath, [script, '7', path.join(tmp, 'android')], { cwd: tmp, stdio: 'pipe' });
    const gradle = fs.readFileSync(path.join(tmp, 'android/app/build.gradle'), 'utf8');
    assert.match(gradle, /versionCode 7\b/);
    assert.match(gradle, /versionName "1\.7"/);
    const built = await import(`${new URL(`file://${path.join(tmp, 'docs/version.js')}`).href}?t=${Date.now()}`);
    assert.equal(built.APP_VERSION, '1.7');
    assert.equal(versionLabel(built.APP_VERSION, true), 'Version 1.7');
    const wf = fs.readFileSync(path.resolve(DOCS, '../.github/workflows/android.yml'), 'utf8');
    assert.ok(wf.includes('"v1.${{ github.run_number }}"'), 'the release is not named v1.<build number>');
    assert.ok(wf.indexOf('android-setup.mjs') < wf.indexOf('npx cap sync android'), 'the number must be written before docs/ is copied into the APK');
    assert.equal(APP_VERSION, ''); // the repo's own copy was not touched
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log(`Failed: ${failures.join('; ')}`);
  process.exit(1);
}
