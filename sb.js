/* =====================================================
   PadaniaTuning · SUPABASE (corsia veloce in tempo reale)
   - Ogni check-in / pagamento va subito su Supabase e arriva
     agli altri telefoni in meno di un secondo (realtime)
   - Il Foglio Google resta sotto come riserva: se Supabase non
     risponde o l'utente staff non esiste, l'app funziona come prima
   - Login: utente staff di Supabase con la STESSA password dell'app
   ===================================================== */

const SB_URL = 'https://hsopppqfqetojkkglyns.supabase.co';
const SB_KEY = 'sb_publishable_v47ryZ33cUmqPqQM1sPu-Q_ry4hZvLO';   // chiave pubblica: può stare nel codice
const SB_STAFF = 'staff@padaniatuning.it';
const K_SBQ = 'pt4_sbq';

let sb = null, sbChan = null, sbOn = false, sbBusy = false, sbStarting = false, sbErr = '';
let sbQueue = load(K_SBQ, {});
const saveSbQ = () => save(K_SBQ, sbQueue);
window.sbLive = () => sbOn;
window.sbPending = () => Object.keys(sbQueue).length;
window.sbErrore = () => sbErr;

/* unisce una scheda arrivata da fuori con quella del telefono */
function applyRemote(k, r) {
  if (!r || typeof r !== 'object') return false;
  const loc = recs[k];
  if (sbQueue[k]) {                                   // ho modifiche mie non ancora inviate a Supabase
    if (loc && (r.pu || 0) > (loc.pu || 0)) { recs[k] = mergePay(loc, r); return true; }
    return false;
  }
  if (!loc || (r.u || 0) > (loc.u || 0)) { recs[k] = mergePay(r, loc); return true; }
  if ((r.pu || 0) > (loc.pu || 0)) { recs[k] = mergePay(loc, r); return true; }
  return false;
}
function afterRemote() {
  saveRecs();
  if (mergeAdded()) prepare();
  renderCounts(); renderListSoft();
  window.cassaRefresh?.();
}

async function sbStart(pw) {
  if (sbStarting || !window.supabase || !navigator.onLine || !isAuthed()) return;
  sbStarting = true;
  try {
    sb ||= window.supabase.createClient(SB_URL, SB_KEY, { auth: { persistSession: true, storageKey: 'pt4_sb_auth', autoRefreshToken: true } });
    let { data: { session } } = await sb.auth.getSession();
    // il login salvato sul telefono può essere scaduto: lo verifico col server.
    // Senza login valido Supabase risponde "vuoto" (niente ingressi) senza dare errori.
    if (session) {
      const { data: u } = await sb.auth.getUser();
      if (!u?.user) { try { await sb.auth.signOut({ scope: 'local' }); } catch {} session = null; }
    }
    if (!session) {
      const p = pw || staffKey();
      if (!p) return;
      const { data, error } = await sb.auth.signInWithPassword({ email: SB_STAFF, password: p });
      if (error) { sbErr = 'login'; console.warn('Supabase:', error.message); return; }
      session = data.session;
    }
    sbErr = '';
    await sbReload(true);
    sbChan?.unsubscribe();
    sbChan = sb.channel('pt-checkin')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'iscrizioni' }, () => window.listaCambiata?.())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'checkin' }, pl => {
        const row = pl.new;
        if (row && row.k && applyRemote(row.k, row.r)) afterRemote();
      })
      .subscribe(st => {
        const was = sbOn;
        sbOn = st === 'SUBSCRIBED';
        if (sbOn && !was) { sbReload(); sbFlush(); setTimeout(() => { window.loadCassaCfg?.(); window.processJobs?.(); window.pkOnLive?.(); window.listaAuto?.(); }, 300); }
        renderSyncPill();
        window.pkShowState?.();
      });
  } catch (e) { console.warn('Supabase:', e); sbErr = 'err'; }
  finally { sbStarting = false; renderSyncPill(); }
}

/* scarica tutte le schede (all'avvio e dopo ogni riconnessione: non si perde niente) */
async function sbReload(first) {
  if (!sb) return;
  const { data, error } = await sb.from('checkin').select('k,r');
  if (error) { console.warn('Supabase:', error.message); return; }
  const remote = {};
  let changed = false;
  data.forEach(x => { remote[x.k] = x.r; if (applyRemote(x.k, x.r)) changed = true; });
  if (first) {   // la prima volta porta su Supabase quello che c'è solo su questo telefono (o è più nuovo)
    Object.entries(recs).forEach(([k, r]) => {
      const x = remote[k];
      if (!x || (r.u || 0) > (x.u || 0) || (r.pu || 0) > (x.pu || 0)) sbQueue[k] = 1;
    });
    saveSbQ();
  }
  if (changed) afterRemote();
  sbFlush();
}

let sbSoon;
window.sbQueueAdd = k => { sbQueue[k] = 1; saveSbQ(); clearTimeout(sbSoon); sbSoon = setTimeout(sbFlush, 30); };

async function sbFlush() {
  if (!sbOn || sbBusy || !sb) return;
  const ks = Object.keys(sbQueue);
  if (!ks.length) return;
  sbBusy = true;
  let changed = false;
  try {
    for (let i = 0; i < ks.length; i += 8) {        // 8 alla volta: veloce anche con tante schede
      await Promise.all(ks.slice(i, i + 8).map(async k => {
        const r = recs[k];
        if (!r) { delete sbQueue[k]; return; }
        const { data, error } = await sb.rpc('sync_checkin', { p_k: k, p_r: r, p_nome: r.nm || rowByKey(k)?._name || '' });
        if (error) throw error;
        if (recs[k] && recs[k].u === r.u && (recs[k].pu || 0) === (r.pu || 0)) delete sbQueue[k];
        if (data && applyRemote(k, data)) changed = true;
      }));
    }
  } catch (e) {
    console.warn('Supabase:', e.message || e);
    if (/jwt|token|auth/i.test(e.message || '')) { sbOn = false; setTimeout(() => sbStart(), 2000); }
  } finally {
    sbBusy = false; saveSbQ();
    if (changed) afterRemote();
    renderSyncPill();
    if (Object.keys(sbQueue).length && sbOn) setTimeout(sbFlush, 1500);
  }
}

async function sbStop() {
  try { sbChan?.unsubscribe(); await sb?.auth.signOut(); } catch {}
  sbChan = null; sbOn = false; renderSyncPill();
}
window.sbStart = sbStart;

/* Edge Function (es. "ricevuta": numera, crea il PDF e manda la mail con Resend) */
window.sbCall = async (fn, body) => {
  if (!sbOn || !sb) throw new Error('offline');
  const { data, error } = await sb.functions.invoke(fn, { body });
  if (error) throw error;
  return data;
};
/* impostazioni condivise (tabella config): listino cassa, intestazione ricevuta */
window.sbConfigGet = async () => {
  if (!sbOn || !sb) return null;
  const { data, error } = await sb.from('config').select('key,value').in('key', ['cassa', 'ricevuta']);
  if (error) return null;
  return Object.fromEntries(data.map(x => [x.key, x.value]));
};
window.sbConfigSet = async (key, value) => {
  if (!sbOn || !sb) throw new Error('offline');
  const { error } = await sb.from('config').upsert({ key, value, updated_at: new Date().toISOString() });
  if (error) throw error;
};
window.sbStop = sbStop;

/* =====================================================
   ISCRITTI DAL SITO: SOLO I SELEZIONATI DELL'ADMIN
   Stesse colonne dell'Excel dell'admin ("Per l'app check-in"):
   Codice = chiave fissa della persona, QR N = codice di ogni auto
   ===================================================== */
async function sbPronto(rifaiLogin) {
  if (!window.supabase) throw new Error('Supabase non caricato: serve connessione');
  if (!navigator.onLine) throw new Error('Nessuna connessione internet');
  sb ||= window.supabase.createClient(SB_URL, SB_KEY, { auth: { persistSession: true, storageKey: 'pt4_sb_auth', autoRefreshToken: true } });
  if (!rifaiLogin) {
    // controlla col server che il login sia ancora valido (non basta quello salvato sul telefono)
    const { data } = await sb.auth.getUser();
    if (data?.user) return;
  }
  try { await sb.auth.signOut({ scope: 'local' }); } catch {}
  const p = staffKey();
  if (!p) throw new Error('Rifai il login nell\'app');
  const { error } = await sb.auth.signInWithPassword({ email: SB_STAFF, password: p });
  if (error) throw new Error('Password staff non accettata da Supabase');
}
window.sbListaSelezionati = async () => {
  const leggi = () => sb.from('iscrizioni')
    .select('codice,nome,cognome,email,telefono,stato,veicoli,club,note_admin,evento,created_at')
    .eq('stato', 'Selezionato').order('created_at', { ascending: false });
  await sbPronto();
  let { data, error } = await leggi();
  // lista vuota o errore di login: rifà l'accesso e riprova una volta (senza login il database risponde "vuoto")
  if (error || !data?.length) {
    await sbPronto(true);
    ({ data, error } = await leggi());
  }
  if (error) throw new Error(error.message);
  // solo l'evento più recente (quello in corso)
  const evento = data[0]?.evento || '';
  const rows = data.filter(r => r.evento === evento)
    .sort((a, b) => (a.cognome || '').localeCompare(b.cognome || '', 'it') || (a.nome || '').localeCompare(b.nome || '', 'it'));
  // UNA RIGA PER OGNI PILOTA (= un'auto): ognuno ha il suo QR (Codice) e lo stesso Gruppo.
  // "Con" è vuoto per chi si è iscritto e contiene il suo nome per le persone che porta.
  const auto = r => Array.isArray(r.veicoli) && r.veicoli.length ? r.veicoli : [{}];
  const headers = ['Codice', 'Gruppo', 'Nome', 'Cognome', 'Telefono', 'Stato', 'Veicolo', 'Targa', 'Con', 'Club', 'Note', 'Email'];
  const out = [];
  rows.forEach(r => {
    const v = auto(r);
    const nomeIscritto = `${r.nome || ''} ${r.cognome || ''}`.trim();
    // chi si è iscritto guida l'auto con pilota.iscritto (o la prima, per le iscrizioni vecchie)
    let mio = v.findIndex(x => x.pilota && x.pilota.iscritto !== false);
    if (mio < 0) mio = 0;
    v.forEach((x, i) => {
      const altro = i !== mio && x.pilota && (x.pilota.nome || x.pilota.cognome) && x.pilota.iscritto === false;
      const p = altro ? x.pilota : r;
      out.push([
        r.codice ? r.codice + '-' + (i + 1) : '', r.codice || '',
        p.nome || '', p.cognome || '', p.telefono || '', r.stato || '',
        [x.marca, x.modello].filter(Boolean).join(' '), String(x.targa || '').toUpperCase(),
        altro ? nomeIscritto : '', r.club || '', i === mio ? r.note_admin || '' : '',
        i === mio ? r.email || '' : ''   // mail di chi si è iscritto (solo sulla sua riga, sennò l'app vede doppioni): precompila la ricevuta in cassa
      ]);
    });
  });
  return { name: 'Selezionati · ' + (evento.split(' — ')[0] || 'sito'), headers, rows: out, persone: rows.length };
};

window.addEventListener('online', () => setTimeout(() => sbOn ? sbFlush() : sbStart(), 800));
// rete di sicurezza: ogni minuto rilegge tutti gli ingressi da Supabase (se il tempo reale ha perso qualcosa, si recupera)
setInterval(async () => {
  if (document.visibilityState !== 'visible' || !isAuthed() || !sb || !sbOn) return;
  const { data: u } = await sb.auth.getUser().catch(() => ({ data: null }));
  if (!u?.user) { sbOn = false; renderSyncPill(); sbStart(); return; }   // login scaduto: rientro
  sbReload();
}, 60000);
window.addEventListener('offline', () => { sbOn = false; renderSyncPill(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !isAuthed()) return;
  if (!sbOn) sbStart(); else { sbReload(); sbFlush(); }   // il telefono si è risvegliato: riallinea subito
  if (list?.source === 'online' && Date.now() - list.loadedAt > 60000) loadOnline(true);   // e riprende i selezionati
});

if (isAuthed()) sbStart();
