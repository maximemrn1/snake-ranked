-- ============================================================================
--  Snake Ranked — recettes d'administration
--  À utiliser dans Supabase > SQL Editor (connecté en propriétaire du projet).
--
--  MODE D'EMPLOI
--   * Copiez UN SEUL bloc (de sa ligne « -- ===== [nom] » jusqu'au bloc suivant)
--     dans une nouvelle requête, puis cliquez sur Run.
--   * Remplacez les valeurs marquées  <<< À REMPLACER  (en gardant les
--     apostrophes) : 'PSEUDO', 'NOUVEAU_PSEUDO', 'NOUVEAU_CODE', 'ID_PARTIE',
--     'CORRECTION', 'DEBUT', 'FIN', 'NOM_SAISON'.
--     Si vous oubliez de remplacer une valeur, le bloc s'arrête sur une erreur
--     sans rien modifier.
--   * Les dates sont en heure de Paris, au format 'AAAA-MM-JJ HH:MM'.
--   * Après toute suppression ou correction de partie, l'elo de tout le monde
--     est recalculé avec public.recompute_elo() : chaque joueur repart de 1000
--     et on rejoue ses parties dans l'ordre (plancher à 0).
--     => Modifier players.elo à la main ne sert à rien : le prochain recalcul
--        l'écrase. Utilisez le bloc [ajuster-elo] à la place.
--   * Les blocs qui modifient des données sont des blocs « do $$ … $$ » :
--     ils s'exécutent en entier ou pas du tout.
-- ============================================================================


-- ===== [joueurs]
-- Liste des joueurs : elo, nombre de parties, meilleur score, dernière partie.
-- À utiliser pour avoir une vue d'ensemble ou retrouver l'orthographe d'un pseudo.
select p.id,
       p.name,
       p.elo,
       count(g.id) filter (where g.ranked and g.score >= 5) as parties,   -- 0 à 4 pommes : non comptées
       count(g.id) filter (where not g.ranked)           as entrainements,
       coalesce(max(g.score) filter (where g.ranked), 0) as meilleur,
       round(avg(g.score) filter (where g.ranked and g.score >= 5), 1) as moyenne,
       round(coalesce(sum(g.duration_ms), 0) / 60000.0)  as temps_de_jeu_min,
       max(g.created_at) at time zone 'Europe/Paris'     as derniere_partie,
       p.created_at at time zone 'Europe/Paris'          as inscrit_le
from public.players p
left join public.games g on g.player_id = p.id
group by p.id
order by p.elo desc, p.name;


-- ===== [dernieres-parties]
-- Les 50 dernières parties avec leur id (nécessaire pour [supprimer-partie]).
-- Les lignes dont client_id commence par 'admin-' sont des ajustements manuels.
select g.id,
       p.name,
       g.score,
       g.delta,
       g.elo_after,
       g.quit                                   as abandon,
       g.ranked                                 as classee,
       round(g.duration_ms / 1000.0)            as duree_s,
       g.created_at at time zone 'Europe/Paris' as jouee_le,
       g.client_id
from public.games g
join public.players p on p.id = g.player_id
order by g.created_at desc, g.id desc
limit 50;


-- ===== [supprimer-partie]
-- Supprime UNE partie (score bidon, bug…) grâce à son id, puis recalcule l'elo.
-- Récupérez l'id avec [dernieres-parties].
do $$
declare
  v_id   bigint := 'ID_PARTIE';   -- <<< À REMPLACER (ex. '123')
  v_game public.games;
begin
  delete from public.games where id = v_id returning * into v_game;
  if not found then
    raise exception 'Aucune partie avec l''id %', v_id;
  end if;
  perform public.recompute_elo();
  raise notice 'Partie % supprimée (score %), elo recalculé', v_id, v_game.score;
end $$;


-- ===== [nettoyer-triche]
-- Supprime toutes les parties d'un joueur entre deux dates (heure de Paris),
-- par exemple après une triche, puis recalcule l'elo.
-- Conseil : regardez d'abord [dernieres-parties] pour choisir les bornes.
do $$
declare
  v_pseudo text      := 'PSEUDO';   -- <<< À REMPLACER
  v_debut  timestamp := 'DEBUT';    -- <<< À REMPLACER (ex. '2026-12-10 21:00', inclus)
  v_fin    timestamp := 'FIN';      -- <<< À REMPLACER (ex. '2026-12-10 23:30', inclus)
  v_pid    bigint;
  v_nb     integer;
begin
  select id into v_pid from public.players where lower(name) = lower(trim(v_pseudo));
  if not found then
    raise exception 'Joueur inconnu : %', v_pseudo;
  end if;
  if v_fin < v_debut then
    raise exception 'La date de fin est avant la date de début';
  end if;
  delete from public.games
   where player_id = v_pid
     and created_at >= v_debut at time zone 'Europe/Paris'
     and created_at <= v_fin   at time zone 'Europe/Paris';
  get diagnostics v_nb = row_count;
  if v_nb = 0 then
    raise exception 'Aucune partie de % entre % et %', v_pseudo, v_debut, v_fin;
  end if;
  perform public.recompute_elo();
  raise notice '% partie(s) de % supprimée(s), elo recalculé', v_nb, v_pseudo;
end $$;


-- ===== [renommer-joueur]
-- Change le pseudo d'un joueur (ses parties et son elo sont conservés).
-- Refuse si le nouveau pseudo est déjà pris (majuscules/minuscules confondues).
-- Le joueur devra se reconnecter avec son nouveau pseudo (même code secret).
do $$
declare
  v_pseudo  text := 'PSEUDO';          -- <<< À REMPLACER (pseudo actuel)
  v_nouveau text := 'NOUVEAU_PSEUDO';  -- <<< À REMPLACER
  v_pid     bigint;
begin
  v_nouveau := trim(v_nouveau);
  select id into v_pid from public.players where lower(name) = lower(trim(v_pseudo));
  if not found then
    raise exception 'Joueur inconnu : %', v_pseudo;
  end if;
  if v_nouveau !~ '^[[:alnum:] _.\-]{2,20}$' then
    raise exception 'Pseudo invalide (2 à 20 caractères : lettres, chiffres, espace, _ . -)';
  end if;
  if exists (select 1 from public.players where lower(name) = lower(v_nouveau) and id <> v_pid) then
    raise exception 'Le pseudo % est déjà pris', v_nouveau;
  end if;
  update public.players set name = v_nouveau where id = v_pid;
  raise notice '% s''appelle maintenant %', v_pseudo, v_nouveau;
end $$;


-- ===== [reset-code-secret]
-- Le joueur a oublié son code secret (ou s'est fait bloquer) : on lui en donne
-- un nouveau, à lui transmettre en privé. Remet aussi à zéro les éventuels
-- compteurs d'essais ratés / blocages (colonnes détectées automatiquement)
-- et déconnecte tous ses appareils (il devra se reconnecter avec le nouveau code).
do $$
declare
  v_pseudo text := 'PSEUDO';        -- <<< À REMPLACER
  v_code   text := 'NOUVEAU_CODE';  -- <<< À REMPLACER (4 caractères minimum)
  v_pid    bigint;
  c        record;
begin
  select id into v_pid from public.players where lower(name) = lower(trim(v_pseudo));
  if not found then
    raise exception 'Joueur inconnu : %', v_pseudo;
  end if;
  if length(v_code) < 4 or v_code = 'NOUVEAU' || '_CODE' then
    raise exception 'Choisissez un vrai code secret (4 caractères minimum)';
  end if;
  update public.players
     set pin_hash = extensions.crypt(v_code, extensions.gen_salt('bf'))
   where id = v_pid;
  delete from public.sessions where player_id = v_pid;   -- déconnecte tous ses appareils
  -- Colonnes anti-force-brute (si elles existent) : retour à leur valeur par défaut.
  for c in
    select column_name from information_schema.columns
     where table_schema = 'public' and table_name = 'players'
       and column_name not in ('id', 'name', 'pin_hash', 'elo', 'created_at')
       and column_name ~* '(fail|attempt|tries|lock|block|throttle|until)'
  loop
    execute format('update public.players set %I = default where id = $1', c.column_name) using v_pid;
    raise notice 'Colonne % remise à zéro', c.column_name;
  end loop;
  raise notice 'Code secret de % changé', v_pseudo;
end $$;


-- ===== [supprimer-joueur]
-- Supprime définitivement un joueur ET toutes ses parties (irréversible).
-- L'elo des autres joueurs n'est pas affecté.
do $$
declare
  v_pseudo text := 'PSEUDO';   -- <<< À REMPLACER
  v_pid    bigint;
  v_nb     bigint;
begin
  select id into v_pid from public.players where lower(name) = lower(trim(v_pseudo));
  if not found then
    raise exception 'Joueur inconnu : %', v_pseudo;
  end if;
  select count(*) into v_nb from public.games where player_id = v_pid;
  delete from public.players where id = v_pid;   -- les parties suivent (on delete cascade)
  raise notice 'Joueur % supprimé avec ses % partie(s)', v_pseudo, v_nb;
end $$;


-- ===== [ajuster-elo]
-- Corrige l'elo d'un joueur de +N / -N points.
-- Pourquoi pas un simple « update players set elo = … » ? Parce que le
-- recalcul (recompute_elo) rejoue les parties et écraserait la modification.
-- On ajoute donc une « partie d'ajustement » : score 0, delta = la correction,
-- client_id 'admin-…'. Elle survit aux recalculs et apparaît dans
-- l'historique du joueur (score 0). Pour l'annuler : [annuler-ajustements].
do $$
declare
  v_pseudo     text    := 'PSEUDO';      -- <<< À REMPLACER
  v_correction integer := 'CORRECTION';  -- <<< À REMPLACER (ex. '50' ou '-30')
  v_pid        bigint;
  v_elo        integer;
begin
  select id, elo into v_pid, v_elo from public.players where lower(name) = lower(trim(v_pseudo));
  if not found then
    raise exception 'Joueur inconnu : %', v_pseudo;
  end if;
  if v_correction = 0 then
    raise exception 'Correction nulle : rien à faire';
  end if;
  insert into public.games (player_id, score, delta, elo_after, duration_ms, quit, client_id)
  values (v_pid, 0, v_correction, greatest(public.elo_min(), v_elo + v_correction), null, false,
          'admin-' || to_char(clock_timestamp(), 'YYYYMMDD-HH24MISS-US'));
  perform public.recompute_elo();
  select elo into v_elo from public.players where id = v_pid;
  raise notice 'Elo de % corrigé de %, nouvel elo : %', v_pseudo, v_correction, v_elo;
end $$;


-- ===== [annuler-ajustements]
-- Supprime toutes les parties d'ajustement manuel (client_id 'admin-…')
-- d'un joueur, puis recalcule l'elo.
do $$
declare
  v_pseudo text := 'PSEUDO';   -- <<< À REMPLACER
  v_pid    bigint;
  v_nb     integer;
begin
  select id into v_pid from public.players where lower(name) = lower(trim(v_pseudo));
  if not found then
    raise exception 'Joueur inconnu : %', v_pseudo;
  end if;
  delete from public.games where player_id = v_pid and client_id like 'admin-%';
  get diagnostics v_nb = row_count;
  perform public.recompute_elo();
  raise notice '% ajustement(s) de % annulé(s)', v_nb, v_pseudo;
end $$;


-- ===== [recalculer-elo]
-- Recalcule l'elo de tout le monde à partir des parties (sans rien supprimer).
-- Utile après une modification manuelle de la table games.
select public.recompute_elo();


-- ===== [nouvelle-saison]
-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!
-- !!  ATTENTION : NOUVELLE SAISON = TOUTES LES PARTIES SONT SUPPRIMÉES        !!
-- !!  et tous les joueurs repartent à 1000. Le classement final est d'abord   !!
-- !!  archivé dans public.seasons_archive (voir [saison-classement]), mais    !!
-- !!  l'historique partie par partie est PERDU. Faites un export (Table       !!
-- !!  Editor > games > Export CSV) avant si vous voulez le garder.            !!
-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!
-- Les joueurs et leurs codes secrets sont conservés.
-- Tout se passe dans une transaction : en cas d'erreur, rien n'est modifié.
-- (Si l'éditeur affiche ensuite « current transaction is aborted », lancez
--  simplement « rollback; » seul.)
begin;

create table if not exists public.seasons_archive (
  id           bigint generated always as identity primary key,
  season       text not null,
  rank         integer not null,
  name         text not null,
  elo          integer not null,
  games        integer not null,
  best         integer not null,
  archived_at  timestamptz not null default now()
);
create index if not exists seasons_archive_season_idx on public.seasons_archive (lower(season), rank);
-- Archive privée : invisible depuis le site (clé anon).
alter table public.seasons_archive enable row level security;
revoke all on public.seasons_archive from anon, authenticated;

do $$
declare
  v_saison text := 'NOM_SAISON';   -- <<< À REMPLACER (ex. 'Saison 1 — automne 2026')
  v_nb     integer;
begin
  v_saison := trim(v_saison);
  if v_saison = '' or v_saison = 'NOM' || '_SAISON' then
    raise exception 'Donnez un nom à la saison';
  end if;
  if exists (select 1 from public.seasons_archive where lower(season) = lower(v_saison)) then
    raise exception 'La saison % est déjà archivée : choisissez un autre nom', v_saison;
  end if;

  insert into public.seasons_archive (season, rank, name, elo, games, best)
  select v_saison,
         rank() over (order by p.elo desc, coalesce(max(g.score), 0) desc),
         p.name, p.elo, count(g.id) filter (where g.score >= 5), coalesce(max(g.score), 0)
  from public.players p
  left join public.games g on g.player_id = p.id and g.ranked
  group by p.id;
  get diagnostics v_nb = row_count;

  delete from public.games where true;
  update public.players set elo = 1000 where true;
  raise notice 'Saison % archivée (% joueurs), nouvelle saison lancée', v_saison, v_nb;
end $$;

commit;


-- ===== [saisons-liste]
-- Liste des saisons archivées avec leur champion.
select a.season                                        as saison,
       min(a.archived_at) at time zone 'Europe/Paris'  as archivee_le,
       count(*)                                        as joueurs,
       sum(a.games)                                    as parties,
       string_agg(a.name, ', ') filter (where a.rank = 1) as champion,
       max(a.elo)                                      as elo_champion
from public.seasons_archive a
group by a.season
order by min(a.archived_at) desc;


-- ===== [saison-classement]
-- Classement final d'une saison archivée.
select a.rank as rang, a.name as joueur, a.elo, a.games as parties, a.best as meilleur
from public.seasons_archive a
where lower(a.season) = lower(trim('NOM_SAISON'))   -- <<< À REMPLACER
order by a.rank, a.name;


-- ===== [stats-par-jour]
-- Activité des 60 derniers jours (heure de Paris) : parties, joueurs, scores.
select (g.created_at at time zone 'Europe/Paris')::date as jour,
       count(*)                                         as parties,
       count(distinct g.player_id)                      as joueurs,
       round(avg(g.score), 1)                           as score_moyen,
       max(g.score)                                     as meilleur_score,
       count(*) filter (where g.quit)                   as abandons,
       round(sum(g.duration_ms) / 60000.0)              as minutes_jouees
from public.games g
where g.created_at > now() - interval '60 days'
  and g.ranked
  and coalesce(g.client_id, '') not like 'admin-%'
group by 1
order by 1 desc;


-- ===== [stats-meilleurs-scores]
-- Les 20 meilleurs scores de tous les temps (saison en cours).
select rank() over (order by g.score desc)    as rang,
       p.name                                  as joueur,
       g.score,
       round(g.duration_ms / 1000.0)           as duree_s,
       g.created_at at time zone 'Europe/Paris' as jouee_le,
       g.id
from public.games g
join public.players p on p.id = g.player_id
where g.ranked and coalesce(g.client_id, '') not like 'admin-%'
order by g.score desc, g.created_at
limit 20;
