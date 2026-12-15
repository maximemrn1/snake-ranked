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

  const CFG = __CONFIG__;
  // Script installé (lanceur Tampermonkey ou favori) trop ancien ? Le vrai code est toujours à jour,
  // mais un lanceur obsolète finira par ne plus marcher : on bloque les parties et on explique.
  const LOADER = window.__snakeRankedLoader || null;
  const outdated = !!CFG.loaderVersion && (!LOADER || !(+LOADER.v >= CFG.loaderVersion));
  const viaBookmark = !!(LOADER && LOADER.kind === 'bm');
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
  let myPlacement = null;                  // parties de placement faites (0 à 9), null = joueur classé
  const PLACEMENT = 10;                    // parties de placement par saison (placement_games() dans supabase.sql)
  const moy = v => (Math.round(+v * 10) / 10).toString().replace('.', ',');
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

  // Temps de jeu ACTIF : on additionne les intervalles entre deux vérifications du jeu, sauf ceux de
  // plus de 2 s (PC en veille, onglet en arrière-plan : le jeu est figé) et onglet masqué.
  const MAX_GAP = 2000, MAX_GAME = 45 * 60000;
  function accrue(g) {
    if (!g) return;
    const now = Date.now(), dt = now - (g.lastT || now);
    g.lastT = now;
    if (dt > 0 && dt <= MAX_GAP && !document.hidden) g.active = (g.active || 0) + dt;
  }
  const activeMs = g => Math.min(MAX_GAME, Math.round(g.active || 0));
  document.addEventListener('visibilitychange', () => { if (current) { accrue(current); current.lastT = Date.now(); } });
  // Taille réelle du terrain, mesurée dans l'IMAGE du jeu (le damier), pas dans le HTML des réglages :
  // impossible à maquiller en modifiant la page. Renvoie le nombre de cases en largeur
  // (petit terrain = 10, normal = 17, grand = 24) ou null si la mesure échoue.
  function measureBoard(doc) {
    const c = doc.querySelector('canvas[jsname="UzWXSb"]');
    if (!c || !c.width || !c.height) return null;
    let g; try { g = c.getContext('2d'); } catch (e) { return null; }
    const votes = {};
    for (const fy of [0.06, 0.18, 0.32, 0.5, 0.68, 0.82, 0.94]) {
      let px; try { px = g.getImageData(0, Math.floor(c.height * fy), c.width, 1).data; } catch (e) { return null; }
      const col = x => px[x * 4] + ',' + px[x * 4 + 1] + ',' + px[x * 4 + 2];
      const border = col(0);
      let a = 0, b = c.width - 1;
      while (a < c.width && col(a) === border) a++;
      while (b > a && col(b) === border) b--;
      const width = b - a + 1;
      if (width < c.width * 0.5) continue;
      // Longueurs des plages de couleur identique : la plus fréquente = largeur d'une case.
      const runs = {}; let start = a;
      for (let x = a + 1; x <= b + 1; x++) {
        if (x > b || col(x) !== col(x - 1)) { const L = x - start; if (L >= 8) runs[L] = (runs[L] || 0) + 1; start = x; }
      }
      let best = 0, bestN = 0;
      for (const L in runs) { const n = runs[L] + (runs[+L - 1] || 0) + (runs[+L + 1] || 0); if (n > bestN) { bestN = n; best = +L; } }
      if (bestN < 3) continue; // ligne trop encombrée (serpent, pomme)
      const cols = Math.round(width / best);
      votes[cols] = (votes[cols] || 0) + 1;
    }
    let cols = null, n = 0;
    for (const k in votes) if (votes[k] > n) { n = votes[k]; cols = +k; }
    return n >= 2 ? cols : null;
  }

  // ---------------------------------------------------------- anti-script --
  // Les programmes qui jouent tout seuls sont interdits en classé. On relève les touches reçues par
  // le jeu : le navigateur marque lui-même (isTrusted) celles qui viennent d'un vrai clavier, une
  // page ou une extension ne peut pas falsifier cette marque. Les robots qui passent par le système
  // ou le débogueur envoient de « vraies » touches, mais avec des appuis trop courts ou tous identiques.
  const COARSE = (() => { const a = performance.now(); let b = a, i = 0; while (b === a && i++ < 2e6) b = performance.now(); return !(b > a) || b - a > 5; })();
  const newInputs = () => ({ n: 0, ups: 0, touch: 0, fake: 0, ghost: 0, holds: [], last: 0, coarse: COARSE, wd: navigator.webdriver === true });
  const DIR_CODES = /^(Arrow(Up|Down|Left|Right)|Key[WASDZQ])$/, DIR_KEYS = /^(Arrow)?(Up|Down|Left|Right)$|^[wasdzq]$/i;
  const isDir = e => DIR_CODES.test(e.code || '') || DIR_KEYS.test(e.key || '') || (e.keyCode >= 37 && e.keyCode <= 40);
  const GHOST_MS = 5000;                   // une pomme mangée sans rien toucher depuis 5 s = impossible à la main
  let keysDown = {};
  function onInput(e) {
    const g = current; if (!g || !g.inp) return;
    const p = g.inp, key = e.code || e.key || String(e.keyCode);
    if (!e.isTrusted) {
      if (e.type === 'touchstart' || (e.type === 'keydown' && isDir(e))) { p.fake++; checkBot(g); }
      return;
    }
    accrue(g); p.last = g.active || 0;
    if (e.type === 'keydown') {
      if (e.repeat || /^(Shift|Control|Alt|Meta|CapsLock)/.test(e.key || '')) return;
      p.n++; keysDown[key] = e.timeStamp;
    } else if (e.type === 'keyup') {
      p.ups++;
      if (keysDown[key] != null) { p.holds.push(Math.max(0, Math.round(e.timeStamp - keysDown[key]))); if (p.holds.length > 300) p.holds.shift(); delete keysDown[key]; }
    } else if (e.type === 'touchstart' || e.type === 'mousedown') p.touch++;
    checkBot(g);
  }
  const INPUT_EVENTS = ['keydown', 'keyup', 'touchstart', 'touchmove', 'mousedown'];
  let inputWin = null;
  function listenInputs(win) {
    if (!win || win === inputWin) return;
    try { if (inputWin) for (const t of INPUT_EVENTS) inputWin.removeEventListener(t, onInput, true); } catch (e) {}
    inputWin = win;
    for (const t of INPUT_EVENTS) win.addEventListener(t, onInput, { capture: true, passive: true });
  }
  // Motif si un script joue, sinon ''. Mêmes seuils que _bot_reason() dans supabase.sql (qui a le dernier mot).
  function botReason(p, score) {
    if (p.wd) return 'navigateur piloté par un programme';
    if (p.fake >= 3) return 'touches simulées par un script';
    if (p.ghost >= 2 || (!p.touch && score >= 8 && p.n * 2 < score)) return 'serpent dirigé sans toucher au clavier';
    if (p.n >= 20 && !p.ups) return 'touches jamais relâchées';
    const h = p.holds, N = h.length;
    if (!p.coarse && N >= 15) {
      const s = h.slice().sort((a, b) => a - b), med = (s[(N - 1) >> 1] + s[N >> 1]) / 2;
      if (med < 12) return 'appuis trop courts pour un humain';
      const avg = h.reduce((a, b) => a + b, 0) / N, sd = Math.sqrt(h.reduce((a, b) => a + (b - avg) ** 2, 0) / (N - 1));
      if (N >= 25 && sd < 3) return 'appuis tous identiques';
    }
    return '';
  }
  function checkBot(g) {
    if (g.bot || !g.ranked || !g.inp) return; // l'entraînement reste libre
    const why = botReason(g.inp, g.score);
    if (!why) return;
    g.bot = why; g.ranked = false;
    saveCurrent();
    notify(`🤖 Script détecté (${why}). Les scripts ne sont pas autorisés en classé : cette partie ne compte pas.`, 'bad', 12000);
  }

  function addApple(g) {
    accrue(g);
    if (g.inp && (g.active || 0) - g.inp.last > GHOST_MS) g.inp.ghost++;
    const list = g.apples || (g.apples = []);
    const prev = list.length ? list[list.length - 1] : 0;
    list.push(Math.max(prev + 100, Math.round(g.active || 0)));
    g.score += 1;
    checkBot(g);
    saveCurrent(); render();
  }
  function saveCurrent() {
    if (!current || !current.send) return;
    lastSave = Date.now();
    current.beat = lastSave;
    current.duration = activeMs(current);
    store.set('current', current);
  }
  function clearCurrent(id) {
    const c = store.get('current', null);
    if (c && (!id || c.id === id)) store.set('current', null);
  }
  const toItem = (g, extra) => Object.assign({ id: g.id, name: g.name, token: g.token, score: g.score, duration: g.duration, quit: !!g.quit, at: g.start, end: g.end || Date.now(), ranked: g.ranked !== false, wanted: g.wanted || 'ranked', apples: g.apples || [], tampered: !!g.tampered, board: g.board || null, badBoard: !!g.badBoard, noBoard: !!g.noBoard, inp: g.inp || null, bot: g.bot || '' }, extra || {});
  const inputArgs = g => { if (!g.inp) return null; const p = Object.assign({}, g.inp, { bot: g.bot || '' }); delete p.last; return p; };
  const submitArgs = g => ({
    p_token: g.token, p_score: g.score, p_client_id: g.id, p_quit: !!g.quit,
    p_duration_ms: Math.max(0, Math.round(+g.duration || 0)), // obligatoire dès que score > 0
    // Partie restée en attente (hors ligne) : le serveur la date de sa fin réelle.
    p_ended_ago_ms: Math.max(0, Math.min(7 * 86400000, Date.now() - (+g.end || Date.now()))),
    // Classée seulement si le terrain a pu être mesuré (sinon : entraînement, pour ne pas la perdre).
    // Script détecté : envoyée comme classée avec son relevé de touches, le serveur l'écarte et garde une trace.
    p_ranked: !!g.bot || (g.ranked !== false && !!(g.board || !CFG.boardCols)),
    p_apples: g.bot || (g.ranked !== false && !!(g.board || !CFG.boardCols)) ? (g.apples || []) : null, // relevé pomme par pomme
    p_board: g.board || null,              // largeur du terrain mesurée dans l'image du jeu
    p_inputs: inputArgs(g),                // relevé des touches (anti-script)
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
    o.duration = o.duration || activeMs(o); // jamais l'heure de fin moins l'heure de début (veille !)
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
            if (r.placement) myPlacement = r.placement < PLACEMENT ? +r.placement : null;
            if (myPlacement != null) myRank = 0; else if (r.rank) myRank = r.rank;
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
      if (g.score > 0) notify(outdated ? 'Partie non comptée : mets d\'abord ton script à jour (voir le panneau).' : 'Partie non comptée : connecte-toi.', outdated ? 'bad' : 'warn', outdated ? 9000 : 6000);
      return;
    }
    accrue(g);
    g.end = Date.now();
    g.duration = activeMs(g);
    g.quit = !!quit;
    // Partie très courte : le terrain n'a peut-être pas encore été mesuré, on le fait maintenant.
    if (g.ranked && !g.board && CFG.boardCols) {
      const d = gameDoc(), cols = d && measureBoard(d);
      if (cols) { g.board = cols; if (cols !== CFG.boardCols) { g.ranked = false; g.badBoard = true; } }
      else { g.ranked = false; g.noBoard = true; }
    }
    if (g.tampered) notify('Partie non classée : le score a changé de façon anormale (compteur modifié ?).', 'bad', 9000);
    // Toutes les parties comptent dans le temps de jeu (même à 0 pomme), sauf les fausses manips.
    endLive(g);
    if (!worthSending(g)) return;
    enqueue(toItem(g));
    flush();
  }

  function startGame(doc) {
    const s = readSettings(doc);
    const problems = settingsProblems(s);
    // Classée seulement en mode classé avec les bons réglages ; sinon comptée en entraînement.
    current = { id: uid(), tab: TAB, start: Date.now(), lastT: Date.now(), active: 0, score: 0, settings: s, send: !!me && !outdated,
                ranked: mode === 'ranked' && !problems.length && !outdated, wanted: mode,
                name: me && me.name, token: me && me.token, inp: newInputs() };
    keysDown = {}; live.sent = 0; dropLive(); // annonce immédiate aux spectateurs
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
    listenInputs(doc.defaultView);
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
      accrue(current);
      const raw = readScoreRaw(doc);
      if (raw === 0 && current.score > 0) {
        // Relance immédiate (touche pressée sur l'écran de fin) : l'écran de fin n'a pas été vu,
        // mais le score est retombé à 0 => la partie précédente est finie, une nouvelle commence.
        finishGame(false);
        startGame(doc);
        return;
      }
      // Anti-triche : le score ne peut que monter de 1 (une pomme). Un saut ou un recul = le compteur
      // de la page a été modifié : la partie n'est plus classée. Chaque pomme est horodatée.
      if (raw !== null && raw !== current.score) {
        if (raw === current.score + 1) addApple(current);
        else if (current.ranked) { current.tampered = true; current.ranked = false; saveCurrent(); render(); }
        // Partie non classée (entraînement, autres modes de jeu) : on suit simplement le score affiché.
        else if (!current.tampered && raw > current.score) { current.score = raw; saveCurrent(); render(); }
      }
      if (current.board == null && Date.now() - current.start > 500) {
        const cols = measureBoard(doc);
        if (cols) {
          current.board = cols;
          // Classé : il faut vraiment jouer sur le petit terrain (10 cases), quels que soient les réglages affichés.
          if (current.ranked && CFG.boardCols && cols !== CFG.boardCols) { current.ranked = false; current.badBoard = true; saveCurrent(); render(); }
        } else if (Date.now() - current.start > 5000 && current.ranked) { current.ranked = false; current.noBoard = true; saveCurrent(); render(); }
      }
      if (Date.now() - lastSave > 1000) saveCurrent(); // battement : montre que l'onglet est vivant
    } else if (!playing) {
      sawIdle = true;
      if (current) {
        { const raw = readScoreRaw(doc); if (raw === current.score + 1) addApple(current); }
        finishGame(false);
        render();
      } else {
        const p = settingsProblems(readSettings(doc));
        if (p.join() !== lastProblems.join()) { lastProblems = p; render(); }
      }
    }
  }

  // ---------------------------------------------------------- spectateurs --
  // Pendant une partie : annonce toutes les 2 s. Si quelqu'un regarde (la réponse du serveur le dit) :
  // le plateau est filmé (~30 images/s) et encodé en vidéo par le navigateur (WebCodecs : seules les
  // différences entre images sont envoyées), par paquets de 250 ms. Navigateur sans encodeur vidéo :
  // images simples, ~10 par seconde.
  // Chaque image : [heure, score, données]. Données vidéo : « k,codec,largeur,hauteur;base64 » (image
  // complète, toutes les 2 s : un spectateur peut arriver en cours) ou « d;base64 » (différence).
  const LIVE_W = 400, LIVE_PUSH = 250, LIVE_BEAT = 2000, LIVE_KEY = 2000;
  const live = { viewers: 0, frames: [], last: '', sent: 0, busy: false, until: 0, chain: Promise.resolve(), cv: null, type: '', shot: false,
                 at: 0, codec: '', enc: null, keyAt: 0, needKey: true, scores: new Map() };
  const encCfg = (codec, width, height) => ({ codec, width, height, bitrate: codec === 'vp8' ? 200000 : 100000, bitrateMode: 'variable', framerate: 30, latencyMode: 'realtime' });
  (async () => {
    if (typeof VideoEncoder !== 'function' || typeof VideoFrame !== 'function') return;
    for (const c of ['vp09.00.10.08', 'vp8']) {
      try { if ((await VideoEncoder.isConfigSupported(encCfg(c, LIVE_W, 354))).supported) { live.codec = c; return; } } catch (e) {}
    }
  })();
  const b64 = u => { let s = ''; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192)); return btoa(s); };
  // Des images vidéo ont été perdues : les suivantes sont inutilisables jusqu'à la prochaine image complète.
  function dropLive() { live.frames = []; live.needKey = true; live.keyAt = 0; live.last = ''; }
  function stopVideo() { const e = live.enc; live.enc = null; live.scores.clear(); dropLive(); if (e) { try { e.close(); } catch (x) {} } }
  function startVideo(w, h) {
    stopVideo();
    const codec = live.codec;
    const enc = new VideoEncoder({
      output: c => {
        if (live.enc !== enc) return;
        const key = c.type === 'key', t = Math.round(c.timestamp / 1000), score = live.scores.get(t) || 0;
        live.scores.delete(t);
        if (live.needKey && !key) return;
        live.needKey = false;
        const u = new Uint8Array(c.byteLength); c.copyTo(u);
        live.frames.push([t, score, (key ? `k,${codec},${w},${h};` : 'd;') + b64(u)]);
        if (live.frames.length > 60) dropLive(); // réseau trop lent
      },
      error: () => { if (live.enc === enc) { live.codec = ''; stopVideo(); } }, // on continue en images simples
    });
    enc.configure(encCfg(codec, w, h));
    live.enc = enc; live.w = w; live.h = h;
  }
  function captureLive() {
    if (!current || !current.send || !live.viewers || document.hidden || !curDoc) return;
    const at = Date.now(), video = !!live.codec;
    if (at - live.at < (video ? 31 : 90)) return;
    const c = curDoc.querySelector('canvas[jsname="UzWXSb"]');
    if (!c || !c.width || !c.height) return;
    if (video ? live.enc && live.enc.encodeQueueSize > 3 : live.shot) return; // PC chargé : on saute cette image
    live.at = at;
    const w = Math.min(LIVE_W, c.width) & ~1, h = Math.round(c.height * w / c.width) & ~1; // dimensions paires
    if (!live.cv) live.cv = document.createElement('canvas');
    if (live.cv.width !== w || live.cv.height !== h) { live.cv.width = w; live.cv.height = h; }
    live.cv.getContext('2d').drawImage(c, 0, 0, w, h);
    if (!video) { captureImage(at); return; }
    if (!live.enc || live.w !== w || live.h !== h) startVideo(w, h);
    const keyFrame = at - live.keyAt >= LIVE_KEY;
    if (keyFrame) live.keyAt = at;
    live.scores.set(at, current.score);
    const f = new VideoFrame(live.cv, { timestamp: at * 1000 });
    try { live.enc.encode(f, { keyFrame }); } finally { f.close(); }
  }
  function captureImage(at) {
    const score = current.score;
    if (!live.type) live.type = live.cv.toDataURL('image/webp').startsWith('data:image/webp') ? 'image/webp' : 'image/jpeg';
    live.shot = true;
    live.cv.toBlob(b => {
      const r = new FileReader();
      r.onloadend = () => {
        live.shot = false;
        const d = r.result;
        if (typeof d !== 'string' || d === live.last || d.length > 40000) return; // image identique : inutile
        live.last = d; live.frames.push([at, score, d]);
        if (live.frames.length > 25) live.frames.shift();
      };
      if (b) r.readAsDataURL(b); else live.shot = false;
    }, live.type, 0.5);
  }
  function pushLive(g, over) {
    live.sent = Date.now(); live.busy = true;
    const args = { p_token: g.token, p_game: g.id, p_score: g.score, p_ms: activeMs(g), p_ranked: g.ranked !== false, p_over: !!over, p_frames: live.frames.splice(0) };
    live.chain = live.chain.then(() => rpc('live_push', args)).then(r => {
      const v = int(r && r.viewers) || 0;
      if (r && r.skipped) dropLive();
      if (v !== live.viewers) { live.viewers = v; if (!v) stopVideo(); render(); }
    }).catch(() => { live.viewers = 0; stopVideo(); live.until = Date.now() + 30000; /* serveur pas prêt : on réessaiera */ })
      .then(() => { live.busy = false; });
  }
  function beatLive() {
    const now = Date.now();
    if (!current || !current.send || live.busy || document.hidden || now < live.until) return;
    if (now - live.sent >= (live.viewers ? LIVE_PUSH : LIVE_BEAT)) pushLive(current, false);
  }
  function endLive(g) { if (live.sent && Date.now() >= live.until) pushLive(g, true); }

  // Quitter la page en pleine partie = la partie est comptée avec le score atteint. L'envoi part
  // tout de suite (fetch keepalive survit à la fermeture) ; la partie reste aussi dans la file
  // pour être renvoyée à la prochaine visite si l'envoi a échoué (sans doublon grâce à client_id).
  window.addEventListener('pagehide', () => {
    let g = null;
    if (current && current.send) {
      accrue(current);
      current.end = Date.now();
      current.duration = activeMs(current);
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
  // Les joueurs en placement (placement != null) n'ont ni elo affiché ni rang.
  const placed = r => r.placement == null;
  const rankAt = i => 1 + board.filter(r => placed(r) && +r.elo > +board[i].elo).length;
  async function loadBoard() {
    try {
      const b = await rpc('get_leaderboard');
      board = Array.isArray(b) ? b.filter(r => r && typeof r.name === 'string') : [];
      offline = false;
      if (me) {
        const i = board.findIndex(r => sameName(r.name, me.name));
        if (i >= 0) { myElo = board[i].elo; myPlacement = int(board[i].placement); myRank = placed(board[i]) ? rankAt(i) : 0; myPlaytime = int(board[i].playtime_ms); store.set('elo', myElo); }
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
    .chat{border-top:1px solid #2f5a1b;padding-top:6px}
    .chh{all:unset;box-sizing:border-box;display:flex;justify-content:space-between;width:100%;cursor:pointer;font-weight:700;font-size:13px;padding:4px 2px}
    .chh:focus-visible{outline:2px solid #fff}
    .chl{list-style:none;margin:4px 0;padding:0;max-height:150px;overflow:auto;display:grid;gap:3px;font-size:12.5px;overflow-wrap:anywhere}
    .chl li{padding:3px 6px;border-radius:6px;background:#173210}.chl li.tome{outline:1px solid #7aa7ff}
    .chl .men{color:#9ec2ff}.chl .img,.chl .em{color:#cfe3bf;font-size:11.5px}
    .chf{display:flex;gap:6px}.chf input{flex:1;padding:6px 8px;font-size:14px}.chf .btn{padding:6px 10px}
    .mob .chl{max-height:120px}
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
    .btn.alt{background:transparent;color:#a7d948;border:1px solid #6d9a4a}
    .ft{display:flex;justify-content:space-between;align-items:center;gap:8px}
    .lnk{color:#a7d948;font-size:12px;text-decoration:none}
    .lnk:hover{text-decoration:underline}
    .sub{all:unset;cursor:pointer;color:#cfe3bf;font-size:12px;text-decoration:underline}
    .sub:focus-visible{outline:2px solid #fff}
    .hint{font-size:11.5px;color:#cfe3bf}
    .ver{font-size:11px;color:#9fbb8c;text-align:right}
    .upd{display:block;margin:8px 0 4px;background:#ffd166;color:#2b1d00}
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
    if (r.bot) {
      showNotice(`🤖 Script détecté (${esc(r.bot)}) : partie de ${esc(pommes(sc))} non comptée.<span class="tip">Les scripts ne sont pas autorisés en classé. Joue toi-même, ou passe en mode Entraînement.</span>`, 'bad', 15000);
      return;
    }
    if (r.ranked === false) {
      const why = g.tampered ? ' (score anormal : compteur modifié)' : g.badBoard ? ' (ce n\'est pas le petit terrain)' : g.noBoard ? ' (terrain non mesuré)' : g.wanted === 'ranked' ? ' (mauvais réglages)' : '';
      showNotice(`<div class="fl"><span class="d">${esc(pommes(sc))}</span><span>Entraînement${why}<br><span class="x">en ${esc(dur(g.duration))} · elo inchangé</span></span></div>`, 'info', 5000);
      return;
    }
    if (sc === 0 && d === 0) return; // 0 pomme : rien à dire, la durée est comptée
    const rk = int(r.rank), pl = int(r.placement);
    if (sc < 5) {
      showNotice(`<div class="fl"><span class="d">${esc(pommes(sc))}</span><span>Partie non comptée<br><span class="x">moins de 5 pommes · elo et statistiques inchangés</span></span></div>`, 'warn', 5000);
      return;
    }
    if (pl) {
      const end = pl >= PLACEMENT, avg = r.placement_avg == null ? '' : 'moyenne ' + moy(r.placement_avg) + ' 🍎';
      showNotice(`<div class="fl"><span class="d">${end ? esc(elo) : pl + '/' + PLACEMENT}</span><span>${end ? 'Placement terminé !' : 'Placement · ' + esc(pommes(sc))}<br>
        <span class="x">${esc(avg)}${end ? ' · tu commences la saison à ' + esc(elo) + ' elo' : ''}</span></span></div>`, end ? 'ok' : 'info', end ? 15000 : 6500);
      return;
    }
    showNotice(`<div class="fl"><span class="d">${esc(sign(d))}</span><span>${esc(pommes(sc))}${g.quit ? ' (partie quittée)' : ''}<br>
      <span class="x">${elo == null ? '' : esc(elo) + ' elo'}${rk ? ' · ' + ord(rk) : ''}${d === 0 ? ' · elo inchangé' : ''}</span></span></div>`,
      d < 0 ? 'bad' : d > 0 ? 'ok' : 'warn', 6500);
  }

  function settingsHint(problems) {
    return `Choisis <b>${problems.map(esc).join('</b> + <b>')}</b> dans ⚙️ avant de jouer.`;
  }

  function outdatedHTML() {
    const site = safeUrl(CFG.leaderboardUrl);
    const install = site ? site + 'snake-ranked.user.js' : '';
    return '<b>⚠ Ton script Snake Ranked n\'est plus à jour : tes parties ne comptent pas.</b>'
      + '<span class="tip">Tampermonkey : clique sur le bouton ci-dessous, puis sur « Mettre à jour » (ou « Installer ») dans la page qui s\'ouvre, et recharge cette page (F5).</span>'
      + (install ? `<a class="btn upd" href="${esc(install)}" target="_blank" rel="noopener">Mettre à jour le script</a>` : '')
      + '<span class="tip">Tu utilises le favori ? Recrée-le depuis la page de classement (« Comment jouer ? »)'
      + (site ? ` : <a class="lnk" href="${esc(site)}#join" target="_blank" rel="noopener">ouvrir la page</a>` : '') + '.</span>';
  }

  function statusInfo() {
    if (configError) return { kind: 'bad', html: esc(configError) };
    if (outdated) return { kind: 'bad', html: outdatedHTML() };
    const pending = queue().length;
    if (offline) {
      return { kind: 'warn', html: `Serveur injoignable${pending ? ` — ${pending} partie${pending > 1 ? 's' : ''} en attente, renvoi automatique` : ''}.` };
    }
    if (current && current.ranked && myPlacement != null) return { kind: 'ok', html: `Partie de placement en cours (${myPlacement + 1}/${PLACEMENT}) · <b>${esc(pommes(current.score))}</b>` };
    if (current && current.ranked) return { kind: 'ok', html: `Partie classée en cours · <b>${esc(pommes(current.score))}</b>` };
    if (current && current.bot) return { kind: 'bad', html: `🤖 Script détecté (${esc(current.bot)}).<span class="tip">Les scripts ne sont pas autorisés en classé : cette partie ne compte pas.</span>` };
    if (current && !me) return { kind: 'bad', html: 'Partie non comptée : tu n\'es pas connecté.' };
    if (current && current.wanted === 'practice') return { kind: 'info', html: `Entraînement en cours · <b>${esc(pommes(current.score))}</b>` };
    if (current) return { kind: 'bad', html: `Partie non classée (mauvais réglages), comptée en entraînement.<span class="tip">Pour la prochaine : ${settingsHint(lastProblems)}</span>` };
    if (me && mode === 'practice') return { kind: 'info', html: 'Mode entraînement : joue avec les réglages que tu veux, ton elo ne bouge pas.<span class="tip">Ton temps de jeu est quand même compté.</span>' };
    if (lastProblems.length) {
      return { kind: 'bad', html: `Pas classé : ${settingsHint(lastProblems)}<span class="tip">Les réglages reviennent à zéro à chaque rechargement de la page.</span>` };
    }
    if (!me) return { kind: 'warn', html: 'Réglages OK. Connecte-toi pour que tes parties comptent.' };
    if (myPlacement != null) return { kind: 'ok', html: `Réglages OK ✔ · Placement : encore <b>${PLACEMENT - myPlacement} partie${PLACEMENT - myPlacement > 1 ? 's' : ''}</b>.<span class="tip">Ta moyenne de pommes sur ${PLACEMENT} parties fixera ton elo de départ. Les parties de moins de 5 pommes ne comptent pas.</span>` };
    return { kind: 'ok', html: 'Réglages OK · tes parties comptent ✔' };
  }

  function boardHTML() {
    if (!board.length || !me) return '';
    const mine = board.findIndex(r => sameName(r.name, me.name));
    const rows = board.slice(0, 5).map((r, i) => [r, i]);
    if (mine >= 5) rows.push([board[mine], mine]);
    return `<ol>${rows.map(([r, i]) => `<li class="${i === mine ? 'me' : ''}"><span class="i">${placed(r) ? rankAt(i) : '–'}</span><span class="nm">${esc(r.name)}</span><span class="el">${placed(r) ? esc(num(r.elo)) : esc(int(r.placement) + '/' + PLACEMENT)}</span></li>`).join('')}</ol>`;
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
        ${me && elo != null && !flashDelta ? `<span class="e">${myPlacement != null ? 'Placement ' + esc(myPlacement) + '/' + PLACEMENT : esc(elo) + (myRank ? ' · ' + ord(myRank) : '')}</span>` : ''}
        <span class="chev" aria-hidden="true">${mob ? (min ? '▲' : '▼') : (min ? '▸' : '▾')}</span></button>`;
    const note = notice && Date.now() < notice.until ? `<div class="n ${notice.kind}" role="status">${notice.html}</div>` : '';
    let body;
    if (!me) {
      body = `<div class="st ${st.kind}">${st.html}</div>
        <form id="f" novalidate>
          <input id="nm" placeholder="Pseudo" maxlength="20" autocomplete="username" autocapitalize="off" spellcheck="false" aria-label="Pseudo">
          <input id="pin" placeholder="Code secret (4 caractères min.)" type="password" autocomplete="current-password" aria-label="Code secret">
          <button class="btn" type="submit" id="go">Se connecter</button>
          <button class="btn alt" type="button" id="signup">Créer un compte</button>
          <span class="hint">Première fois ? « Créer un compte » avec un pseudo libre et un code rien qu'à toi (pas ton code de carte ni un vrai mot de passe).</span>
        </form>`;
    } else {
      body = `<div class="big">${myPlacement != null ? `<span class="v">${esc(myPlacement)}/${PLACEMENT}</span><span class="r">parties de placement</span>` : `<span class="v">${esc(num(myElo))}</span><span class="r">elo${myRank ? ' · ' + ord(myRank) : ''}</span>`}</div>
        ${myPlaytime ? `<div class="pt">⏱ ${esc(dur(myPlaytime))} de jeu au total</div>` : ''}
        <div class="mode" role="group" aria-label="Mode de jeu">
          <button type="button" id="m-ranked" aria-pressed="${mode === 'ranked'}">Classé</button>
          <button type="button" id="m-practice" aria-pressed="${mode === 'practice'}">Entraînement</button>
        </div>
        <div class="st ${st.kind}">${st.html}</div>
        ${current && live.viewers ? `<div class="pt">👁 ${live.viewers} spectateur${live.viewers > 1 ? 's te regardent' : ' te regarde'}</div>` : ''}
        ${boardHTML()}
        ${chatHTML()}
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
      for (const id of ['nm', 'pin', 'chatin']) { const el = root.getElementById(id); if (el) saved[id] = el.value; }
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
  /* ---------- discussion dans le panneau ---------- */
  let chat = [], chatLast = 0, chatBusy = false, chatOpen = store.get('chatOpen', true) !== false;
  const MENTION = /@([A-Za-z0-9À-ÖØ-öø-ÿ_.-]{2,20})/g;
  function chatHTML() {
    if (!me) return '';
    const list = chat.slice(-30).map(m => {
      const toMe = [...String(m.body).matchAll(MENTION)].some(x => sameName(x[1], me.name));
      const body = esc(m.body).replace(MENTION, (x, n) => `<b class="men">@${esc(n)}</b>`);
      return `<li class="${toMe ? 'tome' : ''}"><b>${esc(m.name)}</b> ${body}${m.image ? ' <span class="img">📷 image</span>' : ''}</li>`;
    }).join('');
    return `<div class="chat">
      <button class="chh" id="chh" type="button" aria-expanded="${chatOpen}">💬 Discussion <span>${chatOpen ? '▾' : '▸'}</span></button>
      ${chatOpen ? `<ul class="chl" id="chl">${list || '<li class="em">Aucun message pour l’instant.</li>'}</ul>
      <form class="chf" id="chf" autocomplete="off"><input id="chatin" maxlength="500" placeholder="Écrire un message…" aria-label="Message"><button class="btn" type="submit" aria-label="Envoyer">➤</button></form>` : ''}
    </div>`;
  }
  async function loadChat() {
    if (!me || chatBusy || configError) return; chatBusy = true;
    try {
      const got = await rpc('get_messages', { p_after_id: chatLast, p_limit: 40 });
      if (Array.isArray(got) && got.length) {
        chat = chat.concat(got.map(m => ({ id: +m.id, name: String(m.name || '?'), body: String(m.body || ''), image: !!m.image }))).slice(-60);
        chatLast = chat[chat.length - 1].id; render();
      }
    } catch (e) { /* hors ligne : on réessaiera */ } finally { chatBusy = false; }
  }
  async function sendChat(text) {
    try { await rpc('post_message', { p_token: me.token, p_body: text }); await loadChat(); }
    catch (e) { notify(e.network ? 'Serveur injoignable.' : e.message, 'bad'); if (/session expir/i.test(e.message)) { logout(); render(); } }
  }

  function logout() { me = null; myElo = null; myRank = 0; myPlacement = null; store.set('me', null); store.set('elo', null); }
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
      const doLogin = async create => {
        if (loggingIn) return;
        const name = root.getElementById('nm').value.trim(), pin = root.getElementById('pin').value;
        if (!/^[A-Za-z0-9À-ÖØ-öø-ÿ _.-]{2,20}$/.test(name)) { notify('Pseudo : 2 à 20 caractères (lettres, chiffres, espace, _ . -).', 'bad'); return; }
        if (pin.length < 4) { notify('Le code secret doit faire au moins 4 caractères.', 'bad'); return; }
        loggingIn = true; lastHTML = ''; render();
        try {
          const r = await rpc('login', { p_name: name, p_pin: pin, p_create: create });
          if (!r || typeof r.name !== 'string' || typeof r.token !== 'string' || !r.token) throw new Error('Réponse inattendue du serveur');
          me = { name: r.name, token: r.token }; myElo = int(r.elo); myRank = 0; myPlacement = int(r.placement); offline = false;
          store.set('me', me); store.set('elo', myElo);
          loggingIn = false;
          notify(r.created ? `Bienvenue ${r.name} ! ${myPlacement != null ? 'Joue tes ' + PLACEMENT + ' parties de placement pour fixer ton elo de départ.' : 'Tu démarres à ' + num(r.elo) + ' elo.'}` : `Content de te revoir, ${r.name} !`, 'ok');
          loadBoard();
        } catch (e) {
          loggingIn = false;
          notify(e.network ? 'Serveur injoignable. Vérifie ta connexion et réessaie.' : e.message, 'bad');
        }
      };
      f.onsubmit = ev => { ev.preventDefault(); doLogin(false); };
      root.getElementById('signup').onclick = () => doLogin(true);
    }
    const chh = root.getElementById('chh');
    if (chh) chh.onclick = () => { chatOpen = !chatOpen; store.set('chatOpen', chatOpen); lastHTML = ''; render(); };
    const chf = root.getElementById('chf');
    if (chf) chf.onsubmit = ev => { ev.preventDefault(); const i = root.getElementById('chatin'); const t = i.value.trim(); if (!t) return; i.value = ''; sendChat(t); };
    const chl = root.getElementById('chl'); if (chl) chl.scrollTop = chl.scrollHeight;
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
  if (outdated) { minimized = false; mobileOpen = true; notify('Script Snake Ranked à mettre à jour : tes parties ne comptent pas pour l\'instant.', 'bad', 15000); }
  let prevCurrent = null;
  setInterval(() => {
    try { tick(); } catch (e) { /* ne jamais arrêter la boucle */ }
    if (!current && prevCurrent) compactOverride = false; // repli auto réarmé pour la partie suivante
    prevCurrent = current;
    if (!host.isConnected) mount(); // la page a remplacé le body
  }, TICK);
  setInterval(() => { try { captureLive(); } catch (e) { live.codec = ''; stopVideo(); } }, 11); // une image toutes les ~33 ms (voir captureLive)
  setInterval(beatLive, 50);
  setInterval(queueLayout, 1000);
  recoverOrphan();
  flush();
  setInterval(() => { if (!current) loadBoard(); }, 60000);
  // Messages : toutes les 8 s quand l'onglet est visible.
  loadChat(); setInterval(() => { if (!document.hidden) loadChat(); }, 8000);
})();
