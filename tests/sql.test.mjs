// Tests de supabase.sql sur PGlite (Postgres en WASM).
// Lancement : node tests/sql.test.mjs   (ou npm test)
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SQL = readFileSync(join(root, 'supabase.sql'), 'utf8');

let pass = 0, fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('PASS ' + label); }
  else { fail++; console.log('FAIL ' + label + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')); }
}
const eq = (a, b, label) => ok(JSON.stringify(a) === JSON.stringify(b), label + ' (attendu ' + JSON.stringify(b) + ')', a);

const db = new PGlite({ extensions: { pgcrypto } });
await db.exec(`create schema if not exists extensions; create role anon; create role authenticated;`);

// ---------------------------------------------------------------- helpers --
async function asAnon(fn) {
  await db.exec('set role anon');
  try { return await fn(); } finally { await db.exec('reset role'); }
}
// Appel RPC comme PostgREST : rôle anon, une transaction, lecture de response.status.
async function rpc(name, args = {}) {
  const keys = Object.keys(args);
  const sql = `select public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`;
  return asAnon(async () => {
    try {
      return await db.transaction(async (tx) => {
        await tx.exec(`select set_config('response.status', '', true)`);
        const res = await tx.query(sql, keys.map((k) => args[k]));
        const st = (await tx.query(`select current_setting('response.status', true) as s`)).rows[0].s;
        const body = res.rows[0].r;
        if (st && Number(st) >= 400) return { error: true, status: Number(st), message: body.message, code: body.code };
        return body;
      });
    } catch (e) {
      return { error: true, status: e.code === 'P0001' ? 400 : 500, message: e.message, code: e.code };
    }
  });
}
async function rows(sql, params) { return asAnon(async () => (await db.query(sql, params)).rows); }
async function denied(sql, label) {
  try { await asAnon(() => db.query(sql)); ok(false, label + ' : aurait dû être refusé'); }
  catch (e) { ok(/permission denied/i.test(e.message), label + ' : refusé', e.message); }
}
const su = (sql, params) => db.query(sql, params);
// Recule toutes les parties d'un joueur (contourne la limite d'1 s entre deux parties).
const ageGames = (name, secs = 600) =>
  su(`update public.games set created_at = created_at - make_interval(secs => $2), inserted_at = inserted_at - make_interval(secs => $2)
      where player_id = (select id from public.players where lower(name) = lower($1))`, [name, secs]);

// ------------------------------------------------- chargement (2 fois) --
try { await db.exec(SQL); ok(true, 'supabase.sql se charge (1er passage)'); }
catch (e) { ok(false, 'supabase.sql se charge (1er passage)', e.message); process.exit(1); }

// Données avant le 2e passage : le script ne doit rien effacer.
await rpc('login', { p_name: 'Persist', p_pin: '1111' });
try { await db.exec(SQL); ok(true, 'supabase.sql se recharge (2e passage, ré-exécutable)'); }
catch (e) { ok(false, 'supabase.sql se recharge (2e passage)', e.message); process.exit(1); }
eq((await su(`select count(*)::int n from public.players where name = 'Persist'`)).rows[0].n, 1, 'données conservées après 2e passage');

// Placement coupé pour les tests du calcul partie par partie ; il a sa propre section à la fin.
const placementFrom = (v) => su(`update public.seasons set placement_from = $1::timestamptz where ended_at is null`, [v]);
eq((await su(`select public._placement(id) n from public.players where name = 'Persist'`)).rows[0].n, 0, 'base neuve : les joueurs commencent par le placement');
await placementFrom('infinity');

// ------------------------------------------------------------ elo_delta --
const brackets = { 0: 0, 4: 0, 5: -15, 8: -12, 9: -11, 13: -4, 14: 0, 15: 0, 19: 5, 20: 7, 22: 11, 25: 20,
  30: 35, 31: 40, 35: 60, 36: 70, 38: 90, 39: 100, 40: 110, 150: 1210 };
for (const [s, d] of Object.entries(brackets)) {
  eq((await rows('select public.elo_delta($1) as d', [Number(s)]))[0].d, d, `elo_delta(${s})`);
}

// ---------------------------------------------------------------- login --
const TOK = {};
const isTok = (t) => typeof t === 'string' && /^[0-9a-f]{48}$/.test(t);
let r = await rpc('login', { p_name: '  Alice ', p_pin: '1234' });
eq(Object.keys(r).sort(), ['created', 'elo', 'is_admin', 'name', 'placement', 'token'], 'login renvoie les clés du contrat');
eq([r.name, r.elo, r.created], ['Alice', 1000, true], 'login crée le joueur à 1000 elo (pseudo nettoyé)');
ok(isTok(r.token), 'login renvoie un jeton de session', r.token);
TOK.Alice = r.token;
r = await rpc('login', { p_name: 'Alice', p_pin: '1234' });
eq([r.name, r.elo, r.created], ['Alice', 1000, false], 're-login');
ok(isTok(r.token) && r.token !== TOK.Alice, 'nouveau jeton à chaque connexion (un par appareil)');
r = await rpc('login', { p_name: 'aLiCe', p_pin: '1234' });
eq([r.name, r.created], ['Alice', false], 'login insensible à la casse');
eq((await su(`select count(*)::int n from public.players where lower(name) = 'alice'`)).rows[0].n, 1, 'pas de doublon de pseudo');
const hashes = (await su(`select token_hash from public.sessions`)).rows.map((x) => x.token_hash);
ok(hashes.length === 4 /* Persist + 3 connexions d'Alice */ && !hashes.includes(TOK.Alice), 'seule l\'empreinte du jeton est stockée', hashes.length);
r = await rpc('login', { p_name: 'Alice', p_pin: '9999' });
ok(r.error && r.status === 400 && r.message === 'Code secret incorrect', 'mauvais code => 400 "Code secret incorrect"', r);
eq((await su(`select failed_attempts from public.players where name = 'Alice'`)).rows[0].failed_attempts, 1, 'échec enregistré (non annulé)');
r = await rpc('login', { p_name: 'Alice', p_pin: '1234' });
eq((await su(`select failed_attempts from public.players where name = 'Alice'`)).rows[0].failed_attempts, 0, 'bon code => compteur remis à 0');
for (const bad of ['A', 'x'.repeat(21), 'bad;name', '<b>', '', null, 'Аlice' /* A cyrillique */, 'Ωmega']) {
  r = await rpc('login', { p_name: bad, p_pin: '1234' });
  ok(r.error && r.status === 400 && /Pseudo invalide/.test(r.message), `pseudo invalide refusé: ${JSON.stringify(bad)}`, r);
}
r = await rpc('login', { p_name: 'Éloïse_2.0-x', p_pin: '1234' });
eq([r.name, r.created], ['Éloïse_2.0-x', true], 'pseudo avec accents / _ . - accepté');
// connexion / création séparées
r = await rpc('login', { p_name: 'Alice', p_pin: 'nimporte', p_create: true });
ok(r.error && /déjà pris/.test(r.message), 'créer un compte : pseudo déjà pris', r);
r = await rpc('login', { p_name: 'ALICE', p_pin: '1234', p_create: true });
ok(r.error && /déjà pris/.test(r.message), 'créer un compte : pris aussi avec d\'autres majuscules', r);
r = await rpc('login', { p_name: 'Fantome', p_pin: '1234', p_create: false });
ok(r.error && /Pseudo inconnu/.test(r.message), 'se connecter : pseudo inconnu', r);
eq((await su(`select count(*)::int n from public.players where name = 'Fantome'`)).rows[0].n, 0, 'se connecter ne crée pas de compte');
r = await rpc('login', { p_name: 'Alice', p_pin: 'mauvais', p_create: false });
ok(r.error && r.message === 'Code secret incorrect', 'se connecter : mauvais code', r);
await su(`update public.players set failed_attempts = 0 where name = 'Alice'`);
r = await rpc('login', { p_name: 'alice', p_pin: '1234', p_create: false });
eq([r.name, r.created], ['Alice', false], 'se connecter : bon code');
r = await rpc('login', { p_name: 'Nouveau', p_pin: '1234', p_create: true });
eq([r.name, r.created], ['Nouveau', true], 'créer un compte : pseudo libre');
await su(`delete from public.players where name = 'Nouveau'`);
r = await rpc('login', { p_name: 'Bob', p_pin: '123' });
ok(r.error && r.status === 400 && /au moins 4/.test(r.message), 'code trop court refusé', r);
r = await rpc('login', { p_name: 'Bob', p_pin: null });
ok(r.error && r.status === 400 && /au moins 4/.test(r.message), 'code null refusé', r);
r = await rpc('login', { p_name: 'Bob', p_pin: 'x'.repeat(65) });
ok(r.error && r.status === 400 && /au plus 64/.test(r.message), 'code trop long refusé', r);
eq((await su(`select count(*)::int n from public.players where name = 'Bob'`)).rows[0].n, 0, 'aucun joueur créé après refus');

// ----------------------------------------------------------- permissions --
await denied('select * from public.players', 'anon select players');
await denied('select pin_hash from public.players', 'anon select pin_hash');
await denied('select * from public.games', 'anon select games');
await denied('select * from public.sessions', 'anon select sessions');
await denied(`insert into public.games (player_id, score, delta, elo_after) values (1, 1, 0, 0)`, 'anon insert games');
await denied(`update public.players set elo = 9999`, 'anon update players');
await denied(`select public._check_player('Alice', '1234')`, 'anon _check_player');
await denied(`select public.recompute_elo()`, 'anon recompute_elo');
for (const fn of ['_check_player(text,text)', 'recompute_elo()', '_bot_reason(jsonb,integer)', '_live_viewers(bigint)', '_live_purge()', '_valid_frame(text)']) {
  const p = (await su(`select has_function_privilege('authenticated', 'public.${fn}', 'execute') a,
                              has_function_privilege('anon', 'public.${fn}', 'execute') b`)).rows[0];
  ok(!p.a && !p.b, `${fn} non exécutable par anon/authenticated`, p);
}
for (const fn of ['login(text,text,boolean)', 'submit_game(text,integer,integer,text,boolean,integer,boolean,integer[],integer,jsonb)', 'get_leaderboard()',
                  'live_push(text,text,integer,integer,boolean,boolean,jsonb)', 'live_watch(text,text,bigint)', 'get_live()',
                  'get_recent_games(integer)', 'get_player_history(text)']) {
  const p = (await su(`select has_function_privilege('anon', 'public.${fn}', 'execute') a`)).rows[0];
  ok(p.a, `anon peut exécuter ${fn}`);
}
eq((await su(`select count(*)::int n from pg_proc where pronamespace = 'public'::regnamespace and proname = 'submit_game'`)).rows[0].n,
  1, 'ancienne version de submit_game (pseudo + code) supprimée');
const sd = (await su(`select proname, prosecdef, proconfig from pg_proc
  where pronamespace = 'public'::regnamespace and proname in ('_check_player','login','submit_game','get_leaderboard','get_recent_games','get_player_history','recompute_elo')`)).rows;
ok(sd.length === 7 && sd.every((f) => f.prosecdef && (f.proconfig || []).some((c) => c.startsWith('search_path='))),
  'fonctions security definer avec search_path fixe', sd);

// ----------------------------------------------------------- submit_game --
// Relevé de pommes valide par défaut (pommes réparties sur la durée), sauf si le test en fournit un.
const mkApples = (n, d) => Array.from({ length: n }, (_, k) => Math.round((k + 1) * d / n));
// Relevé de touches d'un humain : ~1,5 appui par pomme, durées variées (60 à 139 ms).
const human = (n) => { const k = Math.ceil(n * 1.5) + 3; return { n: k, ups: k, touch: 0, fake: 0, ghost: 0, holds: Array.from({ length: k }, (_, i) => 60 + (i * 37) % 80), coarse: false, wd: false, bot: '' }; };
const sub = (tok, a) => {
  const x = { p_token: tok, p_duration_ms: 60000, p_client_id: null, ...a };
  if (!('p_apples' in x) && x.p_score > 0 && x.p_score <= 500) x.p_apples = mkApples(x.p_score, x.p_duration_ms || 60000);
  if (!('p_board' in x)) x.p_board = 10; // petit terrain mesuré
  if (!('p_inputs' in x)) x.p_inputs = human(Math.max(0, x.p_score || 0));
  return rpc('submit_game', x);
};
r = await sub(TOK.Alice, { p_score: 22, p_client_id: 'g1' });
eq(Object.keys(r).sort(), ['bot', 'delta', 'duplicate', 'elo', 'name', 'placement', 'placement_avg', 'rank', 'ranked', 'score'], 'submit_game renvoie les clés du contrat');
eq([r.name, r.score, r.delta, r.elo, r.duplicate, r.rank], ['Alice', 22, 11, 1011, false, 1], 'submit_game happy path (1000 + 10)');

r = await sub(TOK.Alice, { p_score: 22, p_client_id: 'g1' });
eq([r.name, r.score, r.delta, r.elo, r.duplicate], ['Alice', 22, 11, 1011, true], 'client_id en double => duplicate (même dans la seconde)');
eq((await su(`select count(*)::int n from public.games where client_id = 'g1'`)).rows[0].n, 1, 'partie dupliquée non réinsérée');
eq((await su(`select elo from public.players where name = 'Alice'`)).rows[0].elo, 1011, 'elo non recompté pour le doublon');

r = await sub(TOK.Alice, { p_score: 30, p_client_id: 'g2' });
ok(r.error && r.status === 400 && /affilée/.test(r.message), 'limite 1 s entre deux parties', r);
await ageGames('Alice');
r = await sub(TOK.Alice, { p_score: 30, p_duration_ms: 14999, p_client_id: 'g2' });
ok(r.error && r.status === 400 && /trop rapide/.test(r.message), 'partie trop rapide refusée (< 500 ms/pomme)', r);
r = await sub(TOK.Alice, { p_score: 30, p_duration_ms: 700000, p_client_id: 'g2' });
ok(r.error && r.status === 400 && /incohérente/.test(r.message), 'durée plus longue que le temps écoulé depuis la partie précédente', r);
r = await sub(TOK.Alice, { p_score: 30, p_duration_ms: null, p_client_id: 'g2' });
ok(r.error && r.status === 400 && /manquante/.test(r.message), 'durée obligatoire quand score > 0', r);
r = await sub(TOK.Alice, { p_score: 30, p_duration_ms: 15000, p_client_id: 'g2' });
eq([r.delta, r.elo, r.duplicate], [35, 1046, false], 'partie à 500 ms/pomme acceptée');

for (const [args, re, label] of [
  [{ p_score: -1 }, /Score invalide/, 'score négatif'],
  [{ p_score: 151 }, /Score invalide/, 'score > 150 (impossible sur petit terrain)'],
  [{ p_score: null }, /Score invalide/, 'score null'],
  [{ p_score: 3, p_duration_ms: -5 }, /Durée/, 'durée négative'],
  [{ p_score: 3, p_client_id: 'x'.repeat(101) }, /Identifiant/, 'client_id trop long'],
]) {
  r = await sub(TOK.Alice, args);
  ok(r.error && r.status === 400 && re.test(r.message), 'refus : ' + label, r);
}
for (const [tok, label] of [['f'.repeat(48), 'jeton inconnu'], [null, 'jeton null'], ['x'.repeat(201), 'jeton trop long']]) {
  r = await sub(tok, { p_score: 3 });
  ok(r.error && r.status === 400 && /Session expirée/.test(r.message), 'refus : ' + label, r);
}
await su(`update public.sessions set last_used_at = now() - interval '181 days'
          where token_hash = encode(sha256(convert_to($1, 'UTF8')), 'hex')`, [TOK.Alice]);
r = await sub(TOK.Alice, { p_score: 3 });
ok(r.error && /Session expirée/.test(r.message), 'session inutilisée depuis 180 jours expirée', r);
TOK.Alice = (await rpc('login', { p_name: 'Alice', p_pin: '1234' })).token;

// client_id d'un autre joueur
TOK.Bob = (await rpc('login', { p_name: 'Bob', p_pin: '4321' })).token;
r = await sub(TOK.Bob, { p_score: 3, p_client_id: 'g1' });
ok(r.error && r.status === 400 && /déjà utilisé/.test(r.message), 'client_id d\'un autre joueur refusé', r);

// quit
await ageGames('Alice');
r = await sub(TOK.Alice, { p_score: 7, p_duration_ms: 5000, p_client_id: 'g3', p_quit: true });
eq([r.delta, r.elo], [-13, 1033], 'partie abandonnée (quit) comptée');

// plancher à 0
TOK.Zero = (await rpc('login', { p_name: 'Zero', p_pin: '0000' })).token;
await su(`update public.players set elo = 5 where name = 'Zero'`);
r = await sub(TOK.Zero, { p_score: 7, p_duration_ms: 5000, p_client_id: 'z1' });
eq([r.delta, r.elo], [0, 5], '7 pommes à 5 elo : zone blanche (7-9) => 0 pt, comme la grille');
await ageGames('Zero');
r = await sub(TOK.Zero, { p_score: 12, p_duration_ms: 8000, p_client_id: 'z2' });
eq(r.elo, 100, 'elo reste à 100');

// --------------------------------------------- parties envoyées en différé --
// Deux parties jouées hors ligne (finies il y a 60 s et 20 s), envoyées coup sur coup au retour du réseau.
TOK.Dan = (await rpc('login', { p_name: 'Dan', p_pin: '5555' })).token;
r = await sub(TOK.Dan, { p_score: 20, p_duration_ms: 30000, p_client_id: 'd1', p_ended_ago_ms: 60000 });
eq([r.delta, r.elo], [7, 1007], 'partie différée n°1 acceptée');
await su(`update public.games set inserted_at = inserted_at - interval '2 seconds' where client_id = 'd1'`);
r = await sub(TOK.Dan, { p_score: 25, p_duration_ms: 30000, p_client_id: 'd2', p_ended_ago_ms: 20000 });
eq([r.delta, r.elo], [20, 1027], 'partie différée n°2 acceptée juste après (pas de chevauchement)');
const dd = (await su(`select client_id, extract(epoch from now() - created_at)::int ago from public.games where client_id in ('d1','d2') order by created_at`)).rows;
ok(dd.length === 2 && Math.abs(dd[0].ago - 60) <= 2 && Math.abs(dd[1].ago - 20) <= 2, 'parties datées de leur fin réelle', dd);
await su(`update public.games set inserted_at = inserted_at - interval '2 seconds' where client_id = 'd2'`);
r = await sub(TOK.Dan, { p_score: 25, p_duration_ms: 40000, p_client_id: 'd3', p_ended_ago_ms: 10000 });
ok(r.error && /incohérente/.test(r.message), 'partie qui chevauche la précédente refusée', r);
r = await sub(TOK.Dan, { p_score: 3, p_duration_ms: 3000, p_client_id: 'd4', p_ended_ago_ms: -1 });
ok(r.error && /Date de partie invalide/.test(r.message), 'fin de partie dans le futur refusée', r);
r = await sub(TOK.Dan, { p_score: 3, p_duration_ms: 3000, p_client_id: 'd5', p_ended_ago_ms: 8 * 86400000 });
ok(r.error && /trop ancienne/.test(r.message), 'partie de plus de 7 jours refusée', r);
await su(`delete from public.players where name = 'Dan'`);

// ------------------------------------------ entraînement et temps de jeu --
TOK.Eve = (await rpc('login', { p_name: 'Eve', p_pin: '7777' })).token;
const eveElo = async () => (await su(`select elo from public.players where name = 'Eve'`)).rows[0].elo;
r = await sub(TOK.Eve, { p_score: 40, p_duration_ms: 30000, p_client_id: 'e1', p_ranked: false });
eq([r.delta, r.elo, r.ranked, r.duplicate], [0, 1000, false, false], 'entraînement : 40 pommes => elo inchangé');
eq(await eveElo(), 1000, 'entraînement : elo du joueur inchangé');
await su(`update public.games set inserted_at = inserted_at - interval '2 seconds' where client_id = 'e1'`);
r = await sub(TOK.Eve, { p_score: 220, p_duration_ms: 30000, p_client_id: 'e2', p_ranked: false, p_ended_ago_ms: 0 });
ok(r.error && /incohérente/.test(r.message), 'entraînement : pas de chevauchement non plus', r);
await su(`update public.games set created_at = created_at - interval '10 minutes', inserted_at = inserted_at - interval '10 minutes' where client_id = 'e1'`);
r = await sub(TOK.Eve, { p_score: 220, p_duration_ms: 30000, p_client_id: 'e2', p_ranked: false });
ok(!r.error && r.score === 220, 'entraînement : plus de 150 pommes accepté (grand terrain)', r);
await su(`update public.games set inserted_at = inserted_at - interval '2 seconds' where client_id = 'e2'`);
r = await sub(TOK.Eve, { p_score: 220, p_duration_ms: 30000, p_client_id: 'e3' });
ok(r.error && /Score invalide/.test(r.message), 'classé : toujours plafonné à 150', r);
r = await sub(TOK.Eve, { p_score: 501, p_duration_ms: 300000, p_client_id: 'e3', p_ranked: false });
ok(r.error && /Score invalide/.test(r.message), 'entraînement : plafonné à 500', r);
r = await sub(TOK.Eve, { p_score: 0, p_duration_ms: null, p_client_id: 'e3', p_ranked: false });
ok(r.error && /manquante/.test(r.message), 'entraînement : durée obligatoire (temps de jeu)', r);
r = await sub(TOK.Eve, { p_score: 0, p_duration_ms: 7 * 3600000, p_client_id: 'e3', p_ranked: false });
ok(r.error && /Durée de partie invalide/.test(r.message), 'durée de plus de 6 h refusée', r);
r = await sub(TOK.Eve, { p_score: 0, p_duration_ms: 4000, p_client_id: 'e3' });
eq([r.delta, r.elo, r.ranked], [0, 1000, true], 'partie classée à 0 pomme acceptée (compte dans le temps de jeu)');
await su(`update public.games set created_at = created_at - interval '1 minute', inserted_at = inserted_at - interval '1 minute' where player_id = (select id from public.players where name = 'Eve')`);
r = await sub(TOK.Eve, { p_score: 25, p_duration_ms: 20000, p_client_id: 'e4' });
eq([r.delta, r.elo, r.ranked], [20, 1020, true], 'partie classée après entraînement : elo normal');
r = await sub(TOK.Eve, { p_score: 40, p_duration_ms: 30000, p_client_id: 'e1', p_ranked: false });
eq([r.duplicate, r.ranked, r.delta], [true, false, 0], 'doublon d\'entraînement renvoie ranked = false');
const ev = (await rows(`select * from public.get_leaderboard() where name = 'Eve'`))[0];
eq([ev.elo, ev.games, ev.best, Number(ev.avg_score), ev.playtime_ms, ev.practice_games, ev.last_delta],
  [1020, 1, 25, 25, 84000, 2, 20], 'classement : stats classées seulement, temps de jeu = tout');
const evHist = await rows(`select * from public.get_player_history('Eve')`);
eq(evHist.map((x) => x.score), [25], 'historique : parties classées d\'au moins 5 pommes');
ok(!(await rows('select * from public.get_recent_games(200)')).some((x) => x.name === 'Eve' && x.score > 30), 'parties récentes : pas d\'entraînement');
const zeroElo = (await su(`select elo from public.players where name = 'Zero'`)).rows[0].elo;
await su(`select public.recompute_elo()`);
eq(await eveElo(), 1020, 'recompute_elo ignore l\'entraînement');
await su(`update public.players set elo = $1 where name = 'Zero'`, [zeroElo]); // Zero avait un elo fixé à la main
await su(`delete from public.players where name = 'Eve'`);

// ----------------------------------------------------- elo progressif --
for (const [elo, raw, want, label] of [
  [1000, 35, 1035, 'à 1000 : brut inchangé'], [1000, -15, 985, 'à 1000 : perte inchangée'],
  [500, 20, 1 + 500 + 55, 'sous 1000 : gain multiplié (x2.83 borné à 2.5 → +50)'], [500, -10, 496, 'sous 1000 : perte réduite (x0.35)'],
  [2000, 20, 2007, 'au-dessus : gain réduit (x0.35)'], [2000, -10, 1972, 'au-dessus : perte augmentée (x2.83 borné → -25... ' ],
  [4000, 5, 4001, 'gain minimum 1 point'], [100, -15, 100, 'jamais sous ELO_MIN'], [1200, 0, 1200, 'brut nul : rien'],
]) {
  const got = (await su('select public.elo_apply($1, $2) e', [elo, raw])).rows[0].e;
  const exp = (() => { const m0 = raw > 0 ? (1000 / elo) ** 0.75 : (elo / 1000) ** 0.75; const m = Math.min(1.75, Math.max(0.45, m0));
    let d = Math.round(raw * m); if (raw && !d) d = Math.sign(raw); return raw ? Math.max(100, elo + d) : elo; })();
  eq(got, exp, 'elo_apply(' + elo + ', ' + raw + ') — ' + label.split(' (')[0]);
}

eq((await rpc('get_elo_settings', {})), { base: 1000, alpha: 0.75, mult_min: 0.45, mult_max: 1.75, elo_min: 100, zone_ref: 14, zone_width: 3, zone_step: 100, zone_min: 7, zone_max: 22 }, 'get_elo_settings renvoie les réglages');

// --------------------------------------------------------------- chat --
TOK.Chat = (await rpc('login', { p_name: 'Chatteur', p_pin: '1111' })).token;
r = await rpc('post_message', { p_token: TOK.Chat, p_body: '  Salut @Alice !  ' });
eq([r.name, r.body], ['Chatteur', 'Salut @Alice !'], 'message envoyé (espaces retirés)');
r = await rpc('post_message', { p_token: TOK.Chat, p_body: 'encore' });
ok(r.error && /Doucement/.test(r.message), 'anti-spam 2 s', r);
r = await rpc('post_message', { p_token: 'f'.repeat(48), p_body: 'pirate' });
ok(r.error && /Session/.test(r.message), 'message sans session refusé', r);
r = await rpc('post_message', { p_token: TOK.Chat, p_body: 'x'.repeat(501) });
ok(r.error && /trop long/.test(r.message), 'message trop long refusé', r);
await su(`update public.messages set created_at = created_at - interval '5 seconds'`);
await rpc('post_message', { p_token: TOK.Chat, p_body: '<b>gras</b>' });
const msgs = await rows('select * from public.get_messages(0, 50)');
eq(msgs.map((m) => m.body), ['Salut @Alice !', '<b>gras</b>'], 'get_messages : ordre chronologique, texte brut');
eq((await rows('select * from public.get_messages($1, 50)', [msgs[0].id])).length, 1, 'get_messages après un id');
await denied('select * from public.messages', 'anon select messages');
// images et photo de profil
const PNG = 'data:image/png;base64,iVBORw0KGgo=';
await su(`update public.messages set created_at = created_at - interval '5 seconds'`);
r = await rpc('post_message', { p_token: TOK.Chat, p_body: '', p_image: PNG });
eq([r.body, r.image], ['', PNG], 'message image seule accepté');
await su(`update public.messages set created_at = created_at - interval '5 seconds'`);
r = await rpc('post_message', { p_token: TOK.Chat, p_body: '' });
ok(r.error && /vide/.test(r.message), 'message vide sans image refusé', r);
for (const bad of ['data:image/svg+xml;base64,PHN2Zz4=', 'javascript:alert(1)', 'data:image/png;base64,' + 'A'.repeat(500001)]) {
  r = await rpc('post_message', { p_token: TOK.Chat, p_body: 'x', p_image: bad });
  ok(r.error && /Image invalide/.test(r.message), 'image refusée : ' + bad.slice(0, 22), r);
}
eq((await rows('select image from public.get_messages(0, 50)')).filter((m) => m.image).length, 1, 'get_messages renvoie l\'image');
r = await rpc('set_avatar', { p_token: TOK.Chat, p_image: PNG });
eq(r.avatar, PNG, 'photo de profil enregistrée');
eq((await rows(`select avatar from public.get_leaderboard() where name = 'Chatteur'`))[0].avatar, PNG, 'photo visible dans le classement');
r = await rpc('set_avatar', { p_token: TOK.Chat, p_image: 'data:image/png;base64,' + 'A'.repeat(60001) });
ok(r.error && /Photo invalide/.test(r.message), 'photo trop lourde refusée', r);
r = await rpc('set_avatar', { p_token: 'f'.repeat(48), p_image: PNG });
ok(r.error && /Session/.test(r.message), 'photo sans session refusée', r);
r = await rpc('set_avatar', { p_token: TOK.Chat, p_image: null });
eq(r.avatar, null, 'photo retirée');
await denied(`select public._valid_image('x', 1)`, 'anon _valid_image');
// --------------------------------------------------------- administration --
const zeroKeep = (await su(`select elo from public.players where name = 'Zero'`)).rows[0].elo; // recalculs admin : Zero a un elo fixé à la main
TOK.Adm = (await rpc('login', { p_name: 'Patron', p_pin: '9999' })).token;
r = await rpc('admin_delete_message', { p_token: TOK.Chat, p_id: 1 });
ok(r.error && /Réservé/.test(r.message), 'non-admin : suppression refusée', r);
await su(`update public.players set is_admin = true where name = 'Patron'`);
eq((await rpc('whoami', { p_token: TOK.Adm })).is_admin, true, 'whoami : rôle admin');
const mid = (await rows('select id from public.get_messages(0, 50)'))[0].id;
r = await rpc('admin_delete_message', { p_token: TOK.Adm, p_id: mid });
eq(r.deleted, mid, 'admin : message supprimé');
ok(!(await rows('select id from public.get_messages(0, 50)')).some((m) => m.id === mid), 'message disparu');
TOK.Vic = (await rpc('login', { p_name: 'Victor', p_pin: '4444' })).token;
r = await sub(TOK.Vic, { p_score: 30, p_duration_ms: 20000, p_client_id: 'v1' });
const vElo = async () => (await su(`select elo from public.players where name = 'Victor'`)).rows[0].elo;
eq(await vElo(), 1035, 'Victor : 30 pommes => 1035');
const vid = (await rows(`select id from public.get_player_history('Victor')`))[0].id;
r = await rpc('admin_set_game_score', { p_token: TOK.Adm, p_game_id: vid, p_score: 5 });
ok(r.error && /does not exist|n.existe pas/i.test(r.message), 'modification de score : fonction supprimée, même pour l\'admin', r);
eq(await vElo(), 1035, 'score de la partie inchangé');
r = await rpc('admin_adjust_elo', { p_token: TOK.Adm, p_name: 'victor', p_delta: 100 });
eq([r.elo, await vElo()], [1135, 1135], 'admin : ajustement +100');
r = await rpc('admin_delete_game', { p_token: TOK.Adm, p_game_id: vid });
eq([r.deleted, await vElo()], [vid, 1100], 'admin : partie supprimée, ajustement conservé');
r = await rpc('admin_adjust_elo', { p_token: TOK.Adm, p_name: 'Personne', p_delta: 10 });
ok(r.error && /inconnu/.test(r.message), 'ajustement : joueur inconnu', r);
await denied(`select public._admin('x')`, 'anon _admin');
// suppression de joueurs
TOK.Del = (await rpc('login', { p_name: 'Supprime', p_pin: '4321' })).token;
await sub(TOK.Del, { p_score: 3, p_duration_ms: 3000, p_client_id: 'del1' });
await su(`update public.messages set created_at = created_at - interval '5 seconds'`);
await rpc('post_message', { p_token: TOK.Del, p_body: 'à effacer' });
r = await rpc('admin_delete_player', { p_token: TOK.Vic, p_name: 'Supprime' });
ok(r.error && /Réservé/.test(r.message), 'non-admin : suppression de joueur refusée', r);
r = await rpc('admin_delete_player', { p_token: TOK.Adm, p_name: 'Patron' });
ok(r.error && /propre compte/.test(r.message), 'admin : pas de suppression de soi-même', r);
await su(`update public.players set is_admin = true where name = 'Victor'`);
r = await rpc('admin_delete_player', { p_token: TOK.Adm, p_name: 'victor' });
ok(r.error && /administrateur/.test(r.message), 'admin : pas de suppression d\'un autre admin', r);
await su(`update public.players set is_admin = false where name = 'Victor'`);
r = await rpc('admin_delete_player', { p_token: TOK.Adm, p_name: ' supprime ' });
eq(r.deleted, 'Supprime', 'admin : joueur supprimé');
eq((await su(`select (select count(*) from public.players where name = 'Supprime')::int p, (select count(*) from public.games where client_id = 'del1')::int g, (select count(*) from public.messages where body = 'à effacer')::int m`)).rows[0], { p: 0, g: 0, m: 0 }, 'parties et messages supprimés aussi');
r = await rpc('whoami', { p_token: TOK.Del });
ok(r.error && /Session/.test(r.message), 'sessions du joueur supprimées');
r = await rpc('admin_delete_player', { p_token: TOK.Adm, p_name: 'Personne' });
ok(r.error && /inconnu/.test(r.message), 'suppression : joueur inconnu', r);
// changer son code
TOK.Pin = (await rpc('login', { p_name: 'Codeur', p_pin: 'ancien1' })).token;
r = await rpc('change_pin', { p_name: 'codeur', p_old: 'faux', p_new: 'nouveau1' });
ok(r.error && r.message === 'Code secret incorrect', 'changement refusé avec un mauvais ancien code', r);
r = await rpc('change_pin', { p_name: 'Codeur', p_old: 'ancien1', p_new: '12' });
ok(r.error && /au moins 4/.test(r.message), 'nouveau code trop court refusé', r);
r = await rpc('change_pin', { p_name: 'Codeur', p_old: 'ancien1', p_new: 'nouveau1' });
ok(!r.error && isTok(r.token), 'code changé, nouveau jeton renvoyé', r);
const newTok = r.token;
r = await rpc('whoami', { p_token: TOK.Pin });
ok(r.error && /Session/.test(r.message), 'anciens appareils déconnectés', r);
eq((await rpc('whoami', { p_token: newTok })).name, 'Codeur', 'nouveau jeton valide');
r = await rpc('login', { p_name: 'Codeur', p_pin: 'ancien1' });
ok(r.error && r.message === 'Code secret incorrect', 'ancien code refusé', r);
eq((await rpc('login', { p_name: 'Codeur', p_pin: 'nouveau1' })).name, 'Codeur', 'nouveau code accepté');
r = await rpc('login', { p_name: 'CODEUR', p_pin: 'autre' });
ok(r.error && r.message === 'Code secret incorrect', 'même pseudo (autre casse) : pas de second compte', r);
await su(`delete from public.players where name = 'Codeur'`);
await su(`delete from public.players where name in ('Patron', 'Victor')`);
await su(`update public.players set elo = $1 where name = 'Zero'`, [zeroKeep]);
await su(`delete from public.players where name = 'Chatteur'`);

// ------------------------------------------------------- anti-triche --
TOK.Tri = (await rpc('login', { p_name: 'Tricheur', p_pin: '6666' })).token;
for (const [apples, label] of [
  [null, 'relevé absent'], [[1000, 2000], 'nombre de pommes différent du score'],
  [[1000, 1050, 3000], 'deux pommes à moins de 0,1 s'], [[1000, 2000, 99000], 'pomme après la fin de la partie'],
  [[3000, 2000, 4000], 'relevé dans le désordre'],
]) {
  r = await sub(TOK.Tri, { p_score: 3, p_duration_ms: 20000, p_apples: apples, p_client_id: null });
  ok(r.error && /Relevé de partie invalide/.test(r.message), 'triche refusée : ' + label, r);
}
for (const [board, label] of [[17, 'terrain normal'], [24, 'grand terrain'], [null, 'terrain non mesuré']]) {
  r = await sub(TOK.Tri, { p_score: 3, p_duration_ms: 20000, p_board: board, p_client_id: null });
  ok(r.error && /Terrain non conforme/.test(r.message), 'triche refusée : ' + label + ' (réglages maquillés)', r);
}
r = await sub(TOK.Tri, { p_score: 25, p_duration_ms: 9000, p_client_id: 'tri1' });
ok(r.error && /trop rapide/.test(r.message), 'triche refusée : 25 pommes en 9 s (cas réel)', r);
r = await sub(TOK.Tri, { p_score: 3, p_duration_ms: 3000, p_apples: null, p_ranked: false, p_client_id: 'tri2' });
ok(!r.error, 'entraînement : pas de relevé exigé', r);
// signalements
await su(`delete from public.games where client_id = 'tri2'`);
for (let k = 0; k < 5; k++) {
  await su(`update public.games set created_at = created_at - interval '20 minutes', inserted_at = inserted_at - interval '20 minutes' where player_id = (select id from public.players where name = 'Tricheur')`);
  await sub(TOK.Tri, { p_score: 12, p_duration_ms: 20000, p_client_id: 'trn' + k });
}
await su(`update public.games set created_at = created_at - interval '20 minutes', inserted_at = inserted_at - interval '20 minutes' where player_id = (select id from public.players where name = 'Tricheur')`);
r = await sub(TOK.Tri, { p_score: 40, p_duration_ms: 80000, p_client_id: 'trbig' });
ok(!r.error, 'grosse partie acceptée (mais signalée)', r);
eq((await su(`select flag from public.games where client_id = 'trbig'`)).rows[0].flag, 'Record battu de 28 pommes d\'un coup', 'signalement : record battu d\'un coup');
await su(`update public.games set created_at = created_at - interval '20 minutes', inserted_at = inserted_at - interval '20 minutes' where player_id = (select id from public.players where name = 'Tricheur')`);
r = await sub(TOK.Tri, { p_score: 20, p_duration_ms: 12000, p_client_id: 'trfast' });
eq((await su(`select flag from public.games where client_id = 'trfast'`)).rows[0].flag, 'Rythme très rapide (600 ms par pomme)', 'signalement : rythme très rapide');
eq((await su(`select flag from public.games where client_id = 'trn0'`)).rows[0].flag, null, 'partie normale : pas de signalement');
ok((await rows('select flag from public.get_recent_games(200)')).some((g) => g.flag), 'signalement visible dans les parties récentes');
eq((await su(`select array_length(apples, 1) n from public.games where client_id = 'trbig'`)).rows[0].n, 40, 'relevé des pommes enregistré');
await su(`delete from public.players where name = 'Tricheur'`);

// ----------------------------------------------------------- leaderboard --
await ageGames('Bob');
await sub(TOK.Bob, { p_score: 40, p_duration_ms: 20000, p_client_id: 'b1' }); // 0 + 60
await su(`delete from public.players where name = 'Éloïse_2.0-x'`);
const lb = await rows('select * from public.get_leaderboard()');
eq(Object.keys(lb[0]), ['name', 'elo', 'games', 'best', 'avg_score', 'last_played', 'delta_24h', 'last_delta', 'playtime_ms', 'practice_games', 'stddev_score', 'avatar', 'bot_games', 'placement'], 'colonnes du classement');
eq(lb.map((x) => [x.name, x.elo]), [['Bob', 1110], ['Alice', 1033], ['Persist', 1000], ['Zero', 100]], 'classement trié par elo');
const al = lb.find((x) => x.name === 'Alice');
eq([al.games, al.best, Number(al.avg_score), al.delta_24h, al.last_delta], [3, 30, 19.7, 33, -13], 'stats Alice');
const ze = lb.find((x) => x.name === 'Zero');
eq([ze.games, ze.delta_24h, ze.last_delta], [2, -900, -6], 'stats Zero (delta_24h réel avec plancher)');
const pe = lb.find((x) => x.name === 'Persist');
eq([pe.games, pe.best, pe.avg_score, pe.last_played, pe.delta_24h, pe.last_delta], [0, 0, null, null, 0, null], 'joueur sans partie');
// delta_24h ne compte que les dernières 24 h
await su(`update public.games set created_at = now() - interval '2 days' where client_id = 'g1'`);
eq((await rows(`select delta_24h from public.get_leaderboard() where name = 'Alice'`))[0].delta_24h, 22, 'delta_24h ignore les parties > 24 h');

// ---------------------------------------------------------- recent games --
const rg = await rows('select * from public.get_recent_games(3)');
eq(Object.keys(rg[0]), ['name', 'score', 'delta', 'elo_after', 'quit', 'created_at', 'duration_ms', 'flag', 'placement'], 'colonnes des parties récentes (durée, signalement)');
eq(rg.length, 3, 'get_recent_games respecte la limite');
ok(rg.every((x, i) => i === 0 || new Date(rg[i - 1].created_at) >= new Date(x.created_at)), 'parties récentes triées (plus récente d\'abord)');
eq((await rows('select count(*)::int n from public.get_recent_games()'))[0].n, 6, 'get_recent_games() par défaut');
eq((await rows('select count(*)::int n from public.get_recent_games(-5)'))[0].n, 1, 'limite bornée à >= 1');
ok((await rows('select * from public.get_recent_games(50)')).some((x) => x.quit === true && x.duration_ms === 5000), 'quit et durée visibles');

// -------------------------------------------------------- player history --
const ph = await rows(`select * from public.get_player_history(' ALICE ')`);
eq(Object.keys(ph[0] || {}), ['score', 'delta', 'elo_after', 'quit', 'created_at', 'id', 'flag', 'placement'], 'colonnes de l\'historique');
eq(ph.map((x) => [x.score, x.elo_after, x.quit]), [[22, 1011, false], [30, 1046, false], [7, 1033, true]], 'historique Alice (ordre chronologique)');
eq((await rows(`select * from public.get_player_history('Inconnu')`)).length, 0, 'historique joueur inconnu vide');

// ---------------------------------------------------------- recompute_elo --
await su(`delete from public.games where client_id = 'g2'`);
await su(`select public.recompute_elo()`);
eq((await su(`select elo from public.players where name = 'Alice'`)).rows[0].elo, 998, 'recompute_elo après suppression (1000+11-13)');
eq((await su(`select elo_after from public.games where client_id = 'g3'`)).rows[0].elo_after, 998, 'elo_after recalculé');
eq((await su(`select elo from public.players where name = 'Persist'`)).rows[0].elo, 1000, 'joueur sans partie à 1000');
await su(`update public.players set elo = 77 where name = 'Zero'`);
await su(`delete from public.games where player_id = (select id from public.players where name = 'Zero')`);
await su(`select public.recompute_elo()`);
eq((await su(`select elo from public.players where name = 'Zero'`)).rows[0].elo, 1000, 'joueur sans partie restante revient à 1000');
await su(`update public.games set created_at = created_at - interval '1 minute', inserted_at = inserted_at - interval '1 minute'`);
await su(`select public.recompute_elo()`);
eq((await su(`select elo from public.players where name = 'Bob'`)).rows[0].elo, 1110, 'recompute_elo idempotent');

// ------------------------------------------------------- anti force brute --
TOK.Carol = (await rpc('login', { p_name: 'Carol', p_pin: 'abcd' })).token;
for (let i = 1; i <= 5; i++) {
  r = await rpc('login', { p_name: 'Carol', p_pin: 'wrong' + i });
  ok(r.error && r.message === 'Code secret incorrect', `essai raté n°${i}`, r);
}
r = await rpc('login', { p_name: 'Carol', p_pin: 'abcd' });
ok(r.error && r.status === 400 && /Trop de codes faux/.test(r.message), 'bloqué après 5 échecs (même avec le bon code)', r);
const lockSecs = async () => (await su(`select extract(epoch from locked_until - now()) s from public.players where name = 'Carol'`)).rows[0].s;
let lk = await lockSecs();
ok(lk > 25 && lk <= 30, '1er blocage d\'environ 30 s', lk);
// Un rival qui tape de faux codes ne peut pas empêcher Carol d'enregistrer ses parties.
r = await sub(TOK.Carol, { p_score: 3, p_duration_ms: 3000, p_client_id: 'c1' });
ok(!r.error && r.name === 'Carol', 'submit_game par jeton marche pendant le blocage', r);
// Nouvelle série de 5 échecs sans succès entre-temps : blocage doublé.
await su(`update public.players set locked_until = now() - interval '1 second' where name = 'Carol'`);
for (let i = 1; i <= 5; i++) await rpc('login', { p_name: 'Carol', p_pin: 'again' + i });
lk = await lockSecs();
ok(lk > 55 && lk <= 60, 'blocage suivant doublé (~60 s)', lk);
await su(`update public.players set lock_count = 30, locked_until = now() - interval '1 second', failed_attempts = 4 where name = 'Carol'`);
await rpc('login', { p_name: 'Carol', p_pin: 'nope' });
lk = await lockSecs();
ok(lk > 3590 && lk <= 3600, 'blocage plafonné à 1 h', lk);
await su(`update public.players set locked_until = now() - interval '1 second' where name = 'Carol'`);
r = await rpc('login', { p_name: 'Carol', p_pin: 'abcd' });
eq([r.name, r.created], ['Carol', false], 'connexion possible après le blocage');
eq((await su(`select failed_attempts, locked_until, lock_count from public.players where name = 'Carol'`)).rows[0],
  { failed_attempts: 0, locked_until: null, lock_count: 0 }, 'compteurs et blocage remis à zéro après succès');
r = await rpc('login', { p_name: 'Carol', p_pin: 'nope' });
r = await rpc('login', { p_name: 'Carol', p_pin: 'abcd' });
eq(r.name, 'Carol', 'un seul échec ne bloque pas');

// ------------------------------------------- 3e passage avec des données --
try { await db.exec(SQL); ok(true, 'supabase.sql se recharge avec des données (3e passage)'); }
catch (e) { ok(false, 'supabase.sql 3e passage', e.message); }
eq((await su(`select count(*)::int n from public.games`)).rows[0].n, 4, 'parties conservées (g1, g3, b1, c1)');
r = await sub(TOK.Bob, { p_score: 3, p_duration_ms: 3000, p_client_id: 'b2' });
ok(!r.error, 'jetons toujours valides après rechargement', r);
await denied('select * from public.players', 'anon toujours refusé après rechargement');

// ---------------------------------------------- historique borné à 500 --
await su(`insert into public.games (player_id, score, delta, elo_after, duration_ms, created_at)
          select (select id from public.players where name = 'Persist'), 5 + i % 35, 0, 0, 60000, now() - make_interval(mins => 600 - i)
          from generate_series(1, 510) i`);
const big = await rows(`select * from public.get_player_history('Persist')`);
eq(big.length, 500, 'historique limité aux 500 dernières parties');
ok(big.every((x, i) => i === 0 || new Date(big[i - 1].created_at) <= new Date(x.created_at)) && big[499].score === 5 + 510 % 35,
  'historique borné : ordre chronologique et dernière partie incluse');

// --------------------------------------------------------------- saisons --
eq((await rpc('get_current_season', {})).name, 'Saison 1', 'une saison en cours existe (Saison 1)');
TOK.S = (await rpc('login', { p_name: 'Saisonnier', p_pin: '1212' })).token;
await su(`update public.games set created_at = created_at - interval '1 day', inserted_at = inserted_at - interval '1 day'`);
r = await sub(TOK.S, { p_score: 30, p_duration_ms: 30000, p_client_id: 'se1' });
eq(r.elo, 1035, 'partie de la saison 1');
r = await rpc('admin_new_season', { p_token: TOK.S, p_name: 'Saison 2' });
ok(r.error && /Réservé/.test(r.message), 'nouvelle saison : réservé à l\'admin', r);
TOK.Boss = (await rpc('login', { p_name: 'Boss', p_pin: '1313' })).token;
await su(`update public.players set is_admin = true where name = 'Boss'`);
const playBefore = (await rows(`select playtime_ms from public.get_leaderboard() where name = 'Saisonnier'`))[0].playtime_ms;
r = await rpc('admin_new_season', { p_token: TOK.Boss, p_name: 'Saison 1' });
ok(r.error && /existe déjà/.test(r.message), 'nom de saison déjà utilisé', r);
r = await rpc('admin_new_season', { p_token: TOK.Boss, p_name: 'Saison 2' });
eq([r.archived, r.current], ['Saison 1', 'Saison 2'], 'nouvelle saison lancée');
eq((await rpc('get_current_season', {})).name, 'Saison 2', 'saison en cours = Saison 2');
const lb2 = await rows('select * from public.get_leaderboard()');
ok(lb2.every((p) => p.elo === 1000 && Number(p.games) === 0), 'tout le monde à 1000, 0 partie dans la nouvelle saison', lb2.slice(0, 3));
eq(lb2.find((p) => p.name === 'Saisonnier').playtime_ms, playBefore, 'temps de jeu conservé');
eq((await rows('select count(*)::int n from public.get_recent_games(200)'))[0].n, 0, 'parties récentes : seulement la saison en cours');
ok((await su(`select count(*)::int n from public.games where season_id is not null`)).rows[0].n > 0, 'anciennes parties conservées en base');
const st = await rows(`select * from public.get_season_standings(array['Saison 1'])`);
const sa = st.find((x) => x.name === 'Saisonnier');
eq([sa && sa.elo, sa && sa.games, sa && sa.best], [1035, 1, 30], 'archive de la saison 1');
ok(st.every((x, k) => k === 0 || st[k - 1].rank <= x.rank), 'archive triée par rang');
eq((await rows('select name, current from public.get_seasons()')).map((x) => [x.name, x.current]), [['Saison 1', false], ['Saison 2', true]], 'liste des saisons');
await su(`update public.games set created_at = created_at - interval '1 hour', inserted_at = inserted_at - interval '1 hour'`);
ok(lb2.every((p) => p.placement === 0), 'nouvelle saison : tout le monde en placement');
await placementFrom('infinity');
r = await sub(TOK.S, { p_score: 20, p_duration_ms: 20000, p_client_id: 'se2' });
eq(r.elo, 1007, 'nouvelle saison : repart de 1000');
await su(`select public.recompute_elo()`);
eq((await su(`select elo from public.players where name = 'Saisonnier'`)).rows[0].elo, 1007, 'recalcul : seulement la saison en cours');
await denied('select * from public.seasons_archive', 'anon : archive non lisible directement');

// ------------------------------------------------------------- anti-script --
TOK.Bot = (await rpc('login', { p_name: 'Robot', p_pin: '1414' })).token;
const same = (n, v) => Array(n).fill(v);
const inp = (o) => ({ ...human(20), ...o });
let bi = 0;
for (const [inputs, want, label] of [
  [human(20), null, 'humain au clavier'],
  [inp({ fake: 2 }), null, '2 touches simulées : toléré'],
  [inp({ n: 4, ups: 4, holds: [80, 90, 70, 100], touch: 25 }), null, 'humain au doigt (glissements)'],
  [inp({ holds: same(40, 0), coarse: true }), null, 'horloge imprécise (Firefox protégé) : durées ignorées'],
  [inp({ holds: [0, 1, 0, 1, 2] }), null, 'trop peu d\'appuis pour juger les durées'],
  [inp({ ghost: 1 }), null, 'une seule pomme « fantôme » : toléré'],
  [inp({ fake: 30, n: 0, ups: 0, holds: [] }), 'touches simulées', 'extension qui simule les touches'],
  [inp({ ghost: 4 }), 'sans toucher', 'serpent dirigé sans touche'],
  [inp({ n: 3, ups: 3, holds: [80, 90, 70] }), 'sans toucher', '3 touches pour 20 pommes'],
  [inp({ ups: 0, holds: [] }), 'jamais relâchées', 'touches jamais relâchées'],
  [inp({ holds: same(33, 1) }), 'trop courts', 'appuis de 1 ms'],
  [inp({ holds: same(33, 50) }), 'identiques', 'appuis tous de 50 ms'],
  [inp({ wd: true }), 'piloté', 'navigateur automatisé'],
  [inp({ bot: 'touches simulées par un script' }), 'touches simulées', 'déjà détecté par le script du jeu'],
]) {
  await ageGames('Robot');
  const id = 'bot' + (++bi);
  r = await sub(TOK.Bot, { p_score: 20, p_duration_ms: 40000, p_client_id: id, p_inputs: inputs });
  ok(!r.error && (want ? r.ranked === false && r.delta === 0 && (r.bot || '').includes(want) : r.ranked === true && r.bot === null), 'anti-script : ' + label, r);
}
eq((await sub(TOK.Bot, { p_score: 20, p_duration_ms: 40000, p_client_id: 'bot7' })).bot, 'touches simulées par un script', 'renvoi d\'une partie de robot : même verdict');
await ageGames('Robot');
r = await sub(TOK.Bot, { p_score: 60, p_duration_ms: 60000, p_client_id: 'bot60', p_board: null, p_inputs: inp({ fake: 90 }) });
ok(!r.error && r.ranked === false && !!r.bot, 'robot sans terrain mesuré : écarté sans erreur', r);
await ageGames('Robot');
r = await sub(TOK.Bot, { p_score: 20, p_duration_ms: 40000, p_client_id: 'botp', p_ranked: false, p_inputs: inp({ fake: 90 }) });
eq([r.ranked, r.bot], [false, null], 'robot en entraînement : permis');
await ageGames('Robot');
r = await sub(TOK.Bot, { p_score: 20, p_duration_ms: 40000, p_client_id: 'botn', p_inputs: null });
ok(r.error && r.status === 400 && /pas à jour/.test(r.message), 'classé sans relevé de touches : refusé', r);
r = await sub(TOK.Bot, { p_score: 20, p_duration_ms: 40000, p_client_id: 'botx', p_inputs: [1, 2] });
ok(r.error && r.status === 400 && /Relevé de touches/.test(r.message), 'relevé de touches mal formé : refusé', r);
eq((await su(`select count(*) filter (where bot is null and inputs is not null)::int a, count(*) filter (where bot is not null and inputs is null)::int b from public.games`)).rows[0], { a: 0, b: 0 }, 'relevé de touches gardé seulement pour les robots');
const lbBot = (await rows(`select * from public.get_leaderboard() where name = 'Robot'`))[0];
eq([Number(lbBot.games), Number(lbBot.bot_games), Number(lbBot.practice_games), Number(lbBot.playtime_ms)], [6, 9, 1, 7 * 40000],
  'parties de robot hors classement et hors temps de jeu');
const beforeBot = (await su(`select elo from public.players where name = 'Robot'`)).rows[0].elo;
await su('select public.recompute_elo()');
eq((await su(`select elo from public.players where name = 'Robot'`)).rows[0].elo, beforeBot, 'recalcul : les parties de robot ne comptent pas');

// -------------------------------------------------------- mode spectateur --
for (const t of ['live_games', 'live_chunks', 'live_viewers']) await denied(`select * from public.${t}`, 'anon select ' + t);
const IMG = 'data:image/webp;base64,UklGRg==';
const push = (a) => rpc('live_push', { p_token: TOK.Bot, p_game: 'L1', p_score: 3, p_ms: 5000, p_frames: [], ...a });
const watch = (after = 0, viewer = 'spectateur1') => rpc('live_watch', { p_name: 'robot', p_viewer: viewer, p_after: after });
const ageLive = (s) => su(`update public.live_games set updated_at = updated_at - make_interval(secs => $1)`, [s]);
r = await watch();
eq([r.name, r.live, r.chunks], ['Robot', false, []], 'spectateur : le joueur ne joue pas encore');
eq((await push({})).viewers, 1, 'direct : le joueur apprend qu\'on le regarde');
eq((await rows('select name, score, ranked, over, viewers from public.get_live()'))[0], { name: 'Robot', score: 3, ranked: true, over: false, viewers: 1 }, 'joueur dans la liste « en direct »');
await ageLive(1);
await push({ p_score: 4, p_frames: [[1797324259356, 3, IMG], [1797324259456, 4, IMG]] });
r = await watch();
eq([r.live, r.score, r.seq, r.chunks.length, r.chunks[0].frames[1]], [true, 4, 1, 1, [1797324259456, 4, IMG]], 'spectateur : reçoit les images');
await push({ p_score: 5, p_frames: [[1, 5, IMG]] });
eq((await watch(1)).chunks, [], 'direct : envois trop rapprochés ignorés');
eq((await push({ p_score: 5, p_frames: [[1, 5, IMG]] })).skipped, true, 'direct : envoi ignoré signalé au joueur');
for (let k = 0; k < 3; k++) { await ageLive(1); await push({ p_score: 5 + k, p_frames: [[k, 5, IMG]] }); }
r = await watch(2);
eq(r.chunks.map((c) => c.seq), [3, 4], 'spectateur : seulement les images nouvelles, dans l\'ordre');
eq((await watch(0)).chunks.length, 4, 'premier appel : les dernières secondes');
eq((await watch(999)).chunks.length, 4, 'numéro trop grand : repart des dernières secondes');
await ageLive(1);
ok(!(await push({ p_score: 7, p_frames: [[1, 7, 'k,vp09.00.10.08,400,354;AAAA'], [2, 7, 'd;AAAA'], [3, 7, 'k,vp8,400,354;AAAA']] })).error, 'direct : vidéo acceptée');
eq((await push({ p_score: 8, p_over: true })).viewers, 1, 'fin de partie annoncée tout de suite');
eq((await watch(5)).over, true, 'spectateur : partie terminée');
eq((await push({ p_game: 'L2', p_score: 0 })).viewers, 1, 'nouvelle partie tout de suite après');
eq((await watch(5)).over, false, 'spectateur : nouvelle partie en cours');
for (const [a, re, label] of [
  [{ p_token: 'faux' }, /Session/, 'jeton faux'], [{ p_game: '' }, /invalide/, 'partie vide'], [{ p_score: 501 }, /invalide/, 'score impossible'],
  [{ p_frames: [[1, 1, 'data:image/svg+xml;base64,AAAA']] }, /Images/, 'image SVG'], [{ p_frames: [[1, 1, 'javascript:alert(1)']] }, /Images/, 'pas une image'],
  [{ p_frames: [[1, 1]] }, /Images/, 'image absente'], [{ p_frames: { a: 1 } }, /Images/, 'pas une liste'], [{ p_frames: [[1, 1, 'k,<b>,400,354;AAAA']] }, /Images/, 'codec inconnu'], [{ p_frames: [[1, 1, 'd;<script>']] }, /Images/, 'vidéo mal formée'],
  [{ p_frames: Array(61).fill([1, 1, IMG]) }, /Images/, 'trop d\'images'],
  [{ p_frames: [[1, 1, 'data:image/webp;base64,' + 'A'.repeat(40001)]] }, /Images/, 'image trop lourde'],
]) { r = await push(a); ok(r.error && r.status === 400 && re.test(r.message), 'direct refusé : ' + label, r); }
r = await watch(0, 'X!'); ok(r.error && r.status === 400, 'identifiant de spectateur invalide', r);
r = await rpc('live_watch', { p_name: 'Personne', p_viewer: 'spectateur1', p_after: 0 }); ok(r.error && /inconnu/.test(r.message), 'regarder un joueur inconnu', r);
for (let k = 0; k < 60; k++) await watch(0, 'foule' + String(k).padStart(6, '0'));
eq((await watch(0)).viewers <= 50, true, '50 spectateurs au plus par joueur');
await su(`update public.live_viewers set seen_at = now() - interval '9 seconds'`);
await ageLive(1);
const chunks = async () => (await su('select count(*)::int n from public.live_chunks')).rows[0].n;
ok(await chunks() > 0, 'images présentes pendant le direct');
eq((await push({ p_game: 'L2', p_frames: [[1, 1, IMG]] })).viewers, 0, 'spectateurs partis : le joueur n\'envoie plus d\'images');
eq(await chunks(), 0, 'personne ne regarde : aucune image gardée');
await watch(0); await ageLive(1); await push({ p_game: 'L2', p_frames: [[1, 1, IMG]] });
eq(await chunks(), 1, 'image du direct présente tant qu\'on regarde');
await su(`update public.live_chunks set created_at = now() - interval '11 seconds'`);
await su(`update public.live_viewers set seen_at = now() - interval '31 seconds'`);
await rows('select * from public.get_live()');
eq([await chunks(), (await su('select count(*)::int n from public.live_viewers')).rows[0].n], [0, 0], 'une visite de la page efface les images et spectateurs restants');
await ageLive(13);
eq((await rows('select * from public.get_live()')).length, 0, 'plus de nouvelles depuis 12 s : retiré du direct');

// -------------------------------------------------------------- placement --
for (const [avg, e] of [[15, 1000], [12, 700], [14.3, 900], [14.5, 1000], [14.4, 900], [16, 1100], [5, 300], [8, 300], [8.6, 400], [23, 1800], [40, 1800]]) {
  eq((await rows('select public.elo_placement($1) e', [avg]))[0].e, e, `placement : moyenne ${avg} -> ${e}`);
}
// Chaque palier de la Grille : la moyenne au milieu de sa zone blanche redonne ce palier.
eq((await rows(`select count(*)::int n from generate_series(300, 1800, 100) e where public.elo_placement(public.zone_start(e) + 1) <> e`))[0].n, 0, 'placement cohérent avec les zones blanches de 300 à 1800');
TOK.Neo = (await rpc('login', { p_name: 'Neo', p_pin: '1515' })).token;
TOK.Vet = (await rpc('login', { p_name: 'Vet', p_pin: '1616' })).token;
await sub(TOK.Vet, { p_score: 17, p_duration_ms: 20000, p_client_id: 'vet1' }); // joue avant l'arrivée du placement
await ageGames('Vet', 3600);
await placementFrom((await su(`select (now() - interval '30 minutes')::text t`)).rows[0].t);
const player = async (n) => (await rows('select * from public.get_leaderboard() where name = $1', [n]))[0];
eq([(await player('Neo')).placement, (await player('Vet')).placement], [0, null], 'saison déjà commencée : placement pour les nouveaux, pas pour ceux qui ont déjà joué');
r = await sub(TOK.Vet, { p_score: 17, p_duration_ms: 20000, p_client_id: 'vet2' });
eq([r.placement, r.delta > 0], [null, true], 'ancien joueur : partie normale');
// 10 parties comptées (moyenne 14,3) avec des parties de 0 à 4 pommes au milieu
let pn = 0, k = 0; const neoScores = [14, 3, 15, 20, 0, 8, 14, 14, 18, 4, 12, 14, 14]; // 10 comptées, total 143
for (const sc of neoScores) {
  await su(`update public.games set inserted_at = inserted_at - interval '2 seconds', created_at = created_at - interval '61 seconds' where player_id = (select id from public.players where name = 'Neo')`);
  r = await sub(TOK.Neo, { p_score: sc, p_duration_ms: 60000, p_client_id: 'neo' + (++k) });
  if (sc >= 5) pn++;
  if (k === 2) eq([r.placement, r.delta, r.elo, r.rank], [null, 0, 1000, null], 'placement : 3 pommes, partie non comptée');
  if (pn === 9 && sc >= 5) {
    eq([r.placement, r.delta, r.elo, r.rank], [9, 0, 1000, null], 'placement 9/10 : elo pas encore fixé');
    const l9 = await rows('select name, placement from public.get_leaderboard()');
    ok(l9.findIndex((x) => x.name === 'Neo') > l9.findIndex((x) => x.name === 'Vet'), 'joueur en placement après les joueurs classés');
  }
}
eq([r.placement, Number(r.placement_avg), r.delta, r.elo, typeof r.rank], [10, 14.3, 0, 900, 'number'], '10e partie : moyenne 14,3 -> 900 elo');
const dupN = await sub(TOK.Neo, { p_score: 14, p_duration_ms: 60000, p_client_id: 'neo13' });
eq([dupN.duplicate, dupN.placement, Number(dupN.placement_avg), dupN.elo], [true, 10, 14.3, 900], 'renvoi de la 10e partie : même résultat');
let ne = await player('Neo');
eq([ne.elo, Number(ne.games), Number(ne.avg_score), ne.best, Number(ne.delta_24h), ne.last_delta, ne.placement, Number(ne.playtime_ms)], [900, 10, 14.3, 20, 0, null, null, 13 * 60000],
  'statistiques : parties de 0 à 4 pommes exclues, temps de jeu complet');
await ageGames('Neo', 61);
r = await sub(TOK.Neo, { p_score: 20, p_duration_ms: 60000, p_client_id: 'neo-a' });
const gain = r.delta;
eq([r.placement, gain > 0, r.elo], [null, true, 900 + gain], '11e partie : barème normal à partir de 900');
ne = await player('Neo');
eq([Number(ne.delta_24h), ne.last_delta], [gain, gain], 'variation 24 h depuis l\'elo de placement');
await su('select public.recompute_elo()');
eq((await player('Neo')).elo, 900 + gain, 'recalcul : placement rejoué à l\'identique');
eq((await rows(`select placement from public.get_player_history('Neo')`)).map((x) => x.placement), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, null], 'historique : parties de placement numérotées');
await su(`update public.players set is_admin = true where name = 'Boss'`);
TOK.Boss = (await rpc('login', { p_name: 'Boss', p_pin: '1313' })).token;
// L'admin supprime une partie de placement : la 11e devient la 10e, l'elo de départ est recalculé.
const gid = (await su(`select id from public.games where client_id = 'neo4'`)).rows[0].id;
await rpc('admin_delete_game', { p_token: TOK.Boss, p_game_id: gid });
eq([(await player('Neo')).elo, (await player('Neo')).placement], [900, null], 'suppression d\'une partie de placement : elo de départ recalculé (143/10)');
// Ajustement de l'admin pendant le placement : ajouté à l'elo de départ.
TOK.Adj = (await rpc('login', { p_name: 'Ajuste', p_pin: '1717' })).token;
for (let i = 0; i < 10; i++) {
  await su(`update public.games set inserted_at = inserted_at - interval '2 seconds', created_at = created_at - interval '61 seconds' where player_id = (select id from public.players where name = 'Ajuste')`);
  if (i === 4) { await rpc('admin_adjust_elo', { p_token: TOK.Boss, p_name: 'Ajuste', p_delta: -50 }); eq((await player('Ajuste')).placement, 4, 'ajustement admin : ne compte pas comme une partie');
    await su(`update public.games set inserted_at = inserted_at - interval '2 seconds', created_at = created_at - interval '61 seconds' where player_id = (select id from public.players where name = 'Ajuste')`); }
  r = await sub(TOK.Adj, { p_score: 12, p_duration_ms: 60000, p_client_id: 'adj' + i });
}
eq(r.elo, 650, 'ajustement admin pendant le placement : 700 - 50');
await su('select public.recompute_elo()');
eq((await player('Ajuste')).elo, 650, 'même résultat après recalcul');
// Nouvelle saison : joueurs non placés hors archive, placement pour tous.
TOK.Mi = (await rpc('login', { p_name: 'Moitie', p_pin: '1818' })).token;
await sub(TOK.Mi, { p_score: 20, p_duration_ms: 20000, p_client_id: 'mi1' });
await rpc('admin_new_season', { p_token: TOK.Boss, p_name: 'Saison 3' });
const a2 = await rows(`select * from public.get_season_standings(array['Saison 2'])`);
ok(a2.some((x) => x.name === 'Ajuste' && x.elo === 650) && !a2.some((x) => x.name === 'Moitie'), 'archive : seulement les joueurs placés', a2);
ok((await rows('select placement from public.get_leaderboard()')).every((x) => x.placement === 0), 'nouvelle saison : 10 parties de placement pour tous');
await ageGames('Vet', 61);
eq((await sub(TOK.Vet, { p_score: 17, p_duration_ms: 20000, p_client_id: 'vet3' })).placement, 1, 'nouvelle saison : les anciens joueurs repassent par le placement');

console.log(`\n${pass} PASS, ${fail} FAIL`);
await db.close();
process.exit(fail ? 1 : 0);
