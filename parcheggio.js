/* =====================================================
   PadaniaTuning · PARCHEGGIO
   - Mappa 2D del piazzale (screenshot satellitare come sfondo)
   - Posti verdi = liberi, rossi = occupati: un tocco li cambia,
     tutti i telefoni si aggiornano subito (Supabase realtime)
   - Editor: si disegnano FILE di posti con due tocchi (inizio e fine) + quanti posti,
     poi si duplicano, spostano, ruotano. Una mappa per location, riusabile.
   Dati: parcheggio_mappe (mappa + posti), parcheggio_posti (occupato sì/no),
         config 'parcheggio' = { mappa: id attiva, v: versione }
   ===================================================== */

const K_PK = 'pt4_park', K_PKQ = 'pt4_parkq';
const NS = 'http://www.w3.org/2000/svg';
let pk = load(K_PK, null) || { map: null, occ: {} };   // map = { id, nome, img, w, h, posti }
let pkQ = load(K_PKQ, {});                               // posti cambiati offline
let pkEdit = null;      // in modifica: { draft, mode: null|'fila', pts: [], sel: g }
let pkView = { s: 1, tx: 0, ty: 0 };
let pkChan = null, pkLastLoad = 0;
const pkSave = () => save(K_PK, pk);
const pkSaveQ = () => save(K_PKQ, pkQ);
const pkLive = () => !!window.sbLive?.() && typeof sb !== 'undefined' && !!sb;
const pkMap = () => pkEdit ? pkEdit.draft : pk.map;
const isOcc = s => !!pk.occ[s]?.occ;
const rid = () => Math.random().toString(36).slice(2, 8);
const ZONES = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
// Solo la postazione Parcheggio crea e modifica i posti; Ingresso e Cassa possono solo segnarli liberi/occupati
const pkPuoModificare = () => settings.role === 'parcheggio';

/* ─── DATI ─── */
async function pkLoad() {
  if (!pkLive()) { pkRender(); return; }
  if (pkEdit) return;              // mentre modifichi non ti cambio la mappa sotto le mani
  pkLastLoad = Date.now();
  try {
    const { data: c } = await sb.from('config').select('value').eq('key', 'parcheggio').maybeSingle();
    const id = c?.value?.mappa, iv = c?.value?.iv || 0;
    if (!id) { pk = { map: null, occ: {} }; pkSave(); pkRender(); pkSubscribe(); return; }
    // stessa mappa e stessa foto: scarico solo i posti (pochi KB), la foto ce l'ho già
    const sameImg = pk.map?.id === id && pk.map.img && (pk.map.iv || 0) === iv;
    const cols = sameImg ? 'id,nome,w,h,posti' : '*';
    const { data: m, error } = await sb.from('parcheggio_mappe').select(cols).eq('id', id).maybeSingle();
    if (error || !m) { pkRender(); return; }
    if (sameImg) m.img = pk.map.img;
    const changed = pk.map && (pk.map.id !== m.id || JSON.stringify(pk.map.posti) !== JSON.stringify(m.posti || []));
    const { data: rows } = await sb.from('parcheggio_posti').select('s,occ,u,by').eq('mappa', id);
    const occ = {};
    (rows || []).forEach(r => { occ[r.s] = { occ: r.occ, u: +r.u || 0, by: r.by }; });
    // le modifiche fatte offline su questo telefono vincono se più recenti
    Object.entries(pkQ).forEach(([s, q]) => { if (q.mappa === id && (!occ[s] || q.u > occ[s].u)) occ[s] = q; });
    const sameView = pk.map?.id === m.id && pk.map.w === m.w && pk.map.h === m.h;
    pk = { map: { id: m.id, nome: m.nome, img: m.img, w: m.w, h: m.h, iv, posti: m.posti || [] }, occ };
    pkSave();
    if (!sameView) pkFit();                     // non sposto lo zoom se è la stessa mappa
    if (changed && !$('#page-parking').hidden) toast('🗺️ Mappa aggiornata');
    pkRender();
    pkSubscribe();
    pkFlush();
  } catch (e) { console.warn('Parcheggio:', e); pkRender(); }
}

function pkSubscribe() {
  if (!pkLive()) return;
  try { pkChan?.unsubscribe(); } catch {}
  const id = pk.map?.id;
  pkChan = sb.channel('pt-park-' + (id || 'none'));
  if (id) {
    pkChan.on('postgres_changes', { event: '*', schema: 'public', table: 'parcheggio_posti', filter: `mappa=eq.${id}` }, pl => {
      if (pl.eventType === 'DELETE') { const s = pl.old?.s; if (s) { delete pk.occ[s]; } else pk.occ = {}; }
      else { const r = pl.new; if (!r?.s) return; const cur = pk.occ[r.s]; if (!cur || (+r.u || 0) >= (cur.u || 0)) pk.occ[r.s] = { occ: r.occ, u: +r.u || 0, by: r.by }; }
      pkSave(); pkPaint();
    });
  }
  pkChan.on('postgres_changes', { event: '*', schema: 'public', table: 'config', filter: 'key=eq.parcheggio' }, () => { if (!pkEdit) pkLoad(); });
  pkChan.subscribe();
}

async function pkFlush() {
  if (!pkLive()) return;
  const items = Object.entries(pkQ);
  for (const [s, q] of items) {
    const { error } = await sb.from('parcheggio_posti').upsert({ mappa: q.mappa, s, occ: q.occ, u: q.u, by: q.by });
    if (error) { console.warn('Parcheggio:', error.message); return; }
    if (pkQ[s] && pkQ[s].u === q.u) delete pkQ[s];
  }
  pkSaveQ();
}

async function pkToggle(s) {
  const m = pk.map; if (!m) return;
  const now = Date.now();
  const v = { occ: !isOcc(s), u: now, by: operator() };
  pk.occ[s] = v; pkSave(); pkPaint();
  feedback('ok');
  const p = m.posti.find(x => x.id === s);
  if (p) toast(`${v.occ ? '🔴' : '🟢'} ${p.z && p.z.length > 2 ? p.z + ' · ' : ''}${p.n} ${v.occ ? 'occupato' : 'libero'}`);
  pkQ[s] = { ...v, mappa: m.id }; pkSaveQ();
  if (pkLive()) pkFlush(); else toast('Offline: la modifica parte appena torna la rete', 'warn');
}

/* ─── DISEGNO ─── */
/* Il riquadro si adatta all'immagine: larghezza piena (o altezza massima disponibile)
   con le stesse proporzioni della foto, così non resta spazio vuoto intorno. */
let pkMin = 1;
function pkSize() {
  const m = pkMap(), wrap = $('#pkWrap');
  if (!wrap) return;
  if (!m || !m.w || !m.h) { wrap.style.width = ''; wrap.style.height = ''; return; }
  const maxW = wrap.parentElement.clientWidth || 360;
  const top = wrap.getBoundingClientRect().top;
  const sotto = (pkEdit ? 150 : 24) + (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--tabbar')) || 64);
  const maxH = Math.max(260, window.innerHeight - Math.max(top, 0) - sotto);
  let W = maxW, H = W * m.h / m.w;
  if (H > maxH) { H = maxH; W = H * m.w / m.h; }
  wrap.style.width = Math.round(W) + 'px';
  wrap.style.height = Math.round(H) + 'px';
}
function pkFit() {
  const m = pkMap(), wrap = $('#pkWrap');
  if (!m || !wrap) return;
  pkSize();
  const W = wrap.clientWidth || 360, H = wrap.clientHeight || 400;
  pkMin = Math.min(W / m.w, H / m.h);
  pkView = { s: pkMin, tx: (W - m.w * pkMin) / 2, ty: (H - m.h * pkMin) / 2 };
  pkApplyView();
}
/* l'immagine resta ferma dentro il riquadro: niente zoom più piccolo di "tutta l'immagine"
   e quando sei zoomato non puoi trascinarla fuori (niente bordi neri) */
function pkClamp() {
  const m = pkMap(), wrap = $('#pkWrap');
  if (!m || !wrap) return;
  const W = wrap.clientWidth, H = wrap.clientHeight;
  pkView.s = Math.max(pkMin, Math.min(pkMin * 12, pkView.s));
  const iw = m.w * pkView.s, ih = m.h * pkView.s;
  pkView.tx = iw <= W ? (W - iw) / 2 : Math.min(0, Math.max(W - iw, pkView.tx));
  pkView.ty = ih <= H ? (H - ih) / 2 : Math.min(0, Math.max(H - ih, pkView.ty));
}
function pkApplyView() { pkClamp(); $('#pkView')?.setAttribute('transform', `translate(${pkView.tx} ${pkView.ty}) scale(${pkView.s})`); }

function spotSVG(p, sel) {
  const occ = isOcc(p.id);
  const fs = Math.max(6, Math.min(p.w, p.h) * 0.42);
  return `<g class="pk-spot${occ ? ' occ' : ''}${sel ? ' sel' : ''}" data-s="${esc(p.id)}" transform="translate(${p.x} ${p.y}) rotate(${p.r || 0})">
    <rect x="${-p.w / 2}" y="${-p.h / 2}" width="${p.w}" height="${p.h}" rx="${Math.min(p.w, p.h) * 0.12}"/>
    <text transform="rotate(${-(p.r || 0)})" font-size="${fs}">${esc(p.n)}</text></g>`;
}

function pkRender() {
  const page = $('#page-parking'); if (!page) return;
  const m = pkMap();
  $('#pkEmpty').hidden = !!m;
  $('#pkSvg').style.visibility = m ? 'visible' : 'hidden';
  $('#pkName').textContent = m ? (m.nome || 'Parcheggio').toUpperCase() : 'PARCHEGGIO';
  $('#pkOff').hidden = pkLive();
  if (m) {
    const img = $('#pkImg');
    if (m.img) { img.setAttribute('href', m.img); img.setAttribute('width', m.w); img.setAttribute('height', m.h); img.style.display = ''; }
    else img.style.display = 'none';
    $('#pkBg').setAttribute('width', m.w); $('#pkBg').setAttribute('height', m.h);
  }
  pkPaint();
  pkRenderEditBar();
  $('#pkEditBtn').textContent = pkEdit ? '💾 Salva' : '✏️ Modifica';
  $('#pkEditBtn').hidden = !pkPuoModificare() && !pkEdit;
  $('#pkMapsBtn').hidden = !pkPuoModificare();
  const vuota = $('#pkEmpty span'); if (vuota) vuota.textContent = pkPuoModificare() ? 'Tocca 🗺️ per creare la mappa del piazzale' : 'La mappa la prepara chi ha la postazione Parcheggio';
  $('#page-parking').classList.toggle('pk-editing', !!pkEdit);
}

function pkPaint() {
  const m = pkMap();
  const g = $('#pkSpots'); if (!g) return;
  if (!m) { g.innerHTML = ''; pkCounts(); return; }
  const sel = pkEdit?.sel;
  g.innerHTML = (m.posti || []).map(p => spotSVG(p, sel && p.g === sel)).join('');
  // segni della fila in costruzione
  const mk = $('#pkMarks');
  if (pkEdit?.mode === 'fila' && pkEdit.pts.length) {
    const r = 8 / pkView.s;
    const [a, b] = pkEdit.pts;
    mk.innerHTML = `${b ? `<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke-width="${3 / pkView.s}"/>` : ''}` +
      pkEdit.pts.map(p => `<circle cx="${p.x}" cy="${p.y}" r="${r}"/>`).join('');
  } else mk.innerHTML = '';
  pkCounts();
}

function pkCounts() {
  const m = pkMap();
  const posti = m?.posti || [];
  const occN = posti.filter(p => isOcc(p.id)).length;
  $('#pkFree').textContent = posti.length - occN;
  $('#pkOcc').textContent = occN;
  const zones = {};
  posti.forEach(p => { const z = p.z || '—'; (zones[z] ||= { t: 0, f: 0 }); zones[z].t++; if (!isOcc(p.id)) zones[z].f++; });
  $('#pkZones').innerHTML = Object.entries(zones).sort((a, b) => a[0].localeCompare(b[0], 'it', { numeric: true }))
    .map(([z, v]) => `<span class="pk-z${v.f ? '' : ' full'}"><b>${esc(z)}</b> ${v.f}/${v.t}</span>`).join('');
}

/* ─── GESTI: tocco, trascina, pizzica per zoomare ─── */
(() => {
  const wrap = $('#pkWrap'); if (!wrap) return;
  const ptrs = new Map();
  let start = null, moved = false, pinch = null;
  const toMap = (cx, cy) => { const r = wrap.getBoundingClientRect(); return { x: (cx - r.left - pkView.tx) / pkView.s, y: (cy - r.top - pkView.ty) / pkView.s }; };
  const zoomAt = (cx, cy, f) => {
    const r = wrap.getBoundingClientRect(), px = cx - r.left, py = cy - r.top;
    const s2 = Math.max(pkMin, Math.min(pkMin * 12, pkView.s * f));
    pkView.tx = px - (px - pkView.tx) * (s2 / pkView.s);
    pkView.ty = py - (py - pkView.ty) * (s2 / pkView.s);
    pkView.s = s2; pkApplyView();
    if (pkEdit?.mode === 'fila') pkPaint();
  };
  wrap.addEventListener('pointerdown', e => {
    if (e.target.closest('.pk-zoom')) return;
    wrap.setPointerCapture(e.pointerId);
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (ptrs.size === 1) { start = { x: e.clientX, y: e.clientY, tx: pkView.tx, ty: pkView.ty }; moved = false; pinch = null; }
    if (ptrs.size === 2) {
      const [a, b] = [...ptrs.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), s: pkView.s, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
      moved = true;
    }
  });
  wrap.addEventListener('pointermove', e => {
    if (!ptrs.has(e.pointerId)) return;
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && ptrs.size >= 2) {
      const [a, b] = [...ptrs.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, (pinch.s * d / pinch.d) / pkView.s);
      return;
    }
    if (start && ptrs.size === 1) {
      const dx = e.clientX - start.x, dy = e.clientY - start.y;
      if (Math.hypot(dx, dy) > 8) moved = true;
      if (moved && pkView.s > pkMin * 1.001) { pkView.tx = start.tx + dx; pkView.ty = start.ty + dy; pkApplyView(); }   // si sposta solo se sei zoomato
    }
  });
  const end = e => {
    if (!ptrs.has(e.pointerId)) return;
    ptrs.delete(e.pointerId);
    if (ptrs.size === 1) { const [p] = [...ptrs.values()]; start = { x: p.x, y: p.y, tx: pkView.tx, ty: pkView.ty }; pinch = null; return; }
    if (ptrs.size) return;
    if (!moved && e.type === 'pointerup') pkTap(e.clientX, e.clientY, toMap(e.clientX, e.clientY));
    start = null; pinch = null;
  };
  wrap.addEventListener('pointerup', end);
  wrap.addEventListener('pointercancel', end);
  wrap.addEventListener('wheel', e => { e.preventDefault(); zoomAt(e.clientX, e.clientY, e.deltaY < 0 ? 1.15 : 1 / 1.15); }, { passive: false });
  $('.pk-zoom').addEventListener('click', e => {
    const z = e.target.closest('[data-z]'); if (!z) return;
    const r = wrap.getBoundingClientRect();
    if (z.dataset.z === '0') pkFit(); else zoomAt(r.left + r.width / 2, r.top + r.height / 2, z.dataset.z === '1' ? 1.4 : 1 / 1.4);
  });
  window.addEventListener('resize', () => { if (!$('#page-parking').hidden) pkFit(); });
})();

function spotAt(cx, cy) {
  const el = document.elementsFromPoint(cx, cy).find(x => x.closest?.('[data-s]'));
  return el?.closest('[data-s]')?.dataset.s || null;
}

function pkTap(cx, cy, pt) {
  const s = spotAt(cx, cy);
  if (!pkEdit) { if (s && pk.map) pkToggle(s); return; }
  if (pkEdit.mode === 'fila') {
    pkEdit.pts.push(pt);
    if (pkEdit.pts.length === 2) { pkPaint(); setTimeout(pkFilaDialog, 150); }
    else { pkPaint(); pkRenderEditBar(); }
    return;
  }
  // in modifica: tocco su un posto = seleziono la sua fila
  const p = s && pkEdit.draft.posti.find(x => x.id === s);
  pkEdit.sel = p ? p.g : null;
  pkEdit.selSpot = p ? p.id : null;
  pkPaint(); pkRenderEditBar();
}

/* ─── EDITOR ─── */
function pkRenderEditBar() {
  const bar = $('#pkEditBar'); if (!bar) return;
  bar.hidden = !pkEdit;
  if (!pkEdit) return;
  const hint = $('#pkHint'), tools = $('#pkTools');
  if (pkEdit.mode === 'fila') {
    hint.textContent = pkEdit.pts.length ? '2️⃣ Ora tocca la FINE della fila' : '1️⃣ Tocca l\'INIZIO della fila sulla mappa (puoi zoomare)';
    tools.innerHTML = `<button class="btn btn-dark" data-pk="annullaFila">✕ Annulla</button>`;
    return;
  }
  if (pkEdit.sel) {
    const g = pkEdit.draft.posti.filter(p => p.g === pkEdit.sel);
    hint.textContent = `Fila ${g[0]?.z || ''} · ${g.length} posti selezionati`;
    tools.innerHTML = `
      <div class="pk-pad">
        <button data-pk="mv" data-d="0,-1" aria-label="Su">↑</button>
        <button data-pk="mv" data-d="-1,0" aria-label="Sinistra">←</button>
        <button data-pk="mv" data-d="1,0" aria-label="Destra">→</button>
        <button data-pk="mv" data-d="0,1" aria-label="Giù">↓</button>
        <button data-pk="rot" data-d="-2" aria-label="Ruota a sinistra">⟲</button>
        <button data-pk="rot" data-d="2" aria-label="Ruota a destra">⟳</button>
      </div>
      <div class="pk-size">
        <span>Larghezza</span><button data-pk="sz" data-d="w,-1" aria-label="Più stretti">−</button><button data-pk="sz" data-d="w,1" aria-label="Più larghi">+</button>
        <span>Lunghezza</span><button data-pk="sz" data-d="h,-1" aria-label="Più corti">−</button><button data-pk="sz" data-d="h,1" aria-label="Più lunghi">+</button>
      </div>
      <div class="pk-row">
        ${pkEdit.hist?.length ? '<button class="btn btn-dark" data-pk="undo">↶ Annulla</button>' : ''}
        <button class="btn btn-dark" data-pk="dup">⧉ Duplica fila</button>
        <button class="btn btn-dark" data-pk="zona">🔤 Zona</button>
        <button class="btn btn-ghost danger-txt" data-pk="delSpot">✂ Togli questo posto</button>
        <button class="btn btn-ghost danger-txt" data-pk="delFila">🗑 Elimina fila</button>
        <button class="btn btn-chrome" data-pk="desel">✓ Ok</button>
      </div>`;
    return;
  }
  const n = pkEdit.draft.posti.length;
  hint.textContent = n ? `${n} posti · tocca un posto per modificare la sua fila` : 'Aggiungi la prima fila di posti';
  tools.innerHTML = `
    <div class="pk-row">
      <button class="btn btn-chrome" data-pk="fila">➕ Fila di posti</button>
      ${pkEdit.hist?.length ? '<button class="btn btn-dark" data-pk="undo">↶ Annulla</button>' : ''}
      <button class="btn btn-dark" data-pk="sfondo">🖼️ Sfondo</button>
      <button class="btn btn-dark" data-pk="rinomina">✏️ Nome</button>
      <button class="btn btn-chrome" data-pk="salva">💾 Salva mappa</button>
      <button class="btn btn-ghost" data-pk="esci">Esci senza salvare</button>
    </div>`;
}

/* nome zona libero: "A", "Prato", "VIP"... maiuscolo solo se corto */
const zoneName = v => { const t = String(v || '').trim().slice(0, 20); return t.length <= 3 ? t.toUpperCase() : t; };
/* sul posto: "A12" se la zona è corta, solo "12" se è un nome lungo (la zona si vede nei contatori) */
const spotLabel = (z, num) => (z && z.length <= 2 ? z + num : String(num));
function nextZone() {
  const used = new Set(pkEdit.draft.posti.map(p => p.z));
  return [...ZONES].find(z => !used.has(z)) || 'Z';
}
function relabel(g, z, from = 1) {
  pkEdit.draft.posti.filter(p => p.g === g).forEach((p, i) => { p.z = z; p.n = spotLabel(z, from + i); });
}
/* "↶ Annulla" nell'editor: tiene le ultime 30 versioni dei posti */
function snap() { (pkEdit.hist ||= []).push(JSON.stringify(pkEdit.draft.posti)); if (pkEdit.hist.length > 30) pkEdit.hist.shift(); }

async function pkFilaDialog() {
  const [a, b] = pkEdit.pts;
  const res = await modal({
    title: '➕ Nuova fila', text: 'Quanti posti ci sono tra i due punti che hai toccato?',
    body: `<label class="field"><span>Numero di posti</span><input id="fN" type="number" inputmode="numeric" min="1" max="200" value="10"></label>
      <label class="field"><span>Nome zona</span><input id="fZ" maxlength="20" value="${nextZone()}" placeholder="Es. A, Prato, VIP" autocapitalize="sentences"></label>
      <div class="field"><span>Da che lato della linea vanno i posti?</span></div>
      <div class="pay-m"><button type="button" data-side="1" class="active">⬇ Sotto / destra</button><button type="button" data-side="-1">⬆ Sopra / sinistra</button></div>`,
    ok: 'Crea fila', focus: '#fN',
    onBody: bd => bd.addEventListener('click', e => { const x = e.target.closest('[data-side]'); if (x) $$('[data-side]', bd).forEach(y => y.classList.toggle('active', y === x)); })
  });
  const side = +($('#mBody [data-side].active')?.dataset.side || 1);
  const N = Math.max(1, Math.min(200, parseInt($('#fN')?.value, 10) || 0));
  const z = zoneName($('#fZ')?.value) || nextZone();
  const k = 2.2;   // posto lungo ~2,2 volte la larghezza (come un'auto): poi si regola con − / +
  pkEdit.mode = null; pkEdit.pts = [];
  if (!res.ok) { pkRender(); return; }
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  if (len < 2) { toast('I due punti sono troppo vicini', 'err'); pkRender(); return; }
  const ux = (b.x - a.x) / len, uy = (b.y - a.y) / len;     // direzione della fila
  const nx = -uy * side, ny = ux * side;                     // verso dove "crescono" i posti
  const w = len / N, h = w * k, ang = Math.atan2(uy, ux) * 180 / Math.PI;
  const g = 'g' + rid();
  snap();
  const start = pkEdit.draft.posti.filter(p => p.z === z).length + 1;
  for (let i = 0; i < N; i++) {
    const along = w * (i + 0.5);
    pkEdit.draft.posti.push({ id: g + '-' + i, g, z, n: spotLabel(z, start + i), w, h, r: ang,
      x: a.x + ux * along + nx * h / 2, y: a.y + uy * along + ny * h / 2 });
  }
  pkEdit.sel = g;
  pkRender();
  toast(`➕ Fila ${z}: ${N} posti`);
}

function groupCenter(g) {
  const ps = pkEdit.draft.posti.filter(p => p.g === g);
  return { ps, cx: ps.reduce((s, p) => s + p.x, 0) / ps.length, cy: ps.reduce((s, p) => s + p.y, 0) / ps.length };
}

const PK_EDIT = {
  fila() { pkEdit.mode = 'fila'; pkEdit.pts = []; pkEdit.sel = null; pkRender(); },
  annullaFila() { pkEdit.mode = null; pkEdit.pts = []; pkRender(); },
  desel() { pkEdit.sel = null; pkRender(); },
  mv(d) {
    const [dx, dy] = d.split(',').map(Number);
    const { ps } = groupCenter(pkEdit.sel);
    snap();
    const step = Math.max(1, (ps[0]?.w || 10) / 4);
    ps.forEach(p => { p.x += dx * step; p.y += dy * step; });
    pkPaint();
  },
  rot(d) {
    const { ps, cx, cy } = groupCenter(pkEdit.sel);
    snap();
    const a = +d * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
    ps.forEach(p => { const x = p.x - cx, y = p.y - cy; p.x = cx + x * c - y * s; p.y = cy + x * s + y * c; p.r = (p.r || 0) + +d; });
    pkPaint();
  },
  async dup() {
    const { ps } = groupCenter(pkEdit.sel);
    if (!ps.length) return;
    const res = await modal({
      title: '⧉ Duplica fila', text: 'Crea una fila uguale parallela, dall\'altra parte della corsia.',
      body: `<label class="field"><span>Nome zona della nuova fila</span><input id="dZ" maxlength="20" value="${nextZone()}" placeholder="Es. B, Prato, VIP" autocapitalize="sentences"></label>
        <label class="field"><span>Larghezza corsia (rispetto alla lunghezza del posto, auto = 1,2)</span><input id="dA" type="number" inputmode="decimal" step="0.1" min="0" max="5" value="1.2"></label>
        <div class="pay-m"><button type="button" data-dir="1" class="active">Da un lato</button><button type="button" data-dir="-1">Dall'altro lato</button></div>`,
      ok: 'Duplica',
      onBody: bd => bd.addEventListener('click', e => { const x = e.target.closest('[data-dir]'); if (x) $$('[data-dir]', bd).forEach(y => y.classList.toggle('active', y === x)); })
    });
    if (!res.ok) return;
    const dir = +($('#mBody [data-dir].active')?.dataset.dir || 1);
    const z = zoneName($('#dZ').value) || nextZone();
    snap();
    const aisle = Math.max(0, parseFloat(String($('#dA').value).replace(',', '.')) || 0);
    const p0 = ps[0], rad = (p0.r || 0) * Math.PI / 180;
    const nx = -Math.sin(rad) * dir, ny = Math.cos(rad) * dir;   // perpendicolare alla fila
    const off = p0.h * (1 + aisle);
    const g = 'g' + rid();
    ps.forEach((p, i) => pkEdit.draft.posti.push({ ...p, id: g + '-' + i, g, x: p.x + nx * off, y: p.y + ny * off }));
    relabel(g, z, pkEdit.draft.posti.filter(p => p.z === z && p.g !== g).length + 1);
    pkEdit.sel = g; pkRender();
  },
  sz(d) {   // "w,1" = più largo, "h,-1" = più corto… a passi del 5%
    const [dim, sign] = d.split(','); const f = 1 + 0.05 * +sign;
    const { ps, cx, cy } = groupCenter(pkEdit.sel);
    if (!ps.length) return;
    snap();
    const rad = (ps[0].r || 0) * Math.PI / 180, ux = Math.cos(rad), uy = Math.sin(rad);
    ps.forEach(p => {
      if (dim === 'w') {   // più larghi: si allargano anche le distanze lungo la fila, il centro resta fermo
        const along = (p.x - cx) * ux + (p.y - cy) * uy, across = -(p.x - cx) * uy + (p.y - cy) * ux;
        const a2 = along * f;
        p.x = cx + a2 * ux - across * uy; p.y = cy + a2 * uy + across * ux; p.w *= f;
      } else p.h *= f;
    });
    pkPaint();
  },
  undo() {
    const h = pkEdit.hist?.pop(); if (!h) return;
    pkEdit.draft.posti = JSON.parse(h);
    if (pkEdit.sel && !pkEdit.draft.posti.some(p => p.g === pkEdit.sel)) pkEdit.sel = null;
    pkRender();
  },
  async zona() {
    const { ps } = groupCenter(pkEdit.sel);
    const res = await modal({ title: '🔤 Zona della fila', body: `<label class="field"><span>Nome zona</span><input id="zZ" maxlength="20" value="${esc(ps[0]?.z || '')}" placeholder="Es. A, Prato, VIP" autocapitalize="sentences"></label>
      <label class="field"><span>Primo numero</span><input id="zF" type="number" inputmode="numeric" min="1" value="1"></label>`, ok: 'Salva', focus: '#zZ' });
    if (!res.ok) return;
    snap();
    relabel(pkEdit.sel, zoneName($('#zZ').value) || ps[0].z, Math.max(1, parseInt($('#zF').value, 10) || 1));
    pkPaint(); pkRenderEditBar();
  },
  delSpot() {
    if (!pkEdit.selSpot) return;
    snap();
    pkEdit.draft.posti = pkEdit.draft.posti.filter(p => p.id !== pkEdit.selSpot);
    if (!pkEdit.draft.posti.some(p => p.g === pkEdit.sel)) pkEdit.sel = null;
    pkEdit.selSpot = null; pkRender();
  },
  async delFila() {
    const n = pkEdit.draft.posti.filter(p => p.g === pkEdit.sel).length;
    const r = await modal({ title: 'Eliminare la fila?', text: `Vengono tolti ${n} posti.`, ok: 'Elimina', danger: true });
    if (!r.ok) return;
    snap();
    pkEdit.draft.posti = pkEdit.draft.posti.filter(p => p.g !== pkEdit.sel);
    pkEdit.sel = null; pkRender();
  },
  sfondo() { $('#pkFile').click(); },
  async rinomina() {
    const r = await modal({ title: 'Nome della mappa', body: `<label class="field"><input id="pkN" value="${esc(pkEdit.draft.nome || '')}" placeholder="Es. Covo - Via Gregis"></label>`, ok: 'Salva', focus: '#pkN' });
    if (r.ok) { pkEdit.draft.nome = $('#pkN').value.trim(); pkRender(); }
  },
  async salva() {
    if (!pkLive()) return toast('Serve la connessione (⚡ Live) per salvare la mappa', 'err');
    if (pkEdit.saving) return;
    const d = pkEdit.draft;
    const imgChanged = !d.id || !!pkEdit.imgChanged;
    const row = { nome: d.nome || 'Parcheggio', w: Math.round(d.w), h: Math.round(d.h), posti: d.posti, updated_at: new Date().toISOString() };
    if (imgChanged) row.img = d.img || '';            // la foto si rimanda solo se l'hai cambiata
    pkEdit.saving = true;
    const btn = $('#pkEditBtn'); btn.disabled = true; btn.textContent = '⏳ Salvo…';
    // la vedi subito: non aspetto il server
    const iv = imgChanged ? Date.now() : (d.iv || pk.map?.iv || 0);
    const prevMap = pk.map, editing = pkEdit;
    pk.map = { ...JSON.parse(JSON.stringify(d)), iv };
    pkEdit = null; pkRender();
    let id = d.id, err = null;
    try {
      if (id) { const { error } = await sb.from('parcheggio_mappe').update(row).eq('id', id); err = error; }
      else {
        const { data, error } = await sb.from('parcheggio_mappe').insert(row).select('id').single();
        err = error; if (data) id = data.id;
      }
      if (!err) { const { error } = await sb.from('config').upsert({ key: 'parcheggio', value: { mappa: id, v: Date.now(), iv }, updated_at: new Date().toISOString() }); err = error; }
    } catch (e) { err = e; }
    btn.disabled = false;
    if (err) {   // non salvata: torno in modifica senza perdere niente
      pk.map = prevMap; pkEdit = { ...editing, saving: false }; pkRender();
      return toast('Non salvata: ' + (err.message || err) + ' · riprova', 'err');
    }
    pk.map.id = id; pkLastLoad = Date.now(); pkSave(); pkRender();
    if (!d.id) pkSubscribe();
    toast('💾 Mappa salvata: la vedono tutti i telefoni');
  },
  async esci() {
    const r = await modal({ title: 'Uscire senza salvare?', text: 'Le modifiche alla mappa vanno perse.', ok: 'Esci', danger: true });
    if (!r.ok) return;
    pkEdit = null; pkFit(); pkRender();
  }
};

$('#pkEditBar').addEventListener('click', async e => {
  const b = e.target.closest('[data-pk]'); if (!b || !pkEdit) return;
  const hadHist = !!pkEdit.hist?.length;
  await PK_EDIT[b.dataset.pk]?.(b.dataset.d);
  if (pkEdit && !hadHist && pkEdit.hist?.length) pkRenderEditBar();   // fa comparire "↶ Annulla"
});
$('#pkEditBtn').addEventListener('click', () => {
  if (pkEdit) return PK_EDIT.salva();
  if (!pkPuoModificare()) return toast('Solo la postazione Parcheggio può modificare i posti', 'warn');
  if (!pk.map) return pkMapsMenu();
  pkEdit = { draft: JSON.parse(JSON.stringify(pk.map)), mode: null, pts: [], sel: null };
  pkRender(); pkFit();
});
$('#pkMapsBtn').addEventListener('click', () => {
  if (!pkPuoModificare()) return toast('Solo la postazione Parcheggio può gestire le mappe', 'warn');
  pkMapsMenu();
});

/* sfondo: screenshot satellitare, compresso per restare leggero */
$('#pkFile').addEventListener('change', async e => {
  const f = e.target.files?.[0]; e.target.value = '';
  if (!f || !pkEdit) return;
  try {
    const { url, w, h } = await compressImg(f, 1800, 0.72);
    const d = pkEdit.draft;
    if (d.posti.length && d.w && d.h) {   // tengo i posti nella stessa posizione relativa
      const fx = w / d.w, fy = h / d.h;
      d.posti.forEach(p => { p.x *= fx; p.y *= fy; p.w *= fx; p.h *= fy; });
    }
    d.img = url; d.w = w; d.h = h; pkEdit.imgChanged = true;
    pkRender(); pkFit();
    toast('🖼️ Sfondo caricato');
  } catch { toast('Immagine non valida', 'err'); }
});
function compressImg(file, max, q) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const w = Math.round(img.width * k), h = Math.round(img.height * k);
      const c = Object.assign(document.createElement('canvas'), { width: w, height: h });
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(img.src);
      res({ url: c.toDataURL('image/jpeg', q), w, h });
    };
    img.onerror = rej;
    img.src = URL.createObjectURL(file);
  });
}

/* ─── MAPPE: scegli quella dell'evento, creane una nuova, svuota i posti ─── */
async function pkMapsMenu() {
  if (!pkLive()) return toast('Serve la connessione (⚡ Live) per gestire le mappe', 'err');
  const { data: maps, error } = await sb.from('parcheggio_mappe').select('id,nome,posti,updated_at').order('updated_at', { ascending: false });
  if (error) return toast('Errore: ' + error.message, 'err');
  const cur = pk.map?.id;
  const res = await modal({
    title: '🗺️ Mappe parcheggio', text: 'Una mappa per ogni location: si riusa quando tornate nello stesso posto.', single: true, ok: 'Chiudi',
    body: `<div class="opts">${(maps || []).map(m => `<div class="pk-mapitem${m.id === cur ? ' active' : ''}">
        <div><b>${esc(m.nome || 'Senza nome')}</b><small>${(m.posti || []).length} posti${m.id === cur ? ' · IN USO' : ''}</small></div>
        <div>${m.id === cur ? '' : `<button class="btn btn-dark" data-mp="use:${m.id}">Usa</button>`}<button class="btn btn-ghost danger-txt" data-mp="del:${m.id}" aria-label="Elimina">🗑</button></div>
      </div>`).join('') || '<p class="pk-none">Nessuna mappa ancora.</p>'}</div>
      <button class="btn btn-chrome btn-block" data-mp="new">＋ Nuova mappa</button>
      ${cur ? '<button class="btn btn-ghost btn-block danger-txt" data-mp="reset">Svuota tutti i posti (tutti verdi)</button>' : ''}`,
    onBody: b => b.addEventListener('click', e => { const x = e.target.closest('[data-mp]'); if (x) closeModal('mp:' + x.dataset.mp); })
  });
  const v = typeof res.value === 'string' && res.value.startsWith('mp:') ? res.value.slice(3) : '';
  if (!v) return;
  const [act, id] = v.split(':');
  if (act === 'use') {
    await sb.from('config').upsert({ key: 'parcheggio', value: { mappa: id, v: Date.now() }, updated_at: new Date().toISOString() });
    pkEdit = null; await pkLoad(); pkFit(); toast('🗺️ Mappa in uso per tutti');
  }
  if (act === 'del') {
    const r = await modal({ title: 'Eliminare la mappa?', text: 'Non si può recuperare.', ok: 'Elimina', danger: true });
    if (!r.ok) return;
    await sb.from('parcheggio_mappe').delete().eq('id', id);
    if (id === cur) { await sb.from('config').upsert({ key: 'parcheggio', value: { mappa: null, v: Date.now() } }); }
    await pkLoad(); toast('Mappa eliminata', 'warn');
  }
  if (act === 'reset') {
    const r = await modal({ title: 'Svuotare il parcheggio?', text: 'Tutti i posti tornano verdi (liberi) su tutti i telefoni.', ok: 'Svuota', danger: true });
    if (!r.ok) return;
    await sb.from('parcheggio_posti').delete().eq('mappa', cur);
    pk.occ = {}; Object.keys(pkQ).forEach(s => delete pkQ[s]); pkSave(); pkSaveQ(); pkPaint();
    toast('Parcheggio svuotato 🟢');
  }
  if (act === 'new') {
    const r = await modal({ title: '＋ Nuova mappa', text: 'Dai un nome alla location, poi carica lo screenshot satellitare (da Mappe di iPhone).',
      body: `<label class="field"><input id="pkNew" placeholder="Es. Covo - Via Gregis" autocapitalize="sentences"></label>`, ok: 'Crea', focus: '#pkNew' });
    if (!r.ok) return;
    pkEdit = { draft: { id: null, nome: $('#pkNew').value.trim() || 'Parcheggio', img: '', w: 1200, h: 900, posti: [] }, mode: null, pts: [], sel: null };
    showPage('parking'); pkRender(); pkFit();
    setTimeout(() => $('#pkFile').click(), 300);
  }
}

/* ─── AVVIO ─── */
window.pkOnLive = () => pkLoad();
/* aprendo il tab Parcheggio ricarico sempre l'ultima versione (max una volta ogni 1,5 s) */
window.pkShow = () => { pkRender(); if (!pkEdit) { pkFit(); if (pkLive() && Date.now() - pkLastLoad > 1500) pkLoad(); } };
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && pkLive()) setTimeout(pkLoad, 800); });
pkRender();
if (pk.map) setTimeout(pkFit, 50);
if (pkLive()) pkLoad();
setInterval(() => { if (Object.keys(pkQ).length) pkFlush(); }, 10000);
/* chi è in postazione Parcheggio apre direttamente la mappa */
if (settings.role === 'parcheggio') { curPage = 'parking'; showPage('parking'); }
window.pkShowState = () => { const o = $('#pkOff'); if (o) o.hidden = pkLive(); };
