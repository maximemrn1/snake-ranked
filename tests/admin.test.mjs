// Test des recettes d'administration (admin.sql) sur une base PGlite.
// Lancer : node tests/admin.test.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const schemaSql = readFileSync(join(root, 'supabase.sql'), 'utf8');
const adminSql = readFileSync(join(root, 'admin.sql'), 'utf8');

let failures = 0;
let passes = 0;
function check(cond, label, extra) {
  if (cond) { passes++; console.log('PASS', label); }
  else { failures++; console.log('FAIL', label, extra !== undefined ? JSON.stringify(extra) : ''); }
}

// ---------------------------------------------------- découpage des blocs ----
const blocks = {};
{
  const re = /^-- ===== \[([a-z0-9-]+)\]\s*$/gm;
  const marks = [...adminSql.matchAll(re)];
  marks.forEach((m, i) => {
    const end = i + 1 < marks.length ? marks[i + 1].index : adminSql.length;
    blocks[m[1]] = adminSql.slice(m.index, end);
  });
}
const expectedBlocks = [
  'joueurs', 'dernieres-parties', 'supprimer-partie', 'nettoyer-triche', 'renommer-joueur',
  'reset-code-secret', 'supprimer-joueur', 'ajuster-elo', 'annuler-ajustements', 'recalculer-elo',
  'nouvelle-saison', 'saisons-liste', 'saison-classement', 'stats-par-jour', 'stats-meilleurs-scores',
];
for (const b of expectedBlocks) check(b in blocks, `bloc [${b}] présent`);

const PLACEHOLDERS = ['PSEUDO', 'NOUVEAU_PSEUDO', 'NOUVEAU_CODE', 'ID_PARTIE', 'CORRECTION', 'DEBUT', 'FIN', 'NOM_SAISON'];
function fill(name, values = {}, { raw = false } = {}) {
  let sql = blocks[name];
  if (!sql) throw new Error(`bloc ${name} introuvable`);
  for (const [k, v] of Object.entries(values)) {
    const token = `'${k}'`;
    if (!sql.includes(token)) throw new Error(`placeholder ${token} absent du bloc ${name}`);
    sql = sql.split(token).join(`'${String(v).replace(/'/g, "''")}'`);
  }
  if (raw) return sql;   // placeholders volontairement laissés (test de sécurité)
  // On ignore les commentaires pour vérifier qu'il ne reste aucun placeholder.
  const code = sql.replace(/--.*$/gm, '');
  for (const p of PLACEHOLDERS) {
    if (code.includes(`'${p}'`)) throw new Error(`placeholder '${p}' non remplacé dans ${name}`);
  }
  return sql;
}

// ------------------------------------------------------------ base PGlite ----
const db = new PGlite({ extensions: { pgcrypto } });
await db.exec(`create schema if not exists extensions; create role anon; create role authenticated;`);
await db.exec(schemaSql);

async function run(name, values) {
  const res = await db.exec(fill(name, values));
  return res[res.length - 1]?.rows ?? [];
}
async function runFails(name, values, label, pattern, opts) {
  try {
    await db.exec(fill(name, values, opts));
    check(false, label, 'aucune erreur');
  } catch (e) {
    check(!pattern || pattern.test(e.message), label, e.message);
  }
  await db.exec('rollback').catch(() => {});
}
async function q(sql, params) { return (await db.query(sql, params)).rows; }
async function asAnon(sql, params) {
  await db.exec('set role anon');
  try { return (await db.query(sql, params)).rows; }
  finally { await db.exec('reset role'); }
}
async function elo(name) {
  const r = await q('select elo from public.players where lower(name) = lower($1)', [name]);
  return r[0]?.elo;
}
async function eloAfterConsistent() {
  // elo_after doit refléter la relecture des deltas depuis 1000 (plancher 0).
  const games = await q('select player_id, delta, elo_after from public.games order by player_id, created_at, id');
  let pid = null, e = 0;
  for (const g of games) {
    if (g.player_id !== pid) { pid = g.player_id; e = 1000; }
    e = Math.max(0, e + g.delta);
    if (e !== g.elo_after) return false;
  }
  const players = await q(`select p.elo, (select elo_after from public.games g where g.player_id = p.id
                            order by created_at desc, id desc limit 1) as last from public.players p`);
  return players.every((p) => p.elo === (p.last ?? 1000));
}

// Placement coupé : ces tests suivent l'elo partie par partie (placement testé dans sql.test.mjs).
await db.exec(`update public.seasons set placement_from = 'infinity' where ended_at is null`);
// ------------------------------------------------------- jeu de données ----
const PINS = { alice: '1234', bob: '5678', carol: '0000', dave: '4321' };
const TOKENS = {};   // jeton de session renvoyé par login, utilisé par submit_game
for (const [n, pin] of Object.entries(PINS)) {
  const [r] = await asAnon('select public.login($1, $2) as j', [n, pin]);
  TOKENS[n] = r.j.token;
}

let seq = 0;
async function play(name, score, at) {
  const cid = `test-${++seq}`;
  const apples = Array.from({ length: score }, (_, k) => Math.round((k + 1) * 100000 / score));
  const [r] = await asAnon('select public.submit_game(p_token => $1, p_score => $2, p_duration_ms => $3, p_client_id => $4, p_apples => $5, p_board => 10, p_inputs => $6) as j', [TOKENS[name], score, 100000, cid, apples, { n: score * 2, ups: score * 2, holds: [] }]);
  if (!r.j || r.j.duplicate !== false) throw new Error(`submit_game a échoué : ${JSON.stringify(r.j)}`);
  // Contourne la limite d'1 partie/seconde : on recule la date (superuser).
  await db.query('update public.games set created_at = $1, inserted_at = $1 where client_id = $2', [at, cid]);
  return cid;
}
const t = (d, hm) => `2026-12-${d} ${hm}:00+00`;
await play('alice', 40, t('01', '12:00'));   // +60
await play('alice', 25, t('01', '12:05'));   // +20
await play('alice', 3,  t('01', '12:10'));   //   0
await play('alice', 12, t('02', '12:00'));   //  -5  => 1075
await play('bob', 30, t('01', '13:00'));     // +40
await play('bob', 30, t('02', '13:00'));     // +40
await play('bob', 50, t('03', '13:00'));     // +80  => 1160
await play('carol', 8,  t('05', '10:00'));   // -10
await play('carol', 22, t('05', '10:05'));   // +10
await play('carol', 150, t('10', '20:00'));  // triche +280 (150 = score max accepté)
await play('carol', 150, t('10', '20:05'));  // triche +280 => 1560
await play('dave', 36, t('04', '09:00'));    // +50  => 1050
// On recalcule pour que elo_after suive l'ordre chronologique « truqué ».
await db.exec('select public.recompute_elo()');

check((await elo('alice')) === 1117 && (await elo('bob')) === 1259 && (await elo('carol')) === 1562 && (await elo('dave')) === 1070,
  'données de départ', await q('select name, elo from public.players order by id'));

// ------------------------------------------------------------- lectures ----
{
  const rows = await run('joueurs');
  check(rows.length === 4, '[joueurs] 4 joueurs', rows.length);
  check(rows[0].name === 'carol' && rows[0].elo === 1562 && Number(rows[0].parties) === 4 && rows[0].meilleur === 150,
    '[joueurs] carol en tête avec 4 parties', rows[0]);
  const dave = rows.find((r) => r.name === 'dave');
  check(dave && Number(dave.parties) === 1 && dave.meilleur === 36, '[joueurs] stats de dave', dave);
}
{
  const rows = await run('dernieres-parties');
  check(rows.length === 12, '[dernieres-parties] 12 parties', rows.length);
  check(rows[0].name === 'carol' && rows[0].score === 150 && rows[0].id != null, '[dernieres-parties] la plus récente en premier', rows[0]);
}

// ---------------------------------------------------- supprimer-partie ----
{
  await runFails('supprimer-partie', {}, '[supprimer-partie] placeholder oublié => erreur', /bigint|ID_PARTIE/i, { raw: true });
  await runFails('supprimer-partie', { ID_PARTIE: 999999 }, '[supprimer-partie] id inconnu => erreur', /Aucune partie/);
  const [g] = await q(`select g.id from public.games g join public.players p on p.id = g.player_id
                       where p.name = 'alice' and g.score = 40`);
  await run('supprimer-partie', { ID_PARTIE: g.id });
  check((await q('select 1 from public.games where id = $1', [g.id])).length === 0, '[supprimer-partie] partie supprimée');
  check((await elo('alice')) === 1014, '[supprimer-partie] elo d\'alice recalculé (1014)', await elo('alice'));
  check(await eloAfterConsistent(), '[supprimer-partie] elo_after cohérents');
}

// ----------------------------------------------------- nettoyer-triche ----
{
  // 20:00 et 20:05 UTC = 21:00 et 21:05 à Paris (UTC+1 en décembre).
  await runFails('nettoyer-triche', { PSEUDO: 'carol', DEBUT: '2026-12-10 20:00', FIN: '2026-12-10 20:59' },
    '[nettoyer-triche] mauvaise plage (UTC au lieu de Paris) => erreur', /Aucune partie/);
  await runFails('nettoyer-triche', { PSEUDO: 'inconnu', DEBUT: '2026-12-10 21:00', FIN: '2026-12-10 21:10' },
    '[nettoyer-triche] joueur inconnu => erreur', /Joueur inconnu/);
  await run('nettoyer-triche', { PSEUDO: 'Carol', DEBUT: '2026-12-10 21:00', FIN: '2026-12-10 21:10' });
  const left = await q(`select score from public.games g join public.players p on p.id = g.player_id where p.name = 'carol'`);
  check(left.length === 2 && left.every((r) => r.score < 150), '[nettoyer-triche] parties de triche supprimées', left);
  check((await elo('carol')) === 999, '[nettoyer-triche] elo de carol recalculé (999)', await elo('carol'));
  check((await elo('bob')) === 1259, '[nettoyer-triche] autres joueurs intacts');
  check(await eloAfterConsistent(), '[nettoyer-triche] elo_after cohérents');
}

// ----------------------------------------------------- renommer-joueur ----
{
  await runFails('renommer-joueur', { PSEUDO: 'bob', NOUVEAU_PSEUDO: 'ALICE' },
    '[renommer-joueur] pseudo déjà pris => erreur', /déjà pris/);
  await runFails('renommer-joueur', { PSEUDO: 'bob', NOUVEAU_PSEUDO: 'x' },
    '[renommer-joueur] pseudo invalide => erreur', /invalide/);
  await run('renommer-joueur', { PSEUDO: 'bob', NOUVEAU_PSEUDO: 'Bobby' });
  check((await q(`select 1 from public.players where name = 'Bobby'`)).length === 1, '[renommer-joueur] renommé en Bobby');
  check((await elo('Bobby')) === 1259, '[renommer-joueur] elo conservé');
  const r = await asAnon('select public.login($1, $2) as j', ['bobby', '5678']);
  check(r[0].j && r[0].j.elo === 1259 && r[0].j.created === false, '[renommer-joueur] connexion avec le nouveau pseudo', r[0].j);
  await run('renommer-joueur', { PSEUDO: 'bobby', NOUVEAU_PSEUDO: 'BOBBY' });
  check((await q(`select 1 from public.players where name = 'BOBBY'`)).length === 1, '[renommer-joueur] changement de casse autorisé');
}

// --------------------------------------------------- reset-code-secret ----
{
  // Colonnes anti-force-brute simulées si supabase.sql n'en a pas encore.
  const cols = (await q(`select column_name from information_schema.columns
                         where table_schema = 'public' and table_name = 'players'`)).map((r) => r.column_name);
  if (!cols.includes('failed_attempts')) await db.exec('alter table public.players add column failed_attempts integer not null default 0');
  if (!cols.includes('locked_until')) await db.exec('alter table public.players add column locked_until timestamptz');
  await db.exec(`update public.players set failed_attempts = 7, locked_until = now() + interval '1 hour' where name = 'alice'`);

  await runFails('reset-code-secret', { PSEUDO: 'alice', NOUVEAU_CODE: '12' }, '[reset-code-secret] code trop court => erreur', /4 caract/);
  await run('reset-code-secret', { PSEUDO: 'alice', NOUVEAU_CODE: 'nouveau1' });
  const [a] = await q(`select failed_attempts, locked_until from public.players where name = 'alice'`);
  check(a.failed_attempts === 0 && a.locked_until === null, '[reset-code-secret] compteurs remis à zéro', a);
  const ok = await asAnon('select public.login($1, $2) as j', ['alice', 'nouveau1']);
  check(ok[0].j && ok[0].j.name === 'alice', '[reset-code-secret] connexion avec le nouveau code');
  // Les anciennes sessions d'alice ont été supprimées ; celles des autres restent.
  let expired = false;
  try { await asAnon('select public.submit_game($1, 3, 10000, null, false) as j', [TOKENS.alice]); }
  catch (e) { expired = /Session expirée/.test(e.message); }
  check(expired, '[reset-code-secret] ancien jeton de session refusé');
  check((await q(`select count(*)::int n from public.sessions s join public.players p on p.id = s.player_id
                  where p.name = 'alice'`))[0].n === 1, '[reset-code-secret] seule la nouvelle session reste');
  check((await q(`select count(*)::int n from public.sessions s join public.players p on p.id = s.player_id
                  where p.name <> 'alice'`))[0].n > 0, '[reset-code-secret] sessions des autres joueurs conservées');
  TOKENS.alice = ok[0].j.token;
  // Code faux : exception (ancienne version) ou JSON d'erreur (version anti force brute).
  let refused = false;
  try {
    const [r] = await asAnon('select public.login($1, $2) as j', ['alice', '1234']);
    refused = !r.j || r.j.name !== 'alice';
  } catch { refused = true; }
  check(refused, '[reset-code-secret] ancien code refusé');
  PINS.alice = 'nouveau1';
  await db.exec(`update public.players set failed_attempts = 0, locked_until = null`);
}

// -------------------------------------------------- ajuster / annuler ----
{
  await runFails('ajuster-elo', { PSEUDO: 'dave' }, '[ajuster-elo] placeholder oublié => erreur', /integer|CORRECTION/i, { raw: true });
  await run('ajuster-elo', { PSEUDO: 'dave', CORRECTION: -30 });
  check((await elo('dave')) === 1040, '[ajuster-elo] dave 1070 - 30 = 1040', await elo('dave'));
  await db.exec('select public.recompute_elo()');
  check((await elo('dave')) === 1040, '[ajuster-elo] la correction survit au recalcul', await elo('dave'));
  await run('recalculer-elo');
  check((await elo('dave')) === 1040, '[recalculer-elo] ok');
  await run('ajuster-elo', { PSEUDO: 'dave', CORRECTION: '+100' });
  check((await elo('dave')) === 1140, '[ajuster-elo] deuxième ajustement (+100)', await elo('dave'));
  const lb = await asAnon('select * from public.get_leaderboard()');
  check(lb.find((r) => r.name === 'dave')?.elo === 1140, '[ajuster-elo] visible dans le classement');
  const adm = await q(`select count(*)::int n from public.games where client_id like 'admin-%'`);
  check(adm[0].n === 2, '[ajuster-elo] 2 parties admin-…', adm[0]);
  const stats = await run('stats-meilleurs-scores');
  check(stats.every((r) => r.score > 0 || r.joueur !== 'dave'), '[stats-meilleurs-scores] ajustements exclus');
  await run('annuler-ajustements', { PSEUDO: 'dave' });
  check((await elo('dave')) === 1070, '[annuler-ajustements] retour à 1070', await elo('dave'));
  check(await eloAfterConsistent(), '[ajuster-elo] elo_after cohérents');
}

// --------------------------------------------------------------- stats ----
{
  // On ramène quelques parties dans les 60 derniers jours relatifs à now().
  await db.exec(`update public.games set created_at = now() - (id || ' hours')::interval`);
  await db.exec('select public.recompute_elo()');
  const days = await run('stats-par-jour');
  const total = days.reduce((s, r) => s + Number(r.parties), 0);
  const nGames = (await q('select count(*)::int n from public.games'))[0].n;
  check(days.length >= 1 && total === nGames, '[stats-par-jour] total des parties', { total, nGames });
  const best = await run('stats-meilleurs-scores');
  check(best.length === nGames && best[0].score === 50 && best[0].joueur === 'BOBBY' && Number(best[0].rang) === 1,
    '[stats-meilleurs-scores] record de BOBBY (50)', best[0]);
}

// ---------------------------------------------------- supprimer-joueur ----
{
  await runFails('supprimer-joueur', { PSEUDO: 'personne' }, '[supprimer-joueur] joueur inconnu => erreur', /Joueur inconnu/);
  await run('supprimer-joueur', { PSEUDO: 'DAVE' });
  check((await q(`select 1 from public.players where name = 'dave'`)).length === 0, '[supprimer-joueur] dave supprimé');
  check((await q(`select count(*)::int n from public.games`))[0].n === 8, '[supprimer-joueur] ses parties aussi (8 restantes)');
}

// ----------------------------------------------------- nouvelle saison ----
{
  const before = await run('joueurs');
  await runFails('nouvelle-saison', {}, '[nouvelle-saison] nom oublié => erreur', /nom/, { raw: true });
  check((await q('select count(*)::int n from public.games'))[0].n === 8, '[nouvelle-saison] rien modifié après erreur');

  await run('nouvelle-saison', { NOM_SAISON: 'Saison 1' });
  const arch = await q('select * from public.seasons_archive order by rank, name');
  check(arch.length === 3, '[nouvelle-saison] 3 joueurs archivés', arch.length);
  const bob = arch.find((r) => r.name === 'BOBBY');
  check(bob && bob.rank === 1 && bob.elo === 1260 && bob.games === 3 && bob.best === 50 && bob.season === 'Saison 1',
    '[nouvelle-saison] archive de BOBBY', bob);
  const al = arch.find((r) => r.name === 'alice');
  const alBefore = before.find((r) => r.name === 'alice');
  check(al && al.elo === alBefore.elo && al.games === Number(alBefore.parties), '[nouvelle-saison] archive d\'alice', { al, alBefore });
  check((await q('select count(*)::int n from public.games'))[0].n === 0, '[nouvelle-saison] parties supprimées');
  check((await q('select count(*)::int n from public.players where elo <> 1000'))[0].n === 0, '[nouvelle-saison] elo remis à 1000');
  check((await q('select count(*)::int n from public.players'))[0].n === 3, '[nouvelle-saison] joueurs conservés');
  const relog = await asAnon('select public.login($1, $2) as j', ['alice', 'nouveau1']);
  check(relog[0].j.elo === 1000, '[nouvelle-saison] connexion toujours possible');

  const rls = await q(`select relrowsecurity from pg_class where oid = 'public.seasons_archive'::regclass`);
  check(rls[0].relrowsecurity === true, '[nouvelle-saison] RLS activé sur seasons_archive');
  let denied = false;
  try { await asAnon('select * from public.seasons_archive'); } catch { denied = true; }
  check(denied, '[nouvelle-saison] archive illisible pour anon');

  await runFails('nouvelle-saison', { NOM_SAISON: 'saison 1' }, '[nouvelle-saison] nom déjà utilisé => erreur', /déjà archivée/);
  check((await q('select count(*)::int n from public.seasons_archive'))[0].n === 3, '[nouvelle-saison] pas de doublon');

  // Deuxième saison : une partie puis archivage.
  await play('alice', 33, new Date(Date.now() - 60000).toISOString());
  await run('nouvelle-saison', { NOM_SAISON: 'Saison 2' });
  check((await q('select count(*)::int n from public.seasons_archive'))[0].n === 6, '[nouvelle-saison] saison 2 archivée');

  const seasons = await run('saisons-liste');
  check(seasons.length === 2 && seasons.some((s) => s.saison === 'Saison 1' && s.champion === 'BOBBY' && s.elo_champion === 1260),
    '[saisons-liste] 2 saisons, champion de la saison 1', seasons);
  const s2 = seasons.find((s) => s.saison === 'Saison 2');
  check(s2 && s2.champion === 'alice' && s2.elo_champion === 1050, '[saisons-liste] champion de la saison 2', s2);
  const cl = await run('saison-classement', { NOM_SAISON: ' SAISON 1 ' });
  check(cl.length === 3 && cl[0].joueur === 'BOBBY' && cl[0].rang === 1, '[saison-classement] classement saison 1', cl);
}

console.log(`\n${passes} PASS, ${failures} FAIL`);
await db.close();
process.exit(failures ? 1 : 0);
