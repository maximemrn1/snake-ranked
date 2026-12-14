/* Snake Ranked — capture automatique des scores Google Snake sur snake.fr.
 * Ce fichier est assemblé par build.js (qui y injecte la configuration) en :
 *   - dist/snake-ranked.user.js  (Tampermonkey / Violentmonkey / Userscripts)
 *   - le favori « bookmarklet » affiché sur la page de classement.
 */
(function () {
  'use strict';
  // Double injection (favori cliqué deux fois, ou favori + userscript) : on réaffiche juste le panneau.
  if (window.__snakeRanked) { try { window.__snakeRanked.show(); } catch (e) {} return; }
  if (document.getElementById('snake-ranked')) return; // déjà présent (autre contexte JS)
  window.__snakeRanked = { show() {} };

  const CFG = {"version":"2026.12.14.1624","supabaseUrl":"https://bdxqjoligrjxuetmuity.supabase.co","supabaseKey":"sb_publishable_jameVWU3eZniDF9UV5Ey9A_-fhZD4jO","leaderboardUrl":"https://maximemrn1.github.io/snake-ranked/","rules":{"mode":1,"size":1,"count":0,"speed":0}};
  const LS = 'snakeRanked.';
  const ROWS = { mode: 'trophy', size: 'size', count: 'count', speed: 'speed' };
  const LABELS = {
    mode: { 0: 'Classique', 1: 'Murs' },
    size: { 0: 'Terrain normal', 1: 'Petit terrain', 2: 'Grand terrain' },
    count: { 0: '1 pomme', 1: '3 pommes', 2: '5 pommes' },
    speed: { 0: 'Vitesse normale', 1: 'Rapide', 2: 'Lente' },
  };
  const TICK = 150;
  const TAB = Math.random().toString(36).slice(2);

  // ------------------------------------------------------------ stockage --
  const store = {
    get(k, d) { try { const v = localStorage.getItem(LS + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { v == null ? localStorage.removeItem(LS + k) : localStorage.setItem(LS + k, JSON.stringify(v)); } catch (e) {} },
  };
  const uid = () => (window.crypto && crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const sameName = (a, b) => !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();

  // ---------------------------------------------------------------- API --
  // Erreur avec .retry = true : réseau / serveur indisponible → on garde la partie et on réessaie.
  // Sinon (HTTP 4xx) : refus définitif du serveur.
  async function rpc(fn, args, keepalive) {
    const headers = { 'Content-Type': 'application/json', apikey: CFG.supabaseKey };
    if (/^eyJ/.test(CFG.supabaseKey)) headers.Authorization = 'Bearer ' + CFG.supabaseKey;
    let res;
    try {
      res = await fetch(CFG.supabaseUrl.replace(/\/$/, '') + '/rest/v1/rpc/' + fn, {
        method: 'POST', headers, body: JSON.stringify(args || {}), keepalive: !!keepalive,
        credentials: 'omit', cache: 'no-store',
      });
    } catch (e) {
      const err = new Error('Serveur injoignable');
      err.retry = true; err.network = true;
      throw err;
    }
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = String((body && (body.message || body.hint || body.error)) || ('Erreur ' + res.status));
      const err = new Error(msg.slice(0, 200));
      err.code = body && body.code;
      // Refus définitif : HTTP 4xx ou exception levée par nos fonctions SQL (code P0xxx, même en 500).
      // Exceptions : limitations temporaires (« d'affilée », « Trop de codes faux ») → on réessaie plus tard.
      err.rateLimit = /affil|trop de codes faux/i.test(msg);
      // Fonction absente côté serveur (PGRST202 : base pas encore mise à jour) : on garde la partie.
      err.retry = err.rateLimit || err.code === 'PGRST202' || !((res.status >= 400 && res.status < 500) || /^P0/.test(String(err.code || '')));
      throw err;
    }
    return body;
  }

  // ------------------------------------------------------- lecture du jeu --
  function gameFrame() {
    for (const f of document.querySelectorAll('iframe[src*="/game/"]')) {
      try { if (f.contentDocument && f.contentDocument.querySelector('[jsname="A0kWCf"]')) return f; } catch (e) {}
    }
    return null;
  }
  function gameDoc() {
    if (document.querySelector('[jsname="A0kWCf"]')) return document;
    const f = gameFrame();
    try { return f ? f.contentDocument : null; } catch (e) { return null; }
  }
  function readSettings(doc) {
    const s = {};
    for (const [k, id] of Object.entries(ROWS)) {
      const imgs = [...doc.querySelectorAll('#' + id + ' img')];
      const sel = imgs.map((img, i) => (img.classList.contains('tuJOWd') ? i : -1)).filter(i => i >= 0);
      s[k] = sel.length ? sel : [0]; // tant que le menu n'a pas été ouvert : réglages par défaut
    }
    return s;
  }
  function settingsProblems(s) {
    const out = [];
    for (const [k, want] of Object.entries(CFG.rules || {})) {
      if (want == null || !s[k] || !LABELS[k]) continue;
      if (s[k].length !== 1 || s[k][0] !== want) out.push(LABELS[k][want] || (k + ' ' + want));
    }
    return out;
  }
  // En jeu = l'écran « Jouer » est caché (visibility: hidden). Pendant ~300 ms au lancement il est
  // seulement transparent et le score affiché est encore celui de la partie précédente : on attend.
  function overlayHidden(doc) {
    const o = doc.querySelector('[jsname="XRjYde"]');
    if (!o || !doc.defaultView) return false;
    return doc.defaultView.getComputedStyle(o).visibility === 'hidden';
  }
  const readScore = doc => Math.min(500, Math.max(0, parseInt((doc.querySelector('[jsname="A0kWCf"]') || {}).textContent, 10) || 0));
  // Score affiché tel quel : null s'il n'est pas (encore) un nombre, pour ne pas confondre « vide » et 0.
  const readScoreRaw = doc => { const t = ((doc.querySelector('[jsname="A0kWCf"]') || {}).textContent || '').trim(); return /^\d+$/.test(t) ? +t : null; };

  // -------------------------------------------------------------- état --
  // { name, token } — le code secret n'est jamais stocké. Ancien format { name, pin } : on redemande la connexion.
  let me = store.get('me', null);
  if (me && (typeof me.name !== 'string' || typeof me.token !== 'string' || !me.token)) { me = null; store.set('me', null); store.set('elo', null); }
  let myElo = store.get('elo', null);
  let myRank = 0;
  let myPlaytime = null;                   // temps de jeu total (ms), toutes parties
  // 'ranked' (classé) ou 'practice' (entraînement : rien ne change l'elo, n'importe quels réglages).
  let mode = store.get('mode', 'ranked') === 'practice' ? 'practice' : 'ranked';
  const MIN_MS = 1000;                     // une partie de moins d'1 s (fausse manip) n'est pas envoyée
  const worthSending = g => (+g.score > 0) || (+g.duration || 0) >= MIN_MS;
  let current = null;                      // partie en cours
  let lastProblems = [];
  let board = [];
  let offline = false;
  let curDoc = null;                       // document du jeu observé
  let sawIdle = false;                     // on a vu l'écran « Jouer » dans ce document
  let missingSince = 0;
  let lastSave = 0;

  // Les parties de l'ancien format (avec code secret, sans jeton) ne peuvent plus être envoyées.
  const queue = () => { const q = store.get('queue', []); return Array.isArray(q) ? q.filter(g => g && g.id && g.token) : []; };
  const setQueue = q => store.set('queue', q.length ? q : null);
  const enqueue = g => { const q = queue().filter(x => x.id !== g.id); q.push(g); setQueue(q); };
  const dequeue = id => setQueue(queue().filter(x => x.id !== id));
  // Purge des données de l'ancien format, qui contenaient le code secret en clair.
  if ((store.get('queue', null) || []).length !== queue().length) setQueue(queue());
  { const c = store.get('current', null); if (c && !c.token) store.set('current', null); }

  function saveCurrent() {
    if (!current || !current.send) return;
    lastSave = Date.now();
    current.beat = lastSave;
    current.duration = lastSave - current.start;
    store.set('current', current);
  }
  function clearCurrent(id) {
    const c = store.get('current', null);
    if (c && (!id || c.id === id)) store.set('current', null);
  }
  const toItem = (g, extra) => Object.assign({ id: g.id, name: g.name, token: g.token, score: g.score, duration: g.duration, quit: !!g.quit, at: g.start, end: g.end || Date.now(), ranked: g.ranked !== false, wanted: g.wanted || 'ranked' }, extra || {});
  const submitArgs = g => ({
    p_token: g.token, p_score: g.score, p_client_id: g.id, p_quit: !!g.quit,
    p_duration_ms: Math.max(0, Math.round(+g.duration || 0)), // obligatoire dès que score > 0
    // Partie restée en attente (hors ligne) : le serveur la date de sa fin réelle.
    p_ended_ago_ms: Math.max(0, Math.min(7 * 86400000, Date.now() - (+g.end || Date.now()))),
    p_ranked: g.ranked !== false,          // false = entraînement (anciennes parties : classées)
  });

  // Partie interrompue lors d'une visite précédente (onglet fermé, rechargé, plantage) : elle compte
  // quand même, comme une partie quittée. Si elle est encore « vivante » (autre onglet en train de
  // jouer), on attend qu'elle ne bouge plus avant de la récupérer.
  function recoverOrphan() {
    const o = store.get('current', null);
    if (!o || !o.id || o.tab === TAB) return;
    if (o.beat && Date.now() - o.beat < 3000) { setTimeout(recoverOrphan, 3500); return; }
    store.set('current', null);
    if (!o.token) return;
    o.duration = o.duration || (o.beat ? o.beat - o.start : 0);
    if (!worthSending(o)) return;
    enqueue(toItem(o, { quit: true, duration: o.duration || (o.beat ? o.beat - o.start : null), end: o.beat || o.start, unload: true }));
    flush();
  }

  // ------------------------------------------------------------- envoi --
  let flushing = null, retryTimer = 0, retryDelay = 5000;
  function scheduleRetry(ms) {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(flush, ms);
  }
  function flush() {
    if (flushing) return flushing; // la boucle en cours reprendra les nouvelles parties
    flushing = (async () => {
      let lastSent = 0;
      for (;;) {
        const q = queue();
        if (!q.length) break;
        const g = q[0];
        const wait = lastSent + 1200 - Date.now(); // le serveur refuse 2 parties à moins d'1 s d'écart
        if (wait > 0) await sleep(wait);
        try {
          const r = await rpc('submit_game', submitArgs(g));
          lastSent = Date.now();
          dequeue(g.id);
          offline = false; retryDelay = 5000;
          if (r && me && sameName(r.name, me.name)) {
            if (!r.duplicate || g.unload) { myElo = r.elo; store.set('elo', myElo); }
            if (r.rank) myRank = r.rank;
          }
          // Doublon = déjà compté ; on montre quand même le résultat si le joueur ne l'a jamais vu.
          if (r && (!r.duplicate || g.unload)) showResult(r, g);
        } catch (e) {
          if (e.retry) {
            if (e.rateLimit) { scheduleRetry(1500); break; }
            offline = true;
            scheduleRetry(retryDelay);
            retryDelay = Math.min(retryDelay * 2, 120000);
            break;
          }
          dequeue(g.id);
          if (/session expir|code secret incorrect/i.test(e.message)) {
            // Jeton expiré ou révoqué : partie perdue, on redemande la connexion.
            if (me && (g.token === me.token || sameName(g.name, me.name))) logout();
            notify(`Partie refusée : ${e.message}`, 'bad', 10000);
          } else notify(`Partie refusée par le serveur : ${e.message}`, 'bad', 10000);
        }
      }
    })();
    return flushing.finally(() => { flushing = null; render(); loadBoard(); });
  }

  function finishGame(quit) {
    const g = current; current = null;
    if (!g) return;
    clearCurrent(g.id);
    if (!g.send) {
      if (g.score > 0) notify('Partie non comptée : connecte-toi.', 'warn');
      return;
    }
    g.end = Date.now();
    g.duration = g.end - g.start;
    g.quit = !!quit;
    // Toutes les parties comptent dans le temps de jeu (même à 0 pomme), sauf les fausses manips.
    if (!worthSending(g)) return;
    enqueue(toItem(g));
    flush();
  }

  function startGame(doc) {
    const s = readSettings(doc);
    const problems = settingsProblems(s);
    // Classée seulement en mode classé avec les bons réglages ; sinon comptée en entraînement.
    current = { id: uid(), tab: TAB, start: Date.now(), score: 0, settings: s, send: !!me,
                ranked: mode === 'ranked' && !problems.length, wanted: mode,
                name: me && me.name, token: me && me.token };
    lastProblems = problems;
    saveCurrent();
    render();
  }

  // Surveillance instantanée de l'écran de fin et du score : quand on relance très vite (touche
  // pressée juste après la mort), l'écran de fin ne reste affiché que ~40 ms, trop court pour la
  // vérification périodique. Le navigateur nous prévient à chaque changement.
  let watcher = null, watchedDoc = null;
  function watch(doc) {
    if (watchedDoc === doc) return;
    if (watcher) watcher.disconnect();
    watchedDoc = doc; watcher = null;
    const targets = ['[jsname="XRjYde"]', '[jsname="A0kWCf"]'].map(q => doc.querySelector(q)).filter(Boolean);
    if (!targets.length) return;
    watcher = new MutationObserver(() => { try { tick(); } catch (e) {} });
    for (const t of targets) watcher.observe(t, { attributes: true, attributeFilter: ['style', 'class'], childList: true, characterData: true, subtree: true });
  }

  // Machine à états : appelée à chaque changement du jeu, et toutes les 150 ms en secours.
  function tick() {
    let doc;
    try { doc = gameDoc(); } catch (e) { doc = null; }
    if (!doc) {
      // iframe absente ou en cours de rechargement : au-delà de 2 s, la partie est perdue (comptée quittée).
      if (current) {
        if (!missingSince) missingSince = Date.now();
        else if (Date.now() - missingSince > 2000) { finishGame(true); render(); }
      }
      return;
    }
    missingSince = 0;
    watch(doc);
    if (doc !== curDoc) {
      // Nouveau document de jeu (iframe rechargée/remplacée) : la partie précédente est terminée.
      if (current) { finishGame(true); render(); }
      curDoc = doc; sawIdle = false;
    }
    let playing;
    try { playing = overlayHidden(doc); } catch (e) { return; }

    if (playing && !current) {
      if (!sawIdle) return; // partie déjà commencée avant le script : on ne peut pas la suivre honnêtement
      startGame(doc);
    } else if (playing && current) {
      const raw = readScoreRaw(doc);
      if (raw === 0 && current.score > 0) {
        // Relance immédiate (touche pressée sur l'écran de fin) : l'écran de fin n'a pas été vu,
        // mais le score est retombé à 0 => la partie précédente est finie, une nouvelle commence.
        finishGame(false);
        startGame(doc);
        return;
      }
      const sc = readScore(doc);
      if (sc > current.score) { current.score = sc; saveCurrent(); render(); }
      else if (Date.now() - lastSave > 1000) saveCurrent(); // battement : montre que l'onglet est vivant
    } else if (!playing) {
      sawIdle = true;
      if (current) {
        current.score = Math.max(current.score, readScore(doc));
        finishGame(false);
        render();
      } else {
        const p = settingsProblems(readSettings(doc));
        if (p.join() !== lastProblems.join()) { lastProblems = p; render(); }
      }
    }
  }

  // Quitter la page en pleine partie = la partie est comptée avec le score atteint. L'envoi part
  // tout de suite (fetch keepalive survit à la fermeture) ; la partie reste aussi dans la file
  // pour être renvoyée à la prochaine visite si l'envoi a échoué (sans doublon grâce à client_id).
  window.addEventListener('pagehide', () => {
    let g = null;
    if (current && current.send) {
      current.end = Date.now();
      current.duration = current.end - current.start;
      if (worthSending(current)) { g = toItem(current, { quit: true, unload: true }); enqueue(g); }
    }
    if (current) clearCurrent(current.id);
    current = null;
    const q = queue().map(x => Object.assign(x, { unload: true }));
    setQueue(q);
    const send = g || q[0];
    if (send) {
      rpc('submit_game', submitArgs(send), true).catch(() => {});
    }
  });
  // Retour depuis le cache (bouton Précédent) : la partie affichée n'est plus suivie.
  window.addEventListener('pageshow', e => { if (e.persisted) { sawIdle = false; curDoc = null; flush(); } });
  window.addEventListener('online', () => flush());
  document.addEventListener('visibilitychange', () => { if (!document.hidden && queue().length) flush(); });

  // Rang avec ex æquo (même elo = même rang), comme le serveur.
  const rankAt = i => 1 + board.filter(r => +r.elo > +board[i].elo).length;
  async function loadBoard() {
    try {
      const b = await rpc('get_leaderboard');
      board = Array.isArray(b) ? b.filter(r => r && typeof r.name === 'string') : [];
      offline = false;
      if (me) {
        const i = board.findIndex(r => sameName(r.name, me.name));
        if (i >= 0) { myElo = board[i].elo; myRank = rankAt(i); myPlaytime = int(board[i].playtime_ms); store.set('elo', myElo); }
      }
    } catch (e) { if (e.network) offline = true; /* le panneau reste utilisable sans le classement */ }
    render();
  }

  // ------------------------------------------------------------ interface --
  const host = document.createElement('div');
  host.id = 'snake-ranked';
  host.style.cssText = 'position:fixed;z-index:2147483646;right:12px;bottom:12px;';
  // Les touches tapées dans le panneau ne doivent pas piloter le jeu.
  for (const t of ['keydown', 'keyup', 'keypress']) host.addEventListener(t, e => e.stopPropagation());
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>
    :host{all:initial}
    *{box-sizing:border-box;font-family:Roboto,system-ui,-apple-system,"Segoe UI",Arial,sans-serif}
    .p{width:260px;max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);display:flex;flex-direction:column;
       background:#1f3d12;color:#f3f7ee;border-radius:12px;box-shadow:0 8px 24px rgba(0,0,0,.35);overflow:hidden;
       font-size:13px;line-height:1.35}
    .h{all:unset;box-sizing:border-box;display:flex;align-items:center;gap:8px;width:100%;min-height:38px;padding:6px 10px;
       background:#4a752c;color:#f3f7ee;cursor:pointer;user-select:none;-webkit-tap-highlight-color:transparent}
    .h:focus-visible{outline:2px solid #fff;outline-offset:-2px}
    .ttl{flex:1;min-width:0;font-weight:700;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .dot{width:10px;height:10px;border-radius:50%;flex:none;background:#9aa}
    .dot.ok{background:#a7d948}.dot.bad{background:#ff7a66}.dot.warn{background:#f0b429}
    .e{font-weight:700;background:#a7d948;color:#1f3d12;border-radius:999px;padding:1px 8px;white-space:nowrap}
    .e.dn{background:#ff7a66;color:#fff}
    .chev{width:16px;text-align:center;color:#d9eccb;font-size:12px}
    .c{padding:10px;display:grid;grid-template-columns:minmax(0,1fr);gap:8px;overflow:auto;overflow-wrap:anywhere}
    .min .c{display:none}
    .n{margin:8px 8px 0;padding:8px 10px;border-radius:10px;font-weight:600;font-size:13px}
    .n.ok{background:#a7d948;color:#1f3d12}.n.bad{background:#e05a47;color:#fff}.n.warn{background:#f0b429;color:#2b1d00}
    .min .n{margin-bottom:8px}
    .fl{display:flex;align-items:center;gap:10px}
    .fl .d{font-size:30px;font-weight:800;line-height:1}
    .fl .x{font-weight:500;font-size:12px}
    .st{padding:7px 9px;border-radius:9px;font-size:12.5px}
    .st b{white-space:nowrap}
    .ok{background:#2f5a1b}.warn{background:#7a5a10}.bad{background:#7a2318}.info{background:#24407a}
    .dot.info{background:#7aa7ff}.n.info{background:#4e7cf6;color:#fff}
    .pt{font-size:12.5px;color:#cfe3bf;margin-top:-4px}
    .mode{display:grid;grid-template-columns:1fr 1fr;gap:4px;padding:3px;border-radius:10px;background:#102208}
    .mode button{all:unset;box-sizing:border-box;text-align:center;padding:6px 4px;border-radius:8px;cursor:pointer;font-weight:600;font-size:12.5px;color:#cfe3bf}
    .mode button[aria-pressed="true"]{background:#a7d948;color:#1f3d12}
    .mode button#m-practice[aria-pressed="true"]{background:#4e7cf6;color:#fff}
    .mode button:focus-visible{outline:2px solid #fff}
    .mob .mode button{min-height:44px}
    .tip{display:block;margin-top:3px;font-size:11.5px;opacity:.85}
    .big{display:flex;align-items:baseline;gap:8px}
    .big .v{font-size:28px;font-weight:700;color:#a7d948;line-height:1.1}
    .big .r{color:#cfe3bf}
    form{display:grid;gap:7px}
    label{font-size:12px;color:#cfe3bf}
    input{font-size:16px;padding:8px 10px;border-radius:8px;border:1px solid #6d9a4a;background:#102208;color:#fff;width:100%}
    input:focus{outline:2px solid #a7d948}
    .btn{all:unset;box-sizing:border-box;cursor:pointer;text-align:center;padding:9px;border-radius:8px;background:#a7d948;color:#1f3d12;font-weight:700}
    .btn:focus-visible{outline:2px solid #fff}
    .btn[disabled]{opacity:.6;cursor:wait}
    .ft{display:flex;justify-content:space-between;align-items:center;gap:8px}
    .lnk{color:#a7d948;font-size:12px;text-decoration:none}
    .lnk:hover{text-decoration:underline}
    .sub{all:unset;cursor:pointer;color:#cfe3bf;font-size:12px;text-decoration:underline}
    .sub:focus-visible{outline:2px solid #fff}
    .hint{font-size:11.5px;color:#cfe3bf}
    .ver{font-size:11px;color:#9fbb8c;text-align:right}
    ol{margin:0;padding:0;list-style:none;display:grid;grid-template-columns:minmax(0,1fr);gap:1px}
    li{display:flex;gap:8px;padding:3px 6px;border-radius:6px}
    li.me{background:#2f5a1b}
    li .i{width:20px;color:#cfe3bf}li .nm{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}li .el{font-weight:700}
    /* mobile : barre en bas de l'écran, cibles tactiles de 44 px */
    .mob{width:100vw;max-width:100vw;max-height:70vh;border-radius:12px 12px 0 0}
    .mob .h{min-height:48px;padding:6px 14px;font-size:15px}
    .mob .chev{width:44px;font-size:14px}
    .mob .btn,.mob input{min-height:44px}
    .mob .sub,.mob .lnk{display:inline-flex;align-items:center;min-height:44px;font-size:14px}
    @media (pointer:coarse){.h{min-height:44px}.btn,input{min-height:44px}.sub,.lnk{display:inline-flex;align-items:center;min-height:44px}}
  </style>
  <div class="p" id="p"></div>`;
  const P = root.getElementById('p');
  let minimized = !!store.get('min', false);
  let mobileOpen = false;                  // mobile : barre repliée par défaut
  let layoutMode = '';
  let notice = null;                       // { html, kind, until }
  let noticeTimer = 0;
  let lastHTML = '';
  let configError = '';

  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const int = v => (v == null || v === '' || !isFinite(+v) ? null : Math.round(+v));
  const num = v => { const n = int(v); return n == null ? '—' : String(n); };
  const sign = n => (n > 0 ? '+' : n < 0 ? '−' : '±') + Math.abs(n);
  // Durée lisible : « 45 s », « 3 min 05 », « 2 h 14 min ».
  const dur = ms => { ms = Math.max(0, +ms || 0); const s = Math.round(ms / 1000);
    if (s < 60) return s + ' s'; const m = Math.floor(s / 60);
    if (m < 60) return m + ' min ' + String(s % 60).padStart(2, '0');
    return Math.floor(m / 60) + ' h ' + String(m % 60).padStart(2, '0') + ' min'; };
  const ord = r => (r === 1 ? '1<sup>er</sup>' : esc(r) + '<sup>e</sup>');
  const pommes = n => n + ' pomme' + (n > 1 ? 's' : '');
  const isMobile = () => window.innerWidth <= 420;
  const safeUrl = u => (/^https?:\/\//i.test(u || '') ? u : '');

  function notify(text, kind, ms) { showNotice(esc(text), kind, ms); }
  function showNotice(html, kind, ms) {
    notice = { html, kind: kind || 'ok', until: Date.now() + (ms || 6000) };
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { notice = null; render(); }, (ms || 6000) + 50);
    render();
  }
  function showResult(r, g) {
    const d = int(r.delta) || 0, sc = int(r.score) || 0, elo = int(r.elo);
    if (r.ranked === false) {
      const why = g.wanted === 'ranked' ? ' (mauvais réglages)' : '';
      showNotice(`<div class="fl"><span class="d">${esc(pommes(sc))}</span><span>Entraînement${why}<br><span class="x">en ${esc(dur(g.duration))} · elo inchangé</span></span></div>`, 'info', 5000);
      return;
    }
    if (sc === 0 && d === 0) return; // 0 pomme : rien à dire, la durée est comptée
    const rk = int(r.rank);
    showNotice(`<div class="fl"><span class="d">${esc(sign(d))}</span><span>${esc(pommes(sc))}${g.quit ? ' (partie quittée)' : ''}<br>
      <span class="x">${elo == null ? '' : esc(elo) + ' elo'}${rk ? ' · ' + ord(rk) : ''}${d === 0 ? ' · elo inchangé' : ''}</span></span></div>`,
      d < 0 ? 'bad' : d > 0 ? 'ok' : 'warn', 6500);
  }

  function settingsHint(problems) {
    return `Choisis <b>${problems.map(esc).join('</b> + <b>')}</b> dans ⚙️ avant de jouer.`;
  }

  function statusInfo() {
    if (configError) return { kind: 'bad', html: esc(configError) };
    const pending = queue().length;
    if (offline) {
      return { kind: 'warn', html: `Serveur injoignable${pending ? ` — ${pending} partie${pending > 1 ? 's' : ''} en attente, renvoi automatique` : ''}.` };
    }
    if (current && current.ranked) return { kind: 'ok', html: `Partie classée en cours · <b>${esc(pommes(current.score))}</b>` };
    if (current && !me) return { kind: 'bad', html: 'Partie non comptée : tu n\'es pas connecté.' };
    if (current && current.wanted === 'practice') return { kind: 'info', html: `Entraînement en cours · <b>${esc(pommes(current.score))}</b>` };
    if (current) return { kind: 'bad', html: `Partie non classée (mauvais réglages), comptée en entraînement.<span class="tip">Pour la prochaine : ${settingsHint(lastProblems)}</span>` };
    if (me && mode === 'practice') return { kind: 'info', html: 'Mode entraînement : joue avec les réglages que tu veux, ton elo ne bouge pas.<span class="tip">Ton temps de jeu est quand même compté.</span>' };
    if (lastProblems.length) {
      return { kind: 'bad', html: `Pas classé : ${settingsHint(lastProblems)}<span class="tip">Les réglages reviennent à zéro à chaque rechargement de la page.</span>` };
    }
    if (!me) return { kind: 'warn', html: 'Réglages OK. Connecte-toi pour que tes parties comptent.' };
    return { kind: 'ok', html: 'Réglages OK · tes parties comptent ✔' };
  }

  function boardHTML() {
    if (!board.length || !me) return '';
    const mine = board.findIndex(r => sameName(r.name, me.name));
    const rows = board.slice(0, 5).map((r, i) => [r, i]);
    if (mine >= 5) rows.push([board[mine], mine]);
    return `<ol>${rows.map(([r, i]) => `<li class="${i === mine ? 'me' : ''}"><span class="i">${rankAt(i)}</span><span class="nm">${esc(r.name)}</span><span class="el">${esc(num(r.elo))}</span></li>`).join('')}</ol>`;
  }

  function build() {
    const st = statusInfo();
    const mob = layoutMode === 'mobile';
    const min = mob ? !mobileOpen : (minimized || autoCompact());
    const elo = int(myElo);
    const flashDelta = notice && /class="fl"/.test(notice.html);
    let head = `<button class="h" id="hd" type="button" aria-expanded="${!min}" title="${min ? 'Afficher' : 'Réduire'} le panneau">
        <span class="dot ${st.kind}" aria-hidden="true"></span>
        <span class="ttl">${me ? esc(me.name) : 'Snake Ranked'}</span>
        ${me && elo != null && !flashDelta ? `<span class="e">${esc(elo)}${myRank ? ' · ' + ord(myRank) : ''}</span>` : ''}
        <span class="chev" aria-hidden="true">${mob ? (min ? '▲' : '▼') : (min ? '▸' : '▾')}</span></button>`;
    const note = notice && Date.now() < notice.until ? `<div class="n ${notice.kind}" role="status">${notice.html}</div>` : '';
    let body;
    if (!me) {
      body = `<div class="st ${st.kind}">${st.html}</div>
        <form id="f" novalidate>
          <input id="nm" placeholder="Pseudo" maxlength="20" autocomplete="username" autocapitalize="off" spellcheck="false" aria-label="Pseudo">
          <input id="pin" placeholder="Code secret (4 caractères min.)" type="password" autocomplete="current-password" aria-label="Code secret">
          <button class="btn" type="submit" id="go">Jouer en ranked</button>
          <span class="hint">Nouveau pseudo = compte créé. Choisis un code rien qu'à toi (pas ton code de carte ni un vrai mot de passe).</span>
        </form>`;
    } else {
      body = `<div class="big"><span class="v">${esc(num(myElo))}</span><span class="r">elo${myRank ? ' · ' + ord(myRank) : ''}</span></div>
        ${myPlaytime ? `<div class="pt">⏱ ${esc(dur(myPlaytime))} de jeu au total</div>` : ''}
        <div class="mode" role="group" aria-label="Mode de jeu">
          <button type="button" id="m-ranked" aria-pressed="${mode === 'ranked'}">Classé</button>
          <button type="button" id="m-practice" aria-pressed="${mode === 'practice'}">Entraînement</button>
        </div>
        <div class="st ${st.kind}">${st.html}</div>
        ${boardHTML()}
        <div class="ft">
          ${safeUrl(CFG.leaderboardUrl) ? `<a class="lnk" href="${esc(safeUrl(CFG.leaderboardUrl))}" target="_blank" rel="noopener">Classement complet ↗</a>` : '<span></span>'}
          <button class="sub" id="out" type="button">Changer de joueur</button>
        </div>
        ${CFG.version ? `<span class="ver">version ${esc(CFG.version)}</span>` : ''}`;
    }
    return { cls: 'p' + (min ? ' min' : '') + (mob ? ' mob' : ''), html: head + note + `<div class="c">${body}</div>` };
  }

  function render() {
    const { cls, html } = build();
    if (P.className !== cls) P.className = cls;
    if (html !== lastHTML) {
      // Conserver la saisie en cours (le panneau est redessiné quand l'état du jeu change).
      const saved = {};
      for (const id of ['nm', 'pin']) { const el = root.getElementById(id); if (el) saved[id] = el.value; }
      const act = root.activeElement && root.activeElement.id;
      const selS = act && root.activeElement.selectionStart, selE = act && root.activeElement.selectionEnd;
      P.innerHTML = html; lastHTML = html;
      for (const id in saved) { const el = root.getElementById(id); if (el) el.value = saved[id]; }
      if (act) { const el = root.getElementById(act); if (el) { el.focus({ preventScroll: true }); try { if (selS != null) el.setSelectionRange(selS, selE); } catch (e) {} } }
      bind();
    }
    layout();
  }

  let loggingIn = false;
  function logout() { me = null; myElo = null; myRank = 0; store.set('me', null); store.set('elo', null); }
  function bind() {
    root.getElementById('hd').onclick = () => {
      if (layoutMode === 'mobile') mobileOpen = !mobileOpen;
      else if (autoCompact()) { compactOverride = true; minimized = false; store.set('min', false); }
      else { minimized = !minimized; store.set('min', minimized); }
      render();
    };
    const f = root.getElementById('f');
    if (f) {
      if (loggingIn) { const b = root.getElementById('go'); b.disabled = true; b.textContent = 'Connexion…'; }
      f.onsubmit = async ev => {
        ev.preventDefault();
        if (loggingIn) return;
        const name = root.getElementById('nm').value.trim(), pin = root.getElementById('pin').value;
        if (!/^[A-Za-z0-9À-ÖØ-öø-ÿ _.-]{2,20}$/.test(name)) { notify('Pseudo : 2 à 20 caractères (lettres, chiffres, espace, _ . -).', 'bad'); return; }
        if (pin.length < 4) { notify('Le code secret doit faire au moins 4 caractères.', 'bad'); return; }
        loggingIn = true; lastHTML = ''; render();
        try {
          const r = await rpc('login', { p_name: name, p_pin: pin });
          if (!r || typeof r.name !== 'string' || typeof r.token !== 'string' || !r.token) throw new Error('Réponse inattendue du serveur');
          me = { name: r.name, token: r.token }; myElo = int(r.elo); myRank = 0; offline = false;
          store.set('me', me); store.set('elo', myElo);
          loggingIn = false;
          notify(r.created ? `Bienvenue ${r.name} ! Tu démarres à ${num(r.elo)} elo.` : `Content de te revoir, ${r.name} !`, 'ok');
          loadBoard();
        } catch (e) {
          loggingIn = false;
          notify(e.network ? 'Serveur injoignable. Vérifie ta connexion et réessaie.' : e.message, 'bad');
        }
      };
    }
    const out = root.getElementById('out');
    if (out) out.onclick = () => { logout(); render(); };
    for (const m of ['ranked', 'practice']) {
      const b = root.getElementById('m-' + m);
      if (b) b.onclick = () => {
        mode = m; store.set('mode', m);
        notify(m === 'practice' ? 'Mode entraînement : les prochaines parties ne changent pas ton elo.' : 'Mode classé : les prochaines parties comptent pour l\'elo.', m === 'practice' ? 'info' : 'ok', 4000);
      };
    }
  }

  // Placement : à droite du jeu s'il y a la place, sinon en bas à droite (replié automatiquement
  // pendant une partie s'il chevauche le jeu), et barre pleine largeur en bas sur mobile.
  let compactOverride = false;
  let gameRect = null;
  function autoCompact() {
    if (layoutMode !== 'corner' || !current || compactOverride || !gameRect) return false;
    const w = 260 + 12, h = 260; // emprise approximative du panneau ouvert
    return gameRect.right > window.innerWidth - w && gameRect.bottom > window.innerHeight - h;
  }
  let lastHostCss = '';
  function layout() {
    const vw = window.innerWidth, vh = window.innerHeight;
    const f = document.querySelector('[jsname="A0kWCf"]') ? null : gameFrame();
    const r = f ? f.getBoundingClientRect() : null;
    gameRect = r && r.width > 100 ? r : null;
    let mode, css;
    if (isMobile()) {
      mode = 'mobile';
      css = 'position:fixed;z-index:2147483646;left:0;right:0;bottom:0;';
    } else if (gameRect && vw - gameRect.right >= 260 + 28) {
      mode = 'side';
      const h = P.offsetHeight || 200;
      const top = Math.max(8, Math.min(gameRect.top, vh - h - 8));
      css = `position:fixed;z-index:2147483646;left:${Math.round(gameRect.right + 14)}px;top:${Math.round(top)}px;`;
    } else {
      mode = 'corner';
      css = 'position:fixed;z-index:2147483646;right:8px;bottom:8px;';
    }
    if (css !== lastHostCss) { host.style.cssText = css; lastHostCss = css; }
    if (mode !== layoutMode) { layoutMode = mode; lastHTML = ''; render(); }
  }
  let layoutQueued = false;
  const queueLayout = () => { if (!layoutQueued) { layoutQueued = true; requestAnimationFrame(() => { layoutQueued = false; layout(); }); } };
  window.addEventListener('resize', () => { lastHTML = ''; render(); }, { passive: true });
  window.addEventListener('scroll', queueLayout, { passive: true });

  function mount() { if (!host.isConnected) (document.body || document.documentElement).appendChild(host); }
  window.__snakeRanked = {
    show() {
      mount();
      if (layoutMode === 'mobile') mobileOpen = true; else { minimized = false; store.set('min', false); compactOverride = true; }
      lastHTML = ''; render();
    },
  };

  mount();
  if (!CFG.supabaseUrl || /COLLE|PASTE/i.test(CFG.supabaseUrl)) {
    configError = 'Config Supabase manquante (voir README)';
    render(); return;
  }
  render();
  let prevCurrent = null;
  setInterval(() => {
    try { tick(); } catch (e) { /* ne jamais arrêter la boucle */ }
    if (!current && prevCurrent) compactOverride = false; // repli auto réarmé pour la partie suivante
    prevCurrent = current;
    if (!host.isConnected) mount(); // la page a remplacé le body
  }, TICK);
  setInterval(queueLayout, 1000);
  recoverOrphan();
  flush();
  setInterval(() => { if (!current) loadBoard(); }, 60000);
})();
