// Service worker: riproduce i video direttamente da Google Drive senza scaricarli.
// Il player chiede "./__drive__/<id file>" con un intervallo di byte (Range); qui la richiesta
// diventa una lettura parziale dal Drive con il token dell'utente, così il video parte subito
// e si può saltare a qualsiasi minuto.

let TOKEN = null;
let API = 'https://www.googleapis.com/drive/v3';
const META = new Map();
// OSPITE (link temporaneo): niente token Google, ma la chiave API pubblica (e, se serve, le «chiavi di risorsa» dei file) che la pagina passa qui.
let OSPITE = null;            // {key, claves: {idFile: chiave}} oppure null
// Per l'ospite Google conta come «scaricato» tutto cio' che si CHIEDE (anche se poi si legge un pezzo solo): una richiesta «dal secondo X fino alla fine»
// di un video da 4 GB esaurisce in fretta il limite di scarico del file. Quindi a Google si chiede sempre un pezzo alla volta (8 MB); il browser continua da solo.
let PEZZO_OSPITE = 8 * 1024 * 1024;
let ULTIMO_ERRORE = null;     // ultimo rifiuto di Google (per spiegare all'utente perche' un video non parte)
// Una richiesta a Google che non risponde entro questo tempo viene interrotta (e ritentata una volta): con un collegamento che si ferma a tratti
// il video restava appeso per sempre. E se il browser annulla la richiesta (salto a un'altra clip) si interrompe subito anche quella a Google,
// invece di lasciarla scaricare 8 MB che nessuno guarda e che intasano la rete. 25/11/2026.
let TIMEOUT_PEZZO = 12000;
// Seconda strada per i video dell'ospite: download diretto di Google, senza chiave API (usata se la lettura con la chiave viene rifiutata).
let UC = 'https://drive.usercontent.google.com';
let UC_PREFERITA_FINO = 0;    // fino a quest'ora (ms) si prova per prima la seconda strada
let HEDGE_MS = 2500;          // dopo quanto tempo senza risposta parte anche l'altra strada (in parallelo)
// PIU' CHIAVE API (29/11/2026): il servizio puo' avere piu' chiavi (progetti Google diversi). Ogni pezzo di video parte con una chiave diversa (a turno: il carico
// si divide) e se Google ne rifiuta una passa subito a un'altra; una chiave rifiutata resta in fondo alla lista per 10 minuti.
const BLOCCO_CHIAVE = new Map();   // chiave -> fino a che ora (ms) e' stata rifiutata da Google
const BLOCCO_MS = 10 * 60000;
let GIRO_CHIAVE = 0;               // contatore del turno

function fetchConTempo(url, opz, ms, esterno) {
  const ac = new AbortController();
  const tm = setTimeout(() => ac.abort(), ms);
  if (esterno) { if (esterno.aborted) ac.abort(); else esterno.addEventListener('abort', () => ac.abort(), { once: true }); }
  return fetch(url, Object.assign({}, opz, { signal: ac.signal })).then((r) => { clearTimeout(tm); return r; }, (e) => { clearTimeout(tm); throw e; });
}

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

function impostaOspite(d) {
  const ks = d && Array.isArray(d.keys) && d.keys.length ? d.keys.filter(Boolean) : (d && d.key ? [d.key] : []);
  OSPITE = ks.length ? { key: ks[0], keys: ks, claves: (d && d.claves) || {} } : null;
  if (d && d.pezzo > 0) PEZZO_OSPITE = d.pezzo;
  if (d && d.timeout > 0) TIMEOUT_PEZZO = d.timeout;
  if (d && d.uc) UC = String(d.uc).replace(/\/$/, '');
  if (d && d.hedge > 0) HEDGE_MS = d.hedge;
  if (d && d.preferisciUC === false) UC_PREFERITA_FINO = 0;
  if (!OSPITE) META.clear();
}

self.addEventListener('message', (e) => {
  const d = e.data || {};
  if (d.tipo === 'token') { TOKEN = d.token; if (d.api) API = d.api; }
  if (d.tipo === 'ospite') { impostaOspite(d); if (d.api) API = d.api; }
});

// Si chiede alla pagina (a TUTTE le schede aperte insieme, e la prima risposta utile vince): prima si chiedeva una scheda alla volta con 15 s di attesa
// ciascuna, e le schede vecchie o di prova (che non rispondono) bloccavano il video per decine di secondi. 25/11/2026.
async function chiediToken(rinnova) {
  const clients = await self.clients.matchAll({ type: 'window' });
  if (!clients.length) return TOKEN;
  return new Promise((fine) => {
    let pendenti = clients.length, chiuso = false;
    const chiudi = () => { if (!chiuso) { chiuso = true; fine(TOKEN); } };
    for (const c of clients) {
      new Promise((ok) => {
        const ch = new MessageChannel();
        const timer = setTimeout(() => ok(null), 4000);
        ch.port1.onmessage = (ev) => { clearTimeout(timer); ok(ev.data); };
        try { c.postMessage({ tipo: 'serve-token', rinnova: !!rinnova }, [ch.port2]); } catch (e) { clearTimeout(timer); ok(null); }
      }).then((t) => {
        if (chiuso) return;
        if (t && t.ospite && t.ospite.key) { impostaOspite(t.ospite); if (t.api) API = t.api; return chiudi(); }
        if (t && t.token) { TOKEN = t.token; if (t.api) API = t.api; return chiudi(); }
        if (--pendenti === 0) chiudi();
      });
    }
  });
}

// Credenziali pronte? (altrimenti si chiedono alla pagina)
async function credenziali(rinnova) {
  if (OSPITE) return TOKEN;
  return TOKEN || await chiediToken(rinnova);
}

function intestazioni(t, id) {
  if (OSPITE) {
    const rk = OSPITE.claves && OSPITE.claves[id];
    return rk ? { 'X-Goog-Drive-Resource-Keys': id + '/' + rk } : {};
  }
  return t && t !== 'mock' ? { Authorization: 'Bearer ' + t } : {};
}

// Con la chiave API pubblica dell'ospite l'indirizzo porta anche «key=…» (k = la chiave scelta; senza, la prima)
function conChiave(url, k) {
  return OSPITE ? url + (url.includes('?') ? '&' : '?') + 'key=' + encodeURIComponent(k || OSPITE.key) : url;
}

// Chiavi dell'ospite nell'ordine in cui provarle: a turno (cosi' ogni pezzo di video usa una chiave diversa) e in fondo quelle rifiutate da poco
function chiaviOrdinate() {
  const k = OSPITE ? (OSPITE.keys || [OSPITE.key]) : [];
  if (k.length <= 1) return k.slice();
  const s = (GIRO_CHIAVE++) % k.length, ora = Date.now();
  const a = k.slice(s).concat(k.slice(0, s));
  return a.filter((x) => !(BLOCCO_CHIAVE.get(x) > ora)).concat(a.filter((x) => BLOCCO_CHIAVE.get(x) > ora));
}
function chiaveRifiutata(k) { BLOCCO_CHIAVE.set(k, Date.now() + BLOCCO_MS); }
function chiaveBuona(k) { BLOCCO_CHIAVE.delete(k); }

// Piu' strade in gara: la prima parte subito, le altre una ogni «hedgeMs» (o appena cade la precedente); vince la prima che risponde bene e le altre vengono
// interrotte. fn(i, segnale) restituisce il risultato o null. Risolve {x, i} oppure null se nessuna strada ha funzionato.
function corsa(n, fn, hedgeMs, esterno, inAttesa) {
  return new Promise((fine) => {
    const ctl = Array.from({ length: n }, () => new AbortController());
    const daFuori = () => ctl.forEach((c) => c.abort());
    if (esterno) { if (esterno.aborted) daFuori(); else esterno.addEventListener('abort', daFuori, { once: true }); }
    let attivi = 0, risolto = false, prossima = 0, timer = null;
    const pend = new Set();
    const concludi = (res) => { if (risolto) return; risolto = true; clearTimeout(timer); fine(res); };
    const avvia = () => {
      if (risolto || prossima >= n) return false;
      const i = prossima++; attivi++; pend.add(i);
      Promise.resolve().then(() => fn(i, ctl[i].signal)).catch(() => null).then((x) => {
        attivi--; pend.delete(i);
        if (risolto) return;
        if (x) { ctl.forEach((c, j) => { if (j !== i) c.abort(); }); return concludi({ x, i }); }
        if (esterno && esterno.aborted) return concludi(null);
        if (!avvia() && attivi === 0) concludi(null);              // questa e' caduta: subito la successiva; se non ce ne sono piu' e nessuna e' in corso, finita
      });
      return true;
    };
    const pianifica = () => { timer = setTimeout(() => { if (risolto) return; if (inAttesa) inAttesa([...pend]); if (avvia()) pianifica(); }, hedgeMs); };
    if (n === 0) return concludi(null);
    avvia();
    if (n > 1) pianifica();
  });
}

async function meta(id) {
  if (META.has(id)) return META.get(id);
  let t = await credenziali(false);
  const urlMeta = `${API}/files/${id}?fields=size,mimeType,name&supportsAllDrives=true`;
  let r;
  if (OSPITE) {
    // le informazioni sul video si chiedono con piu' chiavi in gara: se Google ne rifiuta una, risponde un'altra
    const chiavi = chiaviOrdinate();
    let ultimo = null;
    const g = await corsa(chiavi.length, async (i, sig) => {
      try {
        const x = await fetchConTempo(conChiave(urlMeta, chiavi[i]), { headers: intestazioni(t, id) }, TIMEOUT_PEZZO, sig);
        if (x.ok) { chiaveBuona(chiavi[i]); return x; }
        chiaveRifiutata(chiavi[i]);
        let motivo = ''; try { const j = JSON.parse(await x.text()); motivo = (j.error && j.error.message) || ''; } catch (e) {}
        ultimo = { id, status: x.status, motivo, quando: Date.now() };
      } catch (e) { if (!sig.aborted) { chiaveRifiutata(chiavi[i]); ultimo = { id, status: 0, motivo: String((e && e.message) || e), quando: Date.now(), eccezione: e }; } }
      return null;
    }, HEDGE_MS, null);
    if (!g) {
      // nessuna chiave ha dato le informazioni (rifiuto temporaneo, rete, errore di Google; non chiave non valida o file inesistente): la dimensione si ricava
      // dal download diretto (Content-Range di una richiesta da 1 byte)
      if (!ultimo || ultimo.status === 0 || ultimo.status === 403 || ultimo.status === 429 || ultimo.status >= 500) try {
        const rk = OSPITE.claves && OSPITE.claves[id];
        const x = await fetchConTempo(`${UC}/download?id=${encodeURIComponent(id)}&export=download&confirm=t` + (rk ? '&resourcekey=' + encodeURIComponent(rk) : ''), { headers: { Range: 'bytes=0-0' } }, TIMEOUT_PEZZO);
        const cr = /\/(\d+)\s*$/.exec(x.headers.get('content-range') || '');
        const html = /text\/html/i.test(x.headers.get('content-type') || '');
        try { if (x.body && x.body.cancel) x.body.cancel(); } catch (e) {}
        if (x.ok && !html && cr) { const mm = { size: Number(cr[1]), mimeType: 'video/mp4', name: '' }; META.set(id, mm); return mm; }
      } catch (e) {}
      if (ultimo && ultimo.status) { ULTIMO_ERRORE = ultimo; throw new Error('meta ' + ultimo.status); }
      throw (ultimo && ultimo.eccezione) || new Error('nessuna risposta da Google');
    }
    r = g.x;
  } else {
    r = await fetchConTempo(urlMeta, { headers: intestazioni(t, id) }, TIMEOUT_PEZZO);
    if (r.status === 401) { t = await chiediToken(true); r = await fetchConTempo(urlMeta, { headers: intestazioni(t, id) }, TIMEOUT_PEZZO); }
  }
  if (!r.ok) {
    let motivo = '';
    try { const j = JSON.parse(await r.text()); motivo = (j.error && j.error.message) || ''; } catch (e) {}
    ULTIMO_ERRORE = { id, status: r.status, motivo, quando: Date.now() };
    throw new Error('meta ' + r.status);
  }
  const m = await r.json();
  m.size = Number(m.size);
  META.set(id, m);
  return m;
}

function tipoMime(m) {
  const n = (m.name || '').toLowerCase();
  if (m.mimeType && m.mimeType.startsWith('video/') && m.mimeType !== 'video/quicktime') return m.mimeType;
  if (n.endsWith('.webm')) return 'video/webm';
  return 'video/mp4';   // .mov/.m4v con H.264: il browser li legge come mp4
}

async function streaming(req, id) {
  if (req.signal && req.signal.aborted) return new Response(null, { status: 499 });         // il browser ha gia' annullato la richiesta
  let m;
  try { m = await meta(id); }
  catch (e) {
    if (/^meta \d+/.test(String(e && e.message))) return new Response('Video non accessibile', { status: 404 });      // Google ha risposto con un rifiuto
    // nessuna risposta (rete caduta o scaduto il tempo): non e' «video non accessibile», si dice com'e'
    ULTIMO_ERRORE = { id, status: 0, motivo: 'informazioni sul video: ' + String((e && e.message) || e), quando: Date.now() };
    return new Response('Connessione con Google non riuscita', { status: 502 });
  }
  const tot = m.size;
  let inizio = 0, fine = tot - 1;
  const range = req.headers.get('Range');
  if (range) {
    const x = /bytes=(\d*)-(\d*)/.exec(range);
    if (x) {
      if (x[1] !== '') inizio = Number(x[1]);
      if (x[2] !== '') fine = Math.min(Number(x[2]), tot - 1);
      if (x[1] === '' && x[2] !== '') { inizio = Math.max(0, tot - Number(x[2])); fine = tot - 1; }
    }
  }
  if (inizio >= tot) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${tot}` } });
  if (OSPITE) fine = Math.min(fine, inizio + PEZZO_OSPITE - 1);
  const urlBase = `${API}/files/${id}?alt=media&supportsAllDrives=true`;
  let t = await credenziali(false);
  const chiedi = (tok, sig, k) => fetchConTempo(conChiave(urlBase, k), { headers: Object.assign({ Range: `bytes=${inizio}-${fine}` }, intestazioni(tok, id)) }, TIMEOUT_PEZZO, sig || req.signal);
  let r = null;
  if (OSPITE) {
    // DUE STRADE verso Google (28/11/2026): a volte Google rifiuta la lettura con la chiave API (403 con una pagina «Sorry…» senza intestazioni CORS: il browser
    // la vede solo come «Load failed»/«Failed to fetch») mentre il download diretto (drive.usercontent.google.com) risponde. Si prova la strada che ha funzionato
    // per ultima; se cade, subito l'altra; poi un ultimo tentativo sulla prima. Se una strada ha funzionato dopo il rifiuto dell'altra, la si preferisce per 10 minuti.
    const rk = OSPITE.claves && OSPITE.claves[id];
    const urlUC = `${UC}/download?id=${encodeURIComponent(id)}&export=download&confirm=t` + (rk ? '&resourcekey=' + encodeURIComponent(rk) : '');
    const chiediUC = (sig) => fetchConTempo(urlUC, { headers: { Range: `bytes=${inizio}-${fine}` } }, TIMEOUT_PEZZO, sig || req.signal);
    const errori = {};
    // Un giro (29/11/2026: con piu' chiavi API): le strade sono le chiavi (a turno, quelle rifiutate da poco per ultime) e il download diretto, che sta dopo la
    // prima o seconda chiave (o per primo se ha funzionato da poco). Parte la prima; se non ha risposto con successo entro HEDGE_MS (o e' caduta prima) parte la
    // successiva, in parallelo; vince la prima che consegna il video e le altre vengono interrotte. Cosi' non si aspettano i 6-10 s con cui Google rifiuta una chiave:
    // la pagina abbandona un video fermo dopo ~5 s (foto dell'iPad, 28/11/2026 16:58).
    const ordineVie = () => {
      const vieApi = chiaviOrdinate().map((k) => ({ k }));
      const ora = Date.now();
      const buone = vieApi.filter((v) => !(BLOCCO_CHIAVE.get(v.k) > ora)).length;
      const pos = ora < UC_PREFERITA_FINO ? 0 : Math.min(2, buone);
      return vieApi.slice(0, pos).concat([{ uc: true }], vieApi.slice(pos));
    };
    const giro = () => {
      const vie = ordineVie();
      return corsa(vie.length, async (i, sig) => {
        const v = vie[i], tipo = v.uc ? 'u' : 'a';
        try {
          const x = await (v.uc ? chiediUC(sig) : chiedi(t, sig, v.k));
          const html = /text\/html/i.test(x.headers.get('content-type') || '');
          if (x.ok && !html) { if (!v.uc) chiaveBuona(v.k); return x; }
          let motivo = '';
          if (!html) { try { const j = JSON.parse(await x.text()); motivo = (j.error && j.error.message) || ''; } catch (e) {} }
          else motivo = 'Google ha risposto con una pagina di rifiuto';
          errori[tipo] = { id, status: x.status, motivo, quando: Date.now() };
        } catch (e) {
          if (!sig.aborted && !(req.signal && req.signal.aborted)) errori[tipo] = { id, status: 0, motivo: String((e && e.message) || e), quando: Date.now() };
        }
        if (!v.uc && !sig.aborted) chiaveRifiutata(v.k);
        return null;
      }, HEDGE_MS, req.signal, (inCorso) => {
        // con una chiave sola e lenta: per i prossimi pezzi si parte dalla strada diretta
        if (vie.filter((x) => !x.uc).length === 1 && inCorso.some((i) => !vie[i].uc)) UC_PREFERITA_FINO = Date.now() + 10 * 60000;
      }).then((g) => {
        if (!g) return null;
        UC_PREFERITA_FINO = vie[g.i].uc ? Date.now() + 10 * 60000 : 0;
        return g.x;
      });
    };
    const t0 = Date.now();
    for (let k = 0; k < 2 && !r; k++) {
      if (req.signal && req.signal.aborted) return new Response(null, { status: 499 });
      if (k === 1) { if (Date.now() - t0 > 15000) break; await new Promise((x) => setTimeout(x, 400)); }
      r = await giro();
    }
    if (req.signal && req.signal.aborted && !r) return new Response(null, { status: 499 });
    if (!r) {
      const e = errori.a || errori.u || { id, status: 0, motivo: 'nessuna risposta', quando: Date.now() };
      ULTIMO_ERRORE = e;
      if (e.status === 0) return new Response('Connessione con Google non riuscita', { status: 502 });
      return new Response('Errore Drive ' + e.status + (e.motivo ? ': ' + e.motivo : ''), { status: e.status });
    }
  }
  // una caduta di rete (anche momentanea) non deve far fallire la richiesta senza spiegazioni: si riprova una volta, poi si dice perche'
  for (let k = 0; !r; k++) {
    try { r = await chiedi(t); break; }
    catch (e) {
      if (req.signal && req.signal.aborted) return new Response(null, { status: 499 });     // annullata dal browser (salto a un'altra clip): niente nuovi tentativi
      if (k >= 1) {
        ULTIMO_ERRORE = { id, status: 0, motivo: String((e && e.message) || e), quando: Date.now() };
        return new Response('Connessione con Google non riuscita', { status: 502 });
      }
      await new Promise((x) => setTimeout(x, 400));
    }
  }
  if ((r.status === 401 || r.status === 403) && !OSPITE) {
    t = await chiediToken(true);
    r = await chiedi(t);
  }
  if (!r.ok) {
    let motivo = '';
    try { const j = JSON.parse(await r.text()); motivo = (j.error && j.error.message) || ''; } catch (e) {}
    ULTIMO_ERRORE = { id, status: r.status, motivo, quando: Date.now() };
    return new Response('Errore Drive ' + r.status + (motivo ? ': ' + motivo : ''), { status: r.status });
  }
  if (r.status === 200 && inizio > 0) {
    // il server ha ignorato l'intervallo: si restituisce il file intero
    return new Response(r.body, { status: 200, headers: { 'Content-Type': tipoMime(m), 'Content-Length': String(tot), 'Accept-Ranges': 'bytes' } });
  }
  return new Response(r.body, {
    status: 206,
    headers: {
      'Content-Type': tipoMime(m),
      'Content-Length': String(fine - inizio + 1),
      'Content-Range': `bytes ${inizio}-${fine}/${tot}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    },
  });
}

self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  const i = u.pathname.indexOf('/__drive__/');
  if (i >= 0 && u.origin === self.location.origin && u.pathname.endsWith('/__drive__/_errore')) {
    e.respondWith(new Response(JSON.stringify(ULTIMO_ERRORE), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }));
    return;
  }
  if (i >= 0 && u.origin === self.location.origin) {
    const id = decodeURIComponent(u.pathname.slice(i + 11));
    e.respondWith(streaming(e.request, id));
  }
});
