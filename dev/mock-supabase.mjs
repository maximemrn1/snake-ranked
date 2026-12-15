// Faux Supabase local pour tester Snake Ranked sans compte Supabase.
//   node dev/mock-supabase.mjs [distDir] [--seed] [--admin=Pseudo]
//   PORT=54321  DIST=dev/dist  (variables d'environnement facultatives)
// - charge ../supabase.sql dans PGlite (Postgres en WASM, en mémoire)
// - POST /rest/v1/rpc/<fn>  -> imite PostgREST (rôle anon, arguments nommés)
// - GET  /, /snake-ranked.user.js, ... -> fichiers statiques du dossier dist
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const argv = process.argv.slice(2);
const SEED = argv.includes('--seed');
const PORT = Number(process.env.PORT) || 54321;
const DIST = path.resolve(argv.find(a => !a.startsWith('--')) || process.env.DIST || path.join(here, 'dist'));
const CONFIG_PATH = path.join(here, 'test-config.json');
const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const API_KEY = config.supabaseKey;

const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

// ------------------------------------------------------------------ build ----
function build() {
  const buildJs = path.join(root, 'build.js');
  if (!fs.existsSync(buildJs)) return log('build: build.js introuvable, ignoré');
  if (!/process\.argv/.test(fs.readFileSync(buildJs, 'utf8'))) {
    return log('build: build.js ne lit pas encore ses arguments (config, dist) -> build ignoré');
  }
  const r = spawnSync(process.execPath, [buildJs, CONFIG_PATH, DIST], { cwd: root, encoding: 'utf8' });
  if (r.status === 0) log('build:', (r.stdout || '').trim() || 'OK');
  else log('build: ÉCHEC (on continue quand même)\n' + (r.error ? r.error.message : '') + (r.stdout || '') + (r.stderr || ''));
}

// --------------------------------------------------------------- database ----
const db = new PGlite({ extensions: { pgcrypto } });
await db.exec(`create schema if not exists extensions;
  do $$ begin create role anon; exception when duplicate_object then null; end $$;
  do $$ begin create role authenticated; exception when duplicate_object then null; end $$;`);
await db.exec(fs.readFileSync(path.join(root, 'supabase.sql'), 'utf8'));
log('supabase.sql chargé dans PGlite');

// Les appels sont sérialisés (une seule connexion, changement de rôle).
let queue = Promise.resolve();
const serial = fn => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };

// Codes Postgres -> statut HTTP, comme PostgREST.
function httpStatus(code = '') {
  if (code === 'P0001') return 400;
  if (code === '42883' || code === '42P01') return 404;
  if (code === '42501') return 401; // anon sans droit (PostgREST : 401 sans JWT)
  if (code === '23503' || code === '23505') return 409;
  if (code === '25006') return 405;
  const c2 = code.slice(0, 2);
  if (['08', '53'].includes(c2)) return 503;
  if (['28', '0L', '0P'].includes(c2)) return 403;
  if (['09', '25', '2D', '38', '39', '3B', '40', '54', '55', '57', '58', 'F0', 'HV', 'P0', 'XX'].includes(c2)) return 500;
  return 400;
}

async function callRpc(fn, args) {
  const meta = await db.query(
    `select p.proretset as set, t.typname as type, t.typtype as kind
       from pg_proc p join pg_type t on t.oid = p.prorettype
      where p.pronamespace = 'public'::regnamespace and p.proname = $1 limit 1`, [fn]);
  if (!meta.rows.length) {
    return { status: 404, body: { code: 'PGRST202', details: null, hint: null,
      message: `Could not find the function public.${fn} without parameters in the schema cache` } };
  }
  const { set, type, kind } = meta.rows[0];
  const names = Object.keys(args);
  for (const n of names) if (!/^[a-z_][a-z0-9_]*$/i.test(n)) {
    return { status: 400, body: { code: 'PGRST100', details: null, hint: null, message: `Argument invalide : ${n}` } };
  }
  const params = names.map(n => {
    const v = args[n];
    if (Array.isArray(v)) return v; // tableau JSON -> tableau PostgreSQL (comme PostgREST)
    return v !== null && typeof v === 'object' ? JSON.stringify(v) : v;
  });
  const call = `public.${fn}(${names.map((n, i) => `"${n}" => $${i + 1}`).join(', ')})`;
  let sql;
  if (type === 'void') sql = `select ${call}`;
  else if (set) sql = `select coalesce(json_agg(r), '[]'::json)::text as body from ${call} r`;
  else if (kind === 'c') sql = `select to_json(r)::text as body from ${call} r`;
  else sql = `select to_json(${call})::text as body`;

  try {
    // Comme PostgREST : appel dans une transaction, et la fonction peut fixer le
    // statut HTTP via set_config('response.status', ...) (ex. code secret faux → 400).
    const { res, status } = await serial(async () => {
      await db.exec('begin; set local role anon');
      try {
        const res = await db.query(sql, params);
        const st = (await db.query(`select current_setting('response.status', true) as s`)).rows[0].s;
        await db.exec('commit');
        return { res, status: parseInt(st, 10) || null };
      } catch (e) { await db.exec('rollback'); throw e; }
    });
    if (type === 'void') return { status: status || 204, raw: '' };
    return { status: status || 200, raw: res.rows[0]?.body ?? 'null' };
  } catch (e) {
    return { status: httpStatus(e.code), body: { code: e.code || null, details: e.detail || null, hint: e.hint || null, message: e.message } };
  }
}

// ------------------------------------------------------------------- seed ----
async function seed() {
  const players = [['Alice', 18], ['Bob', 14], ['Chloé', 10], ['David', 8], ['Emma', 5]];
  await db.exec('set role anon');
  try { for (const [name] of players) await db.query('select public.login($1, $2)', [name, '1234']); }
  finally { await db.exec('reset role'); }
  let rnd = 42; const rand = () => ((rnd = (rnd * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (const [name, n] of players) {
    const { rows: [p] } = await db.query('select id, elo from public.players where name = $1', [name]);
    if ((await db.query('select 1 from public.games where player_id = $1 limit 1', [p.id])).rows.length) continue;
    let elo = 1000;
    for (let i = 0; i < n; i++) {
      const score = Math.floor(rand() * rand() * 55);
      const { rows: [{ d }] } = await db.query('select public.elo_delta($1) as d', [score]);
      elo = Math.max(0, elo + d);
      const ago = (n - i) * (5 * 86400 / n) + rand() * 3600; // réparti sur ~5 jours
      await db.query(
        `insert into public.games (player_id, score, delta, elo_after, duration_ms, quit, created_at)
         values ($1, $2, $3, $4, $5, $6, now() - make_interval(secs => $7))`,
        [p.id, score, d, elo, score * 1500 + 8000, rand() < 0.1, ago]);
    }
    await db.query('update public.players set elo = $1, created_at = now() - interval \'6 days\' where id = $2', [elo, p.id]);
  }
  log(`seed: ${players.length} joueurs créés (code secret 1234)`);
}
if (SEED) await seed();
// Test uniquement : --admin=Pseudo donne le rôle administrateur à ce joueur.
const ADMIN = (argv.find(a => a.startsWith('--admin=')) || '').slice(8);
if (ADMIN) await db.query('update public.players set is_admin = true where lower(name) = lower($1)', [ADMIN]);

// ----------------------------------------------------------------- server ----
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Private-Network': 'true',
  'Access-Control-Max-Age': '86400',
};
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8' };

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { ...CORS, ...(body === '' ? {} : { 'Content-Type': type }) });
  res.end(body);
}
const sendJson = (res, status, obj) => send(res, status, JSON.stringify(obj));

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > 1e6) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const t0 = Date.now();
  try {
    if (req.method === 'OPTIONS') return send(res, 204, '');

    const m = url.pathname.match(/^\/rest\/v1\/rpc\/([^/]+)\/?$/);
    if (m) {
      if (req.method !== 'POST' && req.method !== 'GET') return sendJson(res, 405, { message: 'Method not allowed' });
      const key = req.headers.apikey || url.searchParams.get('apikey');
      if (!key) return sendJson(res, 401, { message: 'No API key found in request', hint: 'No `apikey` request header or url param was found.' });
      if (key !== API_KEY) return sendJson(res, 401, { message: 'Invalid API key', hint: 'Double check your Supabase `anon` or `service_role` API key.' });
      const fn = decodeURIComponent(m[1]);
      if (!/^[a-z_]+$/.test(fn) || fn.startsWith('_')) {
        log(`RPC ${fn} -> 404 (nom refusé)`);
        return sendJson(res, 404, { code: 'PGRST202', details: null, hint: null, message: `Could not find the function public.${fn} in the schema cache` });
      }
      let args = {};
      if (req.method === 'POST') {
        const text = await readBody(req);
        if (text.trim()) {
          try { args = JSON.parse(text); } catch { return sendJson(res, 400, { code: 'PGRST102', details: null, hint: null, message: 'Empty or invalid json' }); }
        }
        if (args === null || typeof args !== 'object' || Array.isArray(args)) {
          return sendJson(res, 400, { code: 'PGRST102', details: null, hint: null, message: 'Le corps doit être un objet JSON' });
        }
      } else {
        for (const [k, v] of url.searchParams) if (k !== 'apikey') args[k] = v;
      }
      const r = await callRpc(fn, args);
      const shown = { ...args }; if ('p_pin' in shown) shown.p_pin = '***';
      log(`RPC ${fn} ${JSON.stringify(shown)} -> ${r.status} ${r.body ? r.body.message : ''}(${Date.now() - t0} ms)`);
      if (r.raw !== undefined) return send(res, r.status, r.raw);
      return sendJson(res, r.status, r.body);
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      let rel = decodeURIComponent(url.pathname);
      if (rel.endsWith('/')) rel += 'index.html';
      const file = path.resolve(DIST, '.' + rel);
      if (!file.startsWith(DIST + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        log(`GET ${url.pathname} -> 404`);
        return send(res, 404, 'Not found' + (fs.existsSync(DIST) ? '' : ` (dossier ${DIST} absent : lancer le build)`), TYPES['.txt']);
      }
      res.writeHead(200, { ...CORS, 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      log(`GET ${url.pathname} -> 200`);
      return req.method === 'HEAD' ? res.end() : fs.createReadStream(file).pipe(res);
    }
    sendJson(res, 404, { message: 'Not found' });
  } catch (e) {
    log('ERREUR', e);
    if (!res.headersSent) sendJson(res, 500, { message: String(e.message || e) });
  }
});

build();
server.listen(PORT, () => {
  log(`Faux Supabase prêt : http://localhost:${PORT}  (clé : ${API_KEY})`);
  log(`Classement : http://localhost:${PORT}/   Script : http://localhost:${PORT}/snake-ranked.user.js`);
  log(`Fichiers statiques : ${DIST}`);
});
