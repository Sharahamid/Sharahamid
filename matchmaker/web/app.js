/* Matchmaker — swipe app. Talks to the Apps Script Web App of the sheet. */

const $ = (s) => document.querySelector(s);
const LS = {
  url: 'mm.url',
  data: 'mm.data',
  outbox: 'mm.outbox',
};

const state = {
  url: localStorage.getItem(LS.url) || '',
  pending: [],
  yes: [],
  shared: [],
  view: 'review',
  history: [],          // for undo: { item, decision, from }
  loading: false,
};

/* ============================== Icons ============================== */
const ICON = {
  drive: '<svg viewBox="0 0 24 24"><path d="M14 3h7v7"/><path d="M10 14 21 3"/><path d="M19 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5"/></svg>',
  tag: '<svg viewBox="0 0 24 24"><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8Z"/><circle cx="7.5" cy="7.5" r="1.2"/></svg>',
  person: '<svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>',
  done: '<svg viewBox="0 0 24 24"><path d="M5 12.5 10 17.5 19 7"/></svg>',
  link: '<svg viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></svg>',
  send: '<svg viewBox="0 0 24 24"><path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4 20-7Z"/></svg>',
  undo: '<svg viewBox="0 0 24 24"><path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/></svg>',
  inbox: '<svg viewBox="0 0 24 24"><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.5 5.1 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.9A2 2 0 0 0 16.8 4H7.2a2 2 0 0 0-1.7 1.1Z"/></svg>',
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ============================== Status line ============================== */
let statusTimer = 0;
function setSubtitle() {
  const n = state.pending.length;
  const t = { review: n ? `${n.toLocaleString()} pairs to review` : 'All caught up',
    yes: `${state.yes.length} saved as Yes`, shared: `${state.shared.length} shared` }[state.view];
  $('#subtitle').textContent = state.url ? t : 'Not connected';
}
function flash(msg) {
  $('#subtitle').textContent = msg;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(setSubtitle, 2600);
}

/* ============================== API ============================== */
const nativeWaits = new Map();
let nativeSeq = 0;
window.__nativeDone = (id, status) => {
  const w = nativeWaits.get(id);
  if (w) { nativeWaits.delete(id); w({ status, text: window.Android.take(id) }); }
};
function nativeGet(url, timeout) {
  return new Promise((res, rej) => {
    const id = 'r' + (++nativeSeq);
    const t = setTimeout(() => { nativeWaits.delete(id); const e = new Error('timeout'); e.name = 'AbortError'; rej(e); }, timeout);
    nativeWaits.set(id, (r) => { clearTimeout(t); res(r); });
    window.Android.fetch(id, url);
  });
}

/** Turns whatever Google sent back (sign-in page, error page) into a plain message. */
function explain(text, status) {
  const t = String(text || '');
  if (/accounts\.google\.com|ServiceLogin|signin/i.test(t)) {
    return 'Google asked for a sign-in. In Apps Script → Deploy → Manage deployments → Edit, set “Who has access” to “Anyone”, then Deploy.';
  }
  const plain = t.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#39;|&quot;|&amp;/g, ' ').replace(/\s+/g, ' ').trim();
  return `The sheet replied (${status}): ${plain.slice(0, 220) || 'empty reply'}`;
}

async function api(params, { timeout = 60000 } = {}) {
  if (!state.url) throw new Error('Not connected');
  const u = new URL(state.url);
  Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, v ?? ''));
  let text, status;
  if (window.Android?.fetch) {
    const r = await nativeGet(u.toString(), timeout);
    if (r.status === -1) throw new Error(navigator.onLine === false ? 'No internet connection.' : `Could not reach Google: ${r.text}`);
    text = r.text; status = r.status;
  } else {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeout);
    try {
      const r = await fetch(u.toString(), { signal: ctl.signal, redirect: 'follow' });
      text = await r.text(); status = r.status;
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      throw new Error('Could not reach the sheet. Check the link and that “Who has access” is “Anyone”.');
    } finally { clearTimeout(t); }
  }
  let j;
  try { j = JSON.parse(text); } catch { throw new Error(explain(text, status)); }
  if (!j.ok) throw new Error(`Sheet error: ${j.error || 'request failed'}`);
  return j;
}

/* ============================== Photos (face-centred crop) ============================== */
const OUT_W = 600, OUT_H = 900;
let detectorPromise = null;
function detector() {
  if (!detectorPromise) {
    detectorPromise = (async () => {
      const { FilesetResolver, FaceDetector } = await import('./vendor/vision_bundle.mjs');
      const files = await FilesetResolver.forVisionTasks(new URL('vendor/wasm', location.href).href.replace(/\/$/, ''));
      return FaceDetector.createFromOptions(files, {
        baseOptions: { modelAssetPath: new URL('models/face.tflite', location.href).href, delegate: 'CPU' },
        runningMode: 'IMAGE',
        minDetectionConfidence: 0.5,
      });
    })().catch((e) => { console.warn('Face detector unavailable', e); return null; });
  }
  return detectorPromise;
}

function loadImage(src) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => rej(new Error('Image could not be read'));
    img.src = src;
  });
}

/** Runs the detector on one region of the picture and maps faces back to full-size coordinates. */
function detectIn(det, img, sx, sy, sw, sh) {
  const scale = Math.min(1, 640 / Math.max(sw, sh));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(sw * scale)); c.height = Math.max(1, Math.round(sh * scale));
  c.getContext('2d').drawImage(img, sx, sy, sw, sh, 0, 0, c.width, c.height);
  let found = [];
  try { found = det.detect(c).detections || []; } catch (e) { console.warn(e); }
  return found.map((d) => {
    const b = d.boundingBox;
    return { x: sx + b.originX / scale, y: sy + b.originY / scale, w: b.width / scale, h: b.height / scale,
      score: d.categories?.[0]?.score ?? 0 };
  });
}

/** Finds the clearest face (also small faces inside collages) and returns a 2:3 crop that keeps the whole head. */
async function faceBox(img) {
  const det = await detector();
  if (!det) return null;
  const W = img.naturalWidth, H = img.naturalHeight;
  let faces = [];
  for (const n of [1, 2, 3]) {               // whole picture, then 2×2 and 3×3 overlapping tiles
    const tw = Math.min(W, (W / n) * 1.35), th = Math.min(H, (H / n) * 1.35);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        const sx = n === 1 ? 0 : (W - tw) * (i / (n - 1));
        const sy = n === 1 ? 0 : (H - th) * (j / (n - 1));
        faces.push(...detectIn(det, img, sx, sy, tw, th));
      }
    }
  }
  faces = faces.filter((f) => f.score >= 0.6 && f.w >= Math.min(W, H) * 0.025);
  if (!faces.length) return null;
  // Bigger, clearer faces first; a face found by several passes gets a small boost.
  const rank = (f) => f.w * f.h * f.score *
    (1 + 0.15 * faces.filter((o) => Math.abs(o.x - f.x) < f.w / 2 && Math.abs(o.y - f.y) < f.h / 2).length);
  faces.sort((a, b) => rank(b) - rank(a));
  const f = faces[0];

  let ch = f.h * 3.0;                    // head and shoulders
  let cw = ch * 2 / 3;
  if (ch > H) { ch = H; cw = ch * 2 / 3; }
  if (cw > W) { cw = W; ch = cw * 3 / 2; }
  let x = f.x + f.w / 2 - cw / 2;
  let y = f.y - f.h * 0.7;               // room above the head
  x = Math.max(0, Math.min(x, W - cw));
  y = Math.max(0, Math.min(y, H - ch));
  return trimSeams(img, { x, y, w: cw, h: ch }, f);
}

/**
 * Collages put several photos (or text) side by side. If the crop crosses a panel edge,
 * move that side of the crop in to the edge, then restore the 2:3 shape around the face.
 */
function trimSeams(img, box, f) {
  const k = Math.min(1, 360 / Math.max(box.w, box.h));
  const w = Math.max(2, Math.round(box.w * k)), h = Math.max(2, Math.round(box.h * k));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(img, box.x, box.y, box.w, box.h, 0, 0, w, h);
  let px;
  try { px = g.getImageData(0, 0, w, h).data; } catch { return box; }
  const at = (x, y) => (y * w + x) * 4;
  const diff = (a, b) => (Math.abs(px[a] - px[b]) + Math.abs(px[a + 1] - px[b + 1]) + Math.abs(px[a + 2] - px[b + 2])) / 3;
  // Share of the line where pixels jump sharply between neighbours: near 1 on a panel edge.
  const rowSeam = (y) => { let n = 0; for (let x = 0; x < w; x++) if (diff(at(x, y), at(x, y + 1)) > 28) n++; return n / w; };
  const colSeam = (x) => { let n = 0; for (let y = 0; y < h; y++) if (diff(at(x, y), at(x + 1, y)) > 28) n++; return n / h; };
  // Face (with head room) in crop pixels: seams are only searched outside it.
  const fx0 = (f.x - f.w * 0.25 - box.x) * k, fx1 = (f.x + f.w * 1.25 - box.x) * k;
  const fy0 = (f.y - f.h * 0.45 - box.y) * k, fy1 = (f.y + f.h * 1.3 - box.y) * k;
  const best = (from, to, fn) => {
    let pick = -1, score = 0.72;
    for (let i = Math.max(0, Math.floor(from)); i < Math.min(to, Infinity); i++) {
      const v = fn(i); if (v > score) { score = v; pick = i; }
    }
    return pick;
  };
  let top = 0, bottom = h, left = 0, right = w;
  const t = best(0, Math.min(fy0, h - 1), rowSeam); if (t >= 0) top = t + 1;
  const b = best(Math.max(fy1, 0), h - 1, rowSeam); if (b >= 0) bottom = b + 1;
  const l = best(0, Math.min(fx0, w - 1), colSeam); if (l >= 0) left = l + 1;
  const r = best(Math.max(fx1, 0), w - 1, colSeam); if (r >= 0) right = r + 1;
  if (top === 0 && left === 0 && bottom === h && right === w) return box;

  // Back to picture coordinates, then make it 2:3 again, centred on the face, inside the panel.
  let X0 = box.x + left / k, X1 = box.x + right / k, Y0 = box.y + top / k, Y1 = box.y + bottom / k;
  let cw = X1 - X0, ch = Y1 - Y0;
  if (cw / ch > 2 / 3) {
    const nw = ch * 2 / 3;
    let nx = f.x + f.w / 2 - nw / 2;
    nx = Math.max(X0, Math.min(nx, X1 - nw));
    X0 = nx; cw = nw;
  } else {
    ch = cw * 3 / 2;                     // keep the top (head), shorten from the bottom
  }
  if (ch < f.h * 1.6 || cw < f.w * 1.1) return box;   // too tight: keep the original crop
  return { x: X0, y: Y0, w: cw, h: ch };
}

async function renderPhoto(src) {
  const img = await loadImage(src);
  const box = await faceBox(img);
  const c = document.createElement('canvas');
  c.width = OUT_W; c.height = OUT_H;
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  if (box) {
    g.drawImage(img, box.x, box.y, box.w, box.h, 0, 0, OUT_W, OUT_H);
  } else {
    // No face found: show the whole picture, never cut. Soft blurred backdrop fills the frame.
    const W = img.naturalWidth, H = img.naturalHeight;
    const cover = Math.max(OUT_W / W, OUT_H / H);
    g.filter = 'blur(22px) brightness(1.04)';
    g.drawImage(img, (OUT_W - W * cover) / 2, (OUT_H - H * cover) / 2, W * cover, H * cover);
    g.filter = 'none';
    g.fillStyle = 'rgba(245,241,236,.35)'; g.fillRect(0, 0, OUT_W, OUT_H);
    const fit = Math.min(OUT_W / W, OUT_H / H);
    g.drawImage(img, (OUT_W - W * fit) / 2, (OUT_H - H * fit) / 2, W * fit, H * fit);
  }
  return c.toDataURL('image/jpeg', 0.86);
}

/* IndexedDB cache: fileId → cropped JPEG data URL */
const db = new Promise((res) => {
  const req = indexedDB.open('matchmaker', 1);
  req.onupgradeneeded = () => req.result.createObjectStore('photos');
  req.onsuccess = () => res(req.result);
  req.onerror = () => res(null);
});
async function idb(mode, fn) {
  const d = await db; if (!d) return undefined;
  return new Promise((res) => {
    const tx = d.transaction('photos', mode);
    const r = fn(tx.objectStore('photos'));
    tx.oncomplete = () => res(r?.result);
    tx.onerror = () => res(undefined);
  });
}
const cacheGet = (id) => idb('readonly', (s) => s.get(id));
const cachePut = (id, v) => idb('readwrite', (s) => s.put(v, id));
const cacheClear = () => idb('readwrite', (s) => s.clear());

const inflight = new Map();
const queue = [];
let active = 0;
function photo(id) {
  if (!id) return Promise.resolve(null);
  if (inflight.has(id)) return inflight.get(id);
  const p = (async () => {
    const hit = await cacheGet('v3:' + id);
    if (hit) return hit;
    await new Promise((r) => { queue.push(r); pump(); });
    try {
      const j = await api({ action: 'img', id }, { timeout: 90000 });
      const url = await renderPhoto(`data:${j.mime};base64,${j.b64}`);
      await cachePut('v3:' + id, url);
      return url;
    } finally { active--; pump(); }
  })();
  p.catch(() => inflight.delete(id));
  inflight.set(id, p);
  return p;
}
function pump() { while (active < 2 && queue.length) { active++; queue.shift()(); } }

function fillPhoto(el, id) {
  el.classList.add('loading');
  el.innerHTML = '';
  photo(id).then((url) => {
    el.classList.remove('loading');
    el.innerHTML = url ? `<img alt="" src="${url}">` : `<div class="ph-state">${ICON.person}</div>`;
  }).catch(() => {
    el.classList.remove('loading');
    el.innerHTML = `<div class="ph-state">${ICON.person}</div>`;
  });
}

/* ============================== Open Drive links ============================== */
function openLink(url) {
  if (!url) return flash('No Drive link for this profile');
  if (window.Android?.openUrl) window.Android.openUrl(url);
  else window.open(url, '_blank', 'noopener');
}

/* ============================== Review deck ============================== */
function personHTML(p, role) {
  return `
    <div class="person">
      <div class="photo" data-photo="${esc(p.id)}"></div>
      <div class="p-role">${role}</div>
      <h3 class="p-name">${esc(p.n)}</h3>
      <div class="p-source">${ICON.tag}<span>${esc(p.s || 'No source')}</span></div>
      <button class="p-open" data-open="${esc(p.u)}">${ICON.drive}Open profile</button>
    </div>`;
}

function renderDeck() {
  const deck = $('#deck');
  deck.innerHTML = '';
  const disabled = !state.pending.length;
  ['#btnNo', '#btnYes', '#btnShared'].forEach((s) => { $(s).disabled = disabled; });
  if (!state.url) {
    deck.innerHTML = emptyHTML(ICON.link, 'Connect your sheet', 'Add the Web App link once and your match suggestions appear here.', 'Connect');
    deck.querySelector('.btn').onclick = openSettings;
    return;
  }
  if (!state.pending.length) {
    deck.innerHTML = state.loading
      ? emptyHTML(ICON.inbox, 'Loading suggestions', 'Fetching the latest matches from your sheet…')
      : emptyHTML(ICON.done, 'All caught up', 'New suggestions appear here as you add profiles to the master list.', 'Refresh');
    deck.querySelector('.btn')?.addEventListener('click', () => refresh(true));
    return;
  }
  const [top, next] = state.pending;
  if (next) {
    const under = document.createElement('div');
    under.className = 'card under';
    under.innerHTML = personHTML(next.m, 'Groom') + personHTML(next.f, 'Bride');
    deck.appendChild(under);
  }
  const card = document.createElement('div');
  card.className = 'card';
  card.innerHTML = personHTML(top.m, 'Groom') + personHTML(top.f, 'Bride');
  deck.appendChild(card);
  card.querySelectorAll('[data-photo]').forEach((el) => fillPhoto(el, el.dataset.photo));
  card.querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); openLink(b.dataset.open); }));
  attachSwipe(card);
  // Warm up the next few photos.
  state.pending.slice(1, 4).forEach((x) => { photo(x.m.id).catch(() => {}); photo(x.f.id).catch(() => {}); });
}

function emptyHTML(icon, title, text, btn) {
  return `<div class="empty"><div class="em-icon">${icon}</div><h3>${title}</h3><p>${text}</p>${btn ? `<button class="btn primary">${btn}</button>` : ''}</div>`;
}

function attachSwipe(card) {
  let sx = 0, sy = 0, dx = 0, dy = 0, dragging = false, id = null;
  const W = () => card.offsetWidth;
  card.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    dragging = true; id = e.pointerId; sx = e.clientX; sy = e.clientY; dx = dy = 0;
    card.setPointerCapture(id);
  });
  card.addEventListener('pointermove', (e) => {
    if (!dragging || e.pointerId !== id) return;
    dx = e.clientX - sx; dy = e.clientY - sy;
    card.style.transform = `translate(${dx}px, ${Math.min(dy, 0) * 0.6}px) rotate(${dx / 22}deg)`;
    lean(card, dx, dy);
  });
  const end = (e) => {
    if (!dragging || e.pointerId !== id) return;
    dragging = false;
    const t = W() * 0.28;
    if (dx > t) decide('yes');
    else if (dx < -t) decide('no');
    else if (dy < -120 && Math.abs(dx) < t) decide('shared');
    else {
      card.classList.add('fly');
      card.style.transform = '';
      lean(card, 0, 0);
      setTimeout(() => card.classList.remove('fly'), 320);
    }
  };
  card.addEventListener('pointerup', end);
  card.addEventListener('pointercancel', end);
}

function lean(card, dx, dy) {
  const t = card.offsetWidth * 0.12;
  const dir = dx > t ? 'yes' : dx < -t ? 'no' : dy < -60 ? 'shared' : '';
  card.classList.toggle('leaning-yes', dir === 'yes');
  card.classList.toggle('leaning-no', dir === 'no');
  card.classList.toggle('leaning-shared', dir === 'shared');
  $('#btnYes').classList.toggle('hot', dir === 'yes');
  $('#btnNo').classList.toggle('hot', dir === 'no');
  $('#btnShared').classList.toggle('hot', dir === 'shared');
}

let busy = false;
function decide(decision) {
  const item = state.pending[0];
  if (!item || busy) return;
  busy = true;
  const card = $('#deck .card:not(.under)');
  const W = card?.offsetWidth || 400;
  const to = { yes: `translate(${W * 1.5}px, 40px) rotate(18deg)`, no: `translate(${-W * 1.5}px, 40px) rotate(-18deg)`,
    shared: `translate(0, ${-window.innerHeight}px)` }[decision];
  if (card) { lean(card, 0, 0); card.classList.add('fly'); card.style.transform = to; card.style.opacity = '0'; }
  setTimeout(() => {
    state.pending.shift();
    applyDecision(item, decision, 'pending');
    busy = false;
    renderAll();
  }, card ? 260 : 0);
}

/* ============================== Decisions ============================== */
function applyDecision(item, decision, from) {
  item.at = new Date().toISOString();
  state.history.push({ item, decision, from });
  if (state.history.length > 30) state.history.shift();
  if (decision === 'yes') state.yes.unshift(item);
  if (decision === 'shared') state.shared.unshift(item);
  send(item, decision);
  flash({ yes: 'Saved as Yes', no: 'Won’t be suggested again', shared: 'Marked as shared' }[decision]);
  saveLocal();
}

function undo() {
  const h = state.history.pop();
  if (!h) return;
  const { item, from } = h;
  const drop = (a) => a.filter((x) => x.k !== item.k);
  state.pending = drop(state.pending);
  state.yes = drop(state.yes);
  state.shared = drop(state.shared);
  if (from === 'pending') { state.pending.unshift(item); send(item, 'clear'); }
  else { state[from].unshift(item); send(item, from); }
  flash('Undone');
  saveLocal();
  renderAll();
}

function moveFromList(k, from, decision) {
  const list = state[from];
  const item = list.find((x) => x.k === k);
  if (!item) return;
  state[from] = list.filter((x) => x.k !== k);
  if (decision === 'clear') {
    state.pending.unshift(item);
    state.history.push({ item, decision: 'clear', from });
    send(item, 'clear');
    flash('Moved back to Review');
  } else {
    applyDecision(item, decision, from);
  }
  saveLocal();
  renderAll();
}

/* Outbox: every decision is stored locally first, then sent to the sheet. */
function send(item, d) {
  const box = JSON.parse(localStorage.getItem(LS.outbox) || '[]');
  box.push({ k: item.k, d, mn: item.m.n, ml: item.m.u, ms: item.m.s, fn: item.f.n, fl: item.f.u, fs: item.f.s });
  localStorage.setItem(LS.outbox, JSON.stringify(box));
  flush();
}
let flushing = false;
async function flush() {
  if (flushing || !state.url) return;
  flushing = true;
  try {
    for (;;) {
      const box = JSON.parse(localStorage.getItem(LS.outbox) || '[]');
      if (!box.length) break;
      await api({ action: 'decide', ...box[0] }, { timeout: 30000 });
      const now = JSON.parse(localStorage.getItem(LS.outbox) || '[]');
      now.shift();
      localStorage.setItem(LS.outbox, JSON.stringify(now));
    }
  } catch (e) {
    console.warn('Will retry decisions later', e);
    setTimeout(() => { flushing = false; flush(); }, 15000);
    return;
  }
  flushing = false;
}

/* ============================== Lists ============================== */
function renderList(which) {
  const el = $(`#list-${which}`);
  const items = state[which];
  if (!items.length) {
    el.innerHTML = which === 'yes'
      ? emptyHTML(ICON.done, 'No Yes pairs yet', 'Swipe right on a suggestion to keep it here until you share it.')
      : emptyHTML(ICON.send, 'Nothing shared yet', 'Pairs you mark as shared with the families appear here.');
    return;
  }
  el.innerHTML = items.map((x) => `
    <article class="row" data-k="${esc(x.k)}">
      <div class="row-people">
        ${miniHTML(x.m)}
        ${miniHTML(x.f)}
      </div>
      <div class="row-links">
        <button class="p-open" data-open="${esc(x.m.u)}">${ICON.drive}Groom profile</button>
        <button class="p-open" data-open="${esc(x.f.u)}">${ICON.drive}Bride profile</button>
      </div>
      <div class="row-foot">
        <span class="when">${fmtDate(x.at)}</span>
        <div class="btns">
          ${which === 'yes' ? `<button class="chip-btn blue" data-act="shared">${ICON.send}Mark shared</button>` : ''}
          <button class="chip-btn grey" data-act="clear">${ICON.undo}Undo</button>
        </div>
      </div>
    </article>`).join('');
  el.querySelectorAll('[data-avatar]').forEach((a) => {
    photo(a.dataset.avatar).then((u) => { if (u) a.innerHTML = `<img alt="" src="${u}">`; }).catch(() => {});
  });
  el.querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', () => openLink(b.dataset.open)));
  el.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', () => {
    moveFromList(b.closest('.row').dataset.k, which, b.dataset.act);
  }));
}
function miniHTML(p) {
  return `<div class="mini"><div class="avatar" data-avatar="${esc(p.id)}"></div>
    <div class="meta"><div class="nm">${esc(p.n)}</div><div class="src">${esc(p.s || 'No source')}</div></div></div>`;
}
function fmtDate(iso) {
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/* ============================== Shell ============================== */
function renderAll() {
  $('#badge-review').textContent = state.pending.length ? fmtCount(state.pending.length) : '';
  $('#badge-yes').textContent = state.yes.length || '';
  $('#badge-shared').textContent = state.shared.length || '';
  $('#btnUndo').disabled = !state.history.length;
  $('#title').textContent = { review: 'Review', yes: 'Yes', shared: 'Shared' }[state.view];
  setSubtitle();
  if (state.view === 'review') renderDeck(); else renderList(state.view);
}
const fmtCount = (n) => (n > 999 ? `${(n / 1000).toFixed(1)}k` : String(n));

function show(view) {
  state.view = view;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
  renderAll();
}

function saveLocal() {
  localStorage.setItem(LS.data, JSON.stringify({ pending: state.pending.slice(0, 400), yes: state.yes, shared: state.shared }));
}
function loadLocal() {
  try {
    const d = JSON.parse(localStorage.getItem(LS.data) || 'null');
    if (d) Object.assign(state, { pending: d.pending || [], yes: d.yes || [], shared: d.shared || [] });
  } catch { /* ignore */ }
}

async function refresh(manual) {
  if (!state.url || state.loading) return;
  state.loading = true;
  $('#btnRefresh').classList.add('spin');
  if (!state.pending.length) renderAll();
  try {
    await flush();
    const j = await api({ action: 'queue' }, { timeout: 120000 });
    const outbox = JSON.parse(localStorage.getItem(LS.outbox) || '[]');
    const unsent = new Set(outbox.map((x) => x.k));
    // Keep any local decisions that are still on their way to the sheet.
    state.pending = j.pending.filter((x) => !unsent.has(x.k));
    const localYes = state.yes.filter((x) => unsent.has(x.k));
    const localShared = state.shared.filter((x) => unsent.has(x.k));
    state.yes = dedupe([...localYes, ...j.yes.filter((x) => !unsent.has(x.k))]);
    state.shared = dedupe([...localShared, ...j.shared.filter((x) => !unsent.has(x.k))]);
    saveLocal();
    if (manual) flash('Up to date');
  } catch (e) {
    flash(e.name === 'AbortError' ? 'The sheet took too long. Try again.' : e.message);
  } finally {
    state.loading = false;
    $('#btnRefresh').classList.remove('spin');
    renderAll();
  }
}
const dedupe = (a) => { const s = new Set(); return a.filter((x) => !s.has(x.k) && s.add(x.k)); };

/* ============================== Settings ============================== */
function openSettings() {
  $('#urlInput').value = state.url;
  $('#urlError').hidden = true;
  $('#settings').hidden = false;
  setTimeout(() => $('#urlInput').focus(), 50);
}
function closeSettings() { $('#settings').hidden = true; }
async function saveSettings() {
  const v = $('#urlInput').value.trim();
  const err = $('#urlError');
  if (!/^https:\/\/script\.google(usercontent)?\.com\/.+/.test(v)) {
    err.textContent = 'That doesn’t look like an Apps Script Web App link.';
    err.hidden = false; return;
  }
  const prev = state.url;
  state.url = v;
  const btn = $('#btnSaveSettings');
  btn.disabled = true; btn.textContent = 'Checking…';
  try {
    await api({ action: 'queue' }, { timeout: 120000 });
    localStorage.setItem(LS.url, v);
    closeSettings();
    refresh();
  } catch (e) {
    state.url = prev;
    err.textContent = e.message; err.hidden = false;
  } finally {
    btn.disabled = false; btn.textContent = 'Connect';
  }
}

/* ============================== Boot ============================== */
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => show(t.dataset.view)));
$('#btnYes').onclick = () => decide('yes');
$('#btnNo').onclick = () => decide('no');
$('#btnShared').onclick = () => decide('shared');
$('#btnUndo').onclick = undo;
$('#btnRefresh').onclick = () => refresh(true);
$('#btnSettings').onclick = openSettings;
$('#btnCancelSettings').onclick = closeSettings;
$('#btnSaveSettings').onclick = saveSettings;
$('#settings').addEventListener('click', (e) => { if (e.target.id === 'settings') closeSettings(); });
$('#btnClearPhotos').onclick = async () => { await cacheClear(); inflight.clear(); flash('Saved photos cleared'); closeSettings(); renderAll(); };
document.addEventListener('keydown', (e) => {
  if (state.view !== 'review' || !$('#settings').hidden) return;
  if (e.key === 'ArrowRight') decide('yes');
  if (e.key === 'ArrowLeft') decide('no');
  if (e.key === 'ArrowUp') decide('shared');
});
window.addEventListener('online', flush);
// Android back button support (called from the native shell).
window.mmBack = () => {
  if (!$('#settings').hidden) { closeSettings(); return true; }
  if (state.view !== 'review') { show('review'); return true; }
  return false;
};

loadLocal();
renderAll();
if (state.url) refresh(); else openSettings();
flush();
