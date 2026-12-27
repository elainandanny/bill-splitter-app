'use strict';

/* ============================================================
   SETTINGS — fill in the two Supabase values
   (Supabase → your project → Project Settings → API)
   ============================================================ */
const CONFIG = {
  SUPABASE_URL: 'https://gqqqgwawkuomfpydvakl.supabase.co',
  SUPABASE_ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImdxcXFnd2F3a3VvbWZweWR2YWtsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODE5MTAxOTMsImV4cCI6MjA5NzQ4NjE5M30.xcr6YXXoIhcPr6VViGHfa6uJ9LXHYP4Zo3e-_IZjK-Y',
  VENMO_USER: 'theDannyLin',
  ZELLE_NAME: 'Elaina Lei',
  ZELLE_PHONE: '(917) 667-5727',
};

const RECEIPT_PROMPT = `Read this receipt photo and reply with ONLY JSON (no other text) in exactly this format:
{"items":[{"name":"Item name","price":0.00}],"tax":0.00,"tip":0.00}

Rules:
- price = the line total for that item, in dollars.
- If a line has a quantity above 1 (for example "2 Beer 12.00"), list each one separately with its share of the price: {"name":"Beer","price":6.00},{"name":"Beer","price":6.00}.
- Do not include subtotal, total, tax, tip or payment lines in items.
- tax = total tax in dollars (0 if none).
- tip = tip, gratuity or service charge in dollars (0 if none).
- Discounts: list them as an item with a negative price.`;

/* ============================================================ */

const $app = document.getElementById('app');
const $toast = document.getElementById('toast');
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
const S = { hostBills: null, billId: null, hostKey: null, meId: null, bill: null, items: [], people: [], claims: [], error: null };
// Screen-only state
const ui = {
  tab: 'items', activePerson: null, openPerson: null,
  draftName: '', draftPrice: '', importText: '', importOpen: true, manualPaste: false,
  newPerson: '', joinName: '', pin: '', showPin: false, editing: null, editName: '', editPrice: '', editQty: '1',
  qrOpen: false, busy: false,
};

/* ---------- helpers ---------- */
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const money = (n) => (n < -0.004 ? '-' : '') + '$' + Math.abs(round2(n)).toFixed(2);
const isHost = () => !!S.hostKey;
const nameOf = (id) => S.people.find((p) => p.id === id)?.name || '?';
const guestLink = () => `${location.origin}${location.pathname}?b=${S.billId}`;
const phoneDigits = () => CONFIG.ZELLE_PHONE.replace(/\D/g, '');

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
  toastTimer = setTimeout(() => $toast.classList.remove('show'), 2200);
}
function showErr(e) {
  console.error(e);
  toast(e?.message ? `Error: ${e.message}` : 'Something went wrong');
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

/* Recent bills hosted on this phone */
function getRecent() {
  try { return JSON.parse(store.get('bs_recent') || '[]').filter((r) => store.get('bs_host_' + r.id)); } catch { return []; }
}
function saveRecent(list) { store.set('bs_recent', JSON.stringify(list.slice(0, 10))); }
function addRecent(id, title) { saveRecent([{ id, title, at: Date.now() }, ...getRecent().filter((r) => r.id !== id)]); }
function renameRecent(id, title) { saveRecent(getRecent().map((r) => (r.id === id ? { ...r, title } : r))); }

/* ---------- money math ---------- */
function calc() {
  const b = S.bill || {};
  const subtotal = S.items.reduce((s, i) => s + num(i.price), 0);
  const tax = b.tax_type === 'percent' ? (subtotal * num(b.tax_value)) / 100 : num(b.tax_value);
  const tip = b.tip_type === 'percent' ? (subtotal * num(b.tip_value)) / 100 : num(b.tip_value);

  const personIds = new Set(S.people.map((p) => p.id));
  const byItem = {};
  for (const c of S.claims) {
    if (personIds.has(c.person_id)) (byItem[c.item_id] ||= []).push(c.person_id);
  }

  const persons = {};
  for (const p of S.people) persons[p.id] = { person: p, lines: [], sub: 0, tax: 0, tip: 0, total: 0 };

  const unassigned = [];
  for (const it of S.items) {
    const ids = byItem[it.id] || [];
    if (!ids.length) { unassigned.push(it); continue; }
    const share = num(it.price) / ids.length;
    for (const id of ids) {
      persons[id].lines.push({ item: it, amount: share, split: ids.length });
      persons[id].sub += share;
    }
  }

  for (const r of Object.values(persons)) {
    const f = subtotal ? r.sub / subtotal : 0;
    r.tax = tax * f;
    r.tip = tip * f;
    let t = round2(r.sub + r.tax + r.tip);
    if (b.rounding === 'person' && r.sub > 0) {
      const up = Math.ceil(t - 0.0001);
      r.tip += up - t;
      t = up;
    }
    r.total = t;
  }

  const collected = Object.values(persons).reduce((s, r) => s + r.total, 0);
  return { subtotal, tax, tip, total: subtotal + tax + tip, collected, byItem, persons, unassigned };
}

function parseReceipt(text) {
  const t = String(text)
    .replace(/```(?:json)?/gi, '')
    .replace(/[\u201C\u201D\u201E\u201F\u2033\u00AB\u00BB]/g, '"') // curly double quotes (iPhone Smart Punctuation)
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")               // curly single quotes
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')                    // invisible zero-width characters
    .replace(/[\u00A0\u2007\u202F]/g, ' ')                          // non-breaking spaces
    .replace(/,\s*([}\]])/g, '$1')                                  // trailing commas
    .trim();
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
    const field = (k) => (t.match(new RegExp(`"${k}"\\s*:\\s*"?\\$?\\s*(-?\\d+(?:\\.\\d+)?)`, 'i')) || [])[1];
    j = { items: found, tax: field('tax'), tip: field('tip') };
  }

  const items = j.items
    .map((x) => ({ name: String(x.name ?? '').trim().slice(0, 80), price: round2(num(String(x.price ?? '').replace(/[$,\s]/g, ''))) }))
    .filter((x) => x.name && x.price !== 0);
  if (!items.length) throw new Error('No items found');
  return { items, tax: round2(num(j.tax)), tip: round2(num(j.tip)) };
}

const payNote = () => `${S.bill?.title || 'Bill'} split`;
const venmoLink = (amount, note) =>
  `https://venmo.com/u/${encodeURIComponent(CONFIG.VENMO_USER)}?txn=pay&amount=${amount.toFixed(2)}&note=${encodeURIComponent(note)}`;

/* ---------- data ---------- */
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
  if (!b.data) { S.error = 'notfound'; S.bill = null; render(); return; }
  S.bill = b.data;
  S.items = (i.data || []).map((x) => ({ ...x, price: num(x.price) }));
  S.people = p.data || [];
  S.claims = c.data || [];
  S.error = null;
  if (ui.activePerson && !S.people.some((x) => x.id === ui.activePerson)) ui.activePerson = null;
  render();
}

// Host login: the PIN unlocks every bill (and its host key) in any browser
async function loadHostBills(pin) {
  pin = (pin || store.get('bs_pin') || '').trim();
  if (!pin || !sb) return false;
  const { data, error } = await sb.rpc('bill_host_bills', { p_pin: pin });
  if (error) {
    if (/wrong host pin/i.test(error.message)) { store.del('bs_pin'); S.hostBills = null; }
    else if (/could not find the function/i.test(error.message)) toast('⚙️ Run the latest Supabase SQL to sync bills across browsers');
    else console.error(error);
    return false;
  }
  store.set('bs_pin', pin);
  S.hostBills = data || [];
  for (const b of S.hostBills) store.set('bs_host_' + b.bill_id, b.host_key);
  return true;
}

let refreshTimer;
function refreshSoon() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => load().catch(() => {}), 200);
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
    channel.on('postgres_changes', { event: 'DELETE', schema: 'public', table }, refreshSoon);
  }
  channel.on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'bill_bills', filter: `id=eq.${id}` }, refreshSoon);
  channel.subscribe();
}

// Safety net in case the live connection drops (phones sleep, etc.)
setInterval(() => { if (S.billId && document.visibilityState === 'visible') load().catch(() => {}); }, 15000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.billId) refreshSoon(); });

async function hostRpc(fn, args) {
  const { error } = await sb.rpc(fn, { p_bill: S.billId, p_key: S.hostKey, ...args });
  if (error) { showErr(error); refreshSoon(); }
}
async function updateBill(patch) {
  Object.assign(S.bill, patch);
  render();
  await hostRpc('bill_update', { p_patch: patch });
}
async function addPerson(name) {
  const id = uuid();
  const p = { id, bill_id: S.billId, name: name.slice(0, 40), created_at: new Date().toISOString() };
  S.people.push(p);
  render();
  const { error } = await sb.from('bill_people').insert({ id, bill_id: S.billId, name: p.name });
  if (error) {
    S.people = S.people.filter((x) => x.id !== id);
    showErr(error);
    render();
    return null;
  }
  return p;
}

/* ---------- grouping ---------- */

// Same name + same price = one group with a quantity. Each unit is still its own row in the database.
function groups() {
  const m = new Map();
  for (const it of S.items) {
    const key = it.name.trim().toLowerCase() + '|' + num(it.price).toFixed(2);
    if (!m.has(key)) m.set(key, { key, name: it.name.trim(), price: num(it.price), units: [] });
    m.get(key).units.push(it);
  }
  return [...m.values()];
}
const groupByKey = (k) => groups().find((g) => g.key === k);
const claimersOf = (unitId) => S.claims.filter((c) => c.item_id === unitId && S.people.some((p) => p.id === c.person_id)).map((c) => c.person_id);

// How much of a group each person has (1, 2, ½ …)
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

// Person's lines merged: "2× Cheeseburger", "Milkshake ÷2"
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

async function addClaim(itemId, pid) {
  S.claims.push({ bill_id: S.billId, item_id: itemId, person_id: pid });
  render();
  const { error } = await sb.from('bill_claims').insert({ bill_id: S.billId, item_id: itemId, person_id: pid });
  if (error) { showErr(error); refreshSoon(); }
}
async function removeClaim(itemId, pid) {
  S.claims = S.claims.filter((c) => !(c.item_id === itemId && c.person_id === pid));
  render();
  const { error } = await sb.from('bill_claims').delete().eq('item_id', itemId).eq('person_id', pid);
  if (error) { showErr(error); refreshSoon(); }
}
async function clearPicks(pid) {
  if (!pid) return;
  if (S.bill.status !== 'open') { toast('🔒 This bill is finalized'); return; }
  S.claims = S.claims.filter((c) => c.person_id !== pid);
  render();
  const { error } = await sb.from('bill_claims').delete().eq('bill_id', S.billId).eq('person_id', pid);
  if (error) { showErr(error); refreshSoon(); }
}
function claimPid() {
  const pid = isHost() ? ui.activePerson : S.meId;
  if (!pid) { toast('👆 Tap a person first'); return null; }
  if (S.bill.status !== 'open') { toast('🔒 This bill is finalized'); return null; }
  return pid;
}

/* ---------- actions (buttons use data-action="name") ---------- */
const A = {
  async newBill() {
    const pin = (store.get('bs_pin') || ui.pin).trim();
    if (!pin) { A.showPinBox(); return; }
    ui.busy = true; render();
    const id = randId(20);
    const key = randId(32);
    const title = `Dinner ${new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`;
    const { error } = await sb.rpc('bill_create', { p_bill: id, p_key: key, p_title: title, p_pin: pin });
    ui.busy = false;
    if (error) {
      if (/wrong host pin/i.test(error.message)) {
        store.del('bs_pin'); ui.pin = ''; ui.showPin = true; render();
        toast('🔒 Wrong PIN — try again');
      } else if (/could not find the function|does not exist/i.test(error.message)) {
        render(); toast('⚙️ Run the updated supabase-setup.sql in Supabase first');
      } else { showErr(error); render(); }
      return;
    }
    store.set('bs_pin', pin); ui.pin = ''; ui.showPin = false;
    store.set('bs_host_' + id, key);
    addRecent(id, title);
    history.pushState(null, '', '?b=' + id);
    ui.tab = 'items'; ui.importOpen = true;
    start();
  },
  hidePinBox() { ui.showPin = false; ui.pin = ''; render(); },
  showPinBox() { ui.showPin = true; render(); document.getElementById('pin')?.focus(); },
  async unlock() {
    const pin = ui.pin.trim();
    if (!pin) { toast('🔒 Enter your host PIN'); return; }
    ui.busy = true; render();
    const ok = await loadHostBills(pin);
    ui.busy = false;
    if (ok) { ui.pin = ''; ui.showPin = false; toast('🔓 Welcome back'); }
    else if (!store.get('bs_pin')) toast('🔒 Wrong PIN — try again');
    render();
  },
  async deleteBill(d) {
    const r = homeBills().find((x) => x.id === d.id);
    if (!confirm(`Delete "${r ? r.title : 'this bill'}" for everyone?\n\nFriends' links will stop working. This can't be undone.`)) return;
    const { error } = await sb.rpc('bill_delete', { p_bill: d.id, p_key: store.get('bs_host_' + d.id) });
    // "Only the host" also happens when the bill already expired, so it's safe to drop it from the list
    if (error && !/only the host/i.test(error.message)) {
      if (/could not find the function/i.test(error.message)) toast('⚙️ Run the updated supabase-setup.sql in Supabase first');
      else showErr(error);
      return;
    }
    saveRecent(getRecent().filter((x) => x.id !== d.id));
    if (S.hostBills) S.hostBills = S.hostBills.filter((b) => b.bill_id !== d.id);
    store.del('bs_host_' + d.id);
    render();
    toast('🗑️ Bill deleted');
  },
  home() { history.pushState(null, '', location.pathname); start(); },
  retry() { start(); },
  tab(d) { ui.tab = d.tab; render(); window.scrollTo(0, 0); },
  blur(d, el) { el.blur(); },

  // Items
  async addItem() {
    const name = ui.draftName.trim();
    const price = parseFloat(ui.draftPrice);
    if (!name || !Number.isFinite(price)) { toast('✏️ Add a name and a price'); return; }
    const it = { id: uuid(), name, price: round2(price), position: S.items.length };
    S.items.push(it);
    ui.draftName = ''; ui.draftPrice = '';
    render();
    document.getElementById('draftName')?.focus();
    await hostRpc('bill_add_items', { p_items: [it] });
  },
  editItem(d) {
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
    const g = groupByKey(ui.editing);
    const name = ui.editName.trim();
    const price = parseFloat(ui.editPrice);
    const qty = Math.min(50, Math.max(1, parseInt(ui.editQty, 10) || 1));
    if (!g || !name || !Number.isFinite(price)) { toast('✏️ Add a name and a price'); return; }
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
    while (units.length + added.length < qty) added.push({ id: uuid(), name, price: round2(price), position: pos++ });
    const del = new Set(toDelete.map((u) => u.id));
    S.items = S.items.filter((i) => !del.has(i.id)).concat(added);
    S.claims = S.claims.filter((c) => !del.has(c.item_id));
    ui.editing = null;
    render();
    await hostRpc('bill_add_items', { p_items: [...units, ...added] });
    for (const u of toDelete) await hostRpc('bill_delete_item', { p_item: u.id });
  },
  async deleteGroup(d) {
    const g = groupByKey(d.key);
    if (!g) return;
    if (g.units.length > 1 && !confirm(`Remove all ${g.units.length} ${g.name}?`)) return;
    const del = new Set(g.units.map((u) => u.id));
    S.items = S.items.filter((x) => !del.has(x.id));
    S.claims = S.claims.filter((c) => !del.has(c.item_id));
    render();
    for (const u of g.units) await hostRpc('bill_delete_item', { p_item: u.id });
  },
  async clearItems() {
    if (!confirm(`Remove all ${S.items.length} items?\n\nEveryone's picks will be cleared too.`)) return;
    S.items = []; S.claims = [];
    render();
    toast('🧹 Items cleared');
    await hostRpc('bill_clear_items', {});
  },
  async resetMine() {
    if (!confirm('Clear everything you picked and start over?')) return;
    await clearPicks(S.meId);
    toast('↺ Cleared — tap your items again');
  },
  async resetPerson() {
    const pid = ui.activePerson;
    if (!pid || !confirm(`Clear everything ${nameOf(pid)} picked?`)) return;
    await clearPicks(pid);
    toast(`↺ Cleared ${nameOf(pid)}'s picks`);
  },
  toggleImport() { ui.importOpen = !ui.importOpen; render(); },
  copyPrompt() { copy(RECEIPT_PROMPT, '📋 Prompt copied — now open ChatGPT'); },
  async pasteReceipt() {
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
    let r;
    try { r = parseReceipt(ui.importText); } catch { ui.importOpen = true; render(); toast("😕 Couldn't find any items — copy ChatGPT's whole reply"); return; }
    const start = S.items.length;
    const its = r.items.map((x, k) => ({ id: uuid(), name: x.name, price: x.price, position: start + k }));
    S.items.push(...its);
    ui.importText = ''; ui.importOpen = false; ui.manualPaste = false;
    render();
    toast(`✨ Added ${its.length} items`);
    await hostRpc('bill_add_items', { p_items: its });
    const patch = {};
    if (r.tax > 0) Object.assign(patch, { tax_type: 'dollar', tax_value: r.tax });
    if (r.tip > 0) Object.assign(patch, { tip_type: 'dollar', tip_value: r.tip });
    if (Object.keys(patch).length) await updateBill(patch);
  },

  // Tax & tip
  setOpt(d) { updateBill({ [d.key]: d.val }); },
  setTip(d) { updateBill({ tip_type: 'percent', tip_value: num(d.pct) }); },
  toggleRounding() { updateBill({ rounding: S.bill.rounding === 'person' ? 'none' : 'person' }); },

  // People and claims
  pickPerson(d) { ui.activePerson = ui.activePerson === d.id ? null : d.id; render(); },
  async addPersonHost() {
    const name = ui.newPerson.trim();
    if (!name) return;
    ui.newPerson = '';
    const p = await addPerson(name);
    if (p) { ui.activePerson = p.id; render(); }
  },
  async removePerson(d) {
    if (!confirm(`Remove ${nameOf(d.id)} from this bill?`)) return;
    S.people = S.people.filter((p) => p.id !== d.id);
    S.claims = S.claims.filter((c) => c.person_id !== d.id);
    ui.activePerson = null;
    render();
    await hostRpc('bill_remove_person', { p_person: d.id });
  },
  // Tap a row: single item toggles; a group with quantity adds one more
  async tapGroup(d) {
    const pid = claimPid();
    const g = groupByKey(d.key);
    if (!pid || !g) return;
    if (g.units.length === 1) {
      const u = g.units[0];
      return claimersOf(u.id).includes(pid) ? removeClaim(u.id, pid) : addClaim(u.id, pid);
    }
    return A.plus(d);
  },
  async plus(d) {
    const pid = claimPid();
    const g = groupByKey(d.key);
    if (!pid || !g) return;
    const free = g.units.filter((u) => !claimersOf(u.id).includes(pid));
    if (!free.length) { toast(`That's all ${g.units.length} 😅`); return; }
    free.sort((a, b) => claimersOf(a.id).length - claimersOf(b.id).length); // unclaimed first, then share
    await addClaim(free[0].id, pid);
  },
  async minus(d) {
    const pid = claimPid();
    const g = groupByKey(d.key);
    if (!pid || !g) return;
    const mine = g.units.filter((u) => claimersOf(u.id).includes(pid));
    if (mine.length) await removeClaim(mine[mine.length - 1].id, pid);
  },

  // Invite
  qr() { ui.qrOpen = true; render(); },
  closeQr() { ui.qrOpen = false; render(); },
  copyLink() { copy(guestLink(), '🔗 Link copied'); },
  shareLink() { share({ title: S.bill.title, text: `🧾 Tap what you had for ${S.bill.title}:`, url: guestLink() }); },

  // Totals
  togglePerson(d) { ui.openPerson = ui.openPerson === d.id ? null : d.id; render(); },
  sharePerson(d) {
    const r = calc().persons[d.id];
    if (!r) return;
    const lines = personLines(r).map((a) => `• ${lineLabel(a)}${a.split > 1 ? ` (split ${a.split} ways)` : ''}: ${money(a.amount)}`).join('\n');
    const text = [
      `🧾 ${r.person.name}, your share of ${S.bill.title} is ${money(r.total)}`,
      lines,
      `Tax ${money(r.tax)} · Tip ${money(r.tip)}`,
      '',
      `💸 Venmo: ${venmoLink(r.total, payNote())}`,
      `🏦 Zelle: ${CONFIG.ZELLE_NAME} ${CONFIG.ZELLE_PHONE}`,
      '',
      `Your check: ${guestLink()}`,
    ].join('\n');
    share({ text });
  },
  async finalize() {
    const c = calc();
    if (c.unassigned.length && !confirm(`${c.unassigned.length} item(s) haven't been claimed by anyone. Finalize anyway?`)) return;
    await updateBill({ status: 'final' });
    toast('🚀 Sent! Everyone now sees their total');
  },
  reopen() { updateBill({ status: 'open' }); },

  // Guest
  async join() {
    const name = ui.joinName.trim();
    if (!name) { toast('✏️ Type your name'); return; }
    const p = await addPerson(name);
    if (p) { S.meId = p.id; store.set('bs_me_' + S.billId, p.id); ui.joinName = ''; render(); }
  },
  pickMe(d) { S.meId = d.id; store.set('bs_me_' + S.billId, d.id); render(); },
  notMe() { S.meId = null; store.del('bs_me_' + S.billId); render(); },
  copyText(d) { copy(d.text, d.msg); },
};

/* ---------- views ---------- */
const sumLine = (label, n) => `<div class="sum"><span>${label}</span><span>${money(n)}</span></div>`;
const initials = (name) => esc((name.trim()[0] || '?').toUpperCase());

function viewSetup() {
  return `<main class="center-screen"><div class="card hero">
    <div class="emoji">🔧</div><h1>Almost ready</h1>
    <p class="muted">Add your Supabase Project URL and anon key at the top of <b>app.js</b>, then reload.</p>
  </div></main>`;
}
function viewLoading() {
  return `<main class="center-screen"><div class="loader">🧾</div></main>`;
}
function viewMessage(title, text) {
  return `<main class="center-screen"><div class="card hero"><div class="emoji">🤔</div><h1>${title}</h1>
    <p class="muted">${text}</p>
    <button class="btn full" data-action="retry">Try again</button>
    <button class="btn ghost full" data-action="home">Home</button></div></main>`;
}

// Bills from the server when logged in with the PIN, otherwise this browser's list
function homeBills() {
  if (S.hostBills) return S.hostBills.map((b) => ({ id: b.bill_id, title: b.title, at: b.created_at, final: b.status === 'final' }));
  return getRecent();
}

function viewHome() {
  const hasPin = !!store.get('bs_pin');
  const bills = homeBills();
  const startBtn = `<button class="btn primary full big" data-action="newBill" ${ui.busy ? 'disabled' : ''}>${ui.busy ? 'One sec…' : 'Start a new bill'}</button>`;
  const pinBox = `
    <input id="pin" class="inp big" data-model="pin" data-enter="unlock" type="password" inputmode="numeric" autocomplete="current-password" placeholder="Host PIN" value="${esc(ui.pin)}">
    <button class="btn primary full big" data-action="unlock" ${ui.busy ? 'disabled' : ''}>${ui.busy ? 'One sec…' : 'Unlock'}</button>`;
  return `<main class="center-screen">
    <div class="card hero home-hero">
      <div class="emoji">🧾</div>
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
      ${bills.map((r) => `<div class="row">
        <a class="row-main" href="?b=${encodeURIComponent(r.id)}"><span class="row-name">${esc(r.title)}${r.final ? ' <span class="muted small">· finalized</span>' : ''}</span><span class="muted small">${new Date(r.at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</span></a>
        <button class="icon-btn" data-action="deleteBill" data-id="${esc(r.id)}" aria-label="Delete ${esc(r.title)}">🗑️</button>
      </div>`).join('')}
    </div></section>` : ''}
  </main>`;
}

function finalBanner() {
  if (S.bill.status !== 'final') return '';
  return `<div class="banner"><span>✅ Finalized — everyone sees their total</span><button class="btn small" data-action="reopen">Reopen</button></div>`;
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
          <button data-action="editQtyStep" data-step="-1" aria-label="Less">−</button><b>${esc(ui.editQty)}</b><button data-action="editQtyStep" data-step="1" aria-label="More">+</button>
        </div></div>
      </div>
      <div class="btn-row"><button class="btn" data-action="cancelEdit">Cancel</button><button class="btn primary" data-action="saveEdit">Save</button></div>
    </div>`;
  }
  return `<div class="row">
    <button class="row-main" data-action="editItem" data-key="${esc(g.key)}">
      <span class="row-name">${q > 1 ? `<span class="qty">${q}×</span> ` : ''}${esc(g.name)}</span>
      ${priceCol(g)}
    </button>
    <button class="icon-btn" data-action="deleteGroup" data-key="${esc(g.key)}" aria-label="Delete ${esc(g.name)}">✕</button>
  </div>`;
}

function opt(key, val, label) {
  return `<button class="${S.bill[key] === val ? 'on' : ''}" data-action="setOpt" data-key="${key}" data-val="${val}">${label}</button>`;
}

function hostItems(c) {
  const b = S.bill;
  const gs = groups();
  return `${finalBanner()}
  <section class="card">
    <label class="lbl" for="title">Bill name</label>
    <input id="title" class="inp" data-setting="title" data-enter="blur" value="${esc(b.title)}" maxlength="60">
  </section>

  <section class="card">
    <button class="card-head" data-action="toggleImport"><span>📸 Scan receipt with ChatGPT</span><span class="chev">${ui.importOpen ? '−' : '+'}</span></button>
    ${ui.importOpen ? `
      <ol class="steps">
        <li><button class="btn small" data-action="copyPrompt">📋 Copy prompt</button></li>
        <li>In ChatGPT, attach a photo of the receipt, paste the prompt and send. <a class="link" href="https://chatgpt.com/" target="_blank" rel="noopener">Open ChatGPT ↗</a></li>
        <li>Tap <b>Copy</b> on ChatGPT's reply, come back here and tap:</li>
      </ol>
      <button class="btn primary full big" data-action="pasteReceipt" style="margin-top:12px">📥 Paste ChatGPT reply</button>
      <button class="btn ghost full small" data-action="showManual">${ui.manualPaste ? 'Hide paste box' : 'Or paste it yourself'}</button>
      ${ui.manualPaste ? `
        <textarea id="importText" class="inp" data-model="importText" rows="4" placeholder='{"items":[ ... ]}'>${esc(ui.importText)}</textarea>
        <button class="btn full" data-action="importReceipt">Fill in items</button>` : ''}` : ''}
  </section>

  <section class="card">
    <h2>🍽️ Items <span class="muted">${S.items.length || ''}</span></h2>
    <div class="list">${gs.map(itemRow).join('') || '<p class="empty">No items yet. Scan the receipt or add them below.</p>'}</div>
    <div class="add-row">
      <input id="draftName" class="inp" data-model="draftName" data-enter="addItem" placeholder="Item" value="${esc(ui.draftName)}" maxlength="80">
      <input id="draftPrice" class="inp price" data-model="draftPrice" data-enter="addItem" placeholder="0.00" type="number" step="0.01" inputmode="decimal" value="${esc(ui.draftPrice)}">
      <button class="btn primary" data-action="addItem" aria-label="Add item">Add</button>
    </div>
    <p class="hint">Tap an item to edit it or change the quantity.</p>
    ${S.items.length ? `<button class="btn ghost full small danger-text" data-action="clearItems">🧹 Clear all items</button>` : ''}
  </section>

  <section class="card">
    <h2>🧮 Tax & tip</h2>
    <div class="field">
      <label class="lbl" for="tax_value">🏛️ Tax</label>
      <div class="inline">
        <div class="toggle">${opt('tax_type', 'dollar', '$')}${opt('tax_type', 'percent', '%')}</div>
        <input id="tax_value" class="inp" data-setting="tax_value" data-enter="blur" type="number" step="0.01" inputmode="decimal" placeholder="0" value="${num(b.tax_value) || ''}">
        <span class="muted calc">${money(c.tax)}</span>
      </div>
    </div>
    <div class="field">
      <label class="lbl" for="tip_value">💁 Tip</label>
      <div class="inline">
        <div class="toggle">${opt('tip_type', 'percent', '%')}${opt('tip_type', 'dollar', '$')}</div>
        <input id="tip_value" class="inp" data-setting="tip_value" data-enter="blur" type="number" step="0.01" inputmode="decimal" placeholder="0" value="${num(b.tip_value) || ''}">
        <span class="muted calc">${money(c.tip)}</span>
      </div>
      <div class="chips">${[15, 18, 20, 22].map((p) => `<button class="chip ${b.tip_type === 'percent' && num(b.tip_value) === p ? 'on' : ''}" data-action="setTip" data-pct="${p}">${p}%</button>`).join('')}</div>
    </div>
    <label class="switch-row">
      <span>🎯 Round each person up to the dollar<br><span class="muted small">The extra goes to the tip</span></span>
      <input type="checkbox" data-action="toggleRounding" ${b.rounding === 'person' ? 'checked' : ''}>
    </label>
  </section>`;
}

function claimRow(g, pid) {
  const q = g.units.length;
  const { shares, open } = groupShares(g);
  const mineUnits = pid ? g.units.filter((u) => claimersOf(u.id).includes(pid)).length : 0;
  const who = [...shares.entries()].map(([id, n]) => esc(nameOf(id)) + shareLabel(n));
  if (open) who.push(`<span class="left">${q > 1 ? `${open} left` : 'Nobody yet'}</span>`);
  const hint = q > 1 && pid && !mineUnits && S.bill.status === 'open' ? ' · tap to take 1' : '';
  return `<div class="claim ${mineUnits ? 'on' : ''}">
    <button class="claim-tap" data-action="tapGroup" data-key="${esc(g.key)}">
      <span class="check">${mineUnits ? (q > 1 ? mineUnits : '✓') : ''}</span>
      <span class="claim-main">
        <span class="claim-name">${q > 1 ? `<span class="qty">${q}×</span> ` : ''}${esc(g.name)}</span>
        <span class="claim-who">${who.join(', ')}${hint}</span>
      </span>
      ${priceCol(g)}
    </button>
    ${q > 1 && mineUnits ? `<div class="stepper">
      <span class="stepper-label">${pid === S.meId && !isHost() ? 'You' : esc(nameOf(pid))}: <b>${mineUnits}</b> of ${q}</span>
      <button data-action="minus" data-key="${esc(g.key)}" aria-label="One less">−</button>
      <button data-action="plus" data-key="${esc(g.key)}" aria-label="One more">+</button>
    </div>` : ''}
  </div>`;
}

function hostSplit(c) {
  const active = ui.activePerson;
  return `${finalBanner()}
  <section class="card">
    <h2>👯 People</h2>
    <div class="chips wrap">${S.people.map((p) => `<span class="person ${active === p.id ? 'on' : ''}">
        <button data-action="pickPerson" data-id="${p.id}"><span class="avatar">${initials(p.name)}</span>${esc(p.name)} <span class="muted">${money(c.persons[p.id].total)}</span></button>
        ${active === p.id ? `<button class="x" data-action="removePerson" data-id="${p.id}" aria-label="Remove ${esc(p.name)}">✕</button>` : ''}
      </span>`).join('') || '<p class="empty">No one yet — tap 📲 Invite to show the QR code.</p>'}</div>
    <div class="add-row">
      <input id="newPerson" class="inp" data-model="newPerson" data-enter="addPersonHost" placeholder="Add someone without a phone" value="${esc(ui.newPerson)}" maxlength="40">
      <button class="btn" data-action="addPersonHost">Add</button>
    </div>
    <p class="hint">${active ? `👆 Tap everything <b>${esc(nameOf(active))}</b> had.` : 'Tap a person, then tap their items. Friends who join with the QR code pick their own.'}</p>
    ${active && S.claims.some((x) => x.person_id === active) ? `<button class="btn ghost full small" data-action="resetPerson">↺ Clear ${esc(nameOf(active))}'s picks</button>` : ''}
  </section>
  <section class="card">
    <h2>🍽️ Items</h2>
    <div class="list">${groups().map((g) => claimRow(g, active)).join('') || '<p class="empty">Add items first.</p>'}</div>
  </section>`;
}

function breakdown(r) {
  return `<div class="bd">
    ${personLines(r).map((a) => `<div class="sum"><span>${esc(lineLabel(a))}${a.split > 1 ? ` <span class="muted">÷${a.split}</span>` : ''}</span><span>${money(a.amount)}</span></div>`).join('') || '<div class="muted small">Nothing picked yet</div>'}
    <div class="sum muted"><span>Tax</span><span>${money(r.tax)}</span></div>
    <div class="sum muted"><span>Tip</span><span>${money(r.tip)}</span></div>
  </div>`;
}

function hostTotals(c) {
  const final = S.bill.status === 'final';
  const rows = S.people.map((p) => {
    const r = c.persons[p.id];
    const open = ui.openPerson === p.id;
    return `<div class="person-card">
      <button class="pc-head" data-action="togglePerson" data-id="${p.id}"><span class="pc-name"><span class="avatar">${initials(p.name)}</span>${esc(p.name)}</span><span class="amt big">${money(r.total)}</span></button>
      ${open ? `${breakdown(r)}<div class="btn-row"><button class="btn" data-action="sharePerson" data-id="${p.id}">💬 Text ${esc(p.name)} their total</button></div>` : ''}
    </div>`;
  }).join('');
  const gap = round2(c.total - c.collected);
  return `${finalBanner()}
  <section class="card">
    ${sumLine('Subtotal', c.subtotal)}${sumLine('Tax', c.tax)}${sumLine('Tip', c.tip)}
    <div class="sum total"><span>Total</span><span>${money(c.total)}</span></div>
    ${S.people.length ? `<div class="sum muted"><span>Covered by everyone</span><span>${money(c.collected)}</span></div>` : ''}
    ${c.unassigned.length ? `<div class="alert">⚠️ Nobody picked: ${groups().map((g) => [g, groupShares(g).open]).filter(([, o]) => o).map(([g, o]) => `${o > 1 ? o + '× ' : ''}${esc(g.name)}`).join(', ')}${gap > 0 ? ` (${money(gap)} with tax & tip)` : ''}</div>` : ''}
  </section>
  <section class="card"><h2>💸 Each person</h2>${rows || '<p class="empty">No one has joined yet.</p>'}</section>
  ${final ? '' : `<button class="btn primary full big" data-action="finalize" ${S.people.length ? '' : 'disabled'}>🚀 Finalize & send totals</button>
  <p class="hint center">Everyone's screen switches to their final total with Venmo and Zelle buttons.</p>`}`;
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
    <h2>📲 Scan to join</h2>
    <div class="qr">${svg}</div>
    <p class="muted small center break">${esc(guestLink())}</p>
    <div class="btn-row"><button class="btn" data-action="copyLink">🔗 Copy link</button><button class="btn primary" data-action="shareLink">Share</button></div>
    <button class="btn ghost full" data-action="closeQr">Done</button>
  </div></div>`;
}

function viewHost() {
  const c = calc();
  const tabs = { items: '🧾 Items', split: '🙋 Split', totals: '💸 Totals' };
  const body = ui.tab === 'split' ? hostSplit(c) : ui.tab === 'totals' ? hostTotals(c) : hostItems(c);
  const openUnits = groups().reduce((s, g) => s + groupShares(g).open, 0);
  return `<header class="top">
      <div class="top-row">
        <button class="icon-btn back" data-action="home" aria-label="Home">‹</button>
        <div class="title">${esc(S.bill.title)}</div>
        <button class="btn primary small" data-action="qr">📲 Invite</button>
      </div>
      <nav class="seg">${Object.entries(tabs).map(([k, v]) => `<button class="${ui.tab === k ? 'on' : ''}" data-action="tab" data-tab="${k}">${v}</button>`).join('')}</nav>
    </header>
    <main>${body}</main>
    <footer class="bar">
      <div><div class="bar-label">Bill total</div><div class="bar-value">${money(c.total)}</div></div>
      <div class="bar-meta">👥 ${S.people.length} ${S.people.length === 1 ? 'person' : 'people'}${openUnits ? `<br><span class="warn">${openUnits} not picked</span>` : ''}</div>
    </footer>
    ${ui.qrOpen ? viewQr() : ''}`;
}

function viewJoin() {
  const open = S.bill.status === 'open';
  return `<main class="center-screen"><div class="card hero">
    <div class="emoji-stack">🧾👋</div>
    <h1>${esc(S.bill.title)}</h1>
    ${open ? `<p class="muted">Pop in your name, then tap what you had.</p>
      <input id="joinName" class="inp big" data-model="joinName" data-enter="join" placeholder="Your name" autocomplete="given-name" maxlength="40" value="${esc(ui.joinName)}">
      <button class="btn primary full big" data-action="join">Let's go →</button>` : '<p class="muted">🔒 This bill is finalized.</p>'}
    ${S.people.length ? `<p class="muted small">${open ? 'Already added? Tap your name:' : 'Tap your name to see your total:'}</p>
      <div class="chips wrap center">${S.people.map((p) => `<button class="chip" data-action="pickMe" data-id="${p.id}">${esc(p.name)}</button>`).join('')}</div>` : ''}
  </div></main>`;
}

function viewCheck(me, r) {
  const amt = r.total;
  return `<main class="center-screen"><div class="card check-card">
    <div class="emoji">${amt > 0 ? '🧾' : '🎉'}</div>
    <p class="muted">${esc(S.bill.title)} · ${esc(me.name)}</p>
    <div class="huge">${money(amt)}</div>
    ${breakdown(r)}
    ${amt > 0 ? `
      <a class="btn venmo full big" href="${esc(venmoLink(amt, payNote()))}">💸 Pay ${money(amt)} with Venmo</a>
      <div class="zelle">
        <div class="zelle-head">🏦 Or Zelle <b>${esc(CONFIG.ZELLE_NAME)}</b></div>
        <button class="copy-row" data-action="copyText" data-text="${phoneDigits()}" data-msg="📋 Phone number copied"><span>${esc(CONFIG.ZELLE_PHONE)}</span><span class="copy">Copy</span></button>
        <button class="copy-row" data-action="copyText" data-text="${amt.toFixed(2)}" data-msg="📋 Amount copied"><span>${money(amt)}</span><span class="copy">Copy</span></button>
        <p class="muted small">Open your bank app → Zelle → paste.</p>
      </div>` : '<p class="muted">Nothing to pay 🎉</p>'}
    <button class="btn ghost full" data-action="notMe">Not ${esc(me.name)}?</button>
  </div></main>`;
}

function viewGuest() {
  const me = S.people.find((p) => p.id === S.meId);
  if (!me) return viewJoin();
  const c = calc();
  const r = c.persons[me.id];
  if (S.bill.status === 'final') return viewCheck(me, r);
  return `<header class="top"><div class="top-row">
      <div class="title">${esc(S.bill.title)}</div>
      <button class="btn small ghost" data-action="notMe">Not ${esc(me.name)}?</button>
    </div></header>
    <main>
      <p class="lead">Hey ${esc(me.name)} 👋 Tap everything you had. Shared something? Tap it too and it splits automatically.</p>
      <section class="card"><div class="list">${groups().map((g) => claimRow(g, me.id)).join('') || '<p class="empty">⏳ Waiting for the host to add items…</p>'}</div></section>
      ${S.claims.some((x) => x.person_id === me.id) ? `<button class="btn full" data-action="resetMine">↺ Start over</button>` : ''}
      <p class="hint center">All done? You can close this page 📴 When the host finalizes, reopen this link to see your total and pay.</p>
    </main>
    <footer class="bar">
      <div><div class="bar-label">Your total so far</div><div class="bar-value">${money(r.total)}</div></div>
      <div class="bar-meta">incl. tax & tip</div>
    </footer>`;
}

function render() {
  // Keep the cursor where it was if the screen refreshes while typing
  const a = document.activeElement;
  const fid = a && a.id;
  const typing = a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA') && a.type !== 'checkbox';
  const val = typing ? a.value : null;
  let ss = null, se = null;
  try { ss = a.selectionStart; se = a.selectionEnd; } catch { /* number inputs */ }

  let html;
  if (!configured) html = viewSetup();
  else if (!S.billId) html = viewHome();
  else if (S.error === 'notfound') html = viewMessage('Bill not found', 'This link may be old — bills delete themselves after 30 days.');
  else if (S.error) html = viewMessage("Couldn't load", 'Check your connection and try again.');
  else if (!S.bill) html = viewLoading();
  else html = isHost() ? viewHost() : viewGuest();
  $app.innerHTML = html;

  if (fid) {
    const el = document.getElementById(fid);
    if (el) {
      if (typing && val !== null) el.value = val;
      el.focus({ preventScroll: true });
      try { if (ss !== null) el.setSelectionRange(ss, se); } catch { /* number inputs */ }
    }
  }
}

/* ---------- events ---------- */
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action],[data-stop]');
  if (!el || !el.dataset.action) return;
  const fn = A[el.dataset.action];
  if (fn) Promise.resolve(fn(el.dataset, el, e)).catch(showErr);
});
document.addEventListener('input', (e) => {
  const m = e.target.dataset?.model;
  if (m) ui[m] = e.target.value;
});
document.addEventListener('change', (e) => {
  const k = e.target.dataset?.setting;
  if (!k || !S.bill || !isHost()) return;
  if (k === 'title') {
    const t = e.target.value.trim() || 'Bill';
    renameRecent(S.billId, t);
    updateBill({ title: t });
  } else {
    updateBill({ [k]: round2(num(e.target.value)) });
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
});

function start() {
  const id = new URLSearchParams(location.search).get('b');
  S.billId = id && /^[A-Za-z0-9]{16,40}$/.test(id) ? id : null;
  S.bill = null; S.items = []; S.people = []; S.claims = []; S.error = null;
  S.hostKey = S.billId ? store.get('bs_host_' + S.billId) : null;
  S.meId = S.billId ? store.get('bs_me_' + S.billId) : null;
  ui.activePerson = null; ui.openPerson = null; ui.editing = null; ui.qrOpen = false;
  render();
  subscribe();
  if (S.billId && sb) {
    load().catch((e) => { console.error(e); S.error = 'load'; render(); });
  }
  if (sb && store.get('bs_pin') && (!S.billId || !S.hostKey)) {
    const id = S.billId;
    loadHostBills().then((ok) => {
      if (!ok || id !== S.billId) return;
      if (id && !S.hostKey) S.hostKey = store.get('bs_host_' + id);
      render();
    });
  }
}
window.addEventListener('popstate', start);
start();
