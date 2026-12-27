'use strict';

/* ============================================================
   SETTINGS
   (Supabase → your project → Project Settings → API)
   ============================================================ */
const CONFIG = {
  SUPABASE_URL: 'https://gqqqgwawkuomfpydvakl.supabase.co',
  SUPABASE_ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImdxcXFnd2F3a3VvbWZweWR2YWtsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODE5MTAxOTMsImV4cCI6MjA5NzQ4NjE5M30.xcr6YXXoIhcPr6VViGHfa6uJ9LXHYP4Zo3e-_IZjK-Y',
  // Payment details live in Supabase (Settings page), not in this public file.
};

const RECEIPT_PROMPT = `Read this receipt photo and reply with ONLY JSON (no other text) in exactly this format:
{"items":[{"name":"Item name","price":0.00}],"subtotal":0.00,"tax":0.00,"tip":0.00,"fees":0.00,"discount":0.00,"total":0.00}

Rules:
- price = the line total for that item, in dollars.
- If a line has a quantity above 1 (for example "2 Beer 12.00"), list each one separately with its share of the price: {"name":"Beer","price":6.00},{"name":"Beer","price":6.00}.
- Do not include subtotal, total, tax, tip, fee, discount or payment lines in items.
- tax = total tax in dollars (0 if none).
- tip = tip or gratuity in dollars (0 if none).
- fees = service charges, delivery or other fees in dollars (0 if none).
- discount = total discounts or coupons in dollars, as a positive number (0 if none).
- subtotal and total = exactly as printed on the receipt (0 if not shown).`;

/* ============================================================ */

const $app = document.getElementById('app');
const $toast = document.getElementById('toast');
const $undo = document.getElementById('undo');
const $overlay = document.getElementById('overlay');
const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
const sleep = (ms) => new Promise((r) => setTimeout(r, reducedMotion() ? 0 : ms));
const configured = !CONFIG.SUPABASE_URL.includes('YOUR-') && !CONFIG.SUPABASE_ANON_KEY.includes('YOUR-');
const sb = configured && window.supabase
  ? window.supabase.createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_ANON_KEY)
  : null;

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};

// Server data
const S = { settings: null, hostBills: null, billId: null, hostKey: null, meId: null, bill: null, items: [], people: [], claims: [], error: null };
// Screen-only state
const ui = {
  tab: 'items', activePerson: null, openPerson: null, openOnly: false,
  draftName: '', draftPrice: '', importText: '', importOpen: null, manualPaste: false, editingTitle: false, showDetails: false,
  newPerson: '', joinName: '', pin: '', hostName: '', showPin: false,
  editing: null, editName: '', editPrice: '', editQty: '1',
  qrOpen: false, busy: false, previewAccent: null, accentHex: '', moreOpen: false,
  expanded: new Set(), renaming: null, renameText: '', focusTitle: false,
  view: 'home', dupOf: null, merging: false, hideCheck: false,
};
const pendingBillDeletes = new Set();

/* ---------- accent color ---------- */
const DEFAULT_ACCENT = '#2f5d50';
const SWATCHES = ['#2f5d50', '#26415e', '#b5573b', '#6b3f5e', '#8a6d2f', '#2b2a27'];
const HEX = /^#[0-9a-f]{6}$/i;
const hexToRgb = (h) => { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
const luminance = ([r, g, b]) => {
  const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
const mixWhite = (h, t) => '#' + hexToRgb(h).map((v) => Math.round(v + (255 - v) * t).toString(16).padStart(2, '0')).join('');
const mixBlack = (h, t) => '#' + hexToRgb(h).map((v) => Math.round(v * (1 - t)).toString(16).padStart(2, '0')).join('');

// Light / dark: each phone remembers its own choice; otherwise follows the phone's setting
function isDark() {
  const t = store.get('bs_theme');
  if (t === 'dark') return true;
  if (t === 'light') return false;
  return !!window.matchMedia?.('(prefers-color-scheme: dark)').matches;
}
function applyTheme() {
  const t = store.get('bs_theme');
  if (t) document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
  for (const m of document.querySelectorAll('meta[name="theme-color"]')) {
    m.removeAttribute('media');
    m.setAttribute('content', isDark() ? '#121211' : '#f7f5f2');
  }
}
function normalizeHex(v) {
  let h = String(v || '').trim();
  if (!h.startsWith('#')) h = '#' + h;
  if (/^#[0-9a-f]{3}$/i.test(h)) h = '#' + [...h.slice(1)].map((c) => c + c).join('');
  return HEX.test(h) ? h.toLowerCase() : null;
}
function currentAccent() {
  if (ui.previewAccent) return ui.previewAccent;
  if (ui.accentLock && Date.now() < ui.accentLock.until) return ui.accentLock.hex;
  if (HEX.test(S.settings?.accent || '')) return S.settings.accent;
  if (HEX.test(S.bill?.accent || '')) return S.bill.accent;
  const pref = store.get('bs_accent');
  return HEX.test(pref || '') ? pref : DEFAULT_ACCENT;
}
// Accent = "you can tap this". Text on it flips between white and dark for contrast.
function applyAccent() {
  const base = currentAccent();
  let h = base;
  const dark = isDark();
  if (dark && luminance(hexToRgb(h)) < 0.2) h = mixWhite(h, 0.45);
  const L = luminance(hexToRgb(h));
  const on = (L + 0.05) / 0.06 > 1.05 / (L + 0.05) ? '#1a1a18' : '#ffffff'; // whichever reads better
  const root = document.documentElement.style;
  root.setProperty('--primary', h);
  root.setProperty('--on-primary', on);
  // Accent used as text/lines must stand out from the background (4.5:1)
  let ink = base;
  for (let t = 0.1; t <= 0.9; t += 0.1) {
    const Li = luminance(hexToRgb(ink));
    if (dark ? Li >= 0.22 : Li <= 0.16) break;
    ink = dark ? mixWhite(base, t) : mixBlack(base, t);
  }
  root.setProperty('--ink', ink);
}
window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => { applyTheme(); applyAccent(); if (typeof render === 'function') render(); });

/* ---------- icons (thin line) ---------- */
const ICON = {
  back: '<path d="m15 18-6-6 6-6"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  qr: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM21 14v.01M14 21h.01M17 21h4v-4"/>',
  camera: '<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/>',
  clipboard: '<rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>',
  message: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
  receipt: '<path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z"/><path d="M16 8H8M16 12H8M13 16H8"/>',
  undo: '<path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  share: '<path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><path d="m16 6-4-4-4 4M12 2v13"/>',
  bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
  lock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  gear: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
  pencil: '<path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/>',
  eraser: '<path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"/><path d="M22 21H7M5 11l9 9"/>',
};
const ic = (n, cls = '') => `<svg class="ic ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[n]}</svg>`;

/* ---------- helpers ---------- */
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const money = (n) => (n < -0.004 ? '-' : '') + '$' + Math.abs(round2(n)).toFixed(2);
const isHost = () => !!S.hostKey;
const rawTitle = (t) => { const x = (t || '').trim(); return x === 'Bill' ? '' : x; };
const billTitle = (t = S.bill?.title) => rawTitle(t) || 'Untitled bill';
const isOpen = () => S.bill?.status === 'open';
const personOf = (id) => S.people.find((p) => p.id === id);
const nameOf = (id) => personOf(id)?.name || '?';
const guestLink = () => `${location.origin}${location.pathname}?b=${S.billId}`;
const zelleIsEmail = () => pay().zellePhone.includes('@');
const zelleCopy = () => (zelleIsEmail() ? pay().zellePhone : pay().zellePhone.replace(/\D/g, ''));
const initials = (name) => esc((String(name).trim()[0] || '?').toUpperCase());
const needsSql = (e) => /could not find|column .* does not exist|schema cache/i.test(e?.message || '');

function randId(len) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const a = new Uint32Array(len);
  crypto.getRandomValues(a);
  return Array.from(a, (x) => chars[x % chars.length]).join('');
}
function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

let toastTimer;
function toast(msg) {
  $toast.textContent = msg;
  $toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $toast.classList.remove('show'), 2400);
}
function showErr(e) {
  console.error(e);
  if (needsSql(e)) toast('Run the latest Supabase SQL to turn this on');
  else toast(e?.message ? `Error: ${e.message}` : 'Something went wrong');
}

/* Undo: the action happens right away; the bar offers a few seconds to take it back */
let undoTimer = null;
let pendingUndo = null;
function finishUndo(run) {
  clearTimeout(undoTimer);
  const p = pendingUndo;
  pendingUndo = null;
  $undo.classList.remove('show');
  if (p) Promise.resolve(run === 'undo' ? p.undo?.() : p.commit?.()).catch(showErr);
}
function offerUndo(msg, undo, commit) {
  if (pendingUndo) finishUndo('commit');
  pendingUndo = { undo, commit };
  $undo.innerHTML = `<span>${esc(msg)}</span><button data-action="undo">${ic('undo')} Undo</button>`;
  $undo.classList.add('show');
  undoTimer = setTimeout(() => finishUndo('commit'), 5000);
}

async function copy(text, msg) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch { /* ignore */ }
    ta.remove();
  }
  toast(msg || 'Copied');
}
async function share(data) {
  if (navigator.share) {
    try { await navigator.share(data); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  copy([data.text, data.url].filter(Boolean).join('\n'), 'Copied — paste it in a text');
}

/* Bills this browser started (fallback when not logged in with the PIN) */
function getRecent() {
  try { return JSON.parse(store.get('bs_recent') || '[]').filter((r) => store.get('bs_host_' + r.id)); } catch { return []; }
}
function saveRecent(list) { store.set('bs_recent', JSON.stringify(list.slice(0, 10))); }
function addRecent(id, title) { saveRecent([{ id, title, at: Date.now() }, ...getRecent().filter((r) => r.id !== id)]); }
function renameRecent(id, title) { saveRecent(getRecent().map((r) => (r.id === id ? { ...r, title } : r))); }

/* ---------- grouping ---------- */
const itemById = (id) => S.items.find((i) => i.id === id);

// Same name + same price = one group with a quantity. Each unit is still its own row in the database.
function groups() {
  const m = new Map();
  for (const it of S.items) {
    const key = it.name.trim().toLowerCase() + '|' + num(it.price).toFixed(2);
    if (!m.has(key)) m.set(key, { key, name: it.name.trim(), price: num(it.price), units: [] });
    m.get(key).units.push(it);
  }
  return [...m.values()].map((g) => ({ ...g, credit: g.price < 0, splitAll: g.price < 0 || g.units.every((u) => u.split_all) }));
}
const groupByKey = (k) => groups().find((g) => g.key === k);

// Who has a unit: everyone for "split with everyone" items and coupons, otherwise whoever tapped it
const isCredit = (it) => num(it?.price) < 0;
function claimersOf(unitId) {
  const it = itemById(unitId);
  if (it?.split_all || isCredit(it)) return S.people.map((p) => p.id);
  return S.claims.filter((c) => c.item_id === unitId && personOf(c.person_id)).map((c) => c.person_id);
}

function groupShares(g) {
  const shares = new Map();
  let open = 0;
  for (const u of g.units) {
    const ids = claimersOf(u.id);
    if (!ids.length) open++;
    for (const id of ids) shares.set(id, (shares.get(id) || 0) + 1 / ids.length);
  }
  return { shares, open };
}
function shareLabel(n) {
  const r = Math.round(n * 100) / 100;
  if (Math.abs(r - Math.round(r)) < 0.01) return Math.round(r) === 1 ? '' : ` ×${Math.round(r)}`;
  const whole = Math.floor(r);
  const frac = { '0.50': '½', '0.33': '⅓', '0.25': '¼', '0.67': '⅔', '0.75': '¾' }[(r - whole).toFixed(2)];
  return frac ? ` ${whole || ''}${frac}` : ` ×${r}`;
}

/* ---------- money math ---------- */
function calc() {
  const b = S.bill || {};
  const subtotal = S.items.reduce((s, i) => s + num(i.price), 0);
  // Coupons / negative lines act like a discount: taken off everyone in proportion to what they ordered
  const credits = -S.items.filter(isCredit).reduce((s, i) => s + num(i.price), 0);
  const positive = subtotal + credits;
  const part = (type, v) => (type === 'percent' ? (subtotal * num(v)) / 100 : num(v));
  const tax = part(b.tax_type, b.tax_value);
  const tip = part(b.tip_type, b.tip_value);
  const fee = part(b.fee_type, b.fee_value);
  const disc = part(b.disc_type, b.disc_value) + credits;

  const byItem = {};
  for (const it of S.items) byItem[it.id] = claimersOf(it.id);

  const persons = {};
  for (const p of S.people) persons[p.id] = { person: p, lines: [], sub: 0, tax: 0, tip: 0, fee: 0, disc: 0, total: 0 };

  const unassigned = [];
  for (const it of S.items) {
    if (isCredit(it)) continue; // handled with the discount
    const ids = byItem[it.id];
    if (!ids.length) { unassigned.push(it); continue; }
    const share = num(it.price) / ids.length;
    for (const id of ids) {
      persons[id].lines.push({ item: it, amount: share, split: ids.length });
      persons[id].sub += share;
    }
  }

  for (const r of Object.values(persons)) {
    const f = positive ? r.sub / positive : 0;
    r.tax = tax * f; r.tip = tip * f; r.fee = fee * f; r.disc = disc * f;
    let t = round2(r.sub + r.tax + r.tip + r.fee - r.disc);
    if (b.rounding === 'person' && r.sub > 0) {
      const up = Math.ceil(t - 0.0001);
      r.tip += up - t;
      t = up;
    }
    r.total = t;
  }

  // Exact pennies: when everything is assigned, hand leftover cents to the largest remainders
  // so everyone's shares add up to the bill exactly.
  const list = Object.values(persons).filter((r) => r.sub > 0);
  if (!unassigned.length && b.rounding !== 'person' && list.length) {
    const exact = list.map((r) => r.sub + r.tax + r.tip + r.fee - r.disc);
    const cents = exact.map((e) => Math.floor(e * 100 + 1e-6));
    let left = Math.round((positive + tax + tip + fee - disc) * 100) - cents.reduce((s, c) => s + c, 0);
    const order = exact.map((e, i) => [e * 100 - cents[i], i]).sort((x, y) => y[0] - x[0]);
    for (let k = 0; left > 0 && order.length; k = (k + 1) % order.length, left--) cents[order[k][1]]++;
    list.forEach((r, i) => { const t = cents[i] / 100; r.tip += t - round2(r.sub + r.tax + r.tip + r.fee - r.disc); r.total = t; });
  }
  const collected = Object.values(persons).reduce((s, r) => s + r.total, 0);
  const owing = Object.values(persons).filter((r) => !r.person.is_host && r.total > 0);
  const unpaid = owing.filter((r) => !r.person.paid);
  return {
    subtotal: positive, tax, tip, fee, disc, credits, total: positive + tax + tip + fee - disc, collected, byItem, persons, unassigned,
    owing, unpaid, stillOwed: unpaid.reduce((s, r) => s + r.total, 0),
  };
}

// Person's lines merged: "2× Cheeseburger", "Nachos ÷4"
function personLines(r) {
  const agg = new Map();
  for (const l of r.lines) {
    const k = `${l.item.name.trim().toLowerCase()}|${num(l.item.price).toFixed(2)}|${l.split}`;
    const a = agg.get(k) || { name: l.item.name.trim(), split: l.split, count: 0, amount: 0 };
    a.count++; a.amount += l.amount;
    agg.set(k, a);
  }
  return [...agg.values()];
}
const lineLabel = (a) => `${a.count > 1 ? a.count + '× ' : ''}${a.name}`;

function parseReceipt(text) {
  const t = String(text)
    .replace(/```(?:json)?/gi, '')
    .replace(/[\u201C\u201D\u201E\u201F\u2033\u00AB\u00BB]/g, '"') // curly double quotes (iPhone Smart Punctuation)
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")               // curly single quotes
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')                    // invisible zero-width characters
    .replace(/[\u00A0\u2007\u202F]/g, ' ')                          // non-breaking spaces
    .replace(/,\s*([}\]])/g, '$1')                                  // trailing commas
    .trim();
  const field = (k) => (t.match(new RegExp(`"${k}"\\s*:\\s*"?\\$?\\s*(-?\\d+(?:\\.\\d+)?)`, 'i')) || [])[1];

  // 1) Strict JSON
  let j = null;
  const a = t.indexOf('{');
  const z = t.lastIndexOf('}');
  if (a >= 0 && z > a) { try { j = JSON.parse(t.slice(a, z + 1)); } catch { j = null; } }

  // 2) Forgiving scan for when phone copy drops brackets or mangles the format
  if (!j || !Array.isArray(j.items)) {
    const priceRe = /"price"\s*:\s*"?\$?\s*(-?\d+(?:\.\d+)?)/i;
    const nameRe = /"name"\s*:\s*"((?:[^"\\]|\\.)*)"/i;
    const found = [];
    for (const obj of t.match(/\{[^{}]*\}/g) || []) {
      const n = obj.match(nameRe);
      const p = obj.match(priceRe);
      if (n && p) found.push({ name: n[1].replace(/\\"/g, '"'), price: p[1] });
    }
    j = { items: found, tax: field('tax'), tip: field('tip'), fees: field('fees'), discount: field('discount'), subtotal: field('subtotal'), total: field('total') };
  }

  const clean = (v) => round2(num(String(v ?? '').replace(/[$,\s]/g, '')));
  const items = j.items
    .map((x) => ({ name: String(x.name ?? '').trim().slice(0, 80), price: clean(x.price) }))
    .filter((x) => x.name && x.price !== 0);
  if (!items.length) throw new Error('No items found');
  return { items, tax: clean(j.tax), tip: clean(j.tip), fees: clean(j.fees ?? j.fee), discount: Math.abs(clean(j.discount)), subtotal: clean(j.subtotal), total: clean(j.total) };
}

const pay = () => ({
  venmo: (S.settings?.venmo_user || '').trim(),
  zelleName: (S.settings?.zelle_name || '').trim(),
  zellePhone: (S.settings?.zelle_phone || '').trim(),
});
async function loadSettings() {
  if (!sb) return;
  const { data, error } = await sb.from('bill_settings').select('*').eq('id', 1).maybeSingle();
  if (!error && data) { S.settings = data; render(); }
}
// Venmo's app link fills in the amount on phones; the web link is the fallback (computers, no app)
const venmoAppLink = (amount, note) =>
  `venmo://paycharge?txn=pay&recipients=${encodeURIComponent(pay().venmo)}&amount=${amount.toFixed(2)}&note=${encodeURIComponent(note)}`;
const isPhone = () => /iphone|ipad|ipod|android/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const payNote = () => rawTitle(S.bill?.title) || 'Bill';
const venmoLink = (amount, note) =>
  `https://venmo.com/u/${encodeURIComponent(pay().venmo)}?txn=pay&amount=${amount.toFixed(2)}&note=${encodeURIComponent(note)}`;

/* ---------- data ---------- */
let lastLoadSig = '';
async function load() {
  const id = S.billId;
  if (!id || !sb) return;
  const [b, i, p, c] = await Promise.all([
    sb.from('bill_bills').select('*').eq('id', id).maybeSingle(),
    sb.from('bill_items').select('*').eq('bill_id', id).order('position').order('id'),
    sb.from('bill_people').select('*').eq('bill_id', id).order('created_at'),
    sb.from('bill_claims').select('*').eq('bill_id', id),
  ]);
  if (id !== S.billId) return; // navigated away meanwhile
  const err = b.error || i.error || p.error || c.error;
  if (err) throw err;
  const sig = JSON.stringify([b.data, i.data, p.data, c.data]);
  if (sig === lastLoadSig && S.bill) return; // nothing changed: leave the screen (and the keyboard) alone
  lastLoadSig = sig;
  if (!b.data) { S.error = 'notfound'; S.bill = null; render(); return; }
  const wasOpen = S.bill && S.bill.status === 'open';
  S.bill = b.data;
  S.items = (i.data || []).map((x) => ({ ...x, price: num(x.price) }));
  S.people = (p.data || []).sort((x, y) => (y.is_host ? 1 : 0) - (x.is_host ? 1 : 0));
  S.claims = c.data || [];
  S.error = null;
  if (ui.activePerson && !personOf(ui.activePerson)) ui.activePerson = null;
  // Host in a new browser: recognize their own person on the bill
  if (isHost() && !personOf(S.meId)) {
    const hp = S.people.find((x) => x.is_host);
    if (hp) { S.meId = hp.id; store.set('bs_me_' + id, hp.id); if (!ui.activePerson) ui.activePerson = hp.id; }
  }
  renderRemote();
}

// Host login: the PIN unlocks every bill (and its host key) in any browser
// Checks the PIN (5 wrong tries locks it for 15 minutes). Returns 'ok', 'wrong', 'locked' or 'old' (before the latest SQL).
let pinLockWait = 0;
async function pinLogin(pin) {
  const { data, error } = await sb.rpc('bill_pin_login', { p_pin: pin });
  if (error) return needsSql(error) ? 'old' : 'error';
  pinLockWait = data?.wait || 0;
  return data?.ok ? 'ok' : data?.locked ? 'locked' : 'wrong';
}
const lockedMsg = () => `Too many tries — wait ${Math.max(1, Math.ceil(pinLockWait / 60))} min`;
async function loadHostBills(pin) {
  pin = (pin || store.get('bs_pin') || '').trim();
  if (!pin || !sb) return false;
  const login = await pinLogin(pin);
  if (login === 'wrong') { store.del('bs_pin'); S.hostBills = null; ui.pinMsg = 'Wrong PIN — try again'; return false; }
  if (login === 'locked') { ui.pinMsg = lockedMsg(); return false; }
  if (login === 'error') return false;
  const { data, error } = await sb.rpc('bill_host_bills', { p_pin: pin });
  if (error) {
    if (/wrong host pin/i.test(error.message)) { store.del('bs_pin'); S.hostBills = null; }
    else console.error(error);
    return false;
  }
  store.set('bs_pin', pin);
  S.hostBills = data || [];
  for (const b of S.hostBills) store.set('bs_host_' + b.bill_id, b.host_key);
  return true;
}

let refreshTimer;
// Used after local changes, failures and live updates: always redraws from the server's copy
function refreshSoon() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => { lastLoadSig = ''; load().catch(() => {}); }, 200);
}

let channel = null;
function subscribe() {
  if (!sb) return;
  if (channel) { sb.removeChannel(channel); channel = null; }
  if (!S.billId) return;
  const id = S.billId;
  channel = sb.channel('bill-' + id);
  for (const table of ['bill_items', 'bill_people', 'bill_claims']) {
    channel.on('postgres_changes', { event: 'INSERT', schema: 'public', table, filter: `bill_id=eq.${id}` }, refreshSoon);
    channel.on('postgres_changes', { event: 'UPDATE', schema: 'public', table, filter: `bill_id=eq.${id}` }, refreshSoon);
    channel.on('postgres_changes', { event: 'DELETE', schema: 'public', table }, (p) => {
      const o = p.old || {};
      const mine = table === 'bill_claims' ? S.items.some((x) => x.id === o.item_id) || S.people.some((x) => x.id === o.person_id)
        : table === 'bill_people' ? S.people.some((x) => x.id === o.id) : S.items.some((x) => x.id === o.id);
      if (mine || !Object.keys(o).length) refreshSoon();
    });
  }
  channel.on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'bill_bills', filter: `id=eq.${id}` }, refreshSoon);
  channel.on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'bill_bills' }, (p) => { if (!p.old?.id || p.old.id === id) refreshSoon(); });
  channel.subscribe();
}

// Safety net in case the live connection drops (phones sleep, etc.)
setInterval(() => { if (S.billId && document.visibilityState === 'visible') load().catch(() => {}); }, 15000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.billId) refreshSoon(); });

async function hostRpc(fn, args) {
  const { error } = await sb.rpc(fn, { p_bill: S.billId, p_key: S.hostKey, ...args });
  if (error) { showErr(error); refreshSoon(); return false; }
  return true;
}
let accentSaveTimer;
async function saveAccent(hex) {
  const h = normalizeHex(hex);
  if (!h) return;
  clearTimeout(accentSaveTimer);
  ui.previewAccent = null; ui.accentHex = '';
  ui.accentLock = { hex: h, until: Date.now() + 6000 };
  store.set('bs_accent', h);
  if (S.settings) S.settings.accent = h;
  render();
  await saveSettings({ accent: h });
}
async function saveSettings(patch) {
  const pin = store.get('bs_pin');
  if (!pin) return;
  S.settings = { ...(S.settings || {}), ...patch };
  const { data, error } = await sb.rpc('bill_save_settings', { p_pin: pin, p_patch: patch });
  if (error) showErr(error);
  else if (data === 'wrong_pin') toast('Couldn’t save — PIN not accepted (too many tries?)');
}
async function updateBill(patch) {
  Object.assign(S.bill, patch);
  render();
  return hostRpc('bill_update', { p_patch: patch });
}
async function addPerson(name, extra = {}) {
  const id = uuid();
  const p = { id, bill_id: S.billId, name: name.slice(0, 40), created_at: new Date().toISOString(), done: false, paid: false, is_host: false, ...extra };
  S.people.push(p);
  render();
  const { error } = await sb.from('bill_people').insert({ id, bill_id: S.billId, name: p.name, ...extra });
  if (error) {
    S.people = S.people.filter((x) => x.id !== id);
    showErr(error);
    render();
    return null;
  }
  return p;
}
async function setPersonFlags(pid, patch) {
  const p = personOf(pid);
  if (!p) return;
  Object.assign(p, patch);
  render();
  const { error } = await sb.from('bill_people').update(patch).eq('id', pid);
  if (error) { showErr(error); refreshSoon(); }
}
async function addClaim(itemId, pid) {
  const g = groups().find((x) => x.units.some((u) => u.id === itemId));
  if (g) ui.flash = { attr: 'row', key: g.key };
  if (S.claims.some((c) => c.item_id === itemId && c.person_id === pid)) { render(); return; }
  S.claims.push({ bill_id: S.billId, item_id: itemId, person_id: pid });
  render();
  const { error } = await sb.from('bill_claims').insert({ bill_id: S.billId, item_id: itemId, person_id: pid });
  if (error) { showErr(error); refreshSoon(); }
}
// Takes an open unit of a dish through the server (one phone at a time). Falls back to a plain claim before the latest SQL.
async function takeUnit(g, preferId, pid, exact = false) {
  const order = [preferId, ...g.units.map((u) => u.id).filter((id) => id !== preferId)];
  const { data, error } = await sb.rpc('bill_take_unit', { p_bill: S.billId, p_units: exact ? [preferId] : order, p_person: pid });
  if (error) { if (needsSql(error)) return addClaim(preferId, pid); showErr(error); refreshSoon(); return; }
  if (!data) { render(); toast('Someone just took that one — tap a name to split it'); refreshSoon(); return; }
  ui.flash = { attr: 'row', key: g.key };
  if (!S.claims.some((c) => c.item_id === data && c.person_id === pid)) S.claims.push({ bill_id: S.billId, item_id: data, person_id: pid });
  render();
}
async function removeClaim(itemId, pid) {
  S.claims = S.claims.filter((c) => !(c.item_id === itemId && c.person_id === pid));
  render();
  const { error } = await sb.from('bill_claims').delete().eq('item_id', itemId).eq('person_id', pid);
  if (error) { showErr(error); refreshSoon(); }
}
async function restoreClaims(claims) {
  const rows = claims.filter((c) => itemById(c.item_id) && personOf(c.person_id))
    .map((c) => ({ bill_id: S.billId, item_id: c.item_id, person_id: c.person_id }));
  if (!rows.length) return;
  S.claims.push(...rows);
  render();
  const { error } = await sb.from('bill_claims').insert(rows);
  if (error) { showErr(error); refreshSoon(); }
}
// Deletes several units in one call; one at a time on older databases
async function deleteUnits(ids) {
  if (!ids.length) return true;
  const { error } = await sb.rpc('bill_delete_items', { p_bill: S.billId, p_key: S.hostKey, p_items: ids });
  if (!error) return true;
  if (!needsSql(error)) { showErr(error); refreshSoon(); return false; }
  for (const id of ids) if (!(await hostRpc('bill_delete_item', { p_item: id }))) return false;
  return true;
}
async function restoreItems(units, claims) {
  S.items.push(...units);
  S.items.sort((a, b) => a.position - b.position);
  render();
  if (await hostRpc('bill_add_items', { p_items: units })) await restoreClaims(claims);
}
const meDone = () => !isHost() && !!personOf(S.meId)?.done;
// Host edits that change amounts are blocked once a bill is finalized
function editable() {
  if (isOpen()) return true;
  toast('This bill is finalized — tap Reopen to make changes');
  return false;
}
function claimPid() {
  const pid = isHost() ? ui.activePerson : S.meId;
  if (!pid) { toast('Tap a person first'); return null; }
  if (!isOpen()) { toast('This bill is finalized'); return null; }
  if (meDone()) { toast('You’re done — tap Edit picks to change anything'); return null; }
  return pid;
}
async function clearPicks(pid) {
  if (!pid) return;
  if (!isOpen()) { toast('This bill is finalized'); return; }
  const saved = S.claims.filter((c) => c.person_id === pid);
  if (!saved.length) return;
  S.claims = S.claims.filter((c) => c.person_id !== pid);
  render();
  const { error } = await sb.from('bill_claims').delete().eq('bill_id', S.billId).eq('person_id', pid);
  if (error) { showErr(error); refreshSoon(); return; }
  offerUndo(pid === S.meId && !isHost() ? 'Your picks were cleared' : `Cleared ${nameOf(pid)}'s picks`, () => restoreClaims(saved));
}

/* ---------- actions (buttons use data-action="name") ---------- */
const A = {
  undo() { finishUndo('undo'); },

  async newBill() {
    const pin = (store.get('bs_pin') || ui.pin).trim();
    if (!pin) { A.showPinBox(); return; }
    const hostName = (store.get('bs_host_name') || ui.hostName).trim();
    if (!hostName) { toast('Add your name first'); document.getElementById('hostName')?.focus(); return; }
    ui.busy = true; render();
    const id = randId(20);
    const key = randId(32);
    const title = '';
    const pid = uuid();
    let { data: res, error } = await sb.rpc('bill_create', { p_bill: id, p_key: key, p_title: title, p_pin: pin, p_host_name: hostName, p_host_id: pid });
    let oldSql = false;
    if (error && needsSql(error)) { // before the latest SQL
      oldSql = true;
      ({ error } = await sb.rpc('bill_create', { p_bill: id, p_key: key, p_title: title, p_pin: pin }));
      res = error ? null : 'ok';
      if (error && /wrong host pin/i.test(error.message)) { error = null; res = 'wrong_pin'; }
    }
    if (error || res !== 'ok') {
      ui.busy = false;
      if (res === 'wrong_pin') { store.del('bs_pin'); ui.pin = ''; ui.showPin = true; render(); toast('Wrong PIN — try again'); }
      else if (res === 'locked') { ui.showPin = true; render(); toast('Too many wrong PINs — wait 15 min'); }
      else { showErr(error); render(); }
      return;
    }
    store.set('bs_pin', pin); store.set('bs_host_name', hostName);
    ui.pin = ''; ui.showPin = false; ui.hostName = '';
    store.set('bs_host_' + id, key);
    addRecent(id, title);
    const pref = store.get('bs_accent');
    if (HEX.test(pref || '')) await sb.rpc('bill_update', { p_bill: id, p_key: key, p_patch: { accent: pref } });
    // The host is put on the bill by bill_create; older databases need it done here
    if (oldSql) {
      const { error: pErr } = await sb.from('bill_people').insert({ id: pid, bill_id: id, name: hostName, is_host: true });
      if (pErr) await sb.from('bill_people').insert({ id: pid, bill_id: id, name: hostName });
    }
    store.set('bs_me_' + id, pid);
    ui.busy = false;
    history.pushState(null, '', '?b=' + id);
    ui.tab = 'items'; ui.importOpen = null; ui.focusTitle = true;
    start();
  },
  hidePinBox() { ui.showPin = false; ui.pin = ''; render(); },
  showPinBox() { ui.showPin = true; render(); document.getElementById('pin')?.focus(); },
  async unlock() {
    const pin = ui.pin.trim();
    if (!pin) { toast('Enter your host PIN'); return; }
    ui.busy = true; render();
    const ok = await loadHostBills(pin);
    ui.busy = false;
    if (ok) { ui.pin = ''; ui.showPin = false; toast('Welcome back'); }
    else { toast(ui.pinMsg || 'Wrong PIN — try again'); ui.pinMsg = ''; }
    render();
  },
  async deleteBill(d) {
    await animateOut('bill', d.id);
    const key = store.get('bs_host_' + d.id);
    pendingBillDeletes.add(d.id);
    render();
    offerUndo('Bill deleted', () => { pendingBillDeletes.delete(d.id); render(); }, async () => {
      const { error } = await sb.rpc('bill_delete', { p_bill: d.id, p_key: key });
      pendingBillDeletes.delete(d.id);
      // "Only the host" also happens when the bill already expired
      if (error && !/only the host/i.test(error.message)) { showErr(error); render(); return; }
      saveRecent(getRecent().filter((x) => x.id !== d.id));
      if (S.hostBills) S.hostBills = S.hostBills.filter((b) => b.bill_id !== d.id);
      store.del('bs_host_' + d.id);
      render();
    });
  },
  home() { history.pushState(null, '', location.pathname); start(); },
  retry() { start(); },
  tab(d) { if (ui.tab === d.tab) return; ui.tab = d.tab; render(); },
  blur(d, el) { el.blur(); },

  // Items
  async addItem() {
    if (!editable()) return;
    const name = ui.draftName.trim();
    const price = parseFloat(ui.draftPrice);
    if (!name || !Number.isFinite(price)) { toast('Add a name and a price'); return; }
    const it = { id: uuid(), name, price: round2(price), position: S.items.length, split_all: false, shared: false };
    S.items.push(it);
    ui.draftName = ''; ui.draftPrice = '';
    ui.appear = [it.name.trim().toLowerCase() + '|' + num(it.price).toFixed(2)];
    render();
    document.getElementById('draftName')?.focus();
    await hostRpc('bill_add_items', { p_items: [it] });
  },
  editItem(d) {
    if (!editable()) return;
    const g = groupByKey(d.key);
    if (!g) return;
    ui.editing = g.key; ui.editName = g.name; ui.editPrice = String(g.price); ui.editQty = String(g.units.length);
    render();
  },
  editQtyStep(d) {
    ui.editQty = String(Math.min(50, Math.max(1, (parseInt(ui.editQty, 10) || 1) + num(d.step))));
    render();
  },
  cancelEdit() { ui.editing = null; render(); },
  async saveEdit() {
    if (!editable()) return;
    const g = groupByKey(ui.editing);
    const name = ui.editName.trim();
    const price = parseFloat(ui.editPrice);
    const qty = Math.min(50, Math.max(1, parseInt(ui.editQty, 10) || 1));
    if (!g || !name || !Number.isFinite(price)) { toast('Add a name and a price'); return; }
    const units = [...g.units];
    const toDelete = [];
    while (units.length > qty) { // drop unclaimed ones first
      let idx = -1;
      for (let i = units.length - 1; i >= 0; i--) if (!claimersOf(units[i].id).length) { idx = i; break; }
      if (idx < 0) idx = units.length - 1;
      toDelete.push(units.splice(idx, 1)[0]);
    }
    for (const u of units) { u.name = name; u.price = round2(price); }
    const added = [];
    let pos = S.items.length;
    while (units.length + added.length < qty) added.push({ id: uuid(), name, price: round2(price), position: pos++, split_all: g.splitAll, shared: g.shared });
    const del = new Set(toDelete.map((u) => u.id));
    S.items = S.items.filter((i) => !del.has(i.id)).concat(added);
    S.claims = S.claims.filter((c) => !del.has(c.item_id));
    ui.editing = null;
    render();
    await hostRpc('bill_add_items', { p_items: [...units, ...added] });
    await deleteUnits(toDelete.map((u) => u.id));
  },
  async deleteGroup(d) {
    if (!editable()) return;
    const g = groupByKey(d.key);
    if (!g) return;
    await animateOut('item', g.key);
    const ids = new Set(g.units.map((u) => u.id));
    const units = g.units.map((u) => ({ ...u }));
    const claims = S.claims.filter((c) => ids.has(c.item_id));
    S.items = S.items.filter((x) => !ids.has(x.id));
    S.claims = S.claims.filter((c) => !ids.has(c.item_id));
    if (ui.editing === g.key) ui.editing = null;
    render();
    if (!(await deleteUnits(units.map((u) => u.id)))) return;
    offerUndo(`Removed ${units.length > 1 ? units.length + '× ' : ''}${g.name}`, () => restoreItems(units, claims));
  },
  async clearItems() {
    if (!editable()) return;
    const units = S.items.map((u) => ({ ...u }));
    const claims = [...S.claims];
    S.items = []; S.claims = [];
    render();
    if (await hostRpc('bill_clear_items', {})) offerUndo(`Cleared ${units.length} items`, () => restoreItems(units, claims));
  },
  async everyone(d) {
    const g = groupByKey(d.key);
    if (!g) return;
    if (!isOpen()) { toast('This bill is finalized'); return; }
    if (!editable()) { render(); return; }
    const on = !g.splitAll;
    for (const u of g.units) u.split_all = on;
    ui.flash = { attr: 'row', key: g.key };
    render();
    toast(on ? `${g.name} is split with everyone` : `${g.name} is back to tap-to-claim`);
    await hostRpc('bill_add_items', { p_items: g.units });
  },
  pickSwatch(d) { saveAccent(d.color); },
  saveHex() {
    const h = normalizeHex(ui.accentHex);
    if (!h) { toast('Use a hex code like #2f5d50'); return; }
    saveAccent(h);
  },
  openSettings() { ui.view = 'settings'; render(); window.scrollTo(0, 0); },
  closeSettings() { ui.view = 'home'; render(); },
  setTheme(d) {
    if (d.theme === 'auto') store.del('bs_theme'); else store.set('bs_theme', d.theme);
    applyTheme(); applyAccent(); render();
  },
  editTitle() {
    ui.editingTitle = true; render();
    const t = document.getElementById('titleEdit');
    if (t) { t.focus(); t.select(); }
  },
  hideCheck() { ui.hideCheck = true; render(); },
  toggleTheme() {
    store.set('bs_theme', isDark() ? 'light' : 'dark');
    applyTheme(); applyAccent(); render();
  },
  toggleMore() { if (!editable()) return; ui.moreOpen = !ui.moreOpen; render(); },
  goItems() { ui.tab = 'items'; ui.importOpen = S.items.length ? ui.importOpen : null; render(); },
  toggleOpenOnly() { ui.openOnly = !ui.openOnly; render(); },
  toggleImport() { ui.importOpen = !importShown(); render(); },
  copyPrompt() { copy(RECEIPT_PROMPT, 'Prompt copied — now open ChatGPT'); },
  async pasteReceipt() {
    if (!editable()) return;
    let text = '';
    try { text = await navigator.clipboard.readText(); } catch { text = ''; }
    if (!text.trim()) {
      ui.importOpen = true; ui.manualPaste = true; render();
      document.getElementById('importText')?.focus();
      toast("Couldn't paste automatically — tap and hold the box, then Paste");
      return;
    }
    ui.importText = text;
    await A.importReceipt();
  },
  showManual() { ui.manualPaste = !ui.manualPaste; render(); },
  async importReceipt() {
    if (!editable()) return;
    let r;
    try { r = parseReceipt(ui.importText); } catch { ui.importOpen = true; render(); toast("Couldn't find any items — copy ChatGPT's whole reply"); return; }
    const start = S.items.length;
    const its = r.items.map((x, k) => ({ id: uuid(), name: x.name, price: x.price, position: start + k, split_all: false, shared: false }));
    S.items.push(...its);
    ui.importText = ''; ui.importOpen = false; ui.manualPaste = false;
    ui.appear = groups().map((g) => g.key);
    render();
    toast(`Added ${its.length} items`);
    await hostRpc('bill_add_items', { p_items: its });
    const patch = {};
    if (r.tax > 0) Object.assign(patch, { tax_type: 'dollar', tax_value: r.tax });
    if (r.tip > 0) Object.assign(patch, { tip_type: 'dollar', tip_value: r.tip });
    if (r.fees > 0) Object.assign(patch, { fee_type: 'dollar', fee_value: r.fees });
    if (r.discount > 0) Object.assign(patch, { disc_type: 'dollar', disc_value: r.discount });
    if (r.subtotal > 0 || r.total > 0) { store.set('bs_check_' + S.billId, JSON.stringify({ subtotal: r.subtotal, total: r.total, tip: r.tip })); ui.hideCheck = false; }
    if (Object.keys(patch).length) await updateBill(patch);
  },

  // Tax, tip, fees
  setOpt(d) { if (!editable()) return; updateBill({ [d.key]: d.val }); },
  setTip(d) { if (!editable()) return; updateBill({ tip_type: 'percent', tip_value: num(d.pct) }); },
  toggleRounding() { if (!editable()) return; updateBill({ rounding: S.bill.rounding === 'person' ? 'none' : 'person' }); },

  // People and claims
  pickPerson(d) { ui.activePerson = ui.activePerson === d.id ? null : d.id; ui.flash = { attr: 'person', key: d.id }; render(); },
  async addPersonHost() {
    const name = ui.newPerson.trim();
    if (!name) return;
    ui.newPerson = '';
    const p = await addPerson(name);
    if (p) { ui.activePerson = p.id; render(); }
  },
  async removePerson(d) {
    if (!editable()) return;
    const p = personOf(d.id);
    if (!p) return;
    const saved = { ...p };
    const claims = S.claims.filter((c) => c.person_id === d.id);
    S.people = S.people.filter((x) => x.id !== d.id);
    S.claims = S.claims.filter((c) => c.person_id !== d.id);
    ui.activePerson = null;
    render();
    if (!(await hostRpc('bill_remove_person', { p_person: d.id }))) return;
    offerUndo(`Removed ${saved.name}`, async () => {
      S.people.push(saved);
      render();
      const row = { id: saved.id, bill_id: S.billId, name: saved.name };
      if (saved.is_host) row.is_host = true;
      const { error } = await sb.from('bill_people').insert(row);
      if (error) { showErr(error); refreshSoon(); return; }
      await restoreClaims(claims);
    });
  },
  // Tap a row: single item toggles; a group with quantity adds one more
  async tapGroup(d) {
    const g = groupByKey(d.key);
    if (g?.credit) { toast('Coupons and discounts are taken off everyone automatically'); return; }
    if (g?.splitAll) { toast('This one is split with everyone'); return; }
    if (g && g.units.length > 1) {
      // Several of the same dish: take an open one right away; the slots then let you split instead
      if (!isOpen()) { toast('This bill is finalized'); return; }
      if (meDone()) { toast('You’re done — tap Edit picks to change anything'); return; }
      if (ui.expanded.has(g.key)) { ui.expanded.delete(g.key); render(); return; }
      ui.expanded.add(g.key);
      const pid = isHost() ? ui.activePerson : S.meId;
      const mine = pid && g.units.some((u) => claimersOf(u.id).includes(pid));
      const open = g.units.find((u) => !claimersOf(u.id).length);
      if (pid && !mine && open) return takeUnit(g, open.id, pid);
      render();
      return;
    }
    const pid = claimPid();
    if (!pid || !g) return;
    const u = g.units[0];
    return claimersOf(u.id).includes(pid) ? removeClaim(u.id, pid) : addClaim(u.id, pid);
  },
  async slot(d) {
    const pid = claimPid();
    if (!pid) return;
    if (claimersOf(d.id).includes(pid)) return removeClaim(d.id, pid);
    // Open slot: ask the server so two phones can't take the same one; taken slot: join it (split)
    if (!claimersOf(d.id).length) {
      const g = groups().find((x) => x.units.some((u) => u.id === d.id));
      if (g) return takeUnit(g, d.id, pid, true);
    }
    return addClaim(d.id, pid);
  },
  resetMine() { return clearPicks(S.meId); },
  resetPerson() { return clearPicks(ui.activePerson); },
  toggleDone() {
    const me = personOf(S.meId);
    if (!me) return;
    const done = !me.done;
    if (done) ui.expanded.clear();
    setPersonFlags(me.id, { done });
    toast(done ? 'You’re all set' : 'Picks unlocked — tap away');
  },

  // Invite
  qr() {
    ui.qrOpen = true;
    document.body.classList.add('sheet-open');
    renderOverlay();
  },
  async closeQr() {
    if (!ui.qrOpen) return;
    $overlay.querySelector('.sheet-bg')?.classList.add('closing');
    document.body.classList.remove('sheet-open');
    await sleep(280);
    ui.qrOpen = false;
    renderOverlay();
  },
  copyLink() { copy(guestLink(), 'Link copied'); },
  shareLink() { share({ title: billTitle(), text: `Tap what you had for ${billTitle()}:`, url: guestLink() }); },

  // Totals and payments
  togglePerson(d) { ui.openPerson = ui.openPerson === d.id ? null : d.id; render(); },
  togglePaid(d) {
    const p = personOf(d.id);
    if (p) setPersonFlags(p.id, { paid: !p.paid });
  },
  iPaid() {
    const me = personOf(S.meId);
    if (!me) return;
    setPersonFlags(me.id, { paid: !me.paid });
    if (!me.paid) toast('Marked as unpaid');
  },
  sharePerson(d) {
    const r = calc().persons[d.id];
    if (!r) return;
    const lines = personLines(r).map((a) => `• ${lineLabel(a)}${a.split > 1 ? ` (split ${a.split} ways)` : ''}: ${money(a.amount)}`).join('\n');
    const extras = [`Tax ${money(r.tax)}`, `Tip ${money(r.tip)}`];
    if (r.fee) extras.push(`Fees ${money(r.fee)}`);
    if (r.disc) extras.push(`Discount -${money(r.disc)}`);
    const text = [
      `${r.person.name}, your share of ${billTitle()} is ${money(r.total)}`,
      lines,
      extras.join(' · '),
      '',
      `Pay here (Venmo or Zelle): ${guestLink()}`,
    ].join('\n');
    share({ text });
  },
  nudge() {
    const c = calc();
    if (!c.unpaid.length) { toast('Everyone has paid'); return; }
    const first = c.unpaid.length === c.owing.length;
    const text = [
      first ? `Totals are in for ${billTitle()}:` : `Quick reminder for ${billTitle()}:`,
      ...c.unpaid.map((r) => `• ${r.person.name} — ${money(r.total)}`),
      '',
      `Pay here (Venmo or Zelle): ${guestLink()}`,
    ].join('\n');
    share({ text });
  },
  async finalize() {
    const c = calc();
    cancelAuto();
    if (!(await updateBill({ status: 'final' }))) return;
    offerUndo(c.unassigned.length ? `Sent — ${c.unassigned.length} item(s) weren't picked` : 'Sent! Everyone sees their total', () => updateBill({ status: 'open' }));
  },
  reopen() { updateBill({ status: 'open' }); },

  // Guest
  async join(d) {
    const name = ui.joinName.trim();
    if (!name) { toast('Type your name'); return; }
    const twin = S.people.find((p) => p.name.trim().toLowerCase() === name.toLowerCase());
    if (twin && !d?.force) { ui.dupOf = twin.id; render(); return; }
    ui.dupOf = null;
    const p = await addPerson(name);
    if (p) { S.meId = p.id; store.set('bs_me_' + S.billId, p.id); ui.joinName = ''; render(); }
  },
  renameStart(d) {
    const p = personOf(d.id);
    if (!p) return;
    ui.renaming = p.id; ui.renameText = p.name;
    render();
    const el = document.getElementById('renameText');
    if (el) { el.focus(); el.select(); }
  },
  renameCancel() { ui.renaming = null; render(); },
  async renameSave() {
    const p = personOf(ui.renaming);
    const name = (ui.renameText || '').trim().slice(0, 40);
    if (!p) { ui.renaming = null; render(); return; }
    if (!name) { toast('Name can’t be empty'); return; }
    ui.renaming = null;
    if (p.is_host && isHost()) store.set('bs_host_name', name);
    if (name !== p.name) await setPersonFlags(p.id, { name });
    else render();
  },
  joinAnyway() { return A.join({ force: true }); },
  mergeStart() { ui.merging = !ui.merging; render(); },
  async mergeInto(d) {
    if (!editable()) return;
    const from = personOf(ui.activePerson);
    const to = personOf(d.id);
    if (!from || !to || from.id === to.id) return;
    ui.merging = false;
    // Move picks over (skipping ones they already have), then remove the duplicate
    const have = new Set(S.claims.filter((c) => c.person_id === to.id).map((c) => c.item_id));
    const moves = S.claims.filter((c) => c.person_id === from.id && !have.has(c.item_id)).map((c) => ({ bill_id: S.billId, item_id: c.item_id, person_id: to.id }));
    if (moves.length) {
      const { error } = await sb.from('bill_claims').insert(moves);
      if (error) { showErr(error); return; }
    }
    S.claims = S.claims.filter((c) => c.person_id !== from.id).concat(moves);
    S.people = S.people.filter((p) => p.id !== from.id);
    ui.activePerson = to.id;
    render();
    await hostRpc('bill_remove_person', { p_person: from.id });
    toast(`Merged into ${to.name}`);
  },
  pickMe(d) { S.meId = d.id; store.set('bs_me_' + S.billId, d.id); render(); },
  notMe() { S.meId = null; store.del('bs_me_' + S.billId); render(); },
  copyText(d) { copy(d.text, d.msg); },
  toggleDetails() { ui.showDetails = !ui.showDetails; render(); },
  async payVenmo() {
    const me = personOf(S.meId);
    if (!me) return;
    const amt = calc().persons[me.id]?.total || 0;
    const web = venmoLink(amt, payNote());
    if (!isPhone()) { window.open(web, '_blank', 'noopener'); navigator.clipboard?.writeText(amt.toFixed(2)).catch(() => {}); return; }
    // Backup: put the amount on the clipboard so it can be pasted into Venmo
    try { await navigator.clipboard.writeText(amt.toFixed(2)); } catch { /* not allowed */ }
    toast(`Opening Venmo — ${money(amt)} is copied if you need to paste it`);
    window.location.href = venmoAppLink(amt, payNote());
    // No Venmo app? We're still here after a moment, so open the web page instead
    setTimeout(() => { if (!document.hidden) window.location.href = web; }, 1800);
  },
};

/* ---------- views ---------- */
const numEl = (key, value, cls, fromZero = false) =>
  `<div class="${cls}" data-num="${key}" data-val="${round2(value)}"${fromZero ? ' data-fromzero="1"' : ''}>${money(value)}</div>`;
const themeBtn = (cls = '') => `<button class="icon-btn theme-btn ${cls}" data-action="toggleTheme" aria-label="Switch to ${isDark() ? 'light' : 'dark'} mode">${ic(isDark() ? 'sun' : 'moon')}</button>`;
const renameBox = () => `<div class="rename-box">
    <input id="renameText" class="inp" data-model="renameText" data-enter="renameSave" maxlength="40" value="${esc(ui.renameText || '')}" autocomplete="given-name">
    <button class="btn" data-action="renameCancel">Cancel</button>
    <button class="btn primary" data-action="renameSave">Save</button>
  </div>`;
const hostName = () => S.people.find((p) => p.is_host)?.name || 'the host';
const ctaBtn = (label, action, cls = 'primary') => `<button class="btn ${cls} cta" data-action="${action}">${label}</button>`;
const sumLine = (label, n, cls = '') => `<div class="sum ${cls}"><span>${label}</span><span>${money(n)}</span></div>`;

function viewSetup() {
  return `<main class="center-screen"><div class="card hero">
    ${ic('receipt', 'hero-ic')}<h1>Almost ready</h1>
    <p class="muted">Add your Supabase Project URL and anon key at the top of <b>app.js</b>, then reload.</p>
  </div></main>`;
}
function viewLoading() {
  const line = (w) => `<div class="sk" style="width:${w}%"></div>`;
  const row = () => `<div class="sk-row"><div class="sk sk-dot"></div><div class="sk-col">${line(70)}${line(40)}</div><div class="sk sk-amt"></div></div>`;
  return `<header class="top"><div class="top-row"><div class="sk sk-title"></div></div></header>
    <main aria-label="Loading" aria-busy="true">
      <section class="card">${line(30)}<div class="sk-gap"></div>${row()}${row()}${row()}${row()}</section>
      <section class="card">${line(25)}<div class="sk-gap"></div>${line(90)}${line(60)}</section>
    </main>`;
}
function viewMessage(title, text) {
  return `<main class="center-screen"><div class="card hero">${ic('receipt', 'hero-ic')}<h1>${title}</h1>
    <p class="muted">${text}</p>
    <button class="btn full" data-action="retry">Try again</button>
    <button class="btn ghost full" data-action="home">Home</button></div></main>`;
}

// Bills from the server when logged in with the PIN, otherwise this browser's list
function homeBills() {
  const list = S.hostBills
    ? S.hostBills.map((b) => ({ id: b.bill_id, title: b.title, at: b.created_at, final: b.status === 'final' }))
    : getRecent();
  return list.filter((b) => !pendingBillDeletes.has(b.id));
}

const isStandalone = () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone;

function corner(extra = '') { return `<div class="corner">${extra}${themeBtn()}</div>`; }

function viewSettings() {
  const p = pay();
  const theme = store.get('bs_theme') || 'auto';
  return `<header class="top"><div class="top-row">
      <button class="icon-btn back" data-action="closeSettings" aria-label="Back">${ic('back')}</button>
      <div class="title">Settings</div>
    </div></header>
    <main>
      <section class="card">
        <h2>Payments</h2>
        <p class="muted small" style="margin:-6px 0 14px">Friends see these on their final total.</p>
        <label class="lbl" for="set_venmo">Venmo username</label>
        <div class="prefix-inp"><span>venmo.com/u/</span><input id="set_venmo" class="inp" data-gset="venmo_user" value="${esc(p.venmo)}" autocapitalize="off" autocomplete="off" spellcheck="false" maxlength="40" data-enter="blur"></div>
        <label class="lbl" for="set_zname" style="margin-top:14px">Zelle name</label>
        <input id="set_zname" class="inp" data-gset="zelle_name" value="${esc(p.zelleName)}" maxlength="60" data-enter="blur">
        <label class="lbl" for="set_zphone" style="margin-top:14px">Zelle phone or email</label>
        <input id="set_zphone" class="inp" data-gset="zelle_phone" value="${esc(p.zellePhone)}" maxlength="40" data-enter="blur">
      </section>
      <section class="card">
        <h2>Your name</h2>
        <input id="set_name" class="inp" data-hostname="1" value="${esc(store.get('bs_host_name') || '')}" placeholder="Your name" maxlength="40" data-enter="blur">
        <p class="muted small field-hint">Used when you start a new bill.</p>
      </section>
      ${accentCard()}
      <section class="card">
        <h2>Appearance</h2>
        <div class="toggle wide">${['auto', 'light', 'dark'].map((t) => `<button class="${theme === t ? 'on' : ''}" data-action="setTheme" data-theme="${t}">${{ auto: 'Match phone', light: 'Light', dark: 'Dark' }[t]}</button>`).join('')}</div>
      </section>
    </main>`;
}

function viewHome() {
  const hasPin = !!store.get('bs_pin');
  const bills = homeBills();
  const needName = !store.get('bs_host_name');
  const startBtn = `${needName ? `<input id="hostName" class="inp big" data-model="hostName" data-enter="newBill" placeholder="Your name" autocomplete="given-name" maxlength="40" value="${esc(ui.hostName)}">` : ''}
    <button class="btn primary full big" data-action="newBill" ${ui.busy ? 'disabled' : ''}>${ui.busy ? 'One sec…' : 'Start a new bill'}</button>`;
  const pinBox = `
    <input id="pin" class="inp big" data-model="pin" data-enter="unlock" type="password" inputmode="numeric" autocomplete="current-password" placeholder="Host PIN" value="${esc(ui.pin)}">
    <button class="btn primary full big" data-action="unlock" ${ui.busy ? 'disabled' : ''}>${ui.busy ? 'One sec…' : 'Unlock'}</button>`;
  return `${corner(hasPin ? `<button class="icon-btn theme-btn" data-action="openSettings" aria-label="Settings">${ic('gear')}</button>` : '')}<main class="center-screen">
    <div class="card hero home-hero">
      ${ic('receipt', 'hero-ic')}
      <h1>Split it.</h1>
      ${hasPin ? `
        <p class="muted">Snap the receipt, share a QR code, everyone taps what they had.</p>
        ${startBtn}` : ui.showPin ? `
        <p class="muted">Enter your host PIN to see your bills on this device.</p>
        ${pinBox}
        <button class="btn ghost full small" data-action="hidePinBox">Cancel</button>` : `
        <p class="muted">Got a link or QR code from whoever's paying? Open it to join the bill.</p>
        <button class="btn ghost full small" data-action="showPinBox">I'm the host</button>`}
    </div>
    ${bills.length && (hasPin || !ui.showPin) ? `<section class="card"><h2>Your bills</h2><div class="list">
      ${bills.map((r) => `<div class="row" data-bill="${esc(r.id)}">
        <a class="row-main" href="?b=${encodeURIComponent(r.id)}"><span class="row-name ${rawTitle(r.title) ? '' : 'muted'}">${esc(billTitle(r.title))}${r.final ? ' <span class="muted small">· finalized</span>' : ''}</span><span class="muted small">${new Date(r.at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</span></a>
        <button class="icon-btn" data-action="deleteBill" data-id="${esc(r.id)}" aria-label="Delete ${esc(billTitle(r.title))}">${ic('trash')}</button>
      </div>`).join('')}
    </div></section>` : ''}
  </main>`;
}

function finalBanner() {
  if (isOpen()) return '';
  return `<div class="banner"><span>${ic('check')} Finalized — everyone sees their total</span><button class="btn small" data-action="reopen">Reopen</button></div>`;
}

function priceCol(g) {
  const q = g.units.length;
  return `<span class="price-col"><span class="amt">${money(g.price * q)}</span>${q > 1 ? `<span class="each">${money(g.price)} each</span>` : ''}</span>`;
}

function itemRow(g) {
  const q = g.units.length;
  if (ui.editing === g.key) {
    return `<div class="edit-box">
      <input id="editName" class="inp" data-model="editName" data-enter="saveEdit" value="${esc(ui.editName)}" maxlength="80" placeholder="Item">
      <div class="edit-line">
        <label class="mini"><span>Price each</span><input id="editPrice" class="inp" data-model="editPrice" data-enter="saveEdit" type="number" step="0.01" inputmode="decimal" value="${esc(ui.editPrice)}"></label>
        <div class="mini"><span>Qty</span><div class="stepper big">
          <button data-action="editQtyStep" data-step="-1" aria-label="Less">${ic('minus')}</button><b>${esc(ui.editQty)}</b><button data-action="editQtyStep" data-step="1" aria-label="More">${ic('plus')}</button>
        </div></div>
      </div>
      ${g.price >= 0 ? `<label class="switch-row edit-switch">
        <span>Split with everyone<br><span class="muted small">Shared dishes like appetizers or a pitcher</span></span>
        <input type="checkbox" data-action="everyone" data-key="${esc(g.key)}" ${g.splitAll ? 'checked' : ''}>
      </label>` : '<p class="muted small">Negative lines (coupons) are taken off everyone automatically.</p>'}
      <div class="btn-row"><button class="btn" data-action="cancelEdit">Cancel</button><button class="btn primary" data-action="saveEdit">Save</button></div>
    </div>`;
  }
  return `<div class="row" data-item="${esc(g.key)}">
    <button class="row-main" data-action="editItem" data-key="${esc(g.key)}">
      <span class="row-name">${q > 1 ? `<span class="qty">${q}×</span> ` : ''}${esc(g.name)}${g.splitAll ? ' <span class="tag">Everyone</span>' : ''}</span>
      ${priceCol(g)}
    </button>
    ${isOpen() ? `<button class="icon-btn" data-action="deleteGroup" data-key="${esc(g.key)}" aria-label="Delete ${esc(g.name)}">${ic('x')}</button>` : ''}
  </div>`;
}

function opt(key, val, label) {
  return `<button class="${S.bill[key] === val ? 'on' : ''}" data-action="setOpt" data-key="${key}" data-val="${val}">${label}</button>`;
}
function moneyField(id, label, typeKey, valueKey, amount, hint = '', extra = '') {
  const b = S.bill;
  return `<div class="field">
    <label class="lbl" for="${id}">${label}</label>
    <div class="inline">
      <div class="toggle">${opt(typeKey, 'dollar', '$')}${opt(typeKey, 'percent', '%')}</div>
      <input id="${id}" class="inp" data-setting="${valueKey}" data-enter="blur" type="number" step="0.01" inputmode="decimal" placeholder="0" value="${num(b[valueKey]) || ''}">
      <span class="muted calc">${money(amount)}</span>
    </div>
    ${hint ? `<p class="muted small field-hint">${hint}</p>` : ''}${extra}
  </div>`;
}

// Compares what's entered against the receipt's own printed subtotal/total
function receiptCheck(c) {
  let rc = null;
  try { rc = JSON.parse(store.get('bs_check_' + S.billId) || 'null'); } catch { rc = null; }
  if (!rc || ui.hideCheck) return '';
  const issues = [];
  if (rc.subtotal > 0 && Math.abs(c.subtotal - rc.subtotal) > 0.009) {
    issues.push(`Items add up to <b>${money(c.subtotal)}</b>, but the receipt's subtotal is <b>${money(rc.subtotal)}</b> (${c.subtotal < rc.subtotal ? 'missing' : 'extra'} ${money(Math.abs(rc.subtotal - c.subtotal))}).`);
  }
  if (rc.total > 0 && !issues.length) {
    const printed = c.subtotal + c.tax + c.fee - c.disc + (rc.tip > 0 ? c.tip : 0);
    if (Math.abs(printed - rc.total) > 0.009) {
      issues.push(`With tax and fees this comes to <b>${money(printed)}</b>, but the receipt's total is <b>${money(rc.total)}</b>.`);
    }
  }
  if (!issues.length) {
    return `<div class="check-ok">${ic('check')}<span>Matches the receipt${rc.subtotal > 0 ? ` (${money(rc.subtotal)} subtotal)` : ''}</span><button class="icon-btn" data-action="hideCheck" aria-label="Hide">${ic('x')}</button></div>`;
  }
  return `<div class="alert check-warn"><div><b>Double-check the receipt.</b> ${issues.join(' ')} A line may have been missed or misread — tap an item to fix it.</div><button class="icon-btn" data-action="hideCheck" aria-label="Hide">${ic('x')}</button></div>`;
}

const importShown = () => (ui.importOpen === null ? !S.items.length : ui.importOpen);

function hostItems(c) {
  const b = S.bill;
  const gs = groups();
  const scanCard = `  <section class="card ${S.items.length ? 'scan-small' : 'scan-hero'}">
    <button class="card-head" data-action="toggleImport"><span>${ic('camera')} ${S.items.length ? 'Scan another receipt' : 'Scan the receipt'}</span>${ic(importShown() ? 'minus' : 'plus', 'chev')}</button>
    ${!S.items.length && importShown() ? '<p class="muted small scan-lead">Start here: ChatGPT reads the photo and fills in every item, the tax and the tip.</p>' : ''}
    ${importShown() ? `
      <ol class="steps">
        <li><button class="btn small" data-action="copyPrompt">${ic('clipboard')} Copy prompt</button></li>
        <li>In ChatGPT, attach a photo of the receipt, paste the prompt and send. <a class="link" href="https://chatgpt.com/" target="_blank" rel="noopener">Open ChatGPT</a></li>
        <li>Tap <b>Copy</b> on ChatGPT's reply, come back here and tap:</li>
      </ol>
      <button class="btn primary full big" data-action="pasteReceipt" style="margin-top:12px">Paste ChatGPT reply</button>
      <button class="btn ghost full small" data-action="showManual">${ui.manualPaste ? 'Hide paste box' : 'Or paste it yourself'}</button>
      ${ui.manualPaste ? `
        <textarea id="importText" class="inp" data-model="importText" rows="4" placeholder='{"items":[ ... ]}'>${esc(ui.importText)}</textarea>
        <button class="btn full" data-action="importReceipt">Fill in items</button>` : ''}` : ''}
  </section>`;
  const itemsCard = `  <section class="card">
    <h2>Items${S.items.length ? ` · ${S.items.length}` : ''}</h2>
    ${receiptCheck(c)}
    <div class="list">${gs.map(itemRow).join('') || `<div class="empty-state">${ic('receipt')}<p>No items yet. Scan the receipt above, or add them one by one.</p></div>`}</div>
    <div class="add-row">
      <input id="draftName" class="inp" data-model="draftName" data-enter="addItem" placeholder="Item" value="${esc(ui.draftName)}" maxlength="80">
      <input id="draftPrice" class="inp price" data-model="draftPrice" data-enter="addItem" placeholder="0.00" type="number" step="0.01" inputmode="decimal" value="${esc(ui.draftPrice)}">
      <button class="btn primary" data-action="addItem" aria-label="Add item">Add</button>
    </div>
    <p class="hint">Tap an item to edit it or change the quantity.</p>
    ${S.items.length && isOpen() ? `<button class="btn ghost full small danger-text" data-action="clearItems">${ic('eraser')} Clear all items</button>` : ''}
  </section>`;
  return `${finalBanner()}
  ${S.items.length ? itemsCard + scanCard : scanCard + itemsCard}

  <section class="card">
    <h2>Tax & tip</h2>
    ${moneyField('tax_value', 'Tax', 'tax_type', 'tax_value', c.tax)}
    ${moneyField('tip_value', 'Tip', 'tip_type', 'tip_value', c.tip, '', `<div class="chips">${[15, 18, 20, 22].map((p) => `<button class="chip ${b.tip_type === 'percent' && num(b.tip_value) === p ? 'on' : ''}" data-action="setTip" data-pct="${p}">${p}%</button>`).join('')}</div>`)}
    ${ui.moreOpen || c.fee || c.disc || b.rounding === 'person' ? `
    ${moneyField('fee_value', 'Fees', 'fee_type', 'fee_value', c.fee, 'Service charge, delivery or other fees')}
    ${moneyField('disc_value', 'Discount', 'disc_type', 'disc_value', -(c.disc - c.credits), 'Coupons or promos — taken off everyone proportionally')}
    <label class="switch-row">
      <span>Round each person up to the dollar<br><span class="muted small">The extra goes to the tip</span></span>
      <input type="checkbox" data-action="toggleRounding" ${b.rounding === 'person' ? 'checked' : ''}>
    </label>
    ${!c.fee && !c.disc && b.rounding !== 'person' ? '<button class="btn ghost full small" data-action="toggleMore">Fewer options</button>' : ''}` : `
    <button class="btn ghost full small more-btn" data-action="toggleMore">${ic('plus')} Fees, discount & rounding</button>`}
  </section>`;
}

function accentCard() {
  const cur = currentAccent();
  return `<section class="card">
    <h2>Accent color</h2>
    <p class="muted small" style="margin:-6px 0 14px">Used for everything people can tap. Friends see it too.</p>
    <div class="swatches">
      ${SWATCHES.map((c) => `<button class="swatch ${c === cur ? 'on' : ''}" style="--c:${c}" data-action="pickSwatch" data-color="${c}" aria-label="Use ${c}"></button>`).join('')}
      <label class="swatch wheel ${SWATCHES.includes(cur) ? '' : 'on'}" aria-label="Pick any color">
        <input id="accentPicker" type="color" value="${cur}">
      </label>
    </div>
    <div class="add-row">
      <input id="accentHex" class="inp mono" data-model="accentHex" data-enter="saveHex" placeholder="${cur}" maxlength="7" autocapitalize="off" autocomplete="off" spellcheck="false" value="${esc(ui.accentHex)}">
      <button class="btn" data-action="saveHex">Apply</button>
    </div>
    <div class="accent-preview"><button class="btn primary small" tabindex="-1">Button</button><span class="chip on">Selected</span><span class="check-demo">${ic('check')}</span></div>
  </section>`;
}

function claimRow(g, pid, { host = false, coach = false } = {}) {
  const q = g.units.length;
  const { shares, open } = groupShares(g);
  const mineUnits = pid && !g.splitAll ? g.units.filter((u) => claimersOf(u.id).includes(pid)).length : 0;
  let who;
  if (g.credit) who = 'Discount · taken off everyone';
  else if (g.splitAll) who = 'Everyone';
  else {
    const names = [...shares.entries()].map(([id, n]) => esc(nameOf(id)) + shareLabel(n));
    if (open) names.push(`<span class="left">${q > 1 ? `${open} left` : 'Nobody yet'}</span>`);
    who = names.join(', ');
  }
  const expanded = q > 1 && !g.splitAll && isOpen() && ui.expanded.has(g.key);
  const hint = q > 1 && !g.splitAll && isOpen() && !expanded && !meDone() && !mineUnits ? (open ? ' · tap to add' : ' · tap to split') : '';
  const meLabel = pid === S.meId ? 'You' : esc(nameOf(pid));
  return `<div class="claim ${mineUnits || (g.splitAll && pid) ? 'on' : ''} ${coach ? 'coach' : ''}" data-row="${esc(g.key)}">
    <div class="claim-top">
      <button class="claim-tap" data-action="tapGroup" data-key="${esc(g.key)}" aria-pressed="${!!mineUnits}"${q > 1 ? ` aria-expanded="${expanded}"` : ''}>
        <span class="check">${g.splitAll ? ic('users') : mineUnits ? (q > 1 ? mineUnits : ic('check')) : pid && isOpen() ? ic('plus', 'faint') : ''}</span>
        <span class="claim-main">
          <span class="claim-name">${q > 1 ? `<span class="qty">${q}×</span> ` : ''}${esc(g.name)}</span>
          <span class="claim-who">${coach ? '<span class="coach-text">Tap if you had this</span>' : `${who}${hint}`}</span>
        </span>
        ${priceCol(g)}
      </button>
    </div>
    ${expanded && pid ? `<div class="slots">
      ${g.units.map((u, i) => {
        const ids = claimersOf(u.id);
        const mine = ids.includes(pid);
        const names = ids.map((id) => (id === pid ? (pid === S.meId ? 'You' : esc(nameOf(id))) : esc(nameOf(id)))).join(' + ');
        return `<button class="slot ${mine ? 'on' : ''} ${ids.length ? '' : 'open'}" data-action="slot" data-id="${u.id}" aria-pressed="${mine}" aria-label="${esc(g.name)} ${i + 1}: ${names ? names.replace(/<[^>]+>/g, '') : 'open'}"><span class="slot-n">${i + 1}</span><span class="slot-who">${names || 'Open'}</span></button>`;
      }).join('')}
      <p class="slot-hint">${mineUnits ? 'Split one with someone? Tap their name instead.' : 'Tap an open one, or tap a name to split with them.'}</p>
    </div>` : expanded ? '<div class="slots"><p class="slot-hint">Tap a person above first.</p></div>' : ''}
  </div>`;
}

function hostSplit(c) {
  const active = ui.activePerson;
  let gs = groups();
  const total = gs.length;
  if (ui.openOnly) gs = gs.filter((g) => !g.splitAll && groupShares(g).open > 0);
  const doneCount = S.people.filter((p) => p.done && !p.is_host).length;
  const guests = S.people.filter((p) => !p.is_host).length;
  return `${finalBanner()}
  <section class="card">
    <h2>People${guests ? ` · ${doneCount} of ${guests} done` : ''}</h2>
    <div class="chips wrap ${!active && S.people.length ? 'coach-chips' : ''}">${S.people.map((p) => `<span class="person ${active === p.id ? 'on' : ''}" data-person="${p.id}">
        <button data-action="pickPerson" data-id="${p.id}" aria-pressed="${active === p.id}"><span class="avatar">${p.done && !p.is_host ? ic('check') : initials(p.name)}</span>${esc(p.name)}${p.is_host ? ' <span class="muted">(you)</span>' : ''} <span class="muted">${money(c.persons[p.id].total)}</span></button>
        ${active === p.id && !p.is_host && isOpen() ? `<button class="x" data-action="removePerson" data-id="${p.id}" aria-label="Remove ${esc(p.name)}">${ic('x')}</button>` : ''}
      </span>`).join('') || `<div class="empty-state small">${ic('users')}<p>No one has joined yet.</p><button class="btn small primary" data-action="qr">${ic('qr')} Show QR code</button></div>`}</div>
    <div class="add-row">
      <input id="newPerson" class="inp" data-model="newPerson" data-enter="addPersonHost" placeholder="Add someone without a phone" value="${esc(ui.newPerson)}" maxlength="40">
      <button class="btn" data-action="addPersonHost">Add</button>
    </div>
    <p class="hint">${active ? `Tap everything <b>${esc(nameOf(active))}</b> had.` : 'Tap a person, then tap their items. A check means they’re done picking.'}</p>
    ${active ? (ui.renaming === active ? renameBox() : `<div class="btn-row person-tools">
      <button class="btn ghost small" data-action="renameStart" data-id="${active}">${ic('pencil')} Edit name</button>
      ${S.people.length > 1 && isOpen() ? `<button class="btn ghost small" data-action="mergeStart">${ic('users')} Merge</button>` : ''}
      ${S.claims.some((x) => x.person_id === active) ? `<button class="btn ghost small" data-action="resetPerson">${ic('undo')} Clear picks</button>` : ''}
    </div>`) : ''}
    ${active && ui.merging ? `<div class="merge-box"><p class="muted small">Joined twice? Merge <b>${esc(nameOf(active))}</b> into:</p>
      <div class="chips wrap">${S.people.filter((p) => p.id !== active).map((p) => `<button class="chip" data-action="mergeInto" data-id="${p.id}">${esc(p.name)}</button>`).join('')}</div></div>` : ''}
    ${(() => { const names = S.people.map((p) => p.name.trim().toLowerCase()); const dup = names.find((n, i) => names.indexOf(n) !== i); return dup ? `<p class="alert small-alert">Two people are named “${esc(S.people.find((p) => p.name.trim().toLowerCase() === dup).name)}”. If it's the same person, select one and tap Merge.</p>` : ''; })()}
  </section>
  <section class="card">
    <div class="card-title-row">
      <h2>Items</h2>
      <label class="mini-switch"><span>Still open only</span><input type="checkbox" data-action="toggleOpenOnly" ${ui.openOnly ? 'checked' : ''}></label>
    </div>
    <div class="list">${(() => {
      const activeHasPicks = active && S.claims.some((x) => x.person_id === active);
      const coachIdx = active && !activeHasPicks && isOpen() ? gs.findIndex((g) => !g.splitAll) : -1;
      return gs.map((g, i) => claimRow(g, active, { host: true, coach: i === coachIdx })).join('') || (total
        ? `<div class="empty-state small">${ic('check')}<p>Everything is picked.</p></div>`
        : `<div class="empty-state small">${ic('receipt')}<p>No items yet.</p><button class="btn small primary" data-action="goItems">Add items</button></div>`);
    })()}</div>
  </section>`;
}

function breakdown(r) {
  return `<div class="bd">
    ${personLines(r).map((a) => `<div class="sum"><span>${esc(lineLabel(a))}${a.split > 1 ? ` <span class="muted">÷${a.split}</span>` : ''}</span><span>${money(a.amount)}</span></div>`).join('') || '<div class="muted small">Nothing picked yet</div>'}
    ${sumLine('Tax', r.tax, 'muted')}${sumLine('Tip', r.tip, 'muted')}
    ${r.fee ? sumLine('Fees', r.fee, 'muted') : ''}${r.disc ? sumLine('Discount', -r.disc, 'muted') : ''}
  </div>`;
}

function hostTotals(c) {
  const final = !isOpen();
  const rows = S.people.map((p) => {
    const r = c.persons[p.id];
    const open = ui.openPerson === p.id;
    const status = p.is_host ? '<span class="pill">You</span>'
      : final ? (r.total > 0 ? `<button class="pill ${p.paid ? 'paid' : 'unpaid'}" data-action="togglePaid" data-id="${p.id}">${p.paid ? `${ic('check')} Paid` : 'Unpaid'}</button>` : '')
        : p.done ? `<span class="pill paid">${ic('check')} Done</span>` : '<span class="pill">Picking</span>';
    return `<div class="person-card">
      <div class="pc-row">
        <button class="pc-head" data-action="togglePerson" data-id="${p.id}"><span class="pc-name"><span class="avatar">${initials(p.name)}</span>${esc(p.name)}</span><span class="amt big">${money(r.total)}</span></button>
        ${status}
      </div>
      ${open ? `${breakdown(r)}${!p.is_host ? `<div class="btn-row"><button class="btn" data-action="sharePerson" data-id="${p.id}">${ic('message')} Text ${esc(p.name)} their total</button></div>` : ''}` : ''}
    </div>`;
  }).join('');
  const gap = round2(c.total - c.collected);
  const doneCount = S.people.filter((p) => p.done && !p.is_host).length;
  const guests = S.people.filter((p) => !p.is_host).length;
  return `${finalBanner()}
  ${final && c.owing.length ? `<section class="card owed">
      <div class="owed-row"><div><div class="bar-label">Still owed</div>${numEl('owed', c.stillOwed, 'owed-value')}</div>
      <div class="muted small right">${c.owing.length - c.unpaid.length} of ${c.owing.length} paid</div></div>
      ${c.unpaid.length ? '' : '<p class="muted small">Everyone has paid. Nice.</p>'}
    </section>` : ''}
  <section class="card">
    ${sumLine('Subtotal', c.subtotal)}${sumLine('Tax', c.tax)}${sumLine('Tip', c.tip)}
    ${c.fee ? sumLine('Fees', c.fee) : ''}${c.disc ? sumLine('Discount', -c.disc) : ''}
    <div class="sum total"><span>Total</span><span>${money(c.total)}</span></div>
    ${S.people.length ? `<div class="sum muted"><span>Covered by everyone</span><span>${money(c.collected)}</span></div>` : ''}
    ${c.unassigned.length ? `<div class="alert">Nobody picked: ${groups().map((g) => [g, groupShares(g).open]).filter(([, o]) => o).map(([g, o]) => `${o > 1 ? o + '× ' : ''}${esc(g.name)}`).join(', ')}${gap > 0 ? ` (${money(gap)} with tax & tip)` : ''}</div>` : ''}
  </section>
  <section class="card"><h2>Each person${!final && guests ? ` · ${doneCount} of ${guests} done` : ''}</h2>${rows || '<p class="empty">No one has joined yet.</p>'}</section>
  ${final ? '' : '<p class="hint center">When you tap Finalize, everyone’s screen switches to their final total with Venmo and Zelle buttons.</p>'}`;
}

function viewQr() {
  let svg = '<p class="center muted">QR code unavailable — use Copy link.</p>';
  try {
    const q = qrcode(0, 'M');
    q.addData(guestLink());
    q.make();
    svg = q.createSvgTag({ cellSize: 8, margin: 2, scalable: true });
  } catch (e) { console.error(e); }
  return `<div class="sheet-bg" data-action="closeQr"><div class="sheet" data-stop>
    <h2>Scan to join</h2>
    <div class="qr">${svg}</div>
    <p class="muted small center break">${esc(guestLink())}</p>
    <div class="btn-row"><button class="btn" data-action="copyLink">${ic('link')} Copy link</button><button class="btn primary" data-action="shareLink">${ic('share')} Share</button></div>
    <button class="btn ghost full" data-action="closeQr">Done</button>
  </div></div>`;
}

function viewHost() {
  const c = calc();
  const tabs = { items: 'Items', split: 'Split', totals: 'Pay' };
  const body = ui.tab === 'split' ? hostSplit(c) : ui.tab === 'totals' ? hostTotals(c) : hostItems(c);
  const openUnits = groups().reduce((s, g) => s + groupShares(g).open, 0);
  const guests = S.people.filter((p) => !p.is_host);
  const meta = !isOpen()
    ? (c.owing.length ? `${c.owing.length - c.unpaid.length} of ${c.owing.length} paid` : 'Finalized')
    : `${guests.filter((p) => p.done).length} of ${guests.length} done${openUnits ? ` · <span class="warn">${openUnits} not picked</span>` : ''}`;
  // Steps get a check when finished
  const stepDone = { items: S.items.length > 0, split: S.items.length > 0 && openUnits === 0, totals: !isOpen() && c.unpaid.length === 0 };
  // The one obvious next move
  const cta = isOpen()
    ? (!S.items.length ? ctaBtn('Add items', 'goItems') : !guests.length ? ctaBtn(`${ic('qr')} Invite friends`, 'qr') : ctaBtn('Finalize', 'finalize'))
    : (c.unpaid.length
      ? ctaBtn(c.unpaid.length === c.owing.length ? `${ic('message')} Text everyone` : `${ic('bell')} Remind unpaid`, 'nudge')
      : `<span class="pill paid cta-pill">${ic('check')} All paid</span>`);
  return `<header class="top">
      <div class="top-row">
        <button class="icon-btn back" data-action="home" aria-label="Home">${ic('back')}</button>
        ${ui.editingTitle
          ? `<input id="titleEdit" class="title-input" data-setting="title" data-enter="blur" value="${esc(rawTitle(S.bill.title))}" placeholder="Name this bill" maxlength="60" aria-label="Bill name">`
          : `<button class="title title-btn ${rawTitle(S.bill.title) ? '' : 'untitled'}" data-action="editTitle" aria-label="Rename bill">${esc(rawTitle(S.bill.title) || 'Name this bill')} ${ic('pencil', 'faint')}</button>`}
        <button class="btn small" data-action="qr">${ic('qr')} Invite</button>
      </div>
      <nav class="seg" role="tablist" aria-label="Steps"><span class="seg-pill" aria-hidden="true" style="--i:${Math.max(0, Object.keys(tabs).indexOf(ui.tab))}"></span>${Object.entries(tabs).map(([k, v], i) => `<button role="tab" aria-selected="${ui.tab === k}" class="${ui.tab === k ? 'on' : ''} ${stepDone[k] ? 'done' : ''}" data-action="tab" data-tab="${k}"><span class="step-n">${stepDone[k] ? ic('check') : i + 1}</span>${v}</button>`).join('')}</nav>
    </header>
    <main>${autoBanner()}${body}</main>
    <footer class="bar">
      <div class="bar-left"><div class="bar-label">${!isOpen() && c.owing.length ? 'Still owed' : 'Bill total'}</div>${numEl('bar', !isOpen() && c.owing.length ? c.stillOwed : c.total, 'bar-value')}<div class="bar-sub">${meta}</div></div>
      ${cta}
    </footer>
    `;
}

function viewJoin() {
  const open = isOpen();
  const others = S.people;
  return `${corner()}<main class="center-screen"><div class="card hero">
    ${ic('receipt', 'hero-ic')}
    <p class="invite-line">${esc(hostName())} invited you to</p>
    <h1>${esc(rawTitle(S.bill.title) || 'split the bill')}</h1>
    <p class="muted small">${S.people.length} ${S.people.length === 1 ? 'person' : 'people'} so far${S.items.length ? ` · ${S.items.length} items` : ''}</p>
    ${open ? `<p class="muted">Add your name, then tap what you had.</p>
      <input id="joinName" class="inp big" data-model="joinName" data-enter="join" placeholder="Your name" autocomplete="given-name" maxlength="40" value="${esc(ui.joinName)}">
      ${ui.dupOf && personOf(ui.dupOf) ? `<div class="dup-box">
        <p>There's already a <b>${esc(personOf(ui.dupOf).name)}</b> on this bill. Is that you?</p>
        <button class="btn primary full" data-action="pickMe" data-id="${ui.dupOf}">Yes, that's me</button>
        <button class="btn full" data-action="joinAnyway">No, I'm someone else</button>
      </div>` : '<button class="btn primary full big" data-action="join">Continue</button>'}` : '<p class="muted">This bill is finalized.</p>'}
    ${others.length ? `<p class="muted small">${open ? 'Already added? Tap your name:' : 'Tap your name to see your total:'}</p>
      <div class="chips wrap center">${others.map((p) => `<button class="chip" data-action="pickMe" data-id="${p.id}">${esc(p.name)}</button>`).join('')}</div>` : ''}
  </div></main>`;
}

function viewCheck(me, r) {
  const amt = r.total;
  const paid = !!me.paid;
  return `${corner()}<main class="center-screen"><div class="card check-card">
    <p class="muted">${esc(billTitle())} · <button class="name-btn" data-action="renameStart" data-id="${me.id}">${esc(me.name)} ${ic('pencil')}</button></p>
    ${ui.renaming === me.id ? renameBox() : ''}
    ${numEl('huge', amt, 'huge', true)}
    ${paid ? `<p class="paid-note">${ic('check')} Paid — thank you</p>` : ''}
    <button class="details-toggle" data-action="toggleDetails" aria-expanded="${ui.showDetails}">${ui.showDetails ? 'Hide details' : 'See details'} ${ic(ui.showDetails ? 'minus' : 'plus')}</button>
    ${ui.showDetails ? breakdown(r) : ''}
    ${amt > 0 && !me.is_host ? (paid ? `
      <button class="btn ghost full small" data-action="iPaid">Mark as unpaid</button>` : `
      ${pay().venmo ? `<button class="btn venmo full big" data-action="payVenmo">Pay ${money(amt)} to ${esc(hostName())}</button>
      <p class="muted small venmo-to">on Venmo @${esc(pay().venmo)} · amount copied for you</p>` : ''}
      ${pay().zellePhone ? `<div class="zelle">
        <div class="zelle-head">Or Zelle <b>${esc(pay().zelleName)}</b></div>
        <button class="copy-row" data-action="copyText" data-text="${esc(zelleCopy())}" data-msg="${zelleIsEmail() ? 'Email copied' : 'Phone number copied'}"><span>${esc(pay().zellePhone)}</span><span class="copy">Copy</span></button>
        <button class="copy-row" data-action="copyText" data-text="${amt.toFixed(2)}" data-msg="Amount copied"><span>${money(amt)}</span><span class="copy">Copy</span></button>
        <p class="muted small">Open your bank app → Zelle → paste.</p>
      </div>` : ''}
      ${!pay().venmo && !pay().zellePhone ? `<p class="muted">Ask ${esc(S.people.find((p) => p.is_host)?.name || 'the host')} how to pay.</p>` : ''}
      <button class="btn full big" data-action="iPaid">${ic('check')} I've paid</button>`) : amt > 0 ? '' : '<p class="muted">Nothing to pay.</p>'}
    <button class="btn ghost full" data-action="notMe">Not ${esc(me.name)}?</button>
  </div></main>`;
}

function viewGuest() {
  const me = personOf(S.meId);
  if (!me) return viewJoin();
  const c = calc();
  const r = c.persons[me.id];
  if (!isOpen()) return viewCheck(me, r);
  const hasPicks = S.claims.some((x) => x.person_id === me.id); // their own taps, not 'everyone' items
  const done = !!me.done;
  const host = S.people.find((p) => p.is_host);
  return `<header class="top"><div class="top-row">
      <div class="title">${esc(billTitle())}</div>
      ${themeBtn()}
      <button class="btn small" data-action="qr" aria-label="Show QR code">${ic('qr')} Share</button>
    </div></header>
    <main>
      ${ui.renaming === me.id ? renameBox() : `<p class="lead">Hi <button class="name-btn" data-action="renameStart" data-id="${me.id}">${esc(me.name)} ${ic('pencil')}</button>${done ? '' : '<br>Tap everything you had. Shared something? Tap it too and it splits.'}</p>`}
      ${autoBanner() || (done ? `<section class="done-banner">
        <span class="done-ic">${ic('check')}</span>
        <div><div class="done-title">You’re all set</div><div class="done-sub">Keep this page open — your total and pay buttons appear here when ${host ? esc(host.name) : 'the host'} finalizes. You can lock your phone, but if you close the page you’ll need to scan the QR code again.</div></div>
      </section>` : '')}
      <section class="card ${done ? 'locked' : ''}"><div class="list">${(() => {
        const gs = groups();
        const coachIdx = !hasPicks && !done ? gs.findIndex((g) => !g.splitAll) : -1;
        return gs.map((g, i) => claimRow(g, me.id, { coach: i === coachIdx })).join('') || `<div class="empty-state waiting">${ic('receipt')}<p>Waiting for ${esc(hostName())} to add the items…</p><p class="muted small">They’ll pop up here on their own.</p></div>`;
      })()}</div></section>
      <div class="btn-row person-tools">
        ${hasPicks && !done ? `<button class="btn ghost small" data-action="resetMine">${ic('undo')} Start over</button>` : ''}
        <button class="btn ghost small" data-action="notMe">Not ${esc(me.name)}?</button>
      </div>
      ${done ? '' : '<p class="hint center">When you’ve picked everything, tap I’m done. Keep this page open — that’s where you’ll pay.</p>'}
    </main>
    <footer class="bar">
      <div class="bar-left"><div class="bar-label">Your total so far</div>${numEl('mine', r.total, 'bar-value')}<div class="bar-sub">${done ? `<span class="good-text">${ic('check')} You’re done</span>` : 'incl. tax & tip'}</div></div>
      ${!S.items.length ? '<button class="btn cta" disabled>Waiting for items</button>'
        : done ? ctaBtn(`${ic('pencil')} Edit picks`, 'toggleDone', 'outline')
        : hasPicks || r.lines.length ? ctaBtn(`${ic('check')} I’m done`, 'toggleDone')
        : ctaBtn('I didn’t order anything', 'toggleDone', 'outline')}
    </footer>`;
}

/* ---------- auto-finalize ---------- */
const AUTO_MS = 30000;
const clock = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
let autoSig = '';
let autoTimer = null;
let autoTick = null;
function readyToFinalize(c = calc()) {
  const guests = S.people.filter((p) => !p.is_host);
  return isOpen() && S.items.length > 0 && c.unassigned.length === 0 && guests.length > 0 && guests.every((p) => p.done);
}
// Called after every data refresh: starts, resets or cancels the one-minute countdown
function checkAutoFinalize() {
  if (!S.bill) { cancelAuto(); return; }
  const ready = readyToFinalize();
  const sig = JSON.stringify([S.claims.map((c) => c.item_id + c.person_id).sort(), S.people.map((p) => p.id + p.done + p.name), S.items.map((i) => i.id + i.split_all)]);
  if (!ready) { cancelAuto(); autoSig = sig; return; }
  if (ui.autoAt && sig === autoSig) return; // still counting, nothing changed
  autoSig = sig;
  // Start from the bill's last change (server time), then ask the server for the exact time left,
  // so a refresh or a late joiner sees the same countdown as everyone else.
  const last = Date.parse(S.bill.last_activity || '');
  const left = last ? Math.min(AUTO_MS, Math.max(0, last + AUTO_MS - Date.now())) : AUTO_MS;
  ui.autoAt = Date.now() + left;
  scheduleAuto(left);
  syncAuto();
}
let autoSyncSeq = 0;
async function syncAuto() {
  const seq = ++autoSyncSeq;
  const { data, error } = await sb.rpc('bill_try_finalize', { p_bill: S.billId });
  if (seq !== autoSyncSeq || !ui.autoAt || error) return;
  if (data > 0) { ui.autoAt = Date.now() + data * 1000; scheduleAuto(data * 1000); updateCountdown(); }
  else if (data === 0) { cancelAuto(); if (isHost()) afterFinalize(true); refreshSoon(); }
}
function cancelAuto() {
  ui.autoAt = null;
  clearTimeout(autoTimer); autoTimer = null;
  clearInterval(autoTick); autoTick = null;
}
function scheduleAuto(ms) {
  clearTimeout(autoTimer);
  autoTimer = setTimeout(tryAutoFinalize, ms);
  if (!autoTick) autoTick = setInterval(updateCountdown, 1000);
}
function updateCountdown() {
  const el = document.getElementById('autoCount');
  if (!el || !ui.autoAt) return;
  const s = Math.max(0, Math.ceil((ui.autoAt - Date.now()) / 1000));
  el.textContent = clock(s);
}
async function tryAutoFinalize() {
  if (!ui.autoAt || !readyToFinalize()) return;
  const { data, error } = await sb.rpc('bill_try_finalize', { p_bill: S.billId });
  if (error) {
    // Before the latest SQL: the host's phone can still finalize on its own
    if (isHost()) { cancelAuto(); await updateBill({ status: 'final' }); afterFinalize(true); }
    return;
  }
  if (data > 0) { ui.autoAt = Date.now() + data * 1000; scheduleAuto(data * 1000); return; }
  cancelAuto();
  if (data === 0 && isHost()) afterFinalize(true);
  refreshSoon();
}
function autoBanner() {
  if (!ui.autoAt || !isOpen()) return '';
  const s = Math.max(0, Math.ceil((ui.autoAt - Date.now()) / 1000));
  return `<section class="auto-banner">
    <span class="auto-ring"></span>
    <div class="auto-text"><div class="done-title">Everyone’s done</div><div class="done-sub">Sending totals in <b id="autoCount">${clock(s)}</b> unless something changes</div></div>
    ${isHost() ? '<button class="btn small primary" data-action="finalize">Now</button>' : ''}
  </section>`;
}

// (Old builds registered a service worker for notifications; remove it.)
navigator.serviceWorker?.getRegistrations?.().then((rs) => rs.forEach((r) => r.unregister())).catch(() => {});

function afterFinalize(auto) {
  toast(auto ? 'Everyone was done, so totals went out' : 'Sent! Everyone sees their total');
}

/* ---------- rendering & motion ---------- */
const TAB_ORDER = ['items', 'split', 'totals'];
let lastKey = null;
let enterTimer;
const prevNums = {};

function screenKey() {
  if (!configured) return 'setup';
  if (!S.billId) return ui.view === 'settings' ? 'settings' : 'home';
  if (S.error) return 'error';
  if (!S.bill) return 'loading';
  if (isHost()) return 'host-' + ui.tab;
  if (!personOf(S.meId)) return 'join';
  return isOpen() ? 'guest' : 'check';
}

function render() {
  // Keep the cursor where it was if the screen refreshes while typing
  const a = document.activeElement;
  const keepable = a && a.type !== 'color' && a.type !== 'checkbox';
  const fid = keepable ? a.id : null;
  const typing = keepable && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA');
  const val = typing ? a.value : null;
  let ss = null, se = null;
  try { ss = a.selectionStart; se = a.selectionEnd; } catch { /* number inputs */ }

  if (S.bill) checkAutoFinalize(); // decide the countdown before drawing it
  let html;
  if (!configured) html = viewSetup();
  else if (!S.billId) html = ui.view === 'settings' && store.get('bs_pin') ? viewSettings() : viewHome();
  else if (S.error === 'notfound') html = viewMessage('Bill not found', 'This bill was deleted, or the link is old — bills delete themselves after 30 days.');
  else if (S.error) html = viewMessage("Couldn't load", 'Check your connection and try again.');
  else if (!S.bill) html = viewLoading();
  else html = isHost() ? viewHost() : viewGuest();

  applyAccent();
  const key = screenKey();
  const prev = lastKey;
  const changed = key !== prev;
  lastKey = key;
  const tabSwitch = changed && prev?.startsWith('host-') && key.startsWith('host-');

  const swap = () => {
    $app.innerHTML = html;
    if (tabSwitch) {
      window.scrollTo(0, 0);
      // Glide the selected-tab pill from the old tab to the new one
      const pill = $app.querySelector('.seg-pill');
      if (pill && !reducedMotion()) {
        const to = pill.style.getPropertyValue('--i');
        pill.style.transition = 'none';
        pill.style.setProperty('--i', String(TAB_ORDER.indexOf(prev.slice(5))));
        void pill.offsetWidth;
        pill.style.transition = '';
        pill.style.setProperty('--i', to);
      }
    }
    if (fid) {
      const el = document.getElementById(fid);
      if (el) {
        if (typing && val !== null) el.value = val;
        el.focus({ preventScroll: true });
        try { if (ss !== null) el.setSelectionRange(ss, se); } catch { /* number inputs */ }
      }
    }
    afterRender();
  };

  if (tabSwitch && document.startViewTransition && !reducedMotion()) {
    // Slide between tabs; the selected-tab pill glides to its new spot
    document.documentElement.dataset.dir = TAB_ORDER.indexOf(key.slice(5)) > TAB_ORDER.indexOf(prev.slice(5)) ? 'fwd' : 'back';
    const vt = document.startViewTransition(swap);
    vt.ready?.catch(() => {}); vt.finished?.catch(() => {}); // an interrupted slide is harmless
  } else {
    swap();
    if (changed && key !== 'loading' && !reducedMotion()) {
      // New screen: content rises in, one card after another
      $app.classList.remove('enter');
      void $app.offsetWidth;
      $app.classList.add('enter');
      clearTimeout(enterTimer);
      enterTimer = setTimeout(() => $app.classList.remove('enter'), 900);
    }
  }
}

function afterRender() {
  if (ui.focusTitle && S.bill && isHost()) {
    ui.focusTitle = false;
    if (!rawTitle(S.bill.title)) { ui.editingTitle = true; render(); document.getElementById('titleEdit')?.focus({ preventScroll: true }); }
  }
  // Springy feedback on whatever was just tapped
  if (ui.flash) {
    const { attr, key } = ui.flash;
    ui.flash = null;
    const el = [...$app.querySelectorAll(`[data-${attr}]`)].find((x) => x.dataset[attr] === key);
    if (el && !reducedMotion()) { el.classList.add('pop'); setTimeout(() => el.classList.remove('pop'), 600); }
  }
  // Newly added items slide in
  if (ui.appear) {
    const keys = new Set(ui.appear);
    ui.appear = null;
    let i = 0;
    for (const el of $app.querySelectorAll('[data-item]')) {
      if (keys.has(el.dataset.item) && !reducedMotion()) {
        el.style.animationDelay = `${Math.min(i++, 12) * 35}ms`;
        el.classList.add('appear');
        setTimeout(() => { el.classList.remove('appear'); el.style.animationDelay = ''; }, 900);
      }
    }
  }
  animateNumbers();
}

// Money amounts count up or down instead of jumping
function animateNumbers() {
  for (const el of $app.querySelectorAll('[data-num]')) {
    const k = el.dataset.num;
    const to = num(el.dataset.val);
    let from = prevNums[k];
    prevNums[k] = to;
    if (from === undefined && el.dataset.fromzero) from = 0;
    if (from === undefined || Math.abs(from - to) < 0.005 || reducedMotion()) continue;
    const t0 = performance.now();
    const dur = Math.min(900, 380 + Math.abs(to - from) * 6);
    el.textContent = money(from);
    el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump');
    const step = (t) => {
      const p = Math.min(1, (t - t0) / dur);
      const e = 1 - Math.pow(1 - p, 3);
      el.textContent = money(from + (to - from) * e);
      if (p < 1 && el.isConnected) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
}

async function animateOut(attr, key) {
  const el = [...$app.querySelectorAll(`[data-${attr}]`)].find((x) => x.dataset[attr] === key);
  if (!el || reducedMotion()) return;
  el.style.height = el.offsetHeight + 'px';
  void el.offsetWidth;
  el.classList.add('leaving');
  await sleep(260);
}

function renderOverlay() {
  $overlay.innerHTML = ui.qrOpen && S.bill ? viewQr() : '';
}

// Large title shrinks as you scroll, like iOS
let scrolled = false;
window.addEventListener('scroll', () => {
  const s = window.scrollY > 24;
  if (s !== scrolled) { scrolled = s; document.body.classList.toggle('scrolled', s); }
}, { passive: true });

// Updates from other people wait until your finger is off the screen, so nothing moves mid-tap
let touching = false;
let pendingRender = false;
let touchTimer;
function renderRemote() {
  if (touching) { pendingRender = true; return; }
  render();
}
document.addEventListener('touchstart', () => { touching = true; clearTimeout(touchTimer); }, { passive: true });
const endTouch = () => {
  clearTimeout(touchTimer);
  touchTimer = setTimeout(() => {
    touching = false;
    if (pendingRender) { pendingRender = false; render(); }
  }, 450);
};
document.addEventListener('touchend', endTouch, { passive: true });
document.addEventListener('touchcancel', endTouch, { passive: true });

/* ---------- events ---------- */
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action],[data-stop]');
  if (!el || !el.dataset.action) return;
  const fn = A[el.dataset.action];
  if (fn) Promise.resolve(fn(el.dataset, el, e)).catch(showErr);
});
document.addEventListener('input', (e) => {
  if (e.target.id === 'accentPicker') {
    const h = normalizeHex(e.target.value);
    if (!h) return;
    ui.previewAccent = h; applyAccent();
    clearTimeout(accentSaveTimer);
    accentSaveTimer = setTimeout(() => saveAccent(h), 500);
    return;
  }
  if (e.target.id === 'accentHex') {
    // Live preview while typing a valid hex
    ui.accentHex = e.target.value;
    const h = normalizeHex(e.target.value);
    ui.previewAccent = h; applyAccent();
    return;
  }
  const m = e.target.dataset?.model;
  if (m) ui[m] = e.target.value;
});
document.addEventListener('change', (e) => {
  const gk = e.target.dataset?.gset;
  if (gk) {
    let v = e.target.value.trim();
    if (gk === 'venmo_user') v = v.replace(/^https?:\/\/(www\.)?venmo\.com\/(u\/)?/i, '').replace(/^@/, '').replace(/[/?#].*$/, '');
    e.target.value = v;
    saveSettings({ [gk]: v }).then(() => { if (!$toast.classList.contains('show')) toast('Saved'); });
    return;
  }
  if (e.target.dataset?.hostname) {
    const v = e.target.value.trim();
    if (v) { store.set('bs_host_name', v); toast('Saved'); }
    return;
  }
  if (e.target.id === 'accentPicker') {
    const h = normalizeHex(e.target.value);
    e.target.blur();
    if (h && h !== currentAccent()) saveAccent(h);
    return;
  }
  const k = e.target.dataset?.setting;
  if (!k || !S.bill || !isHost()) return;
  if (k === 'title') {
    ui.editingTitle = false;
    const t = e.target.value.trim();
    renameRecent(S.billId, t);
    updateBill({ title: t });
  } else {
    if (!editable()) { render(); return; }
    updateBill({ [k]: round2(Math.abs(num(e.target.value))) });
  }
});
document.addEventListener('keydown', (e) => {
  const act = e.target.dataset?.enter;
  if (e.key === 'Enter' && act && A[act]) {
    e.preventDefault();
    Promise.resolve(A[act](e.target.dataset, e.target)).catch(showErr);
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && ui.qrOpen) A.closeQr();
  if (e.key === 'Escape' && e.target.id === 'titleEdit') { ui.editingTitle = false; render(); }
});

function start() {
  if (pendingUndo) finishUndo('commit');
  cancelAuto(); autoSig = ''; lastLoadSig = '';
  const id = new URLSearchParams(location.search).get('b');
  S.billId = id && /^[A-Za-z0-9]{16,40}$/.test(id) ? id : null;
  S.bill = null; S.items = []; S.people = []; S.claims = []; S.error = null;
  S.hostKey = S.billId ? store.get('bs_host_' + S.billId) : null;
  S.meId = S.billId ? store.get('bs_me_' + S.billId) : null;
  ui.activePerson = S.hostKey ? S.meId : null; ui.openPerson = null; ui.editing = null; ui.qrOpen = false; ui.openOnly = false;
  for (const k of Object.keys(prevNums)) delete prevNums[k];
  document.body.classList.remove('sheet-open');
  renderOverlay();
  render();
  subscribe();
  if (S.billId && sb) {
    load().catch((e) => { console.error(e); S.error = 'load'; render(); });
  }
  if (sb && store.get('bs_pin') && (!S.billId || !S.hostKey)) {
    const billId = S.billId;
    loadHostBills().then((ok) => {
      if (!ok || billId !== S.billId) return;
      if (billId && !S.hostKey) { S.hostKey = store.get('bs_host_' + billId); lastLoadSig = ''; load().catch(() => {}); }
      render();
    });
  }
}
window.addEventListener('popstate', start);
applyTheme();
loadSettings();
start();
