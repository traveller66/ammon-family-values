// DOM-free budget state. Amounts are integer cents. The only things ever stored are:
//   category records:  {t:'cat', n:label, k:'i'|'e', o:order, x:deleted?, u:changedAt}
//   value records:     {t:'val', c:categoryId, m:'YYYY-MM', f:'p'|'a', v:cents|null, u:changedAt}
//   keep records:      {t:'keep', c:categoryId, m:'YYYY-MM', f:'p'|'a', on:0|1, u:changedAt}
//                      ("Repeat monthly" switched on or off for one box, from that month on)
//   service records:   {t:'sub', c:categoryId, s:serviceKey, n:serviceName, m:'YYYY-MM', v:cents|null, u:changedAt}
//                      (a subscription on the Entertainment item: its monthly amount from that month on; null = removed)
// i.e. numbers tied to the field they belong to - no names, locations or user info.
// `u` is when the field was last changed (ms). It decides which copy wins when a budget file from family is brought in.

export const APP_NAME = 'Ammon Family Values';

// One small question each during guided setup: every income and every bill is its own item.
export const DEFAULT_CATEGORIES = {
  i: ['Paycheck 1', 'Paycheck 2', 'Other income'],
  e: ['Rent or mortgage', 'Electricity', 'Water and gas', 'Phone and internet', 'Groceries', 'Car payment', 'Gas and car care', 'Insurance', 'Dining out', 'Entertainment', 'Savings', 'Other'],
};

/** The item that "+ Add entertainment" belongs to. Budgets made before this had "Fun"; the app renames it once. */
export const ENTERTAINMENT = 'Entertainment';
export const isEntertainment = (name) => String(name).trim().toLowerCase() === 'entertainment';

/**
 * The common streaming and subscription services offered by "+ Add entertainment" (current US names, late 2026).
 * The key is what is stored; the name is shown. "Other" is not here: it is typed in, with a key of its own.
 */
export const SERVICES = [
  ['Video', [
    ['netflix', 'Netflix'], ['prime-video', 'Prime Video (Amazon)'], ['hulu', 'Hulu'], ['disney-plus', 'Disney+'],
    ['hbo-max', 'HBO Max'], ['peacock', 'Peacock'], ['paramount-plus', 'Paramount+'], ['apple-tv', 'Apple TV'],
    ['youtube-premium', 'YouTube Premium'], ['youtube-tv', 'YouTube TV'], ['espn', 'ESPN'], ['sling-tv', 'Sling TV'],
    ['fubo', 'Fubo'], ['philo', 'Philo'], ['crunchyroll', 'Crunchyroll'], ['starz', 'Starz'], ['amc-plus', 'AMC+'],
    ['discovery-plus', 'Discovery+'], ['britbox', 'BritBox'],
  ]],
  ['Music and audio', [
    ['spotify', 'Spotify'], ['apple-music', 'Apple Music'], ['youtube-music', 'YouTube Music'], ['amazon-music', 'Amazon Music'],
    ['pandora', 'Pandora'], ['siriusxm', 'SiriusXM'], ['audible', 'Audible'],
  ]],
  ['Games', [
    ['xbox-game-pass', 'Xbox Game Pass'], ['playstation-plus', 'PlayStation Plus'], ['nintendo-switch-online', 'Nintendo Switch Online'],
    ['apple-arcade', 'Apple Arcade'],
  ]],
  ['Reading and bundles', [
    ['kindle-unlimited', 'Kindle Unlimited'], ['apple-one', 'Apple One'],
  ]],
];

const HEX32 = /^[a-f0-9]{32}$/;
export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function monthKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
export function shiftMonth(m, delta) {
  const [y, mo] = m.split('-').map(Number);
  return monthKey(new Date(y, mo - 1 + delta, 1));
}
export function monthLabel(m, locale) {
  const [y, mo] = m.split('-').map(Number);
  return new Date(y, mo - 1, 1).toLocaleDateString(locale, { month: 'long', year: 'numeric' });
}

export const valLabel = (cat, month, field) => `v|${cat}|${month}|${field}`;
export const valPayload = (cat, month, field, cents, u = Date.now()) => ({ t: 'val', c: cat, m: month, f: field, v: cents, u });
export const catPayload = (name, kind, order, deleted = false, u = Date.now()) => ({ t: 'cat', n: name, k: kind, o: order, x: deleted ? 1 : 0, u });
export const keepLabel = (cat, month, field) => `k|${cat}|${month}|${field}`;
export const keepPayload = (cat, month, field, on, u = Date.now()) => ({ t: 'keep', c: cat, m: month, f: field, on: on ? 1 : 0, u });
export const SERVICE_KEY = /^[a-z0-9-]{1,40}$/;
export const subLabel = (cat, svc, month) => `s|${cat}|${svc}|${month}`;
export const subPayload = (cat, svc, name, month, cents, u = Date.now()) => ({ t: 'sub', c: cat, s: svc, n: name, m: month, v: cents, u });
const stamp = (u) => (Number.isSafeInteger(u) && u > 0 ? u : 0);

/** "12.5", "$1,200", "1200.00", "12,50" -> cents. Empty -> {ok:true, cents:null} (clears the field). */
export function parseMoney(input) {
  let t = String(input).replace(/[\s$€£]/g, '');
  if (t === '') return { ok: true, cents: null };
  if (!t.includes('.') && /^\d+,\d{1,2}$/.test(t)) t = t.replace(',', '.'); // European decimal comma
  t = t.replace(/,/g, '');
  if (!/^-?(\d+\.?\d{0,2}|\.\d{1,2})$/.test(t)) return { ok: false };
  const cents = Math.round(parseFloat(t) * 100);
  if (!Number.isSafeInteger(cents) || Math.abs(cents) > 99_999_999_999) return { ok: false };
  return { ok: true, cents };
}

const fmtCache = new Map();
export function formatMoney(cents, currency = 'USD') {
  let f = fmtCache.get(currency);
  if (!f) {
    try {
      f = new Intl.NumberFormat(undefined, { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2 });
    } catch {
      f = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    fmtCache.set(currency, f);
  }
  return f.format((cents ?? 0) / 100);
}

/** Cents -> text for an input box ("" for empty, "1200" or "1200.50"). */
export function centsToInput(cents) {
  if (cents === null || cents === undefined) return '';
  return (cents / 100).toFixed(2).replace(/\.00$/, '');
}

/**
 * Plain-language explanations for the guided setup. `ask` is the one-line "what am I being asked for";
 * `what` is the longer explanation behind the (i) button.
 */
export const HELP = {
  'paycheck 1': {
    ask: 'Net income: the first paycheck, after taxes',
    what: 'The take-home pay from one job for the whole month. That is the money that actually lands in the bank after taxes and deductions, not the bigger "gross" amount before taxes. Paid every two weeks? Add the month\'s paychecks together. If it changes from month to month, use a typical month.',
  },
  'paycheck 2': {
    ask: 'Net income: a second paycheck, after taxes',
    what: 'The take-home pay from a second job or a second person, for the whole month. Use the amount after taxes (net), not the gross amount before taxes. Only one paycheck in the family? Tap "We don\'t have this one".',
  },
  'rent or mortgage': {
    ask: 'Your monthly rent or mortgage payment',
    what: 'Just the rent or the mortgage payment itself. If property tax and home insurance are bundled into your mortgage payment, that is fine, leave them in. Electricity, water and the other bills each get their own question next.',
  },
  electricity: {
    ask: 'Your monthly electric bill',
    what: 'The electric bill for a typical month. If it swings a lot between summer and winter, use an average.',
  },
  'water and gas': {
    ask: 'Water, sewer, trash and natural gas bills',
    what: 'Add together the water, sewer, trash and natural gas bills for a typical month. If a bill comes every two or three months, divide it to get one month.',
  },
  'phone and internet': {
    ask: 'Cell phone and home internet bills',
    what: 'Every cell phone plan in the family plus home internet, added together for one month. Streaming services belong under "Entertainment".',
  },
  'car payment': {
    ask: 'Your monthly car loan or lease payments',
    what: 'The loan or lease payment for each vehicle, added together. Fuel and repairs are the next question, and car insurance goes under "Insurance".',
  },
  'gas and car care': {
    ask: 'Fuel, repairs, parking, tolls and fares',
    what: 'What it costs to get around apart from the car payment: fuel, oil changes, repairs, parking, tolls, and bus or rideshare fares. A rough monthly average is fine.',
  },
  paycheck: {
    ask: 'Net income: your take-home pay after taxes',
    what: 'This is the money that actually lands in your bank account after taxes and deductions, not the bigger "gross" amount before taxes. If more than one person gets paid, add all the paychecks together. If your pay changes from month to month, use a typical month.',
  },
  'other income': {
    ask: 'Other net income: extra money coming in, after taxes',
    what: 'Any other money that comes in, such as a side job, benefits, child support, interest, or regular gifts. Use the amount you actually receive (net), not the amount before taxes.',
  },
  housing: {
    ask: 'Your monthly housing cost',
    what: 'Rent or mortgage payment, plus HOA fees, property tax, and home insurance if you pay them monthly. Utilities come in the next step, so leave them out here.',
  },
  utilities: {
    ask: 'Your monthly utility bills, added together',
    what: 'Electric, gas, water, trash, internet, and phone bills added up for a typical month.',
  },
  groceries: {
    ask: 'Food and household supplies from the store',
    what: 'What you spend at the grocery store and on household supplies. Restaurants and takeout belong under "Dining out".',
  },
  transportation: {
    ask: 'Getting around: car payment, gas, repairs, fares',
    what: 'Car payment, gas, tolls, parking, repairs and maintenance, bus or rideshare fares. Car insurance goes under "Insurance".',
  },
  insurance: {
    ask: 'Insurance premiums you pay yourselves',
    what: 'Health, car, life, and renter\'s insurance premiums you pay each month, as long as they are not already taken out of your paycheck.',
  },
  'dining out': {
    ask: 'Restaurants, takeout, coffee, and delivery',
    what: 'Anything you buy that is already prepared: restaurants, fast food, coffee shops, and delivery apps.',
  },
  entertainment: {
    ask: 'Entertainment, fun and subscriptions',
    what: 'Outings, movies, hobbies, games, and anything else just for enjoyment. Streaming and other subscriptions go in with "+ Add entertainment" on the main screen, one by one, so if you list them there, leave them out of this number.',
  },
  fun: {
    ask: 'Fun and entertainment',
    what: 'Streaming, hobbies, outings, movies, games, and anything else just for enjoyment.',
  },
  savings: {
    ask: 'Money you set aside this month',
    what: 'Savings, an emergency fund, or retirement contributions that you make yourselves. Contributions already taken out of your paycheck do not need to be counted again.',
  },
  other: {
    ask: 'Everything else that does not fit above',
    what: 'Gifts, clothing, medical co-pays, school costs, and other things that do not have their own item.',
  },
};

/** What the setup should say for one item and field ('p' = plan, 'a' = actual so far). */
export function helpFor(name, kind, field) {
  const known = HELP[String(name).trim().toLowerCase()];
  const ask = known?.ask ?? (kind === 'i' ? `Net income from "${name}" (after taxes)` : `Your spending on "${name}"`);
  const what =
    known?.what ??
    (kind === 'i'
      ? `Money that comes in from "${name}". Use the take-home (net) amount after taxes, not the gross amount before taxes.`
      : `Everything you spend on "${name}". A rough total is fine.`);
  const stage = field === 'p' ? 'This is your plan, an estimate for the month.' : 'This is what has actually happened so far this month.';
  const note =
    field === 'p'
      ? 'A rough number is fine, and you can change it any time.'
      : kind === 'i'
        ? 'Count money that has already arrived this month. Your bank deposits will tell you.'
        : 'Count money already spent this month. Your bank or card statements will tell you.';
  return { ask, what, stage, note };
}

export class Budget {
  constructor() {
    this.reset();
  }
  reset() {
    this.cats = new Map(); // id -> {id,name,kind,order,deleted,u}
    this.vals = new Map(); // 'cat|month|field' -> cents|null
    this.valU = new Map(); // 'cat|month|field' -> when it was last changed
    this.keeps = new Map(); // 'cat|month|field' -> {on: 0|1, u}: "Keep for next months" switched on or off in that month
    this.keepMonths = new Map(); // 'cat|field' -> months that have a keep record, oldest first
    this.subs = new Map(); // 'cat|service|month' -> {n, v, u}: a service's monthly amount from that month on (v null: removed)
    this.subMonths = new Map(); // 'cat|service' -> months that have a service record, oldest first
    this.subKeys = new Map(); // cat -> Set of service keys it has ever had
  }

  /** Put one record into the budget. Returns false if it is not a valid record. */
  apply(rid, p) {
    if (!p || typeof p !== 'object') return false;
    if (p.t === 'cat') {
      if (!HEX32.test(rid) || typeof p.n !== 'string' || p.n.length > 40 || (p.k !== 'i' && p.k !== 'e') || !Number.isFinite(p.o)) return false;
      this.cats.set(rid, { id: rid, name: p.n, kind: p.k, order: p.o, deleted: !!p.x, u: stamp(p.u) });
      return true;
    }
    if (p.t === 'val') {
      if (!HEX32.test(p.c) || !MONTH_RE.test(p.m) || (p.f !== 'p' && p.f !== 'a')) return false;
      if (p.v !== null && !Number.isSafeInteger(p.v)) return false;
      const key = `${p.c}|${p.m}|${p.f}`;
      this.vals.set(key, p.v);
      this.valU.set(key, stamp(p.u));
      return true;
    }
    if (p.t === 'keep') {
      if (!HEX32.test(p.c) || !MONTH_RE.test(p.m) || (p.f !== 'p' && p.f !== 'a') || (p.on !== 0 && p.on !== 1)) return false;
      const key = `${p.c}|${p.m}|${p.f}`;
      if (!this.keeps.has(key)) {
        const list = this.keepMonths.get(`${p.c}|${p.f}`) ?? [];
        list.push(p.m);
        list.sort();
        this.keepMonths.set(`${p.c}|${p.f}`, list);
      }
      this.keeps.set(key, { on: p.on, u: stamp(p.u) });
      return true;
    }
    if (p.t === 'sub') {
      if (!HEX32.test(p.c) || typeof p.s !== 'string' || !SERVICE_KEY.test(p.s) || !MONTH_RE.test(p.m)) return false;
      if (typeof p.n !== 'string' || !p.n.trim() || p.n.length > 40) return false;
      if (p.v !== null && (!Number.isSafeInteger(p.v) || p.v < 0 || p.v > 99_999_999_999)) return false;
      const key = `${p.c}|${p.s}|${p.m}`;
      if (!this.subs.has(key)) {
        const list = this.subMonths.get(`${p.c}|${p.s}`) ?? [];
        list.push(p.m);
        list.sort();
        this.subMonths.set(`${p.c}|${p.s}`, list);
        if (!this.subKeys.has(p.c)) this.subKeys.set(p.c, new Set());
        this.subKeys.get(p.c).add(p.s);
      }
      this.subs.set(key, { n: p.n, v: p.v, u: stamp(p.u) });
      return true;
    }
    return false;
  }

  /** When anything in the budget last changed (ms), here or in a budget file brought in. 0 for an empty budget. */
  lastChange() {
    let t = 0;
    for (const c of this.cats.values()) t = Math.max(t, c.u);
    for (const u of this.valU.values()) t = Math.max(t, u);
    for (const k of this.keeps.values()) t = Math.max(t, k.u);
    for (const s of this.subs.values()) t = Math.max(t, s.u);
    return t;
  }
  /** True once any amount has been typed in (an empty new budget has nothing worth backing up yet). */
  hasNumbers() {
    for (const v of this.vals.values()) if (v !== null) return true;
    return this.subs.size > 0;
  }

  /** One service as it stands in this month: the latest record for it in this month or before. Null: never added by then. */
  serviceAt(cat, svc, month) {
    const months = this.subMonths.get(`${cat}|${svc}`);
    if (!months) return null;
    for (let i = months.length - 1; i >= 0; i--) {
      if (months[i] <= month) return { m: months[i], ...this.subs.get(`${cat}|${svc}|${months[i]}`) };
    }
    return null;
  }
  /** The services counted in this month (each stays from the month it was added until it is removed), by name. */
  services(cat, month) {
    const out = [];
    for (const s of this.subKeys.get(cat) ?? []) {
      const r = this.serviceAt(cat, s, month);
      if (r && r.v !== null) out.push({ s, n: r.n, v: r.v, from: r.m });
    }
    return out.sort((a, b) => a.n.localeCompare(b.n) || (a.s < b.s ? -1 : 1));
  }
  serviceTotal(cat, month) {
    return this.services(cat, month).reduce((t, x) => t + x.v, 0);
  }
  hasServices(cat) {
    return (this.subKeys.get(cat)?.size ?? 0) > 0;
  }
  /**
   * What a box adds up to: its own number (on Entertainment, the "Other" part) plus the services, which count in
   * both Planned and Spent. Null when there is neither.
   */
  amount(cat, month, field) {
    const own = this.get(cat, month, field);
    const list = this.services(cat, month);
    if (own === null && list.length === 0) return null;
    return (own ?? 0) + list.reduce((t, x) => t + x.v, 0);
  }

  /** The number typed (or brought in) for exactly this month, or null. Keep is not looked at. */
  own(cat, month, field) {
    const v = this.vals.get(`${cat}|${month}|${field}`);
    return v === undefined ? null : v;
  }
  has(cat, month, field) {
    return this.vals.has(`${cat}|${month}|${field}`);
  }

  /** The "Keep for next months" switch that applies in this month: the latest one set in this month or before it. */
  keepAt(cat, month, field) {
    const months = this.keepMonths.get(`${cat}|${field}`);
    if (!months) return null;
    for (let i = months.length - 1; i >= 0; i--) {
      if (months[i] <= month) return { m: months[i], on: this.keeps.get(`${cat}|${months[i]}|${field}`).on === 1 };
    }
    return null;
  }
  kept(cat, month, field) {
    return this.keepAt(cat, month, field)?.on === true;
  }

  /**
   * Which month the number shown for this month comes from: the month itself if it has its own number; otherwise,
   * while Keep is on, the latest earlier month (no earlier than when Keep was switched on) that has one. Null: none.
   */
  source(cat, month, field) {
    if (this.has(cat, month, field)) return month;
    const k = this.keepAt(cat, month, field);
    if (!k?.on) return null;
    for (let m = shiftMonth(month, -1); m >= k.m; m = shiftMonth(m, -1)) if (this.has(cat, m, field)) return m;
    return null;
  }

  /** The number shown for this month: its own, or the one Keep carries into it. Null when there is none. */
  get(cat, month, field) {
    const from = this.source(cat, month, field);
    return from === null ? null : this.own(cat, from, field);
  }

  categories(kind) {
    return [...this.cats.values()]
      .filter((c) => c.kind === kind && !c.deleted)
      .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1));
  }

  nextOrder(kind) {
    let max = -1;
    for (const c of this.cats.values()) if (c.kind === kind && c.order > max) max = c.order;
    return max + 1;
  }

  totals(month) {
    const t = { incomeP: 0, incomeA: 0, expenseP: 0, expenseA: 0 };
    for (const c of this.cats.values()) {
      if (c.deleted) continue;
      const p = this.amount(c.id, month, 'p') ?? 0;
      const a = this.amount(c.id, month, 'a') ?? 0;
      if (c.kind === 'i') {
        t.incomeP += p;
        t.incomeA += a;
      } else {
        t.expenseP += p;
        t.expenseA += a;
      }
    }
    return t;
  }
}

/* ------------------------------------------------------------------ budget files (export / import) */

/** Everything in the budget as plain data, ready to be locked into a budget file. Still only labels and numbers. */
export function exportData(budget, now = Date.now()) {
  const cats = [...budget.cats.values()].map((c) => ({ id: c.id, n: c.name, k: c.kind, o: c.order, x: c.deleted ? 1 : 0, u: c.u }));
  const vals = [];
  for (const [key, v] of budget.vals) {
    const [c, m, f] = key.split('|');
    if (budget.cats.has(c)) vals.push({ c, m, f, v, u: budget.valU.get(key) ?? 0 });
  }
  const keeps = [];
  for (const [key, k] of budget.keeps) {
    const [c, m, f] = key.split('|');
    if (budget.cats.has(c)) keeps.push({ c, m, f, on: k.on, u: k.u });
  }
  const subs = [];
  for (const [key, r] of budget.subs) {
    const [c, svc, m] = key.split('|');
    if (budget.cats.has(c)) subs.push({ c, s: svc, n: r.n, m, v: r.v, u: r.u });
  }
  return { v: 1, at: now, cats, vals, keeps, subs };
}

/** Checks the inside of a budget file and returns a clean copy. Throws if it is not a budget. */
export function cleanImport(data) {
  if (!data || typeof data !== 'object' || data.v !== 1 || !Array.isArray(data.cats) || !Array.isArray(data.vals)) {
    throw new Error('not a budget');
  }
  if (data.keeps !== undefined && !Array.isArray(data.keeps)) throw new Error('not a budget'); // files from before Repeat have none
  if (data.subs !== undefined && !Array.isArray(data.subs)) throw new Error('not a budget'); // nor from before services
  if (data.cats.length > 2000 || data.vals.length > 200000 || (data.keeps?.length ?? 0) > 200000 || (data.subs?.length ?? 0) > 200000) {
    throw new Error('too big');
  }
  const probe = new Budget();
  const cats = [];
  for (const c of data.cats) {
    if (!c || typeof c !== 'object') continue;
    if (probe.apply(c.id, { t: 'cat', n: c.n, k: c.k, o: c.o, x: c.x })) cats.push({ id: c.id, n: c.n, k: c.k, o: c.o, x: c.x ? 1 : 0, u: stamp(c.u) });
  }
  const vals = [];
  for (const r of data.vals) {
    if (!r || typeof r !== 'object') continue;
    if (probe.apply('', { t: 'val', c: r.c, m: r.m, f: r.f, v: r.v })) vals.push({ c: r.c, m: r.m, f: r.f, v: r.v, u: stamp(r.u) });
  }
  const keeps = [];
  for (const r of data.keeps ?? []) {
    if (!r || typeof r !== 'object') continue;
    if (probe.apply('', { t: 'keep', c: r.c, m: r.m, f: r.f, on: r.on })) keeps.push({ c: r.c, m: r.m, f: r.f, on: r.on, u: stamp(r.u) });
  }
  const subs = [];
  for (const r of data.subs ?? []) {
    if (!r || typeof r !== 'object') continue;
    if (probe.apply('', { t: 'sub', c: r.c, s: r.s, n: r.n, m: r.m, v: r.v })) subs.push({ c: r.c, s: r.s, n: r.n, m: r.m, v: r.v, u: stamp(r.u) });
  }
  return { v: 1, at: stamp(data.at), cats, vals, keeps, subs };
}

const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Works out what bringing in a budget file would change, without changing anything.
 * Rule: for every field, the copy that was changed most recently wins. Fields the file does not mention are left alone.
 * Items normally match by their id (both phones started from the same budget). If two phones were set up separately,
 * items with the same name are treated as the same item.
 * `lastShared` is when this phone last sent or brought in a file: a field changed on this phone since then, and changed
 * to something else in the file, is flagged `both` so the person can see it before agreeing.
 */
export function planMerge(budget, data, lastShared = 0) {
  const fileIds = new Set(data.cats.map((c) => c.id));
  const taken = new Set();
  const idMap = new Map(); // id in the file -> id on this phone
  const cats = [];
  const names = new Map(); // id on this phone -> name after the merge
  for (const c of budget.cats.values()) names.set(c.id, c.name);

  for (const c of data.cats) {
    const mine = budget.cats.get(c.id);
    if (mine) {
      idMap.set(c.id, c.id);
      taken.add(c.id);
      const differs = mine.name !== c.n || mine.kind !== c.k || mine.order !== c.o || mine.deleted !== !!c.x;
      if (differs && c.u > mine.u) {
        const change = c.x && !mine.deleted ? 'removed' : !c.x && mine.deleted ? 'added' : mine.name !== c.n ? 'renamed' : 'moved';
        cats.push({ id: c.id, payload: catPayload(c.n, c.k, c.o, !!c.x, c.u), change, name: c.n, was: mine.name });
        names.set(c.id, c.n);
      }
      continue;
    }
    if (c.x) continue; // an item that was removed there and never existed here
    const twin = [...budget.cats.values()].find((m) => !m.deleted && m.kind === c.k && sameName(m.name, c.n) && !fileIds.has(m.id) && !taken.has(m.id));
    if (twin) {
      idMap.set(c.id, twin.id);
      taken.add(twin.id);
      continue;
    }
    idMap.set(c.id, c.id);
    cats.push({ id: c.id, payload: catPayload(c.n, c.k, c.o, false, c.u), change: 'added', name: c.n });
    names.set(c.id, c.n);
  }

  const kindOf = (c, fileId) => budget.cats.get(c)?.kind ?? data.cats.find((x) => x.id === fileId)?.k ?? 'e';
  const vals = [];
  const quiet = []; // saved but not listed: they change no number shown today, and keep later months the same as in the file
  let kept = 0;
  for (const r of data.vals) {
    const c = idMap.get(r.c);
    if (!c) continue;
    const key = `${c}|${r.m}|${r.f}`;
    const has = budget.vals.has(key);
    const mine = has ? budget.vals.get(key) : null;
    if (has && mine === r.v) continue;
    const mineU = has ? budget.valU.get(key) ?? 0 : -1;
    if (r.u <= mineU) {
      if (mine !== null) kept++;
      continue;
    }
    const payload = valPayload(c, r.m, r.f, r.v, r.u);
    const shown = budget.get(c, r.m, r.f); // this month's own number here, or the one Keep carries into it
    if (!has && shown === r.v) {
      quiet.push({ c, m: r.m, f: r.f, payload });
      continue;
    }
    vals.push({
      c, m: r.m, f: r.f, kind: kindOf(c, r.c),
      name: names.get(c) ?? '',
      from: shown,
      to: r.v,
      both: mine !== null && mineU > lastShared,
      payload,
    });
  }
  vals.sort((a, b) => (a.m < b.m ? 1 : a.m > b.m ? -1 : 0) || a.name.localeCompare(b.name) || (a.f < b.f ? 1 : -1));

  // "Keep for next months" switches: the one changed most recently wins, like the amounts.
  const keeps = [];
  const quietKeeps = [];
  for (const r of data.keeps ?? []) {
    const c = idMap.get(r.c);
    if (!c) continue;
    const mine = budget.keeps.get(`${c}|${r.m}|${r.f}`);
    if (mine && (mine.on === r.on || r.u <= mine.u)) continue;
    const payload = keepPayload(c, r.m, r.f, r.on, r.u);
    if (!mine && budget.kept(c, r.m, r.f) === (r.on === 1)) {
      quietKeeps.push({ c, m: r.m, f: r.f, payload });
      continue;
    }
    keeps.push({ c, m: r.m, f: r.f, kind: kindOf(c, r.c), name: names.get(c) ?? '', on: r.on === 1, payload });
  }
  keeps.sort((a, b) => (a.m < b.m ? 1 : a.m > b.m ? -1 : 0) || a.name.localeCompare(b.name) || (a.f < b.f ? 1 : -1));

  // Services on Entertainment: each record (one service, from one month on) is newest-wins too.
  const subs = [];
  const quietSubs = [];
  for (const r of data.subs ?? []) {
    const c = idMap.get(r.c);
    if (!c) continue;
    const mine = budget.subs.get(`${c}|${r.s}|${r.m}`);
    if (mine && ((mine.v === r.v && mine.n === r.n) || r.u <= mine.u)) continue;
    const payload = subPayload(c, r.s, r.n, r.m, r.v, r.u);
    const now = budget.serviceAt(c, r.s, r.m);
    const from = now ? now.v : null;
    if (!mine && from === r.v && (!now || now.n === r.n)) {
      quietSubs.push({ c, s: r.s, m: r.m, payload });
      continue;
    }
    subs.push({ c, s: r.s, m: r.m, name: names.get(c) ?? '', service: r.n, from, to: r.v, payload });
  }
  subs.sort((a, b) => (a.m < b.m ? 1 : a.m > b.m ? -1 : 0) || a.service.localeCompare(b.service));
  return { cats, vals, keeps, subs, quiet, quietKeeps, quietSubs, kept, total: cats.length + vals.length + keeps.length + subs.length };
}

/* ------------------------------------------------------------------ backup reminder (web version) */
// In a browser the budget lives in the browser's storage for the site, which "clear site data" erases. So the web
// version reminds people to save a budget file (it is also the backup): right away if none was ever saved, and once
// the last one is more than a week old and the budget has changed since. "Later" puts it off for three days.
export const DAY = 24 * 60 * 60 * 1000;
export const BACKUP_DAYS = 7;
export const BACKUP_LATER_DAYS = 3;

/** 'never' (no backup file saved yet), 'stale' (an old one, with changes since) or null (nothing to say). */
export function backupReminder({ hasNumbers, lastChange, saved = 0, later = 0, now = Date.now() }) {
  if (!hasNumbers || !lastChange || now < later) return null;
  if (!saved) return 'never';
  return lastChange > saved && now - saved > BACKUP_DAYS * DAY ? 'stale' : null;
}

/* ------------------------------------------------------------------ demo mode */
// A made-up budget for people reviewing the app: the last three months, with believable numbers.
// p / a: one number = set in the first month with Repeat monthly on; a list = [two months ago, last month, this month].
const DEMO = {
  'Paycheck 1': { k: 'i', p: 385000, a: [385000, 385000, 192500] },
  'Paycheck 2': { k: 'i', p: [240000, 240000, 240000], a: [240000, 240000, 120000] },
  'Other income': { k: 'i', p: [15000, 15000, 15000], a: [18000, 9000, null] },
  'Rent or mortgage': { k: 'e', p: 145000, a: 145000 },
  Electricity: { k: 'e', p: [14000, 14000, 14000], a: [15212, 12862, null] },
  'Water and gas': { k: 'e', p: [8500, 8500, 8500], a: [9120, 7980, null] },
  'Phone and internet': { k: 'e', p: 16000, a: [16000, 16000, 16000] },
  Groceries: { k: 'e', p: [75000, 75000, 75000], a: [79344, 71210, 41238] },
  'Car payment': { k: 'e', p: 38900, a: 38900 },
  'Gas and car care': { k: 'e', p: [22000, 22000, 22000], a: [24510, 19875, 9640] },
  Insurance: { k: 'e', p: 21000, a: 21000 },
  'Dining out': { k: 'e', p: [15000, 15000, 15000], a: [16820, 12245, 18275] },
  Entertainment: {
    k: 'e', p: [4000, 4000, 4000], a: [3150, 5400, 1800],
    services: [['netflix', 'Netflix', 1799], ['disney-plus', 'Disney+', 1199], ['spotify', 'Spotify', 1199]],
  },
  Savings: { k: 'e', p: [40000, 40000, 40000], a: [40000, 40000, null] },
  Other: { k: 'e', p: [10000, 10000, 10000], a: [6420, 11380, 3500] },
};

/** The records of the demo budget, ending in `month`. Items get ids from newId(); the rest are found by label. */
export function demoRecords(month, newId, u = Date.now()) {
  const months = [shiftMonth(month, -2), shiftMonth(month, -1), month];
  const out = [];
  const order = { i: 0, e: 0 };
  for (const [name, d] of Object.entries(DEMO)) {
    const id = newId();
    out.push({ id, payload: catPayload(name, d.k, order[d.k]++, false, u) });
    for (const f of ['p', 'a']) {
      const v = d[f];
      if (Array.isArray(v)) {
        v.forEach((cents, i) => {
          if (cents !== null) out.push({ label: valLabel(id, months[i], f), payload: valPayload(id, months[i], f, cents, u) });
        });
      } else if (v != null) {
        out.push({ label: valLabel(id, months[0], f), payload: valPayload(id, months[0], f, v, u) });
        out.push({ label: keepLabel(id, months[0], f), payload: keepPayload(id, months[0], f, true, u) });
      }
    }
    for (const [key, n, cents] of d.services ?? []) out.push({ label: subLabel(id, key, months[0]), payload: subPayload(id, key, n, months[0], cents, u) });
  }
  return out;
}

/** Every record that bringing in a budget file writes: items by their own id, amounts and Keep switches by label. */
export function planRecords(plan) {
  const out = [];
  for (const c of plan.cats) out.push({ id: c.id, payload: c.payload });
  for (const v of [...plan.vals, ...(plan.quiet ?? [])]) out.push({ label: valLabel(v.c, v.m, v.f), payload: v.payload });
  for (const k of [...(plan.keeps ?? []), ...(plan.quietKeeps ?? [])]) out.push({ label: keepLabel(k.c, k.m, k.f), payload: k.payload });
  for (const x of [...(plan.subs ?? []), ...(plan.quietSubs ?? [])]) out.push({ label: subLabel(x.c, x.s, x.m), payload: x.payload });
  return out;
}

/**
 * The records that switching "Keep for next months" on or off for one box in one month writes.
 * Switching it off leaves that month showing the number it shows now; only the months after it stop getting it.
 */
export function keepRecords(budget, cat, month, field, on, u = Date.now()) {
  const out = [];
  if (!on && !budget.has(cat, month, field)) {
    const shown = budget.get(cat, month, field);
    if (shown !== null) out.push({ label: valLabel(cat, month, field), payload: valPayload(cat, month, field, shown, u) });
  }
  out.push({ label: keepLabel(cat, month, field), payload: keepPayload(cat, month, field, on, u) });
  return out;
}
