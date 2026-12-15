// Assemble le site à partir de config.json :
//   node build.js [config.json] [dossierDeSortie]
//   (par défaut : config.json et dist/ à côté de build.js ; un chemin donné
//    en argument est résolu depuis le dossier courant)
// Produit :
//   <sortie>/index.html             page de classement (à héberger, ex. GitHub Pages)
//   <sortie>/snake-ranked.user.js   script Tampermonkey
//   <sortie>/.nojekyll
const fs = require('fs');
const path = require('path');

const root = __dirname;
const [configArg, distArg] = process.argv.slice(2);
const configPath = configArg ? path.resolve(process.cwd(), configArg) : path.join(root, 'config.json');
const dist = distArg ? path.resolve(process.cwd(), distArg) : path.join(root, 'dist');

function fail(msg) {
  console.error('ERREUR : ' + msg);
  process.exit(1);
}

let cfg;
try {
  cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
} catch (e) {
  fail(`impossible de lire la configuration ${configPath} (${e.message})`);
}
if (!cfg || typeof cfg !== 'object') fail(`configuration invalide dans ${configPath}`);

// --- Normalisation / validation ------------------------------------------
const str = v => (typeof v === 'string' ? v.trim() : '');
// On garde seulement https://xxxx.supabase.co (le script ajoute /rest/v1/rpc/... lui-même).
const supabaseUrl = str(cfg.supabaseUrl).replace(/\/+$/, '').replace(/\/rest\/v1(\/.*)?$/i, '').replace(/\/+$/, '');
const supabaseKey = str(cfg.supabaseKey);
const siteUrl = str(cfg.siteUrl);
const site = siteUrl ? siteUrl.replace(/\/*$/, '/') : '';

// Garde-fou : la clé SECRÈTE donnerait un accès total à la base à n'importe qui.
function secretKey(k) {
  if (/^sb_secret_/i.test(k)) return true;
  if (/^eyJ/.test(k)) {
    try {
      const b64 = k.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      return JSON.parse(Buffer.from(b64, 'base64').toString('utf8')).role === 'service_role';
    } catch (e) { return false; }
  }
  return false;
}
if (secretKey(supabaseKey)) {
  fail('supabaseKey est la clé SECRÈTE (secret / service_role). Elle ne doit jamais être publiée : '
    + 'mets la clé PUBLIQUE (« publishable » sb_publishable_… ou « anon »), et régénère la clé secrète dans Supabase si elle a déjà été partagée.');
}

const warnings = [];
const unset = v => !v || /COLLE_ICI/i.test(v);
if (unset(supabaseUrl)) warnings.push('supabaseUrl n\'est pas renseignée dans la configuration (colle l\'URL du projet Supabase).');
if (unset(supabaseKey)) warnings.push('supabaseKey n\'est pas renseignée dans la configuration (colle la clé publique "anon" / "publishable").');
if (supabaseUrl && !unset(supabaseUrl) && !/^https:\/\//i.test(supabaseUrl)) warnings.push(`supabaseUrl devrait commencer par https:// (valeur : ${supabaseUrl}).`);
if (site && !/^https?:\/\//i.test(site)) warnings.push(`siteUrl devrait commencer par https:// (valeur : ${site}).`);
if (!cfg.rules || typeof cfg.rules !== 'object') warnings.push('rules absent de la configuration : aucune règle de partie imposée.');

// Version affichée dans le panneau : permet de vérifier qui a la dernière version.
const d = new Date();
const p2 = n => String(n).padStart(2, '0');
const version = `${d.getUTCFullYear()}.${p2(d.getUTCMonth() + 1)}.${p2(d.getUTCDate())}.${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}`;

// Version du LANCEUR (script installé dans Tampermonkey / favori). À augmenter seulement quand le
// lanceur lui-même change (ex. nouvelle adresse du site) : les anciens lanceurs seront alors signalés.
const LOADER_VERSION = 2;
const pub = {
  version,
  loaderVersion: site ? LOADER_VERSION : 0,
  // Largeur exigée du terrain (en cases) pour une partie classée : 10 = petit terrain.
  boardCols: cfg.rules && cfg.rules.size === 1 ? 10 : 0,
  supabaseUrl,
  supabaseKey,
  leaderboardUrl: site,
  rules: cfg.rules || {},
};

// JSON sûr à insérer dans du HTML/JS : pas de "</script>" ni "<!--", pas de U+2028/2029.
const json = o => JSON.stringify(o)
  .replace(/</g, '\\u003c')
  .replace(/[\u2028\u2029]/g, c => '\\u' + c.charCodeAt(0).toString(16));

// Remplace le jeton `name` là où il est utilisé comme valeur (ex. "const CFG = __CONFIG__;"),
// sans toucher aux mentions dans les commentaires. Remplaceur en fonction : les "$" de la
// valeur ne sont jamais interprétés par String.replace.
function inject(text, name, value, file) {
  let n = 0;
  let out = text.replace(new RegExp('([=(:,]\\s*)' + name + '\\b', 'g'), (_, pre) => { n++; return pre + value; });
  if (!n) out = text.replace(new RegExp('\\b' + name + '\\b', 'g'), () => { n++; return value; });
  if (!n) fail(`le jeton ${name} est introuvable dans ${file}`);
  return out;
}

const read = f => {
  try { return fs.readFileSync(path.join(root, f), 'utf8'); }
  catch (e) { fail(`impossible de lire ${f} (${e.message})`); }
};

const core = inject(read('src/ranked.js'), '__CONFIG__', json(pub), 'src/ranked.js');

const header = `// ==UserScript==
// @name         Snake Ranked
// @namespace    snake-ranked
// @version      ${version}
// @description  Capture automatique des scores Google Snake (snake.fr) et classement elo entre amis.
// @match        https://www.snake.fr/jeux/google-snake*
// @match        https://snake.fr/jeux/google-snake*
// @match        https://www.snake.fr/game/*
// @noframes
// @run-at       document-idle
// @grant        none${site ? `
// @downloadURL  ${site}snake-ranked.user.js
// @updateURL    ${site}snake-ranked.user.js` : ''}
// ==/UserScript==
`;
// Avec un site : le script installé (Tampermonkey) n'est qu'un lanceur, qui charge à chaque
// visite la dernière version de snake-ranked.js depuis le site. Une correction publiée sur le
// site s'applique donc tout de suite chez tous les joueurs, sans attendre Tampermonkey.
// Sans site : le script complet est inclus.
const coreUrl = site + 'snake-ranked.js';
const loader = `(function () {
  'use strict';
  if (window.top !== window) return;
  window.__snakeRankedLoader = { v: ${LOADER_VERSION}, kind: 'tm' };
  var s = document.createElement('script');
  s.src = ${JSON.stringify(coreUrl)} + '?t=' + Date.now();
  s.onerror = function () { console.warn('Snake Ranked : impossible de charger ' + s.src); };
  (document.body || document.documentElement).appendChild(s);
})();
`;
const userscript = header + (site ? loader : core);

// Favori : charge la dernière version du script hébergé (toujours à jour),
// ou contient tout le script si aucun hébergement n'est configuré.
// ("_" encodé en %5F : les mentions de __CONFIG__ dans les commentaires du script
//  ne ressemblent ainsi plus à un jeton non remplacé dans index.html.)
const bookmarklet = site
  ? `javascript:(()=>{window.__snakeRankedLoader={v:${LOADER_VERSION},kind:'bm'};const s=document.createElement('script');s.src=${JSON.stringify(coreUrl)}+'?t='+Date.now();document.body.appendChild(s)})()`
  : 'javascript:' + encodeURIComponent(core).replace(/_/g, '%5F');

const links = { userscript: 'snake-ranked.user.js', bookmarklet };
// Design de la page : "v2" (src/leaderboard.html, nouveau) ou "v1" (src/leaderboard.v1.html, ancien).
// La page principale (index.html) suit config.json → "design" ; les deux versions sont aussi
// publiées en nouveau.html et ancien.html pour comparer.
const page = f => {
  let p = read(f);
  p = inject(p, '__CONFIG__', json(pub), f);
  return inject(p, '__LINKS__', json(links), f);
};
const design = cfg.design === 'v2' ? 'v2' : 'v1';
const pages = { v2: page('src/leaderboard.html') };
if (fs.existsSync(path.join(root, 'src', 'leaderboard.v1.html'))) pages.v1 = page('src/leaderboard.v1.html');
const html = pages[design] || pages.v2;

fs.mkdirSync(dist, { recursive: true });
fs.writeFileSync(path.join(dist, 'index.html'), html);
// Aperçu de la nouvelle version seulement tant que la page principale est l'ancienne.
if (design === 'v1') fs.writeFileSync(path.join(dist, 'nouveau.html'), pages.v2);
else if (fs.existsSync(path.join(dist, 'nouveau.html'))) fs.unlinkSync(path.join(dist, 'nouveau.html'));
if (pages.v1) fs.writeFileSync(path.join(dist, 'ancien.html'), pages.v1);
console.log('Design de la page principale : ' + design + (pages[design] ? '' : ' (introuvable, v2 utilisé)'));
fs.writeFileSync(path.join(dist, 'snake-ranked.user.js'), userscript);
if (site) fs.writeFileSync(path.join(dist, 'snake-ranked.js'), core);
fs.writeFileSync(path.join(dist, '.nojekyll'), '');
// Images de la page (captures « Comment jouer »).
const imgSrc = path.join(root, 'src', 'img');
if (fs.existsSync(imgSrc)) {
  fs.mkdirSync(path.join(dist, 'img'), { recursive: true });
  for (const f of fs.readdirSync(imgSrc)) fs.copyFileSync(path.join(imgSrc, f), path.join(dist, 'img', f));
}

const rel = f => path.relative(process.cwd(), path.join(dist, f)) || f;
console.log(`OK -> ${rel('index.html')}, ${rel('snake-ranked.user.js')}${site ? ', ' + rel('snake-ranked.js') : ''} (version ${version})`
  + (site ? `\n     site : ${site}` : '\n     siteUrl vide : favori autonome (script complet inclus), pas de mise à jour automatique.'));
if (warnings.length) {
  console.warn('\nATTENTION : le site a été généré mais ne fonctionnera pas tant que la configuration n\'est pas complète :');
  for (const w of warnings) console.warn('  - ' + w);
  console.warn(`  Fichier de configuration : ${configPath}`);
}
