// Player video: sostituisce VLC. Il programma chiede "carica questo file dal secondo X";
// qui il file è un video del Drive, letto a pezzi (streaming) tramite il service worker.

// Quando Google non risponde ai video, nella pratica e' la rete (filtri di sicurezza di una rete aziendale, scolastica o di un circolo)
const SUGGERIMENTO_RETE = 'Il video non arriva: la rete su cui sei sembra bloccare o rallentare i video di Google. Prova con i dati mobili (o un\'altra rete) oppure chiedi a chi gestisce la rete di consentire www.googleapis.com, drive.usercontent.google.com e *.googleusercontent.com.';

const NOMI_STRADE = ['lettore a pezzi', 'API con chiave', 'download diretto', 'download classico'];

// RETE CHE VA E VIENE (25/11/2026): quando tutte le strade falliscono (anche a meta' clip) non ci si ferma: dopo una breve attesa si riparte da capo
// dal punto in cui il video si era fermato, fino a MAX_RIPROVE_RETE volte. Se la rete torna il video riprende da solo.
const ATTESA_RIPROVA_S = 12;
const MAX_RIPROVE_RETE = 8;

// LIMITE DI SCARICO PER FILE (29/11/2026): Google rifiuta con 403 «downloadQuotaExceeded» circa 1 richiesta su 2, a caso (e' del file, non della chiave).
// Sulla strada con la chiave si riprova quindi subito alcune volte, ogni volta con una chiave a caso, prima di passare alle strade che sui telefoni
// spesso cadono (download diretto e classico).
const RIPROVE_API = 3;
const ATTESA_RIPROVA_API_MS = 700;

// Parole semplici per i rifiuti di Google piu' comuni ('' = nessuna spiegazione particolare)
export function motivoGoogle(s) {
  const d = String((s && s.det) || '');
  if (/downloadQuotaExceeded/.test(d)) return 'Google ha raggiunto il limite di scarico di questo video (succede con i file grandi molto guardati): il programma riprova da solo; se non parte, riprova fra qualche ora.';
  if (s && s.stato === 403 && !d) return 'Google ha bloccato per un po\' le richieste da questa rete (troppe in poco tempo): riprova fra qualche ora oppure usa i dati mobili.';
  if (s && s.stato === 404) return 'il video non è più condiviso: il link potrebbe essere scaduto o annullato.';
  return '';
}

export class Video {
  constructor(ctx) {
    this.ctx = ctx;               // {elementoWidget(id), risolvi(path) -> {url, nome} | null, invia(azione)}
    this.players = new Map();     // id player -> {widget, video, path, stop}
  }

  comando(o) {
    let p = this.players.get(o.id);
    if (o.cmd === 'bind') {
      if (!p) { p = { id: o.id }; this.players.set(o.id, p); }
      p.widget = o.widget;
      this.aggancia(p);
      return;
    }
    if (!p) { p = { id: o.id }; this.players.set(o.id, p); }
    this.aggancia(p);
    const v = p.video;
    switch (o.cmd) {
      case 'load': this.carica(p, o.path, o.start || 0, o.stop); break;
      case 'play': v && v.play().catch(() => this.stato(p, 'Paused')); break;
      case 'pause': v && v.pause(); break;
      case 'stop':
        if (v) { v.pause(); }
        this.stato(p, 'Stopped');
        break;
      case 'seek': if (v) { v.currentTime = (o.ms || 0) / 1000; } break;
      case 'volume': if (v) v.volume = Math.max(0, Math.min(1, (o.v || 0) / 100)); break;
      case 'mute': if (v) v.muted = !!o.v; break;
      case 'rate': if (v) { v.playbackRate = o.v || 1; v.defaultPlaybackRate = o.v || 1; } break;   // il default fa restare la velocita' anche quando cambia il file (Slow)
      case 'frame': this.passoFotogramma(p, o.dir >= 0 ? 1 : -1); break;                              // tasto «▶| Frame» (15/12/2026)
      case 'score': this.punteggio(p, o.data); break;
      case 'giocatore': this.giocatore(p, o.data); break;
      case 'release': if (v) { v.pause(); v.removeAttribute('src'); v.load(); v.parentElement?.remove(); } this.players.delete(o.id); break;
      case 'disegno': p.disegno = o.data || null; p.traccia = !!(o.data && o.data.attivo); this.disegna(p); break;
      case 'zone': p.zone = o.data || null; p.zoneAttive = !!(o.data && o.data.attivo); this.disegnaZone(p); break;
    }
  }

  // --- passo-fotogramma (15/12/2026) ---
  // Il browser non ha «un fotogramma avanti»: si sposta il video di un passo (durata del fotogramma misurata sul video stesso con
  // requestVideoFrameCallback; se il browser non la offre si suppone 25 fps). Si parte dal fotogramma che si vede (mediaTime) e non da currentTime,
  // che in pausa puo' essere un po' avanti; 2% in piu' (avanti) o in meno (indietro) per cadare nel fotogramma giusto e non sul bordo.
  osservaFotogrammi(p) {
    const v = p.video;
    if (!v || typeof v.requestVideoFrameCallback !== 'function') return;
    v.addEventListener('loadstart', () => { p.passo = null; p.vfMedia = null; p.vfPres = null; });
    const cb = (now, meta) => {
      if (p.vfMedia != null && p.vfPres != null) {
        const d = meta.mediaTime - p.vfMedia, n = meta.presentedFrames - p.vfPres;
        if (n === 1 && d > 0.004 && d < 0.1) p.passo = p.passo ? Math.min(p.passo, d) : d;       // salti e ritorni (d grande o negativo) si scartano
      }
      p.vfMedia = meta.mediaTime; p.vfPres = meta.presentedFrames;
      v.requestVideoFrameCallback(cb);
    };
    v.requestVideoFrameCallback(cb);
  }

  passoFotogramma(p, dir) {
    const v = p.video;
    if (!v || v.readyState < 2 || v.error) return;
    if (!v.paused) v.pause();
    const passo = p.passo || 1 / 25;
    const base = (p.vfMedia != null && Math.abs(p.vfMedia - v.currentTime) < 0.3) ? p.vfMedia : v.currentTime;
    const t = Math.max(0, base + (dir > 0 ? passo * 1.02 : -passo * 0.98));
    v.addEventListener('seeked', () => {
      this.ctx.invia({ a: 'player', id: p.id, state: 'Paused', ms: Math.round(v.currentTime * 1000) }, { silenzioso: true });       // il programma legge il tempo vero
    }, { once: true });
    v.currentTime = t;
  }

  // --- mappatura del campo e tracciamento (7/12/2026) ---
  // Rettangolo in cui il browser mostra davvero il fotogramma dentro il riquadro (object-fit: contain = bande nere)
  rettangoloImmagine(p) {
    const v = p.video;
    if (!v || !p.box) return null;
    const bw = p.box.clientWidth, bh = p.box.clientHeight, vw = v.videoWidth, vh = v.videoHeight;
    if (!bw || !bh || !vw || !vh) return null;
    const s = Math.min(bw / vw, bh / vh);
    return { x: (bw - vw * s) / 2, y: (bh - vh * s) / 2, w: vw * s, h: vh * s };
  }

  // Punto cliccato in frazioni del fotogramma (null se il clic non e' sul video)
  puntoNormalizzato(el, e) {
    for (const p of this.players.values()) {
      if (!p.box || !p.box.contains(el)) continue;
      const r = this.rettangoloImmagine(p);
      if (!r) return null;
      const b = p.box.getBoundingClientRect();
      return { nx: (e.clientX - b.left - r.x) / r.w, ny: (e.clientY - b.top - r.y) / r.h };
    }
    return null;
  }

  // Fotogramma che si vede adesso, come PNG (data URL); '' se il video non e' pronto o il browser ne vieta la copia
  fotogramma(id, w, h) {
    const p = this.players.get(id), v = p && p.video;
    if (!v || v.readyState < 2 || !v.videoWidth) return '';
    let W = v.videoWidth, H = v.videoHeight;
    if (w > 0 && h > 0) { W = w; H = h; }
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    try {
      c.getContext('2d').drawImage(v, 0, 0, W, H);
      return c.toDataURL('image/png');
    } catch (e) {
      return '';              // video di un altro sito senza permesso (es. lettura diretta da Google per gli ospiti)
    }
  }

  dimensioni(id) {
    const p = this.players.get(id), v = p && p.video;
    return v && v.videoWidth ? [v.videoWidth, v.videoHeight] : [0, 0];
  }

  // Griglia del campo e punti P/A del tracciamento sopra il video (nell'exe sono finestrelle trasparenti)
  disegna(p) {
    if (!p.box) return;
    let svg = p.svg;
    const d = p.disegno;
    if (!d || (!d.linee?.length && !d.punti?.length)) {
      if (svg) svg.style.display = 'none';
      if (p.livelloPunti) p.livelloPunti.replaceChildren();
      p.puntiDisegno = [];
      return;
    }
    if (!svg) {
      svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('class', 'video-disegno');
      svg.setAttribute('viewBox', '0 0 1 1');
      svg.setAttribute('preserveAspectRatio', 'none');
      p.box.appendChild(svg);
      p.svg = svg;
      const rid = () => this.posizionaDisegno(p);
      new ResizeObserver(rid).observe(p.box);
      p.video.addEventListener('loadedmetadata', rid);
      p.video.addEventListener('resize', rid);
    }
    const NS = 'http://www.w3.org/2000/svg';
    svg.replaceChildren();
    for (const [x1, y1, x2, y2, col, w] of d.linee || []) {
      const l = document.createElementNS(NS, 'line');
      l.setAttribute('x1', x1); l.setAttribute('y1', y1); l.setAttribute('x2', x2); l.setAttribute('y2', y2);
      l.setAttribute('stroke', col); l.setAttribute('stroke-width', w || 1); l.setAttribute('vector-effect', 'non-scaling-stroke');
      l.setAttribute('stroke-opacity', w > 1 ? '0.95' : '0.55');
      svg.appendChild(l);
    }
    p.puntiDisegno = d.punti || [];
    svg.style.display = '';
    this.posizionaDisegno(p);
  }

  posizionaDisegno(p) {
    const svg = p.svg, r = this.rettangoloImmagine(p);
    if (!svg) return;
    if (!r) { svg.style.visibility = 'hidden'; return; }
    svg.style.visibility = '';
    Object.assign(svg.style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px' });
    // i punti P/A sono cerchi di grandezza fissa in pixel: si ridisegnano (in un livello HTML) a ogni cambio di misura
    let liv = p.livelloPunti;
    if (!liv) { liv = document.createElement('div'); liv.className = 'video-punti'; p.box.appendChild(liv); p.livelloPunti = liv; }
    liv.replaceChildren();
    for (const [x, y, col, lett] of p.puntiDisegno || []) {
      const m = document.createElement('div');
      m.className = 'video-marcatore' + (lett ? '' : ' piccolo');
      m.style.left = (r.x + x * r.w) + 'px'; m.style.top = (r.y + y * r.h) + 'px'; m.style.background = col;
      m.textContent = lett || '';
      liv.appendChild(m);
    }
  }

  // Zone di alzata A-E sopra il video (colore trasparente, bordi a richiesta): niente clic sul disegno, il programma riceve il punto del video
  disegnaZone(p) {
    if (!p.box) return;
    const d = p.zone;
    let svg = p.svgZone;
    if (!d || !d.attivo || !d.poligoni?.length) { if (svg) svg.style.display = 'none'; return; }
    const NS = 'http://www.w3.org/2000/svg';
    if (!svg) {
      svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('viewBox', '0 0 1 1');
      svg.setAttribute('preserveAspectRatio', 'none');
      svg.setAttribute('style', 'position:absolute;pointer-events:none;z-index:3;overflow:visible');
      p.box.appendChild(svg);
      p.svgZone = svg;
      const rid = () => this.posizionaZone(p);
      new ResizeObserver(rid).observe(p.box);
      p.video.addEventListener('loadedmetadata', rid);
      p.video.addEventListener('resize', rid);
    }
    svg.replaceChildren();
    const poli = (pts) => { const e = document.createElementNS(NS, 'polygon'); const a = []; for (let i = 0; i + 1 < pts.length; i += 2) a.push(pts[i] + ',' + pts[i + 1]); e.setAttribute('points', a.join(' ')); return e; };
    for (const [, col, pts] of d.poligoni) { const e = poli(pts); e.setAttribute('fill', col); e.setAttribute('fill-opacity', d.velo || 0.35); svg.appendChild(e); }
    for (const [, col, pts] of d.bordi || []) {
      for (const [c, w] of [['#111111', 4], [col, 2]]) { const e = poli(pts); e.setAttribute('fill', 'none'); e.setAttribute('stroke', c); e.setAttribute('stroke-width', w); e.setAttribute('vector-effect', 'non-scaling-stroke'); svg.appendChild(e); }
    }
    svg.style.display = '';
    this.posizionaZone(p);
  }

  posizionaZone(p) {
    const svg = p.svgZone, r = this.rettangoloImmagine(p);
    if (!svg) return;
    if (!r) { svg.style.visibility = 'hidden'; return; }
    svg.style.visibility = '';
    Object.assign(svg.style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px' });
  }

  aggancia(p) {
    const host = p.widget && this.ctx.elementoWidget(p.widget);
    if (!host) return;
    if (p.box && p.box.parentElement === host) return;
    if (!p.box) {
      const box = document.createElement('div');
      box.className = 'tk-extra video-box';
      const v = document.createElement('video');
      v.playsInline = true;
      v.controls = true;
      // telefoni e tablet: non caricare in anticipo tutto il file (con reti deboli satura il collegamento); la pagina di prove, con «metadata», funzionava
      v.preload = document.documentElement.classList.contains('tocco') ? 'metadata' : 'auto';
      const msg = document.createElement('div');
      msg.className = 'video-msg';
      // registro degli eventi del video (con i tempi dall'impostazione dell'indirizzo): serve a capire dove si blocca il caricamento
      p.log = [];
      for (const ev of ['loadstart', 'durationchange', 'loadedmetadata', 'loadeddata', 'canplay', 'playing', 'waiting', 'stalled', 'suspend', 'abort', 'emptied', 'error', 'seeking', 'seeked']) {
        v.addEventListener(ev, () => { p.log.push(Math.round((performance.now() - (p.t0 || 0)) / 100) / 10 + 's ' + ev); if (p.log.length > 16) p.log.shift(); });
      }
      const dg = document.createElement('div');       // riga di diagnosi FISSA: resta anche quando passa la clip dopo, finche' un video non parte davvero
      dg.className = 'video-diag';
      box.append(v, msg, dg);
      p.box = box; p.video = v; p.msg = msg; p.diag = dg;
      this.osservaFotogrammi(p);
      // tracciamento aperto: il clic sul video segna un punto e non deve far partire/fermare il video (il programma lo mette in pausa da se')
      v.addEventListener('click', (e) => { if (p.traccia || p.zoneAttive) e.preventDefault(); });
      v.addEventListener('playing', () => { if (p.candidato != null) p.candidatoBuono = p.candidato; p.storia = []; p.inizioProssima = 0; p.tentativiRete = 0; p.riproveApi = 0; clearTimeout(p.apiId); p.riprovaAttiva = false; clearTimeout(p.riprovaId); this.messaggio(p, ''); this.diagnostica(p, ''); this.stato(p, 'Playing'); });
      v.addEventListener('pause', () => { if (p.statoAtteso !== 'Stopped') this.stato(p, 'Paused'); });
      // salto dentro lo stesso video (clip successiva della stessa partita): se non si e' fermato l'evento «playing» non arriva, ma il video gira:
      // il programma aspetta lo stato «Playing» prima di far partire il conto della clip
      v.addEventListener('seeked', () => { if (!v.paused && v.readyState >= 3 && !v.error) this.stato(p, 'Playing'); });
      v.addEventListener('ended', () => this.stato(p, 'Ended'));
      v.addEventListener('waiting', () => this.messaggio(p, 'Caricamento…', true));
      v.addEventListener('canplay', () => this.messaggio(p, ''));
      v.addEventListener('error', () => {
        const err = v.error;
        if (!v.getAttribute('src')) return;
        // OSPITE: se una strada non riesce (il lettore dei video, o un modo diretto) si prova la successiva: download diretto di Google,
        // API con chiave pubblica, download classico. Ognuna una volta sola per clip.
        if (this.prossimaStrada(p, 'errore ' + (err ? err.code : '?') + ' dopo ' + (Math.round((performance.now() - (p.t0 || 0)) / 100) / 10) + ' s')) { this.vigila(p); return; }
        let t = 'Impossibile riprodurre il video';
        if (err && err.code === 4) t = 'Formato video non supportato dal browser (serve MP4 H.264 o WebM).';
        else if (err && err.code === 2) t = 'Errore di rete durante la lettura del video dal Drive.';
        this.stato(p, 'Error');
        const riprovo = this.programmaRiprova(p);      // true = il messaggio a schermo e' il conto alla rovescia del nuovo tentativo
        if (!riprovo) this.messaggio(p, t);
        const srcErr = v.getAttribute('src') || '';
        if (/googleapis\.com\/.*alt=media|usercontent\.google\.com\/download|drive\.google\.com\/uc\?/.test(srcErr)) {
          const base = t + ' Motivo: Google non ha consegnato il video';
          if (!riprovo) this.messaggio(p, base + '. Controllo in corso…');
          this.sondaDiretta(srcErr).then((s) => {
            if (!p.video || p.video.getAttribute('src') !== srcErr) return;
            const ce = p.video.error;
            const tx = `${base}. Risposta di Google: ${s.stato || 'nessuna'}${s.det ? ' (' + s.det + ')' : ''}. Errore del video: ${ce ? ce.code + (ce.message ? ' ' + ce.message : '') : '-'}.`;
            // nessuna risposta di Google = quasi sempre una rete con filtri di sicurezza che blocca o rallenta i video: lo si dice chiaro
            const sp = motivoGoogle(s);
            if (!p.riprovaAttiva) this.messaggio(p, s.stato ? (sp ? t + ' ' + sp : tx) : SUGGERIMENTO_RETE);
            this.diagnostica(p, tx);
          });
        } else this.diagnosi(p, srcErr, t);
      });
      // Telefono/tablet: il quadratino di schermo intero dei comandi del video e' quello del browser (mostra solo il video, senza elenco clip
      // ne' comandi): lo si sostituisce con lo schermo intero del programma (scena unica con la linguetta delle clip). 24/11/2026.
      const nativoFuori = () => { try { if (document.fullscreenElement === v) return document.exitFullscreen(); } catch (e) {} try { v.webkitExitFullscreen?.(); } catch (e) {} return Promise.resolve(); };
      const apriScena = () => {
        if (!document.documentElement.classList.contains('tocco')) return;
        const fin = p.box.closest('.tk-finestra:not(.tk-radice)');
        if (!fin || fin.classList.contains('tk-fullscreen')) return;           // gia' a schermo intero del programma: basta uscire da quello del video
        const b = [...fin.querySelectorAll('button')].find((x) => /Schermo intero/.test(x.textContent));
        if (b) b.click();
      };
      v.addEventListener('fullscreenchange', () => {
        if (document.fullscreenElement !== v || !document.documentElement.classList.contains('tocco')) return;
        Promise.resolve(nativoFuori()).catch(() => {}).then(apriScena);
      });
      v.addEventListener('webkitbeginfullscreen', () => {
        if (!document.documentElement.classList.contains('tocco')) return;
        Promise.resolve(nativoFuori()).catch(() => {}).then(apriScena);
      });
      v.addEventListener('timeupdate', () => {
        if (v.currentTime > 0 && !v.error) p.ultimoTempo = v.currentTime;       // per ripartire da qui dopo una caduta di rete
        if (p.stop != null && v.currentTime >= p.stop) { p.stop = null; v.pause(); }
        if (p.score) this.disegnaPunteggio(p);
        if (p.gioc) this.disegnaGiocatore(p);
      });
      v.addEventListener('loadedmetadata', () => { if (p.score) this.disegnaPunteggio(p, true); if (p.gioc) this.disegnaGiocatore(p, true); });
      new ResizeObserver(() => { if (p.score) this.disegnaPunteggio(p, true); if (p.gioc) this.disegnaGiocatore(p, true); }).observe(box);
    }
    host.classList.add('tk-video-host');
    host.append(p.box);
  }

  // Riga di diagnosi che non sparisce al cambio di clip (si toglie solo quando un video parte davvero)
  diagnostica(p, t) {
    if (!p.diag) return;
    const st = p.storia && p.storia.length ? '  ||  Strade provate: ' + p.storia.join(' → ') : '';
    p.diag.textContent = t ? '[' + new Date().toLocaleTimeString() + '] ' + t + st : '';
    p.diag.classList.toggle('vis', !!t);
  }

  // Chiede a Google, con lo stesso indirizzo del video, perche' non lo consegna (limite di scarico, chiave API, file non piu' condiviso...)
  // e interrompe subito la lettura: in caso di successo si leggono solo le intestazioni.
  async sondaDiretta(src) {
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 8000);
    try {
      const r = await fetch(src, { signal: ac.signal });
      let det = '';
      if (!r.ok) {
        try { const j = JSON.parse(await r.text()); const e = j.error || {}; det = ((e.errors && e.errors[0] && e.errors[0].reason) ? e.errors[0].reason + ': ' : '') + (e.message || ''); } catch (x) {}
      } else det = ((r.headers.get('content-type') || '') + ' ' + (r.headers.get('content-length') || '')).trim();
      try { ac.abort(); } catch (x) {}
      return { stato: r.status, det };
    } catch (e) { return { stato: 0, det: ((e && e.name) || 'errore') + (e && e.message ? ': ' + e.message : '') }; }
    finally { clearTimeout(t); }
  }

  // CONTROLLO DI AVVIO (25/11/2026): se dopo qualche secondo il video non sta andando (schermo nero senza errori) lo si dice a schermo con i dati
  // tecnici (fonte, stato della rete, immagine, risposta del server): da una foto dello schermo si capisce dove si blocca.
  vigila(p) {
    clearTimeout(p.vigilaId);
    const richiesta = p.richiesta;
    p.vigilaId = setTimeout(async () => {
      const v = p.video;
      if (!v || richiesta !== p.richiesta || !v.getAttribute('src') || p.statoAtteso === 'Stopped' || v.error) return;     // (con un errore il messaggio con il motivo c'e' gia')
      if (v.readyState >= 3 && v.videoWidth > 0 && !v.paused) return;            // sta andando
      if (v.readyState >= 2 && v.paused && v.videoWidth > 0) return;             // fermo ma con l'immagine (pausa o «Premi ▶»)
      const src = v.getAttribute('src');
      let sonda = '';
      if (/cloudfront\.net\//.test(src)) sonda = 'video di Hudl (non si interroga)';          // PROVA IBRIDO: Hudl non permette letture dalla pagina
      else if (/googleapis\.com|usercontent\.google\.com|drive\.google\.com/.test(src)) { const s = await this.sondaDiretta(src); sonda = (s.stato || 'nessuna') + (s.det ? ' (' + s.det + ')' : ''); }
      else {
        try {
          const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 6000);
          const r = await fetch(src, { headers: { Range: 'bytes=0-0' }, signal: ac.signal }); clearTimeout(t);
          sonda = r.status + (r.headers.get('content-type') ? ' ' + r.headers.get('content-type') : '');
        } catch (e) { sonda = ((e && e.name) || 'errore') + (e && e.message ? ': ' + e.message : ''); }
      }
      if (richiesta !== p.richiesta) return;
      const fonte = /__drive__\//.test(src) ? 'lettore dei video' : (/googleapis\.com/.test(src) ? 'Google diretto (API con chiave)' : (/usercontent\.google\.com/.test(src) ? 'Google diretto (download)' : (/drive\.google\.com/.test(src) ? 'Google diretto (classico)' : 'altro')));
      const dur = isFinite(v.duration) ? Math.round(v.duration) : '?';
      const lettore = navigator.serviceWorker ? (navigator.serviceWorker.controller ? 'attivo' : 'NON attivo') : 'non supportato';
      let dove = ''; try { const uu = new URL(src, location.href); dove = uu.host + uu.pathname.replace(/(files\/)[^/]+/, '$1…').slice(0, 60); } catch (e) {}
      const testo = `Il video non parte. Fonte: ${fonte} (${dove}). Lettore dei video: ${lettore}. Rete: ${v.networkState}, pronto: ${v.readyState}, immagine: ${v.videoWidth}x${v.videoHeight}, tempo: ${v.currentTime.toFixed(1)}/${dur}, in pausa: ${v.paused}, pagina: ${document.visibilityState}, risposta del server: ${sonda}. Eventi: ${(p.log || []).join(' ') || 'nessuno'}`;
      console.warn(testo);
      this.diagnostica(p, testo);
      // video fermo in caricamento senza errori: si passa alla strada successiva (ospiti); se non ce ne sono altre si spiega
      if (v.readyState < 2 && this.prossimaStrada(p, 'fermo (rete ' + v.networkState + ', pronto ' + v.readyState + ') dopo ' + (Math.round((performance.now() - (p.t0 || 0)) / 100) / 10) + ' s')) { this.vigila(p); return; }
      if (v.readyState < 2 && this.programmaRiprova(p)) return;
      if (/AbortError|Failed to fetch|Load failed|nessuna/.test(sonda)) this.messaggio(p, SUGGERIMENTO_RETE);
    }, /cloudfront\.net\//.test((p.video && p.video.getAttribute('src')) || '') ? 15000 : 5000);          // PROVA IBRIDO: il primo caricamento da Hudl puo' superare i 5 s
  }

  // OSPITE: passa alla strada successiva per chiedere il video (0 download diretto, 1 API con chiave, 2 download classico, 3 lettore dei video).
  // Restituisce false se non ce ne sono altre (o se non e' un ospite).
  prossimaStrada(p, motivo) {
    if (!this.ctx.diretto || !p.path || !p.video) return false;
    const src = p.video.getAttribute('src') || '';
    // strada con la chiave (1): Google rifiuta a caso circa una richiesta su due, quindi si riprova ancora qualche volta (con una chiave a caso)
    if (p.candidato === 1 && /googleapis\.com/.test(src) && (p.riproveApi || 0) < RIPROVE_API) {
      const n = p.riproveApi = (p.riproveApi || 0) + 1;
      const d1 = this.ctx.diretto(p.path, 1);
      if (d1 && d1.candidato === 1) {
        (p.storia = p.storia || []).push(new Date().toLocaleTimeString() + ' ' + NOMI_STRADE[1] + ': ' + (motivo || '?') + ' → nuovo tentativo ' + n + ' di ' + RIPROVE_API);
        if (p.storia.length > 8) p.storia.shift();
        p.inizioProssima = 1;
        const richiesta = p.richiesta;
        clearTimeout(p.apiId);
        this.messaggio(p, 'Caricamento del video… (nuovo tentativo ' + n + ')', true);
        p.apiId = setTimeout(() => { if (richiesta !== p.richiesta || !p.video || p.statoAtteso === 'Stopped') return; this.riprova(p, d1.url); }, ATTESA_RIPROVA_API_MS);
        return true;
      }
    }
    const prossimo = p.candidato != null ? p.candidato + 1 : (/__drive__\//.test(src) ? 4 : 0);
    const d = prossimo <= 3 ? this.ctx.diretto(p.path, prossimo) : null;
    if (!d) return false;
    // registro delle strade provate (resta nella riga di diagnosi) e punto di partenza per la clip successiva: se la sequenza passa alla clip dopo
    // prima che la catena sia finita, la clip dopo riparte dalla strada successiva e non da quella che non ha portato il video
    (p.storia = p.storia || []).push(new Date().toLocaleTimeString() + ' ' + (NOMI_STRADE[p.candidato] || '?') + ': ' + (motivo || '?'));
    if (p.storia.length > 8) p.storia.shift();
    p.inizioProssima = d.candidato;
    p.candidato = d.candidato; p.preferisciDiretto = true;
    this.riprova(p, d.url);
    return true;
  }

  // Nuovo tentativo dopo una caduta di rete: conto alla rovescia a schermo, poi si ricarica il video dal punto in cui si era fermato (ripartendo dalla
  // prima strada). Restituisce false se i tentativi sono finiti (allora resta il messaggio con il motivo). Se nel frattempo il programma passa a un'altra
  // clip (richiesta diversa) il conto si annulla da solo: la clip nuova ricomincia comunque la sua catena.
  programmaRiprova(p) {
    if (!p.video || !p.path || p.statoAtteso === 'Stopped') return false;
    if ((p.tentativiRete || 0) >= MAX_RIPROVE_RETE) return false;
    const n = p.tentativiRete = (p.tentativiRete || 0) + 1;
    const richiesta = p.richiesta;
    clearTimeout(p.riprovaId);
    p.riprovaAttiva = true;
    let resto = ATTESA_RIPROVA_S;
    const tick = () => {
      if (richiesta !== p.richiesta || !p.video || p.statoAtteso === 'Stopped') { p.riprovaAttiva = false; return; }
      if (resto <= 0) { this.riprovaDaCapo(p); return; }
      this.messaggio(p, `Il video non arriva (rete instabile). Riprovo tra ${resto} s… (tentativo ${n} di ${MAX_RIPROVE_RETE})`, true);
      resto--;
      p.riprovaId = setTimeout(tick, 1000);
    };
    tick();
    return true;
  }

  riprovaDaCapo(p) {
    p.riprovaAttiva = false;
    const v = p.video;
    if (!v || !p.path) return;
    if (v.readyState >= 3 && !v.error) return;           // nel frattempo il video si e' ripreso da solo
    const start = p.ultimoTempo != null ? p.ultimoTempo : (p.ultimoStart || 0);
    const path = p.path, stop = p.stop;
    p.inizioProssima = 0;
    p.path = null;                                       // forza la rilettura dell'indirizzo del video
    this.messaggio(p, 'Nuovo tentativo…', true);
    this.carica(p, path, start, stop);
  }

  // Rilegge il video con un altro indirizzo (lettura diretta da Google) e riparte dal punto richiesto
  riprova(p, url) {
    const v = p.video, start = p.ultimoStart || 0;
    this.messaggio(p, 'Caricamento del video…', true);
    p.t0 = performance.now(); p.log = [];
    p.pronto = false;
    v.src = url;
    v.addEventListener('loadedmetadata', () => { try { v.currentTime = start; } catch (e) {} p.pronto = true; const pr = v.play(); if (pr) pr.catch(() => {}); }, { once: true });
  }

  // Quando un video non parte dice il PERCHÉ (altrimenti il programma passa alla clip dopo e sembra «tutto nero»):
  // si rilegge il primo byte dallo stesso indirizzo e si interpreta la risposta del componente di lettura (service worker).
  async diagnosi(p, src, base) {
    if (!src || !/__drive__\//.test(src)) return;
    let causa;
    // il lettore ricorda l'ultimo rifiuto di Google: se e' recente e' lui il vero motivo
    try {
      const u = await (await fetch(src.replace(/__drive__\/.*$/, '__drive__/_errore'))).json();
      if (u && Date.now() - u.quando < 180000) {
        if (/quota/i.test(u.motivo || '')) causa = 'Google ha raggiunto il limite di scarico di questo video (succede con i file molto grandi condivisi con un link). Riprova fra qualche ora oppure usa una copia più leggera del video.';
        else if (u.status === 0) causa = 'la connessione con Google non è riuscita (' + (u.motivo || 'rete') + '). ' + SUGGERIMENTO_RETE;
        else if (u.status === 404) causa = 'il video non è più condiviso: il link potrebbe essere scaduto o annullato.';
        else causa = `Google ha rifiutato la lettura del video (${u.status}${u.motivo ? ': ' + u.motivo : ''}).`;
        console.warn('Video non riproducibile:', src, causa);
        if (p.video && p.video.getAttribute('src') === src) { const tx = (base ? base + ' ' : '') + 'Motivo: ' + causa; if (!p.riprovaAttiva) this.messaggio(p, tx); this.diagnostica(p, tx); }
        return;
      }
    } catch (e) {}
    try {
      const r = await fetch(src, { headers: { Range: 'bytes=0-0' } });
      const t = r.ok ? '' : await r.text().catch(() => '');
      if (r.ok) causa = 'il file si legge da Drive ma il browser non riesce a riprodurlo (formato o file danneggiato).';
      else if (r.status === 404 && /Video non accessibile/.test(t)) causa = 'Drive non lascia leggere il file: accesso Google scaduto (premi «Rinnova accesso Google» in alto) oppure il file non è condiviso con questo account.';
      else if (r.status === 404) causa = 'il lettore dei video non è attivo su questa pagina (succede dopo Ctrl+F5, che lo esclude): ricarica con un normale F5, oppure chiudi la scheda e riaprila.';
      else if (r.status === 401 || r.status === 403) causa = `Drive rifiuta l'accesso (${r.status}): premi «Rinnova accesso Google» in alto e riprova.`;
      else causa = `Drive risponde con errore ${r.status}.`;
    } catch (e) { causa = 'impossibile contattare il lettore dei video (' + ((e && e.message) || e) + '). ' + SUGGERIMENTO_RETE; }
    console.warn('Video non riproducibile:', src, causa);
    if (p.video && p.video.getAttribute('src') === src) { const tx = (base ? base + ' ' : '') + 'Motivo: ' + causa; if (!p.riprovaAttiva) this.messaggio(p, tx); this.diagnostica(p, tx); }
  }

  // Punteggio in sovrimpressione (stile TV), in alto a sinistra sull'immagine del video
  punteggio(p, data) {
    p.score = data || null;
    if (!p.score) { if (p.scoreEl) p.scoreEl.remove(); p.scoreEl = null; if (p.gioc) this.disegnaGiocatore(p, true); return; }
    this.disegnaPunteggio(p, true);
    if (p.gioc) this.disegnaGiocatore(p, true);
  }

  // Cartellino «Giocatore» sotto il punteggio (28/11/2026, proposta E): barretta del colore della squadra; riga 1 numero + COGNOME;
  // riga 2 fondamentale per esteso + esito in un riquadrino colorato. Stessa grafica dell'exe.
  giocatore(p, data) {
    p.gioc = data || null;
    if (!p.gioc) { if (p.giocEl) p.giocEl.remove(); p.giocEl = null; return; }
    this.disegnaGiocatore(p, true);
  }

  disegnaGiocatore(p, forza) {
    const d = p.gioc, v = p.video;
    if (!d || !p.box) return;
    let el = p.giocEl;
    if (!el) { el = document.createElement('div'); el.className = 'gioc-tv'; p.box.append(el); p.giocEl = el; forza = true; }
    const firma = JSON.stringify(d);
    if (forza || el.dataset.firma !== firma) {
      el.dataset.firma = firma;
      const nodo = (tag, cls, testo) => { const e = document.createElement(tag); if (cls) e.className = cls; if (testo != null) e.textContent = testo; return e; };
      const bar = nodo('b', 'bar'); bar.style.background = d.col || '#64748b';
      const r1 = nodo('div', 'r1'); r1.append(nodo('span', 'n', d.num), nodo('span', 'c', d.cognome || '—'));
      const r2 = nodo('div', 'r2'); r2.append(nodo('span', 'f', d.fond || ''));
      if (d.esito) { const e = nodo('i', 'e', d.esito); e.style.background = d.ev || '#64748b'; r2.append(e); }
      el.replaceChildren(bar, r1, r2);
      el.classList.toggle('trasp', !!d.trasp);
      el.classList.toggle('senza-punteggio', !d.punt);
    }
    // posizione: sotto il punteggio (o in alto a sinistra se il punteggio e' spento), sull'angolo dell'immagine del video
    const bw = p.box.clientWidth, bh = p.box.clientHeight, vw = v && v.videoWidth, vh = v && v.videoHeight;
    let ox = 0, oy = 0;
    if (vw && vh && bw && bh) { const sc = Math.min(bw / vw, bh / vh); ox = (bw - vw * sc) / 2; oy = (bh - vh * sc) / 2; }
    el.style.left = (ox + 8) + 'px';
    el.style.top = (oy + 8 + (p.scoreEl ? p.scoreEl.offsetHeight : 0)) + 'px';
    el.style.width = p.scoreEl && p.scoreEl.offsetWidth ? p.scoreEl.offsetWidth + 'px' : '';      // largo come il punteggio
  }

  disegnaPunteggio(p, forza) {
    const d = p.score, v = p.video;
    if (!d || !p.box) return;
    const dopo = d.t_punto != null && v && v.currentTime >= d.t_punto;
    const firma = JSON.stringify([d, dopo]);
    let el = p.scoreEl;
    if (!el) { el = document.createElement('div'); el.className = 'score-tv'; p.box.append(el); p.scoreEl = el; forza = true; }
    if (forza || el.dataset.firma !== firma) {
      el.dataset.firma = firma;
      const [pc, po] = dopo ? d.post : d.pre;
      const pallini = (n) => [0, 1, 2].map((k) => `<i class="${k < n ? 'si' : 'no'}"></i>`).join('');
      const logo = (u) => u ? `<img class="lg" src="${u}" alt="">` : '<span class="lg"></span>';
      const riga = (sig, col, n, pt, u) => `<div class="r"><b style="background:${col}"></b>${logo(u)}<span class="sg">${sig}</span><span class="pl">${pallini(n)}</span><span class="pt">${pt}</span></div>`;
      el.classList.toggle('trasp', d.stile === 'trasparente');
      el.innerHTML = `<div class="sq">${riga(d.casa, d.col_casa, d.vc, pc, d.logo_casa)}${riga(d.ospite, d.col_ospite, d.vo, po, d.logo_ospite)}</div><div class="st"><small>SET</small>${d.set}</div>`;
    }
    // posizione: angolo in alto a sinistra dell'immagine (il video è "contain" dentro il riquadro)
    const bw = p.box.clientWidth, bh = p.box.clientHeight, vw = v && v.videoWidth, vh = v && v.videoHeight;
    let ox = 0, oy = 0;
    if (vw && vh && bw && bh) { const sc = Math.min(bw / vw, bh / vh); ox = (bw - vw * sc) / 2; oy = (bh - vh * sc) / 2; }
    el.style.left = (ox + 8) + 'px'; el.style.top = (oy + 8) + 'px';
  }

  messaggio(p, t, piccolo) {
    if (!p.msg) return;
    p.msg.textContent = t || '';
    p.msg.classList.toggle('vis', !!t);
    p.msg.classList.toggle('piccolo', !!piccolo);
  }

  carica(p, path, start, stop) {
    const v = p.video;
    if (!v) return;
    // risolvi() può rispondere subito o con una promessa (video letto dal disco del PC)
    const attuale = p.richiesta = (p.richiesta || 0) + 1;
    p.pronto = false;          // finche' non e' sul punto di partenza della clip nuova, il suo tempo non vale
    let ris0;
    try { ris0 = this.ctx.risolvi(path); }
    catch (e) { ris0 = Promise.reject(e); }
    Promise.resolve(ris0).then((ris) => {
      if (attuale !== p.richiesta) return;       // nel frattempo è stata scelta un'altra clip
      this.carica2(p, path, start, stop, ris);
    }).catch((e) => {
      if (attuale !== p.richiesta) return;
      this.messaggio(p, (e && e.message) || 'Video non disponibile');
      this.stato(p, 'Error');
    });
  }

  carica2(p, path, start, stop, ris) {
    const v = p.video;
    if (!ris) {
      this.messaggio(p, 'Video non disponibile: ' + path.split('/').pop());
      this.stato(p, 'Error');
      return;
    }
    // se per questo ospite il lettore dei video e' gia' fallito, si legge subito direttamente da Google
    if (p.preferisciDiretto && this.ctx.diretto) { const d = this.ctx.diretto(path, p.candidatoBuono != null ? p.candidatoBuono : (p.inizioProssima || 0)); if (d) ris = d; }
    p.candidato = ris.candidato != null ? ris.candidato : null;
    p.riproveApi = 0; clearTimeout(p.apiId);
    p.ultimoStart = start;
    p.ultimoTempo = null;
    p.stop = stop != null ? stop : null;
    p.statoAtteso = null;
    this.mostra(p);
    const vai = () => {
      try { v.currentTime = start; } catch (e) {}
      p.pronto = true;
      const pr = v.play();
      if (pr) pr.catch((e) => {
        if (e && e.name === 'NotAllowedError') this.messaggio(p, 'Premi ▶ per avviare il video');
      });
    };
    if (p.path === path && v.readyState >= 1) {
      vai();
    } else {
      p.path = path;
      this.messaggio(p, 'Caricamento del video…', true);
      p.t0 = performance.now(); p.log = [];
      v.src = ris.url;
      v.addEventListener('loadedmetadata', vai, { once: true });
    }
    this.vigila(p);
  }

  // Telefono/tablet: elenco e video sono uno sopra l'altro; quando parte una clip si fa scorrere la finestra fino al video
  // (col tasto ↕ della barra si torna all'elenco). Non fa nulla se il video si vede gia'.
  mostra(p) {
    if (!window.matchMedia || !window.matchMedia('(max-width: 820px)').matches || !p.box) return;
    if (!p.box.closest('.tk-finestra:not(.tk-radice)')) return;
    try { p.box.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' }); } catch (e) {}
  }

  // Posizione vera (ms) dei video che mostrano gia' la clip chiesta: viaggia con ogni comando verso il motore, che altrimenti
  // conoscerebbe solo il punto dell'ultimo avvio/pausa/salto e le frecce salterebbero di un tempo a caso (4/12/2026).
  tempi() {
    const t = {};
    for (const [id, p] of this.players) {
      const v = p.video;
      if (v && p.pronto && v.readyState >= 1 && !v.error) t[id] = Math.round(v.currentTime * 1000);
    }
    return t;
  }

  stato(p, s) {
    if (p.ultimoStato === s && s !== 'Playing') return;
    p.ultimoStato = s;
    if (s === 'Stopped') p.statoAtteso = 'Stopped';
    const ms = p.video ? Math.round(p.video.currentTime * 1000) : 0;
    this.ctx.invia({ a: 'player', id: p.id, state: s, ms }, { silenzioso: true });
  }

  pulisci() {
    for (const [id, p] of this.players) {
      if (p.box && !p.box.isConnected) {
        const host = p.widget && this.ctx.elementoWidget(p.widget);
        if (host && host.isConnected) { host.append(p.box); continue; }
        try { p.video.pause(); p.video.removeAttribute('src'); p.video.load(); } catch (e) {}
        this.players.delete(id);
      }
    }
  }

  riaggancia() { for (const p of this.players.values()) this.aggancia(p); }
}
