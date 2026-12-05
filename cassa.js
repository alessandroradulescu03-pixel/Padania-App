/* =====================================================
   PadaniaTuning · CASSA
   Si attiva quando la postazione è "Cassa": il tab Check-in diventa Cassa.
   - Coda: chi ha fatto il check-in all'ingresso ma non ha ancora pagato
   - Incasso contanti / POS con extra, totale automatico e resto
   - Merch con i prodotti dello shop del sito (prezzo automatico)
   - Ricevuta: la numera e la manda per mail lo script Google (PDF), si può anche stampare
   - Riepilogo incasso live, chiusura cassa ed export Excel
   - Anti-furbi: avvisa chi è entrato da più di X minuti e non è passato in cassa

   Il pagamento sta dentro recs[k].p e viaggia con la sincronizzazione già esistente:
   p = { id, ts, m:'c'|'p', tot, it:[[voce,qta,prezzo]], e:email, op:cassiere,
         rn: n. ricevuta (dallo script), ms: mail 'q' in coda | 's' inviata | 'n' senza mail | 'e' errore }
   pu = ultima modifica del pagamento (serve per non perderlo se porta e cassa scrivono insieme)
   px = pagamenti annullati
   ===================================================== */

const K_CASSA = 'pt4_cassa', K_JOBS = 'pt4_rjobs', K_SHOP = 'pt4_shop';
/* Catalogo dello shop del sito (stesso script Google dello shop): il merch in cassa usa gli stessi prodotti e prezzi */
const SHOP_URL = 'https://script.google.com/macros/s/AKfycbx0aCVeNQaC3Tz4yhLUIbR0TCuUzjzeMVPA_xzWqCJw-GiMRNzWOrU2bUPip8bFP5m0fg/exec';
const SHOP_DEMO = [
  { id: 'maglietta', nome: 'Maglietta Padania Tuning', prezzo: 15, taglie: ['S', 'M', 'L', 'XL'] },
  { id: 'felpa', nome: 'Felpa Padania Tuning', prezzo: 25, taglie: ['S', 'M', 'L', 'XL'] },
  { id: 'cappellino', nome: 'Cappellino Estivo', prezzo: 10, taglie: [] },
  { id: 'cappellino-invernale', nome: 'Cappellino Invernale', prezzo: 10, taglie: [] },
  { id: 'profumo', nome: 'Profumo Auto', prezzo: 1, taglie: [] },
  { id: 'adesivo', nome: 'Adesivo Padania Tuning', prezzo: 1, taglie: [] },
  { id: 'adesivo-grande', nome: 'Adesivo Grande Lunotto', prezzo: 20, taglie: [] },
  { id: 'clipper', nome: 'Clipper', prezzo: 3, taglie: [] },
  { id: 'portachiavi', nome: 'Portachiavi', prezzo: 3.5, taglie: [] }
];
let shopCat = load(K_SHOP, null) || SHOP_DEMO;
async function loadShop() {
  if (!navigator.onLine) return;
  try {
    const res = await fetch(SHOP_URL + '?azione=catalogo').then(r => r.json());
    if (res.ok && res.prodotti?.length) {
      shopCat = res.prodotti.map(p => ({
        id: p.id, nome: p.nome, prezzo: +p.prezzo || 0,
        taglie: (p.taglie || []).map(t => t.taglia).filter(t => t && !/^unica$/i.test(t))
      }));
      save(K_SHOP, shopCat);
    }
  } catch {}
}
const OLD_ITEMS = ['acc', 'pass', 'merch'];   // voci di prova delle versioni precedenti: non servono più
const cleanItems = items => (items || []).filter(i => !OLD_ITEMS.includes(i.id));
const CASSA_DEFAULT = {
  items: [
    { id: 'veicolo', label: 'Ingresso veicolo', price: 10, base: true }
  ],
  late: 10,          // minuti dopo cui scatta l'anti-furbi
  set: false         // diventa true quando l'admin salva il listino
};
let cassaCfg = load(K_CASSA, null) || { ...CASSA_DEFAULT, ricevuta: null };
cassaCfg.items = cleanItems(cassaCfg.items);
if (!cassaCfg.items.length) cassaCfg.items = CASSA_DEFAULT.items.map(i => ({ ...i }));
let rJobs = load(K_JOBS, {});
let cassaTab = 'queue', cassaQ = '';

const euro = n => '€ ' + (Math.round((+n || 0) * 100) / 100).toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const isCassa = () => settings.role === 'cassa';
const paid = k => !!recs[k]?.p;
const saveCassa = () => save(K_CASSA, cassaCfg);
const saveJobs = () => save(K_JOBS, rJobs);
const METODO = { c: '💶 Contanti', p: '💳 POS' };

/* colonne utili della lista */
function colIdx(re) { return list ? list.headers.findIndex(h => re.test(norm(h))) : -1; }
function emailOf(r) {
  const i = colIdx(/^e-?mail/); if (i < 0) return '';
  const own = String(r.c[i] || '').trim(); if (own) return own;
  // pilota portato da un altro: la ricevuta va alla mail di chi ha fatto l'iscrizione (stesso gruppo)
  const g = gruppoDi(r); if (!g) return '';
  const capo = list.rows.find(x => gruppoDi(x) === g && String(x.c[i] || '').trim());
  return capo ? String(capo.c[i]).trim() : '';
}
function vehiclesOf(r) {
  const i = colIdx(/^n\.? ?veicoli/);
  const n = i >= 0 ? parseInt(r.c[i], 10) : NaN;
  if (n > 0) return Math.min(n, 9);
  const v = list.headers.map((h, j) => /^veicolo ?\d*$/.test(norm(h)) && String(r.c[j]).trim() ? 1 : 0).reduce((a, b) => a + b, 0);
  return v || 1;
}
const lastInTs = k => { const x = recs[k]; return x ? lastIn(x) : 0; };
const minsAgo = ts => Math.floor((Date.now() - ts) / 60000);
const agoTxt = ts => { const m = minsAgo(ts); return m < 1 ? 'adesso' : m < 60 ? `${m} min fa` : `${Math.floor(m / 60)}h ${m % 60}m fa`; };

/* ─── DATI ─── */
function cassaData() {
  const rows = list ? list.rows : [];
  const queue = [], paidRows = [];
  let cash = 0, pos = 0, veic = 0;
  rows.forEach(r => {
    const x = recs[r.k];
    if (x?.p) {
      paidRows.push(r);
      if (x.p.m === 'c') cash += +x.p.tot || 0; else pos += +x.p.tot || 0;
      const base = (x.p.it || []).find(i => i[3]);
      veic += base ? +base[1] || 0 : 0;
    } else if (everIn(r.k)) queue.push(r);
  });
  queue.sort((a, b) => lastInTs(a.k) - lastInTs(b.k));
  paidRows.sort((a, b) => recs[b.k].p.ts - recs[a.k].p.ts);
  const late = queue.filter(r => minsAgo(lastInTs(r.k)) >= (+cassaCfg.late || 0) && +cassaCfg.late > 0);
  return { queue, paidRows, late, cash, pos, tot: cash + pos, veic };
}

/* ─── RENDER ─── */
function cassaRowHTML(r, d) {
  const x = recs[r.k] || {};
  const p = x.p;
  const late = !p && d.late.includes(r);
  const due = p ? p.tot : dueFor(r);
  const mail = p ? ({ q: '<span class="tag warn-t">✉️ mail in coda</span>', s: '<span class="tag ok">✉️ inviata</span>', e: '<span class="tag bad-t">✉️ errore</span>', n: '<span class="tag">senza mail</span>' }[p.ms] || '') : '';
  const tags = p
    ? `<span class="tag ok">${METODO[p.m] || ''} · ${fmtTime(p.ts)}</span>${p.rn ? `<span class="tag">N. ${esc(p.rn)}</span>` : ''}${mail}`
    : everIn(r.k) ? `<span class="tag ${late ? 'bad-t' : 'warn-t'}">${late ? '⚠️ ' : ''}entrato ${agoTxt(lastInTs(r.k))}${byTxt(lastEntry(x, 'i'), x)}</span>`
      : `<span class="tag">Non ancora passato all'ingresso</span>`;
  return `<li class="person cq${p ? ' in' : ''}${late ? ' late' : ''}" data-ck="${esc(r.k)}">
    <div class="avatar">${esc(initials(r._name))}</div>
    <div class="p-main">
      <div class="p-name">${esc(r._name)}</div>
      ${r._sub ? `<div class="p-sub">${esc(r._sub)}</div>` : ''}
      <div class="p-tags">${tags}</div>
    </div>
    <div class="cq-amt"><b>${euro(due)}</b><span>${p ? 'pagato' : 'Incassa ›'}</span></div>
  </li>`;
}

function renderCassa() {
  const page = $('#page-cassa');
  if (!page || page.hidden) return;
  const d = cassaData();
  $('#cTot').textContent = euro(d.tot);
  $('#cCash').textContent = euro(d.cash);
  $('#cPos').textContent = euro(d.pos);
  $('#cPaidN').textContent = d.paidRows.length;
  $('#cQueueN').textContent = d.queue.length;
  $('#cqN').textContent = d.queue.length;
  $('#cpN').textContent = d.paidRows.length;
  const pend = Object.keys(rJobs).length;
  $('#cJobs').hidden = !pend;
  $('#cJobs').textContent = `✉️ ${pend} ${pend === 1 ? 'ricevuta' : 'ricevute'} in attesa di invio`;
  const lb = $('#cLate');
  lb.hidden = !d.late.length;
  lb.innerHTML = `😏 <b>${d.late.length} ${d.late.length === 1 ? 'persona entrata' : 'persone entrate'} da più di ${cassaCfg.late} min</b> e non ancora passate in cassa`;
  $('#cSetup').hidden = !!cassaCfg.set;
  renderFondo();
  $$('#page-cassa [data-cq]').forEach(b => b.classList.toggle('active', b.dataset.cq === cassaTab));

  let rows;
  const q = norm(cassaQ);
  if (q) {
    const tokens = q.split(' ').filter(Boolean);
    rows = (list ? list.rows : []).filter(r => matches(r, q, tokens)).slice(0, 40);
  } else rows = cassaTab === 'paid' ? d.paidRows : d.queue;
  const ul = $('#cList');
  if (!list) ul.innerHTML = `<li class="empty"><b>📋</b>Sto scaricando la lista dei selezionati dal sito…<br><button class="btn btn-dark" data-action="loadOnline" style="margin-top:12px">🌐 Scarica selezionati</button></li>`;
  else if (!rows.length) ul.innerHTML = `<li class="empty"><b>${q ? '🔍' : cassaTab === 'paid' ? '💤' : '🎉'}</b>${q ? `Nessuno trovato per “${esc(cassaQ)}”` : cassaTab === 'paid' ? 'Ancora nessun pagamento' : 'Nessuno in coda'}</li>`;
  else ul.innerHTML = rows.map(r => cassaRowHTML(r, d)).join('');
}
window.cassaRefresh = () => { if (isCassa()) renderCassa(); };
setInterval(() => { if (document.visibilityState === 'visible') window.cassaRefresh(); }, 20000);

$('#cSearch').addEventListener('input', e => { cassaQ = e.target.value; renderCassa(); });
$('#page-cassa').addEventListener('click', e => {
  const t = e.target.closest('[data-cq]');
  if (t) { cassaTab = t.dataset.cq; cassaQ = ''; $('#cSearch').value = ''; renderCassa(); return; }
  if (e.target.closest('#cLate')) { cassaTab = 'queue'; cassaQ = ''; $('#cSearch').value = ''; renderCassa(); return; }
  const li = e.target.closest('[data-ck]');
  if (li) { const k = li.dataset.ck; paid(k) ? paidMenu(k) : openPay(k); }
});


/* ─── FONDO CASSA ───
   Ogni telefono in cassa = un cassetto. Chi è in cassa segna quante banconote/monete ha per taglio;
   a ogni incasso in contanti l'app aggiunge quelle ricevute, suggerisce il resto migliore con quelle
   disponibili (risparmiando i tagli che stanno finendo) e le toglie dal cassetto.
   fondo = { set, ts, n:{cent:qta}, s0:{cent:qta} (inizio giornata), mov:{idPagamento:{i:{},o:{}}} } — solo su questo telefono */
const K_FONDO = 'pt4_fondo';
const TAGLI = [10000, 5000, 2000, 1000, 500, 200, 100, 50, 20, 10];   // in centesimi
let fondo = load(K_FONDO, null) || { set: false, n: {}, s0: {}, mov: {} };
const saveFondo = () => save(K_FONDO, fondo);
const fTot = n => TAGLI.reduce((s, d) => s + d * (n[d] || 0), 0);
const eurC = c => euro(c / 100);
const tLab = d => d >= 100 ? `${d / 100} €` : `${d} cent`;
const money = (d, extra = '') => `<span class="money ${d >= 500 ? 'note' : 'coin'} m${d} ${extra}">${d >= 100 ? d / 100 : d}<small>${d >= 100 ? '€' : 'c'}</small></span>`;
const addN = (a, b, sign = 1) => { const r = { ...a }; TAGLI.forEach(d => { if (b[d]) r[d] = (r[d] || 0) + sign * b[d]; if (!r[d]) delete r[d]; }); return r; };
/* scompone un importo nei tagli più grandi (quando non si sa con cosa ha pagato) */
function greedy(c) { const r = {}; TAGLI.forEach(d => { const k = Math.floor((c + 1e-6) / d); if (k) { r[d] = k; c -= k * d; } }); return r; }
/* resto ottimale con i tagli disponibili: pochi pezzi, ma evita i tagli quasi finiti */
function bestChange(cents, avail) {
  const U = 10, T = Math.round(cents / U);
  if (T <= 0) return { pieces: {}, short: 0 };
  const cost = new Float64Array(T + 1).fill(Infinity), from = new Int32Array(T + 1).fill(-1), via = new Int32Array(T + 1);
  cost[0] = 0;
  const items = [];   // scomposizione binaria delle quantità: [taglio, quanti pezzi, costo]
  TAGLI.forEach(d => {
    let q = Math.min(avail[d] || 0, Math.floor(T * U / d));
    const pc = 1 + 5 / ((avail[d] || 0) + 1);
    for (let k = 1; q > 0; k *= 2) { const t = Math.min(k, q); items.push([d, t, pc * t]); q -= t; }
  });
  const choice = [];  // per ricostruire: per ogni item, quali stati l'hanno usato
  items.forEach(([d, t, c], ii) => {
    const w = d * t / U, used = new Uint8Array(T + 1);
    for (let v = T; v >= w; v--) if (cost[v - w] + c < cost[v]) { cost[v] = cost[v - w] + c; used[v] = 1; }
    choice.push(used);
  });
  let v = T; while (v > 0 && cost[v] === Infinity) v--;
  const pieces = {}; let cur = v;
  for (let ii = items.length - 1; ii >= 0 && cur > 0; ii--) if (choice[ii][cur]) { const [d, t] = items[ii]; pieces[d] = (pieces[d] || 0) + t; cur -= d * t / U; }
  return { pieces, short: (T - v) * U };
}
function fondoLow() {
  if (!fondo.set) return [];
  return TAGLI.filter(d => d <= 2000 && (fondo.s0[d] || 0) > 0 && (fondo.n[d] || 0) <= Math.max(2, Math.floor((fondo.s0[d] || 0) * .2)));
}
function renderFondo() {
  const el = $('#cFondo'); if (!el) return;
  el.classList.toggle('todo', !fondo.set);
  if (!fondo.set) { el.innerHTML = `<div class="fb-top"><span>💶 <b>Imposta il fondo cassa</b></span><b>›</b></div><small>Segna banconote e monete nel cassetto: ti suggerisco io il resto da dare</small>`; return; }
  const low = fondoLow();
  const show = TAGLI.filter(d => (fondo.n[d] || 0) > 0 || (fondo.s0[d] || 0) > 0);
  el.innerHTML = `<div class="fb-top"><span>💶 Fondo cassa</span><b>${eurC(fTot(fondo.n))}</b></div>
    <div class="fb-row">${show.map(d => `<span class="fb-it${low.includes(d) ? ' low' : ''}">${money(d, 'sm')}<i>${fondo.n[d] || 0}</i></span>`).join('')}</div>
    ${low.length ? `<div class="fb-warn">⚠️ Stanno finendo: <b>${low.map(tLab).join(', ')}</b>. Cambiale quando c'è calma.</div>` : ''}`;
}
async function editFondo() {
  const n = { ...fondo.n };
  let nuovo = !fondo.set;
  const rows = () => TAGLI.map(d => `<div class="fd-row" data-d="${d}">${money(d)}
      <div class="step"><button type="button" data-fs="-1" aria-label="Meno">−</button><input class="fd-n" type="number" inputmode="numeric" min="0" value="${n[d] || 0}"><button type="button" data-fs="1" aria-label="Più">+</button></div>
      <b class="fd-sub">${eurC((n[d] || 0) * d)}</b></div>`).join('');
  const res = await modal({
    title: '💶 Fondo cassa',
    text: 'Conta banconote e monete nel cassetto. Vale per questo telefono: a ogni pagamento in contanti si aggiorna da solo.',
    body: `<div class="fd-tot"><span>Totale nel cassetto</span><b id="fdTot">${eurC(fTot(n))}</b></div>
      <div class="fd" id="fd">${rows()}</div>
      ${fondo.set ? `<label class="pay-print"><input type="checkbox" id="fdNew"> È il fondo di <b>inizio giornata</b> (riparte il conteggio)</label>` : ''}`,
    ok: 'Salva fondo',
    onBody: b => {
      const upd = row => { const d = +row.dataset.d; $('.fd-sub', row).textContent = eurC((n[d] || 0) * d); $('#fdTot').textContent = eurC(fTot(n)); };
      b.addEventListener('click', e => {
        const s = e.target.closest('[data-fs]'); if (!s) return;
        const row = s.closest('[data-d]'), d = +row.dataset.d;
        n[d] = Math.max(0, (n[d] || 0) + +s.dataset.fs); $('.fd-n', row).value = n[d]; upd(row);
      });
      b.addEventListener('input', e => {
        if (!e.target.classList.contains('fd-n')) return;
        const row = e.target.closest('[data-d]'); n[+row.dataset.d] = Math.max(0, parseInt(e.target.value, 10) || 0); upd(row);
      });
      b.addEventListener('focusin', e => { if (e.target.classList.contains('fd-n')) e.target.select(); });
    }
  });
  if (!res.ok) return;
  if (fondo.set && $('#fdNew')?.checked) nuovo = true;
  TAGLI.forEach(d => { if (!n[d]) delete n[d]; });
  if (nuovo) fondo = { set: true, ts: Date.now(), n, s0: { ...n }, mov: {} };
  else fondo.n = n;
  saveFondo(); renderFondo();
  toast(`💶 Fondo cassa: ${eurC(fTot(n))}`);
}
/* annullo un incasso: rimetto il cassetto com'era */
function fondoRevert(id) {
  const m = fondo.mov?.[id]; if (!m) return;
  fondo.n = addN(addN(fondo.n, m.i, -1), m.o, 1);
  TAGLI.forEach(d => { if ((fondo.n[d] || 0) < 0) fondo.n[d] = 0; });
  delete fondo.mov[id]; saveFondo(); renderFondo();
}

/* ─── INCASSO ─── */
function dueFor(r) {
  return cassaCfg.items.filter(i => i.base).reduce((s, i) => s + i.price * vehiclesOf(r), 0);
}
async function openPay(k) {
  const r = rowByKey(k); if (!r) return;
  if (!(await confirmCat(r))) return;
  const items = cassaCfg.items.map(i => ({ ...i, qty: i.base ? vehiclesOf(r) : 0 }));
  const merch = [];                 // [{ id, nome, taglia, prezzo, qty }]
  let addQty = 1;
  const email = emailOf(r);
  const inTs = lastInTs(k);
  let method = '';
  let cin = {};            // banconote ricevute (toccate)
  let resto = null;        // resto suggerito { pieces, short }
  const total = () => items.reduce((s, i) => s + i.price * i.qty, 0) + merch.reduce((s, m) => s + m.prezzo * m.qty, 0);
  const prodOpts = shopCat.map((p, n) => `<option value="${n}">${esc(p.nome)} · ${euro(p.prezzo)}</option>`).join('');
  const linesHTML = () => merch.length
    ? merch.map((m, n) => `<div class="m-line"><span>${esc(m.nome)}${m.taglia ? ` <small>(${esc(m.taglia)})</small>` : ''} × ${m.qty}</span><b>${euro(m.prezzo * m.qty)}</b><button type="button" data-mx="${n}" aria-label="Togli">✕</button></div>`).join('')
    : '';
  const body = `<div class="pay">
    <div class="p-tags">${everIn(k) ? `<span class="tag ok">Entrato ${agoTxt(inTs)}</span>` : '<span class="tag warn-t">Non ancora passato all\'ingresso: verrà segnato dentro</span>'}${r._cat ? `<span class="tag cat ${catClass(r._cat)}">${esc(r._cat)}</span>` : ''}</div>
    ${r._sub ? `<div class="pay-sub">${esc(r._sub)}</div>` : ''}
    <div class="pay-items">${items.map((i, n) => `<div class="pay-it" data-i="${n}">
      <div><b>${esc(i.label)}</b><small>${euro(i.price)}</small></div>
      <div class="step"><button type="button" data-s="-1" aria-label="Meno">−</button><output>${i.qty}</output><button type="button" data-s="1" aria-label="Più">+</button></div>
    </div>`).join('')}</div>
    <div class="merch">
      <div class="merch-h">🛍️ Merch</div>
      <div class="merch-add">
        <select id="mProd"><option value="">Scegli un prodotto…</option>${prodOpts}</select>
        <select id="mTaglia" hidden></select>
        <div class="merch-row">
          <div class="step"><button type="button" data-ms="-1" aria-label="Meno">−</button><output id="mQty">1</output><button type="button" data-ms="1" aria-label="Più">+</button></div>
          <button type="button" class="btn btn-dark" id="mAdd" disabled>＋ Aggiungi</button>
        </div>
      </div>
      <div class="merch-lines" id="mLines">${linesHTML()}</div>
    </div>
    <div class="pay-tot"><span>Totale</span><b id="payTot">${euro(total())}</b></div>
    <div class="pay-m">
      <button type="button" data-m="c">💶 Contanti</button>
      <button type="button" data-m="p">💳 POS</button>
    </div>
    <div class="pay-cash" id="payCash" hidden>
      <div class="cin-h"><span>Cosa ti dà il cliente? <small>tocca le banconote</small></span><button type="button" id="cinClr">↺ Azzera</button></div>
      <div class="cin">${TAGLI.filter(d => d >= 50).map(d => `<button type="button" data-cin="${d}">${money(d)}<i class="cin-q" hidden></i></button>`).join('')}</div>
      <label class="field"><span>Ricevuti dal cliente</span><input id="payGiven" type="number" inputmode="decimal" min="0" step="0.5" placeholder="Es. 50"></label>
      <div class="pay-change">Resto <b id="payChange">—</b></div>
      <div class="cout" id="cOut" hidden></div>
    </div>
    <label class="field"><span>Email per la ricevuta</span><input id="payMail" type="email" inputmode="email" value="${esc(email)}" placeholder="nome@email.it" autocomplete="off"></label>
    <label class="pay-print"><input type="checkbox" id="payPrint"> 🖨️ Stampa anche la ricevuta</label>
  </div>`;
  const res = await modal({
    title: '💰 ' + r._name, body, ok: 'Scegli Contanti o POS',
    onBody: b => {
      const upd = () => {
        const t = total();
        $('#payTot').textContent = euro(t);
        const g = parseFloat(String($('#payGiven').value).replace(',', '.'));
        $('#payChange').textContent = g >= 0 && $('#payGiven').value !== '' ? (g >= t ? euro(g - t) : `mancano ${euro(t - g)}`) : '—';
        $('#payChange').classList.toggle('neg', g < t);
        const cout = $('#cOut'), chg = Math.round((g - t) * 100);
        resto = null;
        if (method === 'c' && $('#payGiven').value !== '' && chg >= 0) {
          cout.hidden = false;
          if (chg === 0) cout.innerHTML = '<div class="cout-ok">✓ Importo giusto, niente resto</div>';
          else {
            const ric = fTot(cin) === Math.round(g * 100) ? cin : greedy(Math.round(g * 100));
            const avail = fondo.set ? addN(fondo.n, ric) : Object.fromEntries(TAGLI.map(d => [d, 999]));
            resto = bestChange(chg, avail);
            const lst = TAGLI.filter(d => resto.pieces[d]).map(d => `<span class="cout-it"><em>${resto.pieces[d]} ×</em>${money(d)}</span>`).join('');
            cout.innerHTML = `<div class="cout-h">Dai di resto</div><div class="cout-l">${lst || '—'}</div>`
              + (resto.short ? `<div class="cout-warn">⚠️ Nel cassetto non ci sono i tagli per dare tutto il resto: mancano <b>${eurC(resto.short)}</b>. Chiedi spiccioli al cliente o cambia le banconote.</div>` : '')
              + (fondo.set ? '' : '<div class="cout-tip">Imposta il <b>fondo cassa</b> per avere il resto calcolato sulle banconote che hai davvero.</div>');
          }
        } else cout.hidden = true;
        $$('[data-cin]', b).forEach(x => { const q = cin[x.dataset.cin] || 0, i = $('.cin-q', x); i.hidden = !q; i.textContent = '×' + q; x.classList.toggle('on', !!q); });
        const m = $('#payMail').value.trim();
        const mailBad = !!m && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(m);
        $('#payMail').classList.toggle('bad', mailBad);
        const okB = $('#mOk');
        okB.disabled = !method || mailBad;
        okB.textContent = !method ? 'Scegli Contanti o POS' : `Incassa ${euro(t)}`;
      };
      const prodSel = () => {
        const p = shopCat[$('#mProd').value];
        const tg = $('#mTaglia');
        tg.hidden = !(p && p.taglie.length);
        tg.innerHTML = p && p.taglie.length ? p.taglie.map(t => `<option>${esc(t)}</option>`).join('') : '';
        $('#mAdd').disabled = !p;
      };
      $('#mProd').addEventListener('change', prodSel);
      b.addEventListener('click', e => {
        const ci = e.target.closest('[data-cin]');
        if (ci) { const d = +ci.dataset.cin; cin[d] = (cin[d] || 0) + 1; $('#payGiven').value = fTot(cin) / 100; try { navigator.vibrate?.(15); } catch {} upd(); return; }
        if (e.target.closest('#cinClr')) { cin = {}; $('#payGiven').value = ''; upd(); return; }
        const s = e.target.closest('[data-s]');
        if (s) {
          const it = items[+s.closest('[data-i]').dataset.i];
          it.qty = Math.max(0, Math.min(99, it.qty + +s.dataset.s));
          s.parentNode.querySelector('output').textContent = it.qty;
          upd(); return;
        }
        const ms = e.target.closest('[data-ms]');
        if (ms) { addQty = Math.max(1, Math.min(99, addQty + +ms.dataset.ms)); $('#mQty').textContent = addQty; return; }
        if (e.target.closest('#mAdd')) {
          const p = shopCat[$('#mProd').value]; if (!p) return;
          const taglia = p.taglie.length ? $('#mTaglia').value : '';
          const same = merch.find(m => m.id === p.id && m.taglia === taglia);
          if (same) same.qty += addQty; else merch.push({ id: p.id, nome: p.nome, taglia, prezzo: p.prezzo, qty: addQty });
          addQty = 1; $('#mQty').textContent = 1;
          $('#mProd').value = ''; prodSel();
          $('#mLines').innerHTML = linesHTML(); upd(); return;
        }
        const mx = e.target.closest('[data-mx]');
        if (mx) { merch.splice(+mx.dataset.mx, 1); $('#mLines').innerHTML = linesHTML(); upd(); return; }
        const m = e.target.closest('[data-m]');
        if (m) {
          method = m.dataset.m;
          $$('[data-m]', b).forEach(x => x.classList.toggle('active', x === m));
          $('#payCash').hidden = method !== 'c';
          if (method === 'c') setTimeout(() => $('#payGiven').focus(), 50);
          upd();
        }
      });
      $('#payGiven').addEventListener('input', () => { cin = {}; upd(); });
      $('#payMail').addEventListener('input', upd);
      upd();
    }
  });
  if (!res.ok) return;
  const mail = $('#payMail').value.trim();
  const printIt = $('#payPrint').checked;
  const it = [
    ...items.filter(i => i.qty > 0).map(i => [i.label, i.qty, i.price, i.base ? 1 : 0]),
    ...merch.map(m => [m.nome + (m.taglia ? ` (${m.taglia})` : ''), m.qty, m.prezzo, 0])
  ];
  const payId = doPay(k, { m: method, it, tot: total(), e: mail });
  if (method === 'c' && fondo.set) {
    const t100 = Math.round(total() * 100), gv = $('#payGiven').value;
    const g100 = gv === '' ? t100 : Math.round(parseFloat(String(gv).replace(',', '.')) * 100);
    const ric = fTot(cin) === g100 ? cin : greedy(Math.max(g100, t100));
    const out = g100 > t100 ? (resto || bestChange(g100 - t100, addN(fondo.n, ric))).pieces : {};
    fondo.n = addN(addN(fondo.n, ric), out, -1);
    (fondo.mov ||= {})[payId] = { i: ric, o: out };
    saveFondo();
  }
  feedback('ok');
  toast(`💰 ${euro(total())} · ${r._name}`, '', 'Annulla', () => undoPay(k));
  renderCassa();
  if (printIt) printReceipt(k, true);
}

function doPay(k, data) {
  const r = base(k), now = Date.now();
  if (!r.t || r.o) { if (!r.t) r.t = now; r.o = 0; (r.l ||= []).push([now, 'i', operator()]); if (!r.v) r.v = 'Cassa'; }
  const id = k + '-' + now.toString(36);
  r.p = { id, ts: now, m: data.m, tot: Math.round(data.tot * 100) / 100, it: data.it, e: data.e, op: operator(), rn: '', ms: data.e ? 'q' : 'n' };
  r.pu = now;
  touch(k, r);
  queueJob(k, r);
  renderCounts();
  return id;
}
/* "Annulla" subito dopo l'incasso: toglie il pagamento SEGNANDO l'orario (pu),
   così nessun altro telefono o il server lo rimette indietro */
function undoPay(k) {
  const cur = recs[k], p = cur?.p;
  if (!p) return;
  fondoRevert(p.id);
  const prev = lastAction?.k === k ? lastAction.prev : null;
  const r = base(k), now = Date.now();
  if (prev) { r.t = prev.t || 0; r.o = prev.o || 0; r.l = prev.l || []; r.v = prev.v || ''; }   // se l'incasso aveva segnato l'ingresso, lo toglie
  (r.px ||= []).push({ ...p, vd: now, vb: operator(), subito: true });
  r.p = null; r.pu = now;
  if (rJobs[p.id] && !rJobs[p.id].sent) { delete rJobs[p.id]; saveJobs(); }
  else voidOnServer(p);
  touch(k, r); lastAction = null;
  toast('Incasso annullato', 'warn');
  renderCassa(); renderCounts();
}

/* ─── PAGATO: menu ─── */
async function paidMenu(k) {
  const r = rowByKey(k), p = recs[k]?.p; if (!r || !p) return;
  const det = (p.it || []).map(i => `<li><span>${esc(i[0])} × ${i[1]}</span><time>${euro(i[1] * i[2])}</time></li>`).join('');
  const res = await modal({
    title: r._name, text: '', single: true, ok: 'Chiudi',
    body: `<div class="detail">
      <div class="p-tags"><span class="tag ok">${METODO[p.m]} · ${fmtTime(p.ts)}</span>${p.rn ? `<span class="tag">Ricevuta N. ${esc(p.rn)}</span>` : '<span class="tag warn-t">N. ricevuta in arrivo</span>'}</div>
      <ul class="recent pay-det">${det}<li class="tot"><span>Totale</span><time>${euro(p.tot)}</time></li></ul>
      <div class="d-via">Cassiere: <b>${esc(p.op || '—')}</b> · Mail: <b>${p.e ? esc(p.e) : 'nessuna'}</b> ${({ q: '(in coda)', s: '(inviata ✓)', e: '(errore)', n: '' }[p.ms] || '')}</div>
      <div class="d-actions">
        <button class="btn btn-chrome" data-d="print">🖨️ Stampa ricevuta</button>
        <button class="btn btn-dark" data-d="mail">✉️ ${p.e ? 'Reinvia' : 'Invia'} per mail</button>
        <button class="btn btn-ghost danger-txt" data-d="void">Annulla pagamento</button>
      </div>
    </div>`,
    onBody: b => b.addEventListener('click', e => { const d = e.target.closest('[data-d]'); if (d) closeModal(d.dataset.d); })
  });
  if (res.value === 'print') printReceipt(k);
  if (res.value === 'mail') resendMail(k);
  if (res.value === 'void') voidPay(k);
}

async function resendMail(k) {
  const p = recs[k]?.p;
  const res = await modal({ title: '✉️ Ricevuta per mail', text: 'A quale indirizzo la mando?', body: `<label class="field"><input id="rsMail" type="email" inputmode="email" value="${esc(p.e || emailOf(rowByKey(k)))}" placeholder="nome@email.it"></label>`, ok: 'Invia', focus: '#rsMail' });
  if (!res.ok) return;
  const mail = $('#rsMail').value.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) return toast('Email non valida', 'err');
  const r = base(k); r.p.e = mail; r.p.ms = 'q'; r.pu = Date.now();
  touch(k, r); lastAction = null;
  queueJob(k, r, true);
  toast('✉️ Ricevuta in invio');
  renderCassa();
}

async function voidPay(k) {
  const r = base(k), name = rowByKey(k)?._name || '';
  const ok = await modal({ title: 'Annullare il pagamento?', text: `${name} · ${euro(r.p.tot)} ${METODO[r.p.m]}. Torna in coda e la ricevuta viene segnata come annullata.`, ok: 'Annulla pagamento', danger: true, cancel: 'Indietro' });
  if (!ok.ok) return;
  const p = r.p;
  fondoRevert(p.id);
  (r.px ||= []).push({ ...p, vd: Date.now(), vb: operator() });
  r.p = null; r.pu = Date.now();
  if (rJobs[p.id] && !rJobs[p.id].sent) { delete rJobs[p.id]; saveJobs(); } else voidOnServer(p);
  touch(k, r); lastAction = null;
  toast('Pagamento annullato', 'warn');
  renderCassa(); renderCounts();
}

/* ─── RICEVUTE: coda di invio allo script Google ───
   Funziona anche offline: la ricevuta resta in coda e parte appena torna la rete. */
function queueJob(k, r, resend) {
  const p = r.p;
  rJobs[p.id] = { id: p.id, k, name: rowByKey(k)?._name || '', sub: rowByKey(k)?._sub || '', email: p.e, it: p.it, tot: p.tot, m: p.m, op: p.op, ts: p.ts, resend: !!resend, sent: false, rn: p.rn || '' };
  saveJobs();
  setTimeout(processJobs, 200);
}
let jobsBusy = false;
async function processJobs() {
  const viaSb = !!window.sbLive?.();
  if (jobsBusy || !navigator.onLine || (!viaSb && (!settings.url || !staffKey()))) return;
  const ids = Object.keys(rJobs);
  if (!ids.length) return;
  jobsBusy = true;
  try {
    for (const id of ids) {
      const j = rJobs[id];
      let res;
      try {
        res = viaSb ? await window.sbCall('ricevuta', { job: j }) : await api({ action: 'receipt', job: j });
        if (!res || res.ok === false) throw new Error(res?.error || 'Ricevuta non registrata');
      }
      catch (err) {
        if (/azione sconosciuta/i.test(err.message)) { toast('Lo script Google va aggiornato per le ricevute (vedi ISTRUZIONI)', 'err'); break; }
        console.warn('Ricevuta:', err.message || err);
        continue;
      }
      const x = recs[j.k];
      if (x?.p && x.p.id === id) {
        const r = base(j.k);
        r.p.rn = res.n || r.p.rn;
        r.p.ms = !j.email ? 'n' : res.sent ? 's' : 'e';
        r.pu = Math.max(r.pu || 0, Date.now());
        r.u = Date.now(); r.d = settings.device;
        recs[j.k] = r; queue[j.k] = 1; saveRecs(); window.sbQueueAdd?.(j.k); scheduleSync();
        if (res.mailError) toast(`✉️ Mail non inviata: ${res.mailError}`, 'err');
      }
      delete rJobs[id]; saveJobs();
    }
  } finally { jobsBusy = false; window.cassaRefresh(); }
}
async function voidOnServer(p) {
  if (!p?.id) return;
  try {
    if (window.sbLive?.()) await window.sbCall('ricevuta', { action: 'void', id: p.id, by: operator() });
    else await api({ action: 'receiptVoid', id: p.id, by: operator() });
  } catch {}
}
setInterval(() => { if (Object.keys(rJobs).length) processJobs(); }, 15000);
window.addEventListener('online', () => setTimeout(processJobs, 1000));

/* ─── STAMPA (stampantina 80 mm o normale) ─── */
async function printReceipt(k, fresh) {
  const x = recs[k]; if (!x?.p) return;
  if (!x.p.rn && rJobs[x.p.id] && navigator.onLine) { toast('Prendo il numero di ricevuta…'); await processJobs(); }
  const p = recs[k].p, r = rowByKey(k);
  const R = cassaCfg.ricevuta || {};
  const d = new Date(p.ts);
  const rows = (p.it || []).map(i => `<tr><td>${esc(i[0])} × ${i[1]}</td><td>${euro(i[1] * i[2])}</td></tr>`).join('');
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Ricevuta ${esc(p.rn || '')}</title><style>
    @page{size:80mm auto;margin:4mm}
    body{font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:12px;color:#000;width:72mm;margin:0 auto}
    h1{font-size:16px;text-align:center;margin:0 0 2px;letter-spacing:1px}
    .c{text-align:center}.s{font-size:10px;color:#333}
    hr{border:0;border-top:1px dashed #000;margin:8px 0}
    table{width:100%;border-collapse:collapse}td{padding:2px 0;vertical-align:top}td:last-child{text-align:right;white-space:nowrap}
    .tot td{font-weight:700;font-size:15px;padding-top:6px}
  </style></head><body>
    <h1>${esc(R.intestazione || 'PADANIA TUNING')}</h1>
    ${R.indirizzo ? `<div class="c s">${esc(R.indirizzo)}</div>` : ''}
    ${R.piva ? `<div class="c s">${esc(R.piva)}</div>` : ''}
    <hr>
    <div><b>Ricevuta N. ${esc(p.rn || 'provvisoria (offline)')}</b></div>
    <div>${d.toLocaleDateString('it-IT')} ${fmtTime(p.ts)}</div>
    <div>${esc(r?._name || '')}</div>
    ${r?._sub ? `<div class="s">${esc(r._sub)}</div>` : ''}
    <hr>
    <table>${rows}<tr class="tot"><td>TOTALE</td><td>${euro(p.tot)}</td></tr></table>
    <div class="s">Pagamento: ${p.m === 'c' ? 'Contanti' : 'POS'} · Cassiere: ${esc(p.op || '')}</div>
    <hr>
    <div class="c s">${esc(R.dicitura || 'Ricevuta di pagamento – documento non fiscale')}</div>
    <div class="c s">${esc(R.evento || '')}</div>
  </body></html>`;
  const f = document.createElement('iframe');
  f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
  document.body.appendChild(f);
  f.contentDocument.open(); f.contentDocument.write(html); f.contentDocument.close();
  setTimeout(() => { try { f.contentWindow.focus(); f.contentWindow.print(); } catch { toast('Stampa non disponibile su questo dispositivo', 'err'); } setTimeout(() => f.remove(), 60000); }, fresh ? 400 : 250);
}

/* ─── CHIUSURA CASSA ─── */
async function closeCassa() {
  const d = cassaData();
  const byOp = {};
  d.paidRows.forEach(r => { const p = recs[r.k].p; const o = p.op || '—'; (byOp[o] ||= { n: 0, c: 0, p: 0 }); byOp[o].n++; byOp[o][p.m === 'c' ? 'c' : 'p'] += +p.tot || 0; });
  const voided = (list ? list.rows : []).reduce((s, r) => s + (recs[r.k]?.px?.length || 0), 0);
  const res = await modal({
    title: '🧾 Chiusura cassa', text: `Aggiornata alle ${fmtTime(Date.now())} · tutte le casse`, single: true, ok: 'Chiudi',
    body: `<div class="detail">
      <div class="stat-grid">
        <div class="stat"><span>Totale</span><b>${euro(d.tot)}</b></div>
        <div class="stat ok"><span>Pagamenti</span><b>${d.paidRows.length}</b></div>
        <div class="stat"><span>💶 Contanti</span><b class="sm">${euro(d.cash)}</b></div>
        <div class="stat"><span>💳 POS</span><b class="sm">${euro(d.pos)}</b></div>
        <div class="stat"><span>Veicoli pagati</span><b class="sm">${d.veic}</b></div>
        <div class="stat wait"><span>Ancora in coda</span><b class="sm">${d.queue.length}</b></div>
      </div>
      <div class="d-log"><span>Per cassiere</span><ul class="recent">${Object.entries(byOp).map(([o, v]) => `<li><span>${esc(o)} <small class="by">${v.n} pag.</small></span><time>💶 ${euro(v.c)} · 💳 ${euro(v.p)}</time></li>`).join('') || '<li><span>—</span></li>'}</ul></div>
      ${fondo.set ? `<div class="d-log"><span>💶 Cassetto di questo telefono</span><ul class="recent">
        <li><span>Fondo di inizio</span><time>${eurC(fTot(fondo.s0))}</time></li>
        <li><span>Nel cassetto adesso</span><time>${eurC(fTot(fondo.n))}</time></li>
        <li><span><b>Da versare</b> (lasciando il fondo)</span><time><b>${eurC(fTot(fondo.n) - fTot(fondo.s0))}</b></time></li></ul></div>` : ''}
      ${voided ? `<div class="d-via">Pagamenti annullati: <b>${voided}</b> (nell'Excel)</div>` : ''}
      <div class="d-actions"><button class="btn btn-chrome" data-d="xls">📊 Esporta Excel incassi</button></div>
    </div>`,
    onBody: b => b.addEventListener('click', e => { const x = e.target.closest('[data-d]'); if (x) closeModal(x.dataset.d); })
  });
  if (res.value === 'xls') exportCassa();
}
function exportCassa() {
  if (!list) return toast('Nessuna lista', 'err');
  if (typeof XLSX === 'undefined') return toast('Libreria Excel non caricata', 'err');
  const aoa = [['N. ricevuta', 'Data', 'Ora', 'Nome', 'Veicolo / info', 'Dettaglio', 'Totale €', 'Metodo', 'Cassiere', 'Email', 'Mail', 'Stato']];
  const line = (r, p, stato) => {
    const d = new Date(p.ts);
    aoa.push([p.rn || '', d.toLocaleDateString('it-IT'), fmtTime(p.ts), r._name, r._sub, (p.it || []).map(i => `${i[0]} x${i[1]}`).join(', '), +p.tot || 0,
      p.m === 'c' ? 'Contanti' : 'POS', p.op || '', p.e || '', ({ q: 'in coda', s: 'inviata', e: 'errore', n: '' }[p.ms] || ''), stato]);
  };
  const all = [];
  list.rows.forEach(r => { const x = recs[r.k]; if (x?.p) all.push([r, x.p, 'Pagato']); (x?.px || []).forEach(p => all.push([r, p, 'ANNULLATO'])); });
  all.sort((a, b) => a[1].ts - b[1].ts).forEach(a => line(...a));
  const d = cassaData();
  aoa.push([], ['', '', '', 'TOTALE CONTANTI', '', '', d.cash], ['', '', '', 'TOTALE POS', '', '', d.pos], ['', '', '', 'TOTALE', '', '', d.tot]);
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!cols'] = aoa[0].map((_, i) => ({ wch: Math.min(40, Math.max(10, ...aoa.slice(0, 200).map(r => String(r[i] ?? '').length + 2))) }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Incassi');
  const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
  saveFile(new Blob([out], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `Padania_incassi_${dateTag()}.xlsx`);
  toast('Excel incassi esportato 📊');
}

/* ─── LISTINO · lo può modificare chiunque sia in cassa · condiviso tra le casse tramite lo script Google ─── */
async function editListino() {
  const items = cassaCfg.items.map(i => ({ ...i }));
  const rowsHTML = () => items.map((i, n) => `<div class="lst-row" data-i="${n}">
      <input class="lst-l" value="${esc(i.label)}" placeholder="Voce" maxlength="40">
      <input class="lst-p" type="number" inputmode="decimal" min="0" step="0.5" value="${i.price}">
      <label class="lst-b" title="Prezzo per ogni veicolo iscritto"><input type="checkbox" ${i.base ? 'checked' : ''}> per veicolo</label>
      <button type="button" class="lst-x" aria-label="Elimina">✕</button>
    </div>`).join('');
  const read = b => $$('.lst-row', b).forEach(el => { const it = items[+el.dataset.i]; it.label = $('.lst-l', el).value.trim(); it.price = Math.max(0, parseFloat(String($('.lst-p', el).value).replace(',', '.')) || 0); it.base = $('.lst-b input', el).checked; });
  const res = await modal({
    title: '🏷️ Listino cassa', text: 'Prezzi uguali per tutte le casse. "Per veicolo" = si moltiplica per i veicoli iscritti ed è precompilato.',
    body: `<div class="lst" id="lst">${rowsHTML()}</div>
      <button type="button" class="btn btn-ghost btn-block" id="lstAdd">＋ Aggiungi voce</button>
      <label class="field"><span>Anti-furbi: avvisa dopo quanti minuti senza pagare (0 = spento)</span><input id="lstLate" type="number" inputmode="numeric" min="0" value="${+cassaCfg.late || 0}"></label>`,
    ok: 'Salva',
    onBody: b => b.addEventListener('click', e => {
      if (e.target.closest('#lstAdd')) { read(b); items.push({ id: 'v' + Date.now().toString(36), label: '', price: 0 }); $('#lst').innerHTML = rowsHTML(); $$('.lst-l', b).pop()?.focus(); }
      const x = e.target.closest('.lst-x');
      if (x) { read(b); items.splice(+x.closest('.lst-row').dataset.i, 1); $('#lst').innerHTML = rowsHTML(); }
    })
  });
  if (!res.ok) return;
  read($('#mBody'));
  cassaCfg.items = items.filter(i => i.label).map(i => ({ id: i.id || 'v' + Math.random().toString(36).slice(2, 7), label: i.label, price: i.price, base: !!i.base }));
  cassaCfg.late = Math.max(0, parseInt($('#lstLate').value, 10) || 0);
  cassaCfg.set = true;
  saveCassa(); renderCassa();
  const val = { items: cassaCfg.items, late: cassaCfg.late, set: true };
  try {
    if (window.sbLive?.()) await window.sbConfigSet('cassa', val);
    else await api({ action: 'config', set: val });
    toast('Listino salvato per tutte le casse ✓');
  }
  catch (err) { toast(/azione sconosciuta/i.test(err.message) ? 'Salvato solo qui: lo script Google va aggiornato' : 'Salvato solo su questo telefono (offline)', 'warn'); }
}
async function loadCassaCfg() {
  if (!navigator.onLine) return;
  if (window.sbLive?.()) {
    const c = await window.sbConfigGet();
    if (c) {
      if (c.cassa?.items) { cassaCfg = { ...cassaCfg, ...c.cassa }; cassaCfg.items = cleanItems(cassaCfg.items); }
      if (c.ricevuta) cassaCfg.ricevuta = { ...(cassaCfg.ricevuta || {}), ...c.ricevuta };
      saveCassa(); window.cassaRefresh();
      return;
    }
  }
  if (!settings.url || !staffKey()) return;
  try {
    const res = await api({ action: 'config' });
    if (res.cassa && res.cassa.items) { cassaCfg = { ...cassaCfg, ...res.cassa }; cassaCfg.items = cleanItems(cassaCfg.items); }
    if (res.ricevuta) cassaCfg.ricevuta = res.ricevuta;
    saveCassa(); window.cassaRefresh();
  } catch {}
}

window.loadCassaCfg = loadCassaCfg;
window.processJobs = processJobs;
/* ─── NUMERO RICEVUTE: vedere e cambiare il prossimo numero (uguale per tutte le casse) ─── */
const numRic = n => (cassaCfg.ricevuta?.prefisso || '') + String(n).padStart(4, '0');
async function editNumeroRicevute() {
  if (!window.sbLive?.() || typeof sb === 'undefined' || !sb) return toast('Serve il collegamento al sito per cambiare il numero', 'err');
  const { data, error } = await sb.rpc('numero_ricevute');
  if (error) return toast(/function|does not exist|schema cache/i.test(error.message) ? 'Su Supabase manca lo script SQL 07 (numero ricevute)' : 'Non riesco a leggere il numero: ' + error.message, 'err');
  const res = await modal({
    title: '🔢 Numero ricevute',
    text: `Ultima emessa: N. ${data.ultimo_usato ? numRic(data.ultimo_usato) : '—'} · La prossima sarà N. ${numRic(data.prossimo)}. Il numero è uguale per tutte le casse.`,
    body: `<label class="field"><span>Prossimo numero di ricevuta</span><input id="rnN" type="number" inputmode="numeric" min="1" step="1" value="${data.prossimo}"></label>
      <button type="button" class="btn btn-ghost rn-reset" id="rnReset">↺ Riavvia la numerazione da ${numRic(1)}</button>`,
    ok: 'Salva', focus: '#rnN',
    onBody: b => b.querySelector('#rnReset').addEventListener('click', () => closeModal('reset'))
  });
  if (res.value === 'reset') {
    if (data.prossimo === 1) return toast(`La numerazione parte già da N. ${numRic(1)}`);
    const c = await modal({ title: '↺ Riavviare la numerazione?', text: `La prossima ricevuta sarà N. ${numRic(1)}, per tutte le casse.${data.ultimo_usato ? ` Le ricevute già emesse (fino alla N. ${numRic(data.ultimo_usato)}) restano, ma i numeri si ripeteranno: fallo solo per un evento nuovo.` : ''}`, ok: 'Sì, riparti da 1', danger: true, cancel: 'Indietro' });
    if (!c.ok) return;
    return salvaNumeroRicevute(1);
  }
  if (!res.ok) return;
  const n = parseInt($('#rnN').value, 10);
  if (!(n >= 1)) return toast('Scrivi un numero valido (da 1 in su)', 'err');
  if (n === data.prossimo) return;
  if (n <= data.ultimo_usato) {
    const c = await modal({ title: '⚠️ Numero già usato', text: `La ricevuta N. ${numRic(data.ultimo_usato)} è già stata emessa: ripartendo da ${numRic(n)} ci saranno ricevute con lo stesso numero. Continuare?`, ok: 'Sì, riparti da qui', danger: true });
    if (!c.ok) return;
  }
  return salvaNumeroRicevute(n);
}
async function salvaNumeroRicevute(n) {
  const r = await sb.rpc('imposta_numero_ricevute', { p_prossimo: n });
  if (r.error) return toast('Numero non salvato: ' + r.error.message, 'err');
  toast(`✓ La prossima ricevuta sarà N. ${numRic(n)}`);
  mostraNumeroRicevute(n);
}
function mostraNumeroRicevute(n) {
  const t = $('#rnTxt'); if (t) t.textContent = `La prossima sarà N. ${numRic(n)}`;
  const f = $('#rnFoot'); if (f) f.textContent = `· prossima N. ${numRic(n)}`;
}
/* mostra il prossimo numero anche sul pulsante della pagina Cassa */
async function aggiornaNumeroRicevute() {
  if (!window.sbLive?.() || typeof sb === 'undefined' || !sb) return;
  try { const { data } = await sb.rpc('numero_ricevute'); if (data?.prossimo) mostraNumeroRicevute(data.prossimo); } catch {}
}

Object.assign(ACTIONS, {
  cassaClose: () => closeCassa(),
  cassaListino: () => editListino(),
  cassaNumero: () => editNumeroRicevute(),
  cassaFondo: () => editFondo(),
  cassaExport: () => exportCassa()
});

/* avvio */
setTimeout(() => { loadCassaCfg(); processJobs(); loadShop(); aggiornaNumeroRicevute(); }, 1500);
setInterval(aggiornaNumeroRicevute, 2 * 60000);
setInterval(loadShop, 30 * 60000);
setInterval(loadCassaCfg, 5 * 60000);
