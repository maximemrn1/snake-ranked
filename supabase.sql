-- ============================================================================
--  Snake Ranked — base de données Supabase
--  À coller en entier dans Supabase > SQL Editor > New query > Run.
--  Le script peut être relancé sans risque (il ne supprime aucune donnée).
--
--  Sécurité :
--   - les tables sont verrouillées (RLS + aucun droit pour anon/authenticated) ;
--     les clients passent uniquement par les fonctions RPC ci-dessous ;
--   - les fonctions « security definer » ont un search_path fixe ;
--   - les fonctions internes (_check_player, recompute_elo) ne sont pas
--     exécutables par anon / authenticated / public ;
--   - login(pseudo, code) renvoie un jeton de session aléatoire ; seul son
--     empreinte sha256 est stockée (table sessions). submit_game n'accepte que
--     ce jeton : le code secret ne circule qu'à la connexion ;
--   - 5 codes faux d'affilée => compte bloqué 30 s, puis 60 s, 120 s… (max 1 h)
--     tant que le joueur ne s'est pas reconnecté avec succès.
--
--  Erreurs : toutes les exceptions utilisent le code par défaut P0001, que
--  PostgREST renvoie en HTTP 400 (le client ne réessaie pas). Seul cas
--  particulier : code secret faux => login ne lève pas d'exception (sinon le
--  compteur d'essais ratés serait annulé avec la transaction) mais fixe
--  response.status = 400 et renvoie {code, message, details, hint}, exactement
--  comme une erreur PostgREST.
-- ============================================================================

create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

-- ============================================================================
--  RÉGLAGES DE L'ELO — modifie les valeurs ci-dessous puis relance ce fichier
--  (puis « select public.recompute_elo(); » pour recalculer tout l'historique).
-- ============================================================================
create or replace function public.elo_base()     returns numeric language sql immutable set search_path = '' as $$ select 1000::numeric $$;  -- ELO_BASE
create or replace function public.elo_alpha()    returns numeric language sql immutable set search_path = '' as $$ select 0.75::numeric  $$;  -- ALPHA
create or replace function public.elo_mult_min() returns numeric language sql immutable set search_path = '' as $$ select 0.45::numeric $$;  -- MULT_MIN
create or replace function public.elo_mult_max() returns numeric language sql immutable set search_path = '' as $$ select 1.75::numeric  $$;  -- MULT_MAX
create or replace function public.elo_min()      returns integer language sql immutable set search_path = '' as $$ select 100            $$;  -- ELO_MIN
-- Zone blanche mobile : à ELO_BASE, 0 point de ZONE_REF à ZONE_REF + LARGEUR - 1 (14 à 16 pommes).
-- Tous les PAS elo, la zone (et toute la lecture du barème) se décale d'une pomme, bornée [MIN, MAX].
create or replace function public.zone_ref()       returns integer language sql immutable set search_path = '' as $$ select 14  $$;  -- ZONE_BLANCHE_REF_DEBUT
create or replace function public.zone_width()     returns integer language sql immutable set search_path = '' as $$ select 3   $$;  -- ZONE_BLANCHE_LARGEUR
create or replace function public.zone_step()      returns integer language sql immutable set search_path = '' as $$ select 100 $$;  -- PAS_ELO_ZONE
create or replace function public.zone_start_min() returns integer language sql immutable set search_path = '' as $$ select 7   $$;  -- ZONE_BLANCHE_DEBUT_MIN
create or replace function public.zone_start_max() returns integer language sql immutable set search_path = '' as $$ select 22  $$;  -- ZONE_BLANCHE_DEBUT_MAX
-- Parties de placement en début de saison : leur moyenne de pommes fixe l'elo de départ (voir elo_placement).
create or replace function public.placement_games() returns integer language sql immutable set search_path = '' as $$ select 10 $$;  -- PARTIES_PLACEMENT
-- Largeur du terrain exigée en classé, en cases, mesurée dans l'image du jeu (petit = 10, normal = 17, grand = 24).
create or replace function public.ranked_board() returns integer language sql immutable set search_path = '' as $$ select 10             $$;  -- TERRAIN

-- ---------------------------------------------------------------- tables ----
create table if not exists public.players (
  id          bigint generated always as identity primary key,
  name        text not null,
  pin_hash    text not null,
  elo         integer not null default 1000,      -- tout le monde démarre à 1000
  created_at  timestamptz not null default now()
);
alter table public.players alter column elo set default 1000;
-- Anti force brute du code secret (ajouté sans toucher aux données existantes).
alter table public.players add column if not exists failed_attempts integer not null default 0;
alter table public.players add column if not exists locked_until    timestamptz;
alter table public.players add column if not exists lock_count      integer not null default 0;
alter table public.players add column if not exists avatar          text;   -- photo de profil (data URL)
alter table public.players add column if not exists is_admin        boolean not null default false;
-- Pseudos uniques sans tenir compte des majuscules.
create unique index if not exists players_name_key on public.players (lower(name));

create table if not exists public.games (
  id           bigint generated always as identity primary key,
  player_id    bigint not null references public.players(id) on delete cascade,
  score        integer not null check (score between 0 and 500),
  delta        integer not null,
  elo_after    integer not null,
  duration_ms  integer,
  quit         boolean not null default false,   -- partie interrompue (page fermée / rechargée)
  client_id    text unique,                      -- évite qu'une partie soit comptée deux fois
  created_at   timestamptz not null default now()
);
-- created_at = fin de la partie ; inserted_at = moment où le serveur l'a reçue.
alter table public.games add column if not exists inserted_at timestamptz not null default now();
-- ranked = false : partie d'entraînement (compte seulement dans le temps de jeu).
alter table public.games add column if not exists ranked boolean not null default true;
-- Anti-triche : moments (ms de jeu actif) où chaque pomme a été mangée, et signalement « à vérifier ».
alter table public.games add column if not exists apples integer[];
alter table public.games add column if not exists flag text;
alter table public.games add column if not exists board integer;   -- largeur mesurée du terrain (cases)
-- Anti-bot : relevé des touches de la partie, et motif si un script a joué (partie non classée, hors temps de jeu).
alter table public.games add column if not exists inputs jsonb;
alter table public.games add column if not exists bot text;
-- Placement : 1 à 10 pour les parties de placement de la saison, NULL pour les autres.
alter table public.games add column if not exists placement integer;
-- Saison : NULL = saison en cours ; sinon id de la saison terminée (les parties ne sont jamais effacées).
alter table public.games add column if not exists season_id bigint;

create table if not exists public.seasons (
  id          bigint generated always as identity primary key,
  name        text not null unique,
  started_at  timestamptz not null default now(),
  ended_at    timestamptz            -- NULL = saison en cours
);
-- Placement : concerne les joueurs dont la 1re partie comptée de la saison date d'après placement_from.
-- À l'installation sur une saison déjà commencée (valeur par défaut : maintenant), ceux qui y ont déjà
-- joué gardent leur elo. Les saisons suivantes commencent par le placement pour tout le monde (-infinity).
alter table public.seasons add column if not exists placement_from timestamptz not null default now();
-- Classements finaux des saisons terminées (table déjà créée par admin.sql le cas échéant).
create table if not exists public.seasons_archive (
  id          bigint generated always as identity primary key,
  season      text not null,
  rank        integer not null,
  name        text not null,
  elo         integer not null,
  games       integer not null,
  best        integer not null,
  archived_at timestamptz not null default now()
);
alter table public.seasons_archive add column if not exists avg_score numeric;
alter table public.seasons enable row level security;
alter table public.seasons_archive enable row level security;
revoke all on public.seasons, public.seasons_archive from public, anon, authenticated;
-- Saisons déjà archivées (ancien script admin.sql) : on les déclare terminées.
insert into public.seasons (name, started_at, ended_at)
select a.season, min(a.archived_at), max(a.archived_at) from public.seasons_archive a
where not exists (select 1 from public.seasons s where s.name = a.season)
group by a.season;
-- Toujours une saison en cours.
insert into public.seasons (name, placement_from)
select 'Saison ' || (count(*) + 1),
       case when exists (select 1 from public.games where season_id is null) then now() else '-infinity' end
from public.seasons
having not exists (select 1 from public.seasons where ended_at is null);
create index if not exists games_player_idx on public.games (player_id, created_at desc);
create index if not exists games_created_idx on public.games (created_at desc);

-- Sessions : un jeton par appareil connecté. Seule l'empreinte sha256 est stockée.
create table if not exists public.sessions (
  token_hash    text primary key,
  player_id     bigint not null references public.players(id) on delete cascade,
  created_at    timestamptz not null default now(),
  last_used_at  timestamptz not null default now()
);
create index if not exists sessions_player_idx on public.sessions (player_id, last_used_at desc);

-- Personne n'accède directement aux tables : tout passe par les fonctions ci-dessous.
alter table public.players  enable row level security;
alter table public.games    enable row level security;
alter table public.sessions enable row level security;
revoke all on public.players, public.games, public.sessions from public, anon, authenticated;
do $$
declare s text;
begin
  foreach s in array array[pg_get_serial_sequence('public.players', 'id'),
                           pg_get_serial_sequence('public.games', 'id')] loop
    if s is not null then
      execute format('revoke all on sequence %s from public, anon, authenticated', s);
    end if;
  end loop;
end $$;

-- ------------------------------------------------------------ règles elo ----
--  Barème de référence (à ELO_BASE) : voir elo_delta. 0-4 : 0 ; 5-13 : perte ; 14-16 : zone blanche (0) ;
--  17+ : gain ; 39+ : +10 par pomme au-delà de 38. Lecture décalée selon l'elo : voir elo_apply_score.
--  Elo de départ : 1000 (on descend en dessous si on est nul, on monte au-dessus si on est fort).
--  Plancher à 0.
create or replace function public.elo_delta(p_score integer)
returns integer language sql immutable set search_path = '' as $$
  -- 0-4 pommes : 0 ; 5 à 38 : tableau ci-dessous ; 39 et plus : +10 par pomme au-delà de 38.
  select case
    when p_score < 5  then 0
    when p_score <= 38 then (array[-15,-14,-13,-12,-11,-10,-8,-6,-4,0,0,0,3,4,5,7,9,11,14,17,20,23,26,29,32,35,40,45,50,55,60,70,80,90])[p_score - 4]
    else 90 + 10 * (p_score - 38)
  end
$$;

-- Elo progressif : le gain/la perte brut(e) du barème est multiplié(e) selon l'elo actuel.
--   gain  : (ELO_BASE / elo) ^ ALPHA   -> sous 1000 on gagne plus, au-dessus moins
--   perte : (elo / ELO_BASE) ^ ALPHA   -> sous 1000 on perd moins, au-dessus plus
-- Multiplicateur borné [MULT_MIN, MULT_MAX], arrondi à l'entier, au moins 1 point si le brut
-- n'est pas nul. L'elo ne descend jamais sous ELO_MIN. Renvoie le NOUVEL elo.
create or replace function public.elo_apply(p_elo integer, p_raw integer)
returns integer language plpgsql immutable set search_path = public, pg_temp as $$
declare
  e numeric := greatest(coalesce(p_elo, 0), 1);
  m numeric;
  d integer;
begin
  if coalesce(p_raw, 0) = 0 then
    return p_elo;
  end if;
  if p_raw > 0 then
    m := power(public.elo_base() / e, public.elo_alpha());
  else
    m := power(e / public.elo_base(), public.elo_alpha());
  end if;
  m := least(public.elo_mult_max(), greatest(public.elo_mult_min(), m));
  d := round(p_raw * m);
  if d = 0 then
    d := sign(p_raw);
  end if;
  return greatest(public.elo_min(), p_elo + d);
end $$;

-- Réglages de l'elo lus par la page (barème personnel), pour rester identiques à la base.
create or replace function public.get_elo_settings()
returns json language sql stable set search_path = public, pg_temp as $$
  select json_build_object('base', public.elo_base(), 'alpha', public.elo_alpha(),
    'mult_min', public.elo_mult_min(), 'mult_max', public.elo_mult_max(), 'elo_min', public.elo_min(),
    'zone_ref', public.zone_ref(), 'zone_width', public.zone_width(), 'zone_step', public.zone_step(),
    'zone_min', public.zone_start_min(), 'zone_max', public.zone_start_max())
$$;

-- Début de la zone blanche pour un elo donné (ROUND numérique = arrondi « loin de zéro », comme Excel).
create or replace function public.zone_start(p_elo integer)
returns integer language sql immutable set search_path = public, pg_temp as $$
  select least(greatest(public.zone_start_min(),
           round(public.zone_ref() + (p_elo - public.elo_base()) / public.zone_step()::numeric)::integer),
           public.zone_start_max())
$$;

-- Nouvel elo après une partie classée de p_score pommes (grille-elo-zone-blanche-mobile-v2.xlsx) :
-- 0-4 pommes : rien ; sinon lecture du barème de référence décalée de (début zone - ZONE_REF) pommes,
-- bornée [5, 60], puis multiplicateur progressif (elo_apply : bornes, arrondi, ±1 minimum, ELO_MIN).
create or replace function public.elo_apply_score(p_elo integer, p_score integer)
returns integer language sql immutable set search_path = public, pg_temp as $$
  select case when coalesce(p_score, 0) <= 4 then p_elo
              else public.elo_apply(p_elo, public.elo_delta(
                     greatest(5, least(60, p_score - (public.zone_start(p_elo) - public.zone_ref())))))
         end
$$;

-- ------------------------------------------------------------ placement ----
-- Elo de départ selon la moyenne de pommes des parties de placement : le niveau d'elo dont la zone
-- blanche a cette moyenne (arrondie) en son milieu. Zone 14-15-16 à 1000 elo : 15 -> 1000, 12 -> 700,
-- 14,3 -> 900. Zone bornée (début 7 à 22) : 8 et moins -> 300, 23 et plus -> 1800.
create or replace function public.elo_placement(p_avg numeric)
returns integer language sql immutable set search_path = public, pg_temp as $$
  select greatest(public.elo_min(), public.elo_base()::integer + public.zone_step() * (
    least(greatest(round(p_avg)::integer - (public.zone_width() - 1) / 2, public.zone_start_min()), public.zone_start_max())
    - public.zone_ref()))
$$;

-- Nombre de parties de placement déjà faites (0 à 9) si le joueur est en placement, NULL s'il est classé.
-- Partout, une partie « comptée » a au moins 5 pommes (0 à 4 : ni elo, ni placement, ni statistiques).
create or replace function public._placement(p_player bigint)
returns integer language sql stable security definer set search_path = public, pg_temp as $$
  select case when c.n < public.placement_games() and coalesce(c.first, now()) >= s.placement_from then c.n end
  from (select count(*)::integer as n, min(created_at) as first from public.games
         where player_id = p_player and ranked and season_id is null and score >= 5) c,
       (select placement_from from public.seasons where ended_at is null order by id desc limit 1) s
$$;

-- ------------------------------------------------------- utilitaire auth ----
-- Interne (utilisé par login). Verrouille la ligne du joueur et vérifie son code.
--   - joueur inconnu / compte bloqué : exception ;
--   - code faux : enregistre l'échec et renvoie NULL (pas d'exception, pour que
--     l'échec soit bien enregistré) => l'appelant doit tester « v.id is null ».
--     Tous les 5 échecs : blocage de 30 s × 2^lock_count (max 1 h) ;
--   - code bon : remet compteurs et blocage à zéro et renvoie la ligne du joueur.
create or replace function public._check_player(p_name text, p_pin text)
returns public.players
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  v public.players;
  v_wait integer;
begin
  select * into v from public.players where lower(name) = lower(trim(p_name)) for update;
  if not found then
    raise exception 'Joueur inconnu';
  end if;

  if v.locked_until is not null and v.locked_until > now() then
    v_wait := ceil(extract(epoch from v.locked_until - now()))::integer;
    raise exception 'Trop de codes faux : réessaie dans % s', greatest(v_wait, 1);
  end if;

  if p_pin is null or v.pin_hash is distinct from crypt(p_pin, v.pin_hash) then
    if v.failed_attempts + 1 >= 5 then
      update public.players
         set failed_attempts = 0,
             locked_until    = now() + make_interval(secs => least(30 * power(2, least(lock_count, 20)), 3600)),
             lock_count      = lock_count + 1
       where id = v.id;
    else
      update public.players set failed_attempts = failed_attempts + 1 where id = v.id;
    end if;
    return null;
  end if;

  if v.failed_attempts <> 0 or v.locked_until is not null or v.lock_count <> 0 then
    update public.players set failed_attempts = 0, locked_until = null, lock_count = 0
     where id = v.id returning * into v;
  end if;
  return v;
end $$;

-- ------------------------------------------------- connexion / inscription ----
-- Crée le joueur s'il n'existe pas, sinon vérifie son code secret.
-- Renvoie un nouveau jeton de session (à garder côté client pour submit_game).
-- p_create : true = « Créer un compte » (refuse un pseudo déjà pris), false = « Se connecter »
-- (refuse un pseudo inconnu), null = ancien comportement (crée le compte s'il n'existe pas).
drop function if exists public.login(text, text);
create or replace function public.login(p_name text, p_pin text, p_create boolean default null)
returns json
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  v public.players;
  v_name text := trim(p_name);
  v_new boolean := false;
  v_token text;
begin
  -- Lettres latines (accents compris), chiffres, espace, _ . -  (pas de
  -- cyrillique / grec, qui permettraient d'imiter le pseudo d'un autre).
  if v_name is null or v_name !~ '^[A-Za-z0-9À-ÖØ-öø-ÿ _.-]{2,20}$' then
    raise exception 'Pseudo invalide (2 à 20 caractères : lettres, chiffres, espace, _ . -)';
  end if;
  if length(coalesce(p_pin, '')) < 4 then
    raise exception 'Le code secret doit faire au moins 4 caractères';
  end if;
  if length(p_pin) > 64 then
    raise exception 'Le code secret doit faire au plus 64 caractères';
  end if;

  perform 1 from public.players where lower(name) = lower(v_name);
  if found and p_create is true then
    raise exception 'Ce pseudo est déjà pris : choisis-en un autre';
  end if;
  if not found and p_create is false then
    raise exception 'Pseudo inconnu : vérifie l''orthographe, ou crée un compte';
  end if;
  if not found then
    begin
      insert into public.players (name, pin_hash)
      values (v_name, crypt(p_pin, gen_salt('bf')))
      returning * into v;
      v_new := true;
    exception when unique_violation then
      if p_create is true then
        raise exception 'Ce pseudo est déjà pris : choisis-en un autre';
      end if;
      v_new := false;   -- créé au même instant par une autre requête : on vérifie le code
    end;
  end if;

  if not v_new then
    v := public._check_player(v_name, p_pin);
    if v.id is null then
      perform set_config('response.status', '400', true);
      return json_build_object('code', 'P0001', 'message', 'Code secret incorrect',
                               'details', null, 'hint', null);
    end if;
  end if;

  -- Ménage : sessions inutilisées depuis 180 jours, et au plus 20 appareils.
  delete from public.sessions
   where player_id = v.id
     and (last_used_at < now() - interval '180 days'
          or token_hash not in (select s.token_hash from public.sessions s where s.player_id = v.id
                                 order by s.last_used_at desc limit 19));

  v_token := encode(gen_random_bytes(24), 'hex');
  insert into public.sessions (token_hash, player_id)
  values (encode(sha256(convert_to(v_token, 'UTF8')), 'hex'), v.id);

  return json_build_object('name', v.name, 'elo', v.elo, 'created', v_new, 'token', v_token, 'is_admin', v.is_admin,
                           'placement', public._placement(v.id));
end $$;

-- ------------------------------------------------------- anti-bot ----
-- Analyse le relevé des touches envoyé par le script du jeu. Renvoie le motif si un programme a
-- joué à la place du joueur, sinon NULL. Mêmes seuils que botReason() dans src/ranked.js.
--   n     : touches enfoncées par un vrai clavier ; ups : touches relâchées ; touch : appuis tactiles / souris
--   fake  : touches simulées par du code (isTrusted = false, impossible à falsifier depuis une page)
--   ghost : pommes mangées alors que le joueur n'a touché à rien depuis plus de 5 s (impossible : le
--           petit terrain se traverse en moins de 2 s, il faut tourner avant le mur)
--   holds : durée de chaque appui (ms) ; coarse : horloge du navigateur trop imprécise pour les durées
--   wd    : navigateur piloté par un logiciel d'automatisation
create or replace function public._bot_reason(p jsonb, p_score integer)
returns text language plpgsql immutable set search_path = public, pg_temp as $$
declare
  v_n integer      := coalesce((p->>'n')::numeric, 0);
  v_ups integer    := coalesce((p->>'ups')::numeric, 0);
  v_touch integer  := coalesce((p->>'touch')::numeric, 0);
  v_coarse boolean := coalesce((p->>'coarse')::boolean, false);
  v_hn integer; v_med numeric; v_sd numeric;
begin
  if coalesce(p->>'bot', '') <> '' then return left(p->>'bot', 80); end if;   -- déjà détecté pendant la partie
  if coalesce((p->>'wd')::boolean, false) then return 'navigateur piloté par un programme'; end if;
  if coalesce((p->>'fake')::numeric, 0) >= 3 then return 'touches simulées par un script'; end if;
  if coalesce((p->>'ghost')::numeric, 0) >= 2 then return 'serpent dirigé sans toucher au clavier'; end if;
  if v_touch = 0 and p_score >= 8 and v_n * 2 < p_score then return 'serpent dirigé sans toucher au clavier'; end if;
  if v_n >= 20 and v_ups = 0 then return 'touches jamais relâchées'; end if;
  if not v_coarse and jsonb_typeof(p->'holds') = 'array' then
    select count(*), percentile_cont(0.5) within group (order by x::numeric), stddev_samp(x::numeric)
      into v_hn, v_med, v_sd from jsonb_array_elements_text(p->'holds') x;
    if v_hn >= 15 and v_med < 12 then return 'appuis trop courts pour un humain'; end if;
    if v_hn >= 25 and v_sd < 3 then return 'appuis tous identiques'; end if;
  end if;
  return null;
end $$;

-- ------------------------------------------------- enregistrer une partie ----
-- Anciennes versions : supprimées.
drop function if exists public.submit_game(text, text, integer, integer, text, boolean);
drop function if exists public.submit_game(text, integer, integer, text, boolean);
drop function if exists public.submit_game(text, integer, integer, text, boolean, integer);
drop function if exists public.submit_game(text, integer, integer, text, boolean, integer, boolean);
drop function if exists public.submit_game(text, integer, integer, text, boolean, integer, boolean, integer[]);
drop function if exists public.submit_game(text, integer, integer, text, boolean, integer, boolean, integer[], integer);

-- p_ended_ago_ms : il y a combien de temps la partie s'est terminée (0 si elle vient de finir ;
-- plus si elle a attendu hors ligne). La partie est datée de sa fin réelle, et les parties d'un
-- joueur ne peuvent pas se chevaucher : on ne peut pas « inventer » plus de temps de jeu qu'il
-- ne s'en est réellement écoulé.
-- p_ranked : false = partie d'entraînement (n'importe quels réglages). Elle ne change pas l'elo
-- et n'apparaît pas dans le classement, mais sa durée compte dans le temps de jeu total.
-- p_inputs : relevé des touches (voir _bot_reason). Si un script a joué, la partie n'est pas classée.
create or replace function public.submit_game(
  p_token text, p_score integer, p_duration_ms integer, p_client_id text,
  p_quit boolean default false, p_ended_ago_ms integer default 0, p_ranked boolean default true,
  p_apples integer[] default null, p_board integer default null, p_inputs jsonb default null)
returns json
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  v public.players;
  g public.games;
  v_ranked boolean := coalesce(p_ranked, true);
  v_delta integer;
  v_elo integer;
  v_last timestamptz;
  v_hash text;
  v_end timestamptz;
  v_n integer;
  v_prev integer;
  v_best integer;
  v_games integer;
  v_flag text;
  v_bot text;
  v_first timestamptz;
  v_sum integer;
  v_place integer;       -- numéro de la partie de placement (1 à 10)
  v_avg numeric;         -- moyenne de pommes des parties de placement
begin
  -- Joueur retrouvé par son jeton de session. La ligne du joueur reste
  -- verrouillée jusqu'à la fin : deux envois simultanés passent l'un après l'autre.
  if p_token is null or length(p_token) > 200 then
    raise exception 'Session expirée, reconnecte-toi';
  end if;
  v_hash := encode(sha256(convert_to(p_token, 'UTF8')), 'hex');
  select p.* into v
    from public.sessions s join public.players p on p.id = s.player_id
   where s.token_hash = v_hash and s.last_used_at > now() - interval '180 days'
     for update of p;
  if not found then
    raise exception 'Session expirée, reconnecte-toi';
  end if;
  update public.sessions set last_used_at = now() where token_hash = v_hash;

  if p_inputs is not null and (jsonb_typeof(p_inputs) <> 'object' or length(p_inputs::text) > 6000) then
    raise exception 'Relevé de touches invalide';
  end if;
  -- Les scripts qui jouent tout seuls ne sont pas autorisés en classé (l'entraînement reste libre).
  if v_ranked and p_inputs is not null then
    v_bot := public._bot_reason(p_inputs, coalesce(p_score, 0));
    if v_bot is not null then v_ranked := false; end if;
  end if;

  -- Classé : petit terrain, 150 pommes au plus. Entraînement : grand terrain possible.
  if p_score is null or p_score < 0 or p_score > (case when v_ranked then 150 else 500 end) then
    raise exception 'Score invalide';
  end if;
  if p_duration_ms is not null and (p_duration_ms < 0 or p_duration_ms > 6 * 3600000) then
    raise exception 'Durée de partie invalide';
  end if;
  if p_client_id is not null and length(p_client_id) > 100 then
    raise exception 'Identifiant de partie invalide';
  end if;
  if coalesce(p_ended_ago_ms, 0) < 0 then
    raise exception 'Date de partie invalide';
  end if;
  if coalesce(p_ended_ago_ms, 0) > 7 * 86400000 then
    raise exception 'Partie trop ancienne (plus de 7 jours hors ligne)';
  end if;
  v_end := now() - make_interval(secs => coalesce(p_ended_ago_ms, 0) / 1000.0);

  -- Partie déjà enregistrée (renvoi automatique) : on renvoie le résultat existant.
  if p_client_id is not null then
    select * into g from public.games where client_id = p_client_id;
    if found then
      if g.player_id <> v.id then
        raise exception 'Identifiant de partie déjà utilisé';
      end if;
      return json_build_object('name', v.name, 'score', g.score, 'delta', g.delta,
                               'elo', g.elo_after, 'duplicate', true, 'ranked', g.ranked, 'bot', g.bot, 'placement', g.placement,
                               'placement_avg', case when g.placement is not null then (select round(avg(score), 1) from public.games
                                 where player_id = v.id and placement <= g.placement and season_id is not distinct from g.season_id) end);
    end if;
  end if;

  -- Garde-fous contre les envois bidon.
  if v_ranked and p_score > 0 and p_inputs is null then
    raise exception 'Script Snake Ranked pas à jour : recharge la page du jeu (F5)';
  end if;
  if p_duration_ms is null and (p_score > 0 or not v_ranked) then
    raise exception 'Durée de partie manquante';
  end if;
  -- Au moins 0,3 s par pomme en classé ; 0,1 s en entraînement (vitesse rapide, 5 pommes…).
  -- Partie classée : relevé pomme par pomme obligatoire et cohérent (le score ne peut pas être
  -- simplement « déclaré »). Au moins 0,1 s entre deux pommes, 0,5 s par pomme en moyenne.
  -- Partie classée : le terrain mesuré dans l'image du jeu doit être le petit terrain.
  if v_ranked and p_board is distinct from public.ranked_board() then
    raise exception 'Terrain non conforme : il faut jouer sur le petit terrain';
  end if;
  if v_ranked and p_score > 0 then
    v_n := coalesce(array_length(p_apples, 1), 0);
    if v_n <> p_score then
      raise exception 'Relevé de partie invalide';
    end if;
    v_prev := 0;
    for i in 1 .. v_n loop
      if p_apples[i] is null or p_apples[i] - v_prev < 100 then
        raise exception 'Relevé de partie invalide';
      end if;
      v_prev := p_apples[i];
    end loop;
    if v_prev > coalesce(p_duration_ms, 0) + 1000 then
      raise exception 'Relevé de partie invalide';
    end if;
  end if;
  if p_score > 0 and p_duration_ms < p_score * (case when v_ranked then 500 else 100 end) then
    raise exception 'Partie trop rapide pour ce score';
  end if;
  -- Anti-spam : au moins 1 s entre deux envois du même joueur.
  if exists (select 1 from public.games
              where player_id = v.id and inserted_at > now() - interval '1 second') then
    raise exception 'Trop de parties envoyées d''affilée';
  end if;
  -- Deux parties ne se chevauchent pas : la partie doit commencer après la fin de la
  -- précédente (5 s de marge). Vaut aussi pour l'entraînement : le temps de jeu total
  -- ne peut pas dépasser le temps réellement écoulé.
  select max(created_at) into v_last from public.games where player_id = v.id;
  if v_last is not null
     and v_end - make_interval(secs => coalesce(p_duration_ms, 0) / 1000.0) < v_last - interval '5 seconds' then
    raise exception 'Durée de partie incohérente';
  end if;

  -- Signalement « à vérifier » (la partie compte, l'admin peut la supprimer) :
  -- record battu d'au moins 15 pommes d'un coup, ou rythme très rapide (< 0,9 s par pomme).
  if v_ranked and p_score >= 10 then
    select coalesce(max(score), 0), count(*) into v_best, v_games from public.games where player_id = v.id and ranked and season_id is null;
    if v_games >= 5 and p_score >= v_best + 15 then
      v_flag := 'Record battu de ' || (p_score - v_best) || ' pommes d''un coup';
    elsif p_duration_ms < p_score * 900 then
      v_flag := 'Rythme très rapide (' || round(p_duration_ms::numeric / p_score) || ' ms par pomme)';
    end if;
  end if;

  -- Placement : les 10 premières parties comptées de la saison ne changent pas l'elo ; à la dixième,
  -- la moyenne de pommes fixe l'elo de départ (+ les éventuels ajustements faits par l'admin).
  if v_ranked and p_score >= 5 then
    select min(created_at), count(*), coalesce(sum(score), 0) into v_first, v_n, v_sum
      from public.games where player_id = v.id and ranked and season_id is null and score >= 5;
    if v_n < public.placement_games() and coalesce(v_first, v_end) >=
       (select placement_from from public.seasons where ended_at is null order by id desc limit 1) then
      v_place := v_n + 1;
      v_avg := (v_sum + p_score)::numeric / v_place;
    end if;
  end if;

  if v_place is not null then
    v_delta := 0;
    v_elo := v.elo;
    if v_place = public.placement_games() then
      v_elo := greatest(public.elo_min(), public.elo_placement(v_avg) + (select coalesce(sum(delta), 0)::integer from public.games
        where player_id = v.id and ranked and season_id is null and client_id like 'admin-%'));
    end if;
  elsif v_ranked then
    v_elo := public.elo_apply_score(v.elo, p_score);
    v_delta := v_elo - v.elo;          -- variation réellement appliquée
  else
    v_delta := 0;
    v_elo := v.elo;
  end if;

  begin
    insert into public.games (player_id, score, delta, elo_after, duration_ms, quit, client_id, created_at, ranked, apples, flag, board, inputs, bot, placement)
    values (v.id, p_score, v_delta, v_elo, p_duration_ms, coalesce(p_quit, false), p_client_id, v_end, v_ranked, p_apples, v_flag, p_board,
            case when v_bot is not null then p_inputs end, v_bot, v_place)   -- relevé gardé seulement si un script est détecté
    returning * into g;
  exception when unique_violation then
    -- Même client_id inséré au même instant par une autre requête.
    select * into g from public.games where client_id = p_client_id;
    if not found or g.player_id <> v.id then
      raise exception 'Identifiant de partie déjà utilisé';
    end if;
    return json_build_object('name', v.name, 'score', g.score, 'delta', g.delta,
                             'elo', g.elo_after, 'duplicate', true, 'ranked', g.ranked, 'bot', g.bot, 'placement', g.placement);
  end;

  if v_ranked then
    update public.players set elo = v_elo where id = v.id;
  end if;

  return json_build_object('name', v.name, 'score', g.score, 'delta', g.delta,
                           'elo', v_elo, 'duplicate', false, 'ranked', v_ranked, 'bot', v_bot,
                           'placement', v_place, 'placement_avg', round(v_avg, 1),
                           'rank', case when public._placement(v.id) is null then   -- pas de rang pendant le placement
                             (select count(*) + 1 from public.players where elo > v_elo and public._placement(id) is null) end);
end $$;

-- ------------------------------------------------------------ lectures ----
-- Statistiques sur les parties classées d'au moins 5 pommes ; temps de jeu = toutes les parties.
-- placement : parties de placement faites (0 à 9) ; NULL = joueur classé. Les joueurs en placement sont
-- à la fin de la liste, sans rang. delta_24h = variation réelle d'elo sur 24 h (hors placement).
-- Les colonnes renvoyées ont changé : on recrée la fonction.
drop function if exists public.get_leaderboard();
create function public.get_leaderboard()
returns table (
  name text, elo integer, games bigint, best integer, avg_score numeric,
  last_played timestamptz, delta_24h bigint, last_delta integer,
  playtime_ms bigint, practice_games bigint, stddev_score numeric, avatar text, bot_games bigint, placement integer)
language sql stable security definer set search_path = public, pg_temp as $$
  with g as (
    -- counted : partie classée de la saison en cours, au moins 5 pommes ; moves : lignes qui font bouger l'elo
    select x.*, (x.ranked and x.season_id is null and x.score >= 5) as counted,
           (x.ranked and x.season_id is null and (x.score >= 5 or x.client_id like 'admin-%')) as moves
    from public.games x
  ), s as (
    select p.id, count(*) filter (where g.counted)                        as games,
           coalesce(max(g.score) filter (where g.counted), 0)             as best,
           round(avg(g.score) filter (where g.counted), 1)                as avg_score,
           max(g.created_at) filter (where g.counted)                     as last_played,
           coalesce(bool_or(g.moves and g.created_at > now() - interval '24 hours'), false) as moved,
           coalesce(sum(g.duration_ms) filter (where g.bot is null), 0)::bigint as playtime_ms,
           count(*) filter (where not g.ranked and g.bot is null and g.score >= 5) as practice_games,
           round(stddev_samp(g.score) filter (where g.counted), 1)        as stddev_score,
           count(*) filter (where g.bot is not null)                      as bot_games,
           public._placement(p.id)                                        as placement
    from public.players p left join g on g.player_id = p.id group by p.id
  )
  select p.name, p.elo, s.games, s.best, s.avg_score, s.last_played,
         case when s.placement is not null or not s.moved then 0
              else p.elo - coalesce(
                (select g.elo_after from g where g.player_id = p.id and g.moves and g.created_at <= now() - interval '24 hours'
                    and coalesce(g.placement, public.placement_games()) = public.placement_games()
                  order by g.created_at desc, g.id desc limit 1),
                (select g.elo_after from g where g.player_id = p.id and g.moves and g.placement = public.placement_games() limit 1),
                public.elo_base()::integer)
         end::bigint,
         (select g.delta from g where g.player_id = p.id and g.moves and g.placement is null
           order by g.created_at desc, g.id desc limit 1),
         s.playtime_ms, s.practice_games, s.stddev_score, p.avatar, s.bot_games, s.placement
  from public.players p join s on s.id = p.id
  order by (s.placement is not null), case when s.placement is null then p.elo end desc, s.placement desc,
           s.best desc, p.created_at
$$;

-- Dernières parties classées (les parties d'entraînement n'y figurent pas).
drop function if exists public.get_recent_games(integer);
create function public.get_recent_games(p_limit integer default 30)
returns table (name text, score integer, delta integer, elo_after integer, quit boolean,
               created_at timestamptz, duration_ms integer, flag text, placement integer)
language sql stable security definer set search_path = public, pg_temp as $$
  select p.name, g.score, g.delta, g.elo_after, g.quit, g.created_at, g.duration_ms, g.flag, g.placement
  from public.games g join public.players p on p.id = g.player_id
  where g.ranked and g.season_id is null
  order by g.created_at desc, g.id desc
  limit least(greatest(coalesce(p_limit, 30), 1), 200)
$$;

-- Les 500 dernières parties classées du joueur (au moins 5 pommes), dans l'ordre chronologique.
drop function if exists public.get_player_history(text);
create function public.get_player_history(p_name text)
returns table (score integer, delta integer, elo_after integer, quit boolean, created_at timestamptz, id bigint, flag text, placement integer)
language sql stable security definer set search_path = public, pg_temp as $$
  select h.score, h.delta, h.elo_after, h.quit, h.created_at, h.id, h.flag, h.placement
  from (
    select g.id, g.score, g.delta, g.elo_after, g.quit, g.created_at, g.flag, g.placement
    from public.games g join public.players p on p.id = g.player_id
    where lower(p.name) = lower(trim(p_name)) and g.ranked and g.season_id is null
      and (g.score >= 5 or g.client_id like 'admin-%')
    order by g.created_at desc, g.id desc
    limit 500
  ) h
  order by h.created_at, h.id
$$;

-- ------------------------------------------------------ mode spectateur ----
-- Le script du jeu annonce la partie en cours (live_push, toutes les 2 s). Dès qu'au moins un
-- spectateur regarde, il envoie en plus la vidéo du plateau, par paquets de 250 ms. La page les lit
-- avec live_watch. Tables « unlogged » : données jetables, effacées au bout de quelques secondes.
create unlogged table if not exists public.live_games (
  player_id   bigint primary key references public.players(id) on delete cascade,
  game_id     text not null,
  score       integer not null default 0,
  ms          integer not null default 0,
  ranked      boolean not null default true,
  over        boolean not null default false,
  seq         bigint not null default 0,
  started_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create unlogged table if not exists public.live_chunks (
  player_id   bigint not null references public.players(id) on delete cascade,
  seq         bigint not null,
  frames      jsonb not null,                    -- [[heure, score, image], …]
  created_at  timestamptz not null default now(),
  primary key (player_id, seq)
);
create unlogged table if not exists public.live_viewers (
  player_id   bigint not null references public.players(id) on delete cascade,
  viewer      text not null,
  seen_at     timestamptz not null default now(),
  primary key (player_id, viewer)
);
alter table public.live_games   enable row level security;
alter table public.live_chunks  enable row level security;
alter table public.live_viewers enable row level security;
revoke all on public.live_games, public.live_chunks, public.live_viewers from public, anon, authenticated;

create or replace function public._live_viewers(p_player bigint)
returns integer language sql stable security definer set search_path = public, pg_temp as $$
  select count(*)::integer from public.live_viewers where player_id = p_player and seen_at > now() - interval '8 seconds'
$$;

-- Image du direct : image simple, ou vidéo (« k,codec,largeur,hauteur;base64 » = image complète, « d;base64 » = différence).
create or replace function public._valid_frame(p text)
returns boolean language plpgsql immutable set search_path = public, pg_temp as $$
begin
  return p is not null and length(p) <= 60000
     and (p ~ '^(k,(vp8|vp09[.]00[.]10[.]08),[0-9]{2,4},[0-9]{2,4}|d);[A-Za-z0-9+/=]+$' or public._valid_image(p, 40000));
end $$;

-- Ménage, à chaque appel du direct et pour tous les joueurs : rien n'est conservé. Images effacées
-- après 6 s, spectateurs partis après 30 s. (skip locked : deux ménages simultanés ne se gênent pas.)
create or replace function public._live_purge()
returns void language sql volatile security definer set search_path = public, pg_temp as $$
  delete from public.live_chunks where (player_id, seq) in (
    select player_id, seq from public.live_chunks where created_at < now() - interval '6 seconds' for update skip locked);
  delete from public.live_viewers where (player_id, viewer) in (
    select player_id, viewer from public.live_viewers where seen_at < now() - interval '30 seconds' for update skip locked);
$$;

-- Envoyé par le script du joueur (jeton obligatoire : on ne peut pas diffuser au nom d'un autre).
create or replace function public.live_push(
  p_token text, p_game text, p_score integer, p_ms integer, p_ranked boolean default true,
  p_over boolean default false, p_frames jsonb default null)
returns json
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  v_id bigint;
  l public.live_games;
  v_has boolean := false;
begin
  select s.player_id into v_id from public.sessions s
   where s.token_hash = encode(sha256(convert_to(coalesce(p_token, ''), 'UTF8')), 'hex')
     and s.last_used_at > now() - interval '180 days';
  if not found then raise exception 'Session expirée, reconnecte-toi'; end if;
  if p_game is null or length(p_game) not between 1 and 100
     or p_score is null or p_score not between 0 and 500
     or p_ms is null or p_ms not between 0 and 6 * 3600000 then
    raise exception 'Direct invalide';
  end if;
  if p_frames is not null then
    if jsonb_typeof(p_frames) <> 'array' or jsonb_array_length(p_frames) > 60 or length(p_frames::text) > 400000 then
      raise exception 'Images du direct invalides';
    end if;
    if exists (select 1 from jsonb_array_elements(p_frames) f
                where jsonb_typeof(f) is distinct from 'array' or jsonb_typeof(f->0) is distinct from 'number'
                   or jsonb_typeof(f->1) is distinct from 'number' or public._valid_frame(f->>2) is not true) then
      raise exception 'Images du direct invalides';
    end if;
    v_has := jsonb_array_length(p_frames) > 0;
  end if;

  select * into l from public.live_games where player_id = v_id for update;
  -- Au plus ~10 envois par seconde pour une même partie (sauf l'annonce de fin).
  if found and l.game_id = p_game and not coalesce(p_over, false) and l.updated_at > now() - interval '100 milliseconds' then
    return json_build_object('viewers', public._live_viewers(v_id), 'skipped', true);
  end if;
  insert into public.live_games as g (player_id, game_id, score, ms, ranked, over, seq)
  values (v_id, p_game, p_score, p_ms, coalesce(p_ranked, true), coalesce(p_over, false), v_has::integer)
  on conflict (player_id) do update set
    started_at = case when g.game_id = excluded.game_id then g.started_at else now() end,
    game_id = excluded.game_id, score = excluded.score, ms = excluded.ms, ranked = excluded.ranked,
    over = excluded.over, seq = g.seq + excluded.seq, updated_at = now()
  returning * into l;
  perform public._live_purge();
  -- Plus personne ne regarde : aucune image gardée.
  if public._live_viewers(v_id) = 0 then
    delete from public.live_chunks where player_id = v_id;
  elsif v_has then
    insert into public.live_chunks (player_id, seq, frames) values (v_id, l.seq, p_frames)
    on conflict (player_id, seq) do update set frames = excluded.frames, created_at = now();
  end if;
  return json_build_object('viewers', public._live_viewers(v_id));
end $$;

-- Joueurs en train de jouer (ou qui viennent de finir une partie).
create or replace function public.get_live()
returns table (name text, score integer, ms integer, ranked boolean, over boolean, started_at timestamptz, viewers integer)
language sql volatile security definer set search_path = public, pg_temp as $$
  select public._live_purge();
  select p.name, l.score, l.ms, l.ranked, l.over, l.started_at, public._live_viewers(p.id)
  from public.live_games l join public.players p on p.id = l.player_id
  where l.updated_at > now() - interval '12 seconds'
  order by l.over, l.started_at
$$;

-- Appelé ~4 fois par seconde par un spectateur : le déclare présent et renvoie les images plus récentes
-- que p_after. p_viewer : identifiant aléatoire de l'onglet (50 spectateurs au plus par joueur).
create or replace function public.live_watch(p_name text, p_viewer text, p_after bigint default 0)
returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_id bigint;
  v_name text;
  l public.live_games;
  v_after bigint := coalesce(p_after, 0);
  v_chunks json;
begin
  select id, name into v_id, v_name from public.players where lower(name) = lower(trim(p_name));
  if not found then raise exception 'Joueur inconnu'; end if;
  if p_viewer is null or p_viewer !~ '^[a-z0-9]{8,40}$' then raise exception 'Spectateur invalide'; end if;
  perform public._live_purge();
  if (select count(*) from public.live_viewers where player_id = v_id and viewer <> p_viewer) < 50 then
    insert into public.live_viewers (player_id, viewer) values (v_id, p_viewer)
    on conflict (player_id, viewer) do update set seen_at = now();
  end if;

  select * into l from public.live_games where player_id = v_id;
  if v_after > coalesce(l.seq, 0) then v_after := 0; end if;
  -- Premier appel : les ~3 dernières secondes, pour y trouver une image complète (une toutes les 2 s).
  select json_agg(json_build_object('seq', c.seq, 'frames', c.frames) order by c.seq) into v_chunks from (
    select seq, frames from public.live_chunks
     where player_id = v_id and seq > v_after and created_at > now() - interval '6 seconds'
     order by seq desc limit (case when v_after = 0 then 14 else 30 end)) c;
  return json_build_object('name', v_name,
    'live', coalesce(l.updated_at > now() - interval '12 seconds', false),
    'over', coalesce(l.over, true), 'score', coalesce(l.score, 0), 'ms', coalesce(l.ms, 0),
    'ranked', coalesce(l.ranked, true), 'seq', coalesce(l.seq, 0),
    'viewers', public._live_viewers(v_id), 'chunks', coalesce(v_chunks, '[]'::json));
end $$;

-- ------------------------------------------------------------ discussion ----
create table if not exists public.messages (
  id          bigint generated always as identity primary key,
  player_id   bigint not null references public.players(id) on delete cascade,
  body        text not null check (length(body) between 1 and 500),
  created_at  timestamptz not null default now()
);
create index if not exists messages_created_idx on public.messages (created_at desc);
alter table public.messages add column if not exists image text;
alter table public.messages drop constraint if exists messages_body_check;
alter table public.messages drop constraint if exists messages_body_len;
alter table public.messages add constraint messages_body_len check (length(body) <= 500);

-- Image acceptée : data URL PNG / JPEG / WebP / GIF en base64 (jamais de SVG), taille bornée.
create or replace function public._valid_image(p text, p_max integer)
returns boolean language sql immutable set search_path = '' as $$
  select p is not null and length(p) <= p_max
     and p ~ '^data:image/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$'
$$;

-- Photo de profil (petite image carrée, envoyée déjà réduite par la page). NULL = la retirer.
create or replace function public.set_avatar(p_token text, p_image text)
returns json
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  v public.players;
begin
  select p.* into v from public.sessions s join public.players p on p.id = s.player_id
   where s.token_hash = encode(sha256(convert_to(coalesce(p_token, ''), 'UTF8')), 'hex')
     and s.last_used_at > now() - interval '180 days';
  if not found then
    raise exception 'Session expirée, reconnecte-toi';
  end if;
  if p_image is not null and not public._valid_image(p_image, 60000) then
    raise exception 'Photo invalide ou trop lourde';
  end if;
  update public.players set avatar = p_image where id = v.id;
  return json_build_object('name', v.name, 'avatar', p_image);
end $$;
alter table public.messages enable row level security;
revoke all on public.messages from public, anon, authenticated;

-- Envoyer un message (joueur connecté, par son jeton). Les mentions « @Pseudo » sont
-- mises en évidence par la page.
drop function if exists public.post_message(text, text);
create or replace function public.post_message(p_token text, p_body text, p_image text default null)
returns json
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  v public.players;
  m public.messages;
  v_body text := btrim(regexp_replace(coalesce(p_body, ''), '[[:cntrl:]]', ' ', 'g'));
  v_hash text;
begin
  if p_token is null or length(p_token) > 200 then
    raise exception 'Session expirée, reconnecte-toi';
  end if;
  v_hash := encode(sha256(convert_to(p_token, 'UTF8')), 'hex');
  select p.* into v from public.sessions s join public.players p on p.id = s.player_id
   where s.token_hash = v_hash and s.last_used_at > now() - interval '180 days';
  if not found then
    raise exception 'Session expirée, reconnecte-toi';
  end if;
  if (length(v_body) < 1 and p_image is null) or length(v_body) > 500 then
    raise exception 'Message vide ou trop long (500 caractères max)';
  end if;
  if p_image is not null and not public._valid_image(p_image, 500000) then
    raise exception 'Image invalide ou trop lourde';
  end if;
  if exists (select 1 from public.messages where player_id = v.id and created_at > now() - interval '2 seconds') then
    raise exception 'Doucement : attends un peu avant d''envoyer un autre message';
  end if;
  insert into public.messages (player_id, body, image) values (v.id, v_body, p_image) returning * into m;
  return json_build_object('id', m.id, 'name', v.name, 'body', m.body, 'image', m.image, 'created_at', m.created_at);
end $$;

-- Messages plus récents que p_after_id (0 = les derniers), du plus ancien au plus récent.
drop function if exists public.get_messages(bigint, integer);
create function public.get_messages(p_after_id bigint default 0, p_limit integer default 50)
returns table (id bigint, name text, body text, created_at timestamptz, image text)
language sql stable security definer set search_path = public, pg_temp as $$
  select x.id, x.name, x.body, x.created_at, x.image from (
    select m.id, p.name, m.body, m.created_at, m.image
    from public.messages m join public.players p on p.id = m.player_id
    where m.id > coalesce(p_after_id, 0)
    order by m.id desc
    limit least(greatest(coalesce(p_limit, 50), 1), 200)
  ) x order by x.id
$$;

-- ----------------------------------------------------- changer son code ----
-- Vérifie l'ancien code (avec le même anti force brute que la connexion), enregistre le
-- nouveau, déconnecte tous les appareils et renvoie un nouveau jeton pour celui-ci.
create or replace function public.change_pin(p_name text, p_old text, p_new text)
returns json
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  v public.players;
  v_token text;
begin
  if length(coalesce(p_new, '')) < 4 then
    raise exception 'Le nouveau code doit faire au moins 4 caractères';
  end if;
  if length(p_new) > 64 then
    raise exception 'Le nouveau code doit faire au plus 64 caractères';
  end if;
  v := public._check_player(p_name, p_old);
  if v.id is null then
    perform set_config('response.status', '400', true);
    return json_build_object('code', 'P0001', 'message', 'Code secret incorrect', 'details', null, 'hint', null);
  end if;
  update public.players set pin_hash = crypt(p_new, gen_salt('bf')) where id = v.id;
  delete from public.sessions where player_id = v.id;
  v_token := encode(gen_random_bytes(24), 'hex');
  insert into public.sessions (token_hash, player_id) values (encode(sha256(convert_to(v_token, 'UTF8')), 'hex'), v.id);
  return json_build_object('name', v.name, 'token', v_token, 'is_admin', v.is_admin);
end $$;

-- ------------------------------------------------------ administration ----
-- Donner les droits d'administrateur (dans le SQL Editor) :
--   update public.players set is_admin = true where lower(name) = 'maxime';

-- Vérifie le jeton ET le rôle admin (interne).
create or replace function public._admin(p_token text)
returns public.players
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare v public.players;
begin
  select p.* into v from public.sessions s join public.players p on p.id = s.player_id
   where s.token_hash = encode(sha256(convert_to(coalesce(p_token, ''), 'UTF8')), 'hex')
     and s.last_used_at > now() - interval '180 days';
  if not found then raise exception 'Session expirée, reconnecte-toi'; end if;
  if not v.is_admin then raise exception 'Réservé à l''administrateur'; end if;
  return v;
end $$;

-- Session valide ? Renvoie le pseudo et le rôle (la page s'en sert pour afficher les outils admin).
create or replace function public.whoami(p_token text)
returns json
language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare v public.players;
begin
  select p.* into v from public.sessions s join public.players p on p.id = s.player_id
   where s.token_hash = encode(sha256(convert_to(coalesce(p_token, ''), 'UTF8')), 'hex')
     and s.last_used_at > now() - interval '180 days';
  if not found then raise exception 'Session expirée, reconnecte-toi'; end if;
  return json_build_object('name', v.name, 'is_admin', v.is_admin);
end $$;

create or replace function public.admin_delete_message(p_token text, p_id bigint)
returns json language plpgsql security definer set search_path = public, extensions, pg_temp as $$
begin
  perform public._admin(p_token);
  delete from public.messages where id = p_id;
  if not found then raise exception 'Message introuvable'; end if;
  return json_build_object('deleted', p_id);
end $$;

-- La modification du score d'une partie a été retirée (plus possible, même pour l'admin).
drop function if exists public.admin_set_game_score(text, bigint, integer);

create or replace function public.admin_delete_game(p_token text, p_game_id bigint)
returns json language plpgsql security definer set search_path = public, extensions, pg_temp as $$
begin
  perform public._admin(p_token);
  delete from public.games where id = p_game_id;
  if not found then raise exception 'Partie introuvable'; end if;
  perform public.recompute_elo();
  return json_build_object('deleted', p_game_id);
end $$;

-- Ajuster l'elo d'un joueur (+/-) : ligne d'ajustement qui survit aux recalculs.
create or replace function public.admin_adjust_elo(p_token text, p_name text, p_delta integer)
returns json language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare v_pid bigint; v_elo integer;
begin
  perform public._admin(p_token);
  if p_delta is null or p_delta = 0 or abs(p_delta) > 5000 then raise exception 'Correction invalide'; end if;
  select id, elo into v_pid, v_elo from public.players where lower(name) = lower(trim(p_name));
  if not found then raise exception 'Joueur inconnu'; end if;
  insert into public.games (player_id, score, delta, elo_after, duration_ms, quit, client_id, ranked)
  values (v_pid, 0, p_delta, greatest(public.elo_min(), v_elo + p_delta), null, false,
          'admin-' || to_char(clock_timestamp(), 'YYYYMMDDHH24MISSUS'), true);
  perform public.recompute_elo();
  select elo into v_elo from public.players where id = v_pid;
  return json_build_object('name', p_name, 'elo', v_elo);
end $$;

-- Supprimer un joueur : compte, parties, messages et sessions (suppression en cascade).
-- Impossible sur son propre compte ou sur un autre administrateur.
create or replace function public.admin_delete_player(p_token text, p_name text)
returns json language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare a public.players; v public.players;
begin
  a := public._admin(p_token);
  select * into v from public.players where lower(name) = lower(trim(p_name));
  if not found then raise exception 'Joueur inconnu'; end if;
  if v.id = a.id then raise exception 'Tu ne peux pas supprimer ton propre compte'; end if;
  if v.is_admin then raise exception 'Impossible de supprimer un administrateur'; end if;
  delete from public.players where id = v.id;
  return json_build_object('deleted', v.name);
end $$;

-- --------------------------------------------------------------- saisons ----
create or replace function public.get_current_season()
returns json language sql stable security definer set search_path = public, pg_temp as $$
  select json_build_object('name', name, 'started_at', started_at)
  from public.seasons where ended_at is null order by id desc limit 1
$$;

drop function if exists public.get_seasons();
create function public.get_seasons()
returns table (name text, started_at timestamptz, ended_at timestamptz, current boolean)
language sql stable security definer set search_path = public, pg_temp as $$
  select name, started_at, ended_at, ended_at is null from public.seasons order by started_at, id
$$;

-- Classements finaux des saisons demandées (photo actuelle du joueur s'il existe encore).
create or replace function public.get_season_standings(p_seasons text[])
returns table (season text, rank integer, name text, elo integer, games integer, best integer, avg_score numeric, avatar text)
language sql stable security definer set search_path = public, pg_temp as $$
  select a.season, a.rank, a.name, a.elo, a.games, a.best, a.avg_score, p.avatar
  from public.seasons_archive a left join public.players p on lower(p.name) = lower(a.name)
  where a.season = any(coalesce(p_seasons, array[]::text[]))
  order by a.season, a.rank, a.name
$$;

-- Nouvelle saison (admin) : archive le classement de la saison en cours, la clôt (ses parties
-- sont conservées et rattachées à elle) et ouvre la nouvelle, où chacun refait ses 10 parties de
-- placement. Les joueurs qui n'ont pas fini leur placement ne figurent pas dans le classement archivé.
create or replace function public.admin_new_season(p_token text, p_name text)
returns json language plpgsql security definer set search_path = public, extensions, pg_temp as $$
declare
  v_name text := btrim(coalesce(p_name, ''));
  v_cur public.seasons;
  v_n integer;
begin
  perform public._admin(p_token);
  if length(v_name) < 2 or length(v_name) > 40 then raise exception 'Nom de saison invalide (2 à 40 caractères)'; end if;
  if exists (select 1 from public.seasons where lower(name) = lower(v_name))
     or exists (select 1 from public.seasons_archive where lower(season) = lower(v_name)) then
    raise exception 'Ce nom de saison existe déjà';
  end if;
  lock table public.players, public.games in share row exclusive mode;
  select * into v_cur from public.seasons where ended_at is null order by id desc limit 1;
  insert into public.seasons_archive (season, rank, name, elo, games, best, avg_score)
  select v_cur.name,
         rank() over (order by p.elo desc, max(g.score) desc),
         p.name, p.elo, count(g.id), max(g.score), round(avg(g.score), 1)
  from public.players p join public.games g on g.player_id = p.id and g.ranked and g.season_id is null and g.score >= 5
  where public._placement(p.id) is null
  group by p.id;
  get diagnostics v_n = row_count;
  update public.games set season_id = v_cur.id where season_id is null;
  update public.seasons set ended_at = now() where id = v_cur.id;
  insert into public.seasons (name, placement_from) values (v_name, '-infinity');
  update public.players set elo = public.elo_base()::integer where true;
  return json_build_object('archived', v_cur.name, 'players', v_n, 'current', v_name);
end $$;

-- ------------------------------------------------ outil admin (SQL Editor) ----
-- Après avoir supprimé une partie à la main, recalcule l'elo de tout le monde :
--   delete from public.games where id = 123;
--   select public.recompute_elo();
create or replace function public.recompute_elo()
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare
  r record;
  v_elo integer;
  v_new integer;
  v_delta integer;
  v_pid bigint := null;
  v_n integer;        -- parties de placement déjà rejouées
  v_sum integer;      -- leurs pommes
  v_adj integer;      -- ajustements de l'admin pendant le placement, ajoutés à l'elo de départ
  v_place integer;
  v_from timestamptz;
begin
  -- Empêche l'enregistrement de parties pendant le recalcul.
  lock table public.players, public.games in share row exclusive mode;
  select placement_from into v_from from public.seasons where ended_at is null order by id desc limit 1;
  -- Seules les parties classées comptent (l'entraînement ne change jamais l'elo).
  -- Chaque partie est rejouée avec les réglages actuels (placement, barème, multiplicateur progressif).
  -- Les ajustements manuels (client_id 'admin-…') gardent leur correction telle quelle.
  for r in select id, player_id, score, delta, elo_after, placement, coalesce(client_id, '') like 'admin-%' as adm,
                  min(created_at) filter (where score >= 5) over (partition by player_id) as first
             from public.games where ranked and season_id is null order by player_id, created_at, id loop
    if v_pid is distinct from r.player_id then
      v_pid := r.player_id; v_elo := public.elo_base()::integer; v_sum := 0; v_adj := 0;
      v_n := case when coalesce(r.first, now()) >= v_from then 0 else public.placement_games() end;
    end if;
    v_place := null;
    if v_n < public.placement_games() and r.adm then
      v_adj := v_adj + r.delta; v_new := v_elo; v_delta := r.delta;
    elsif v_n < public.placement_games() and r.score >= 5 then
      v_n := v_n + 1; v_sum := v_sum + r.score; v_place := v_n; v_delta := 0;
      v_new := case when v_n = public.placement_games()
                    then greatest(public.elo_min(), public.elo_placement(v_sum::numeric / v_n) + v_adj) else v_elo end;
    elsif r.adm then
      v_new := greatest(public.elo_min(), v_elo + r.delta); v_delta := r.delta;
    else
      v_new := public.elo_apply_score(v_elo, r.score); v_delta := v_new - v_elo;
    end if;
    if r.elo_after <> v_new or r.delta <> v_delta or r.placement is distinct from v_place then
      update public.games set elo_after = v_new, delta = v_delta, placement = v_place where id = r.id;
    end if;
    v_elo := v_new;
  end loop;
  update public.players p set elo = coalesce(
    (select g.elo_after from public.games g where g.player_id = p.id and g.ranked and g.season_id is null
      order by g.created_at desc, g.id desc limit 1), public.elo_base()::integer)
  where true;
end $$;

-- ----------------------------------------------------------- permissions ----
-- Supabase donne EXECUTE à anon/authenticated sur toute nouvelle fonction
-- (default privileges) : on retire explicitement les droits des fonctions internes.
revoke all on function public._check_player(text, text) from public, anon, authenticated;
revoke all on function public.recompute_elo()           from public, anon, authenticated;
revoke all on function public._placement(bigint)        from public, anon, authenticated;
grant execute on function public.elo_placement(numeric)                     to anon, authenticated;
revoke all on function public._bot_reason(jsonb, integer) from public, anon, authenticated;
revoke all on function public._live_viewers(bigint)     from public, anon, authenticated;
revoke all on function public._live_purge()             from public, anon, authenticated;
revoke all on function public._valid_frame(text)        from public, anon, authenticated;
grant execute on function public.live_push(text, text, integer, integer, boolean, boolean, jsonb) to anon, authenticated;
grant execute on function public.live_watch(text, text, bigint)            to anon, authenticated;
grant execute on function public.get_live()                                to anon, authenticated;
grant execute on function public.elo_delta(integer)                         to anon, authenticated;
grant execute on function public.zone_start(integer)                        to anon, authenticated;
grant execute on function public.elo_apply_score(integer, integer)          to anon, authenticated;
grant execute on function public.login(text, text, boolean)                 to anon, authenticated;
grant execute on function public.submit_game(text, integer, integer, text, boolean, integer, boolean, integer[], integer, jsonb) to anon, authenticated;
grant execute on function public.get_leaderboard()                          to anon, authenticated;
grant execute on function public.get_recent_games(integer)                  to anon, authenticated;
grant execute on function public.get_player_history(text)                   to anon, authenticated;
grant execute on function public.post_message(text, text, text)              to anon, authenticated;
grant execute on function public.set_avatar(text, text)                      to anon, authenticated;
grant execute on function public.whoami(text)                                to anon, authenticated;
grant execute on function public.get_elo_settings()                          to anon, authenticated;
grant execute on function public.change_pin(text, text, text)                to anon, authenticated;
grant execute on function public.admin_delete_message(text, bigint)          to anon, authenticated;
grant execute on function public.admin_delete_game(text, bigint)             to anon, authenticated;
grant execute on function public.admin_adjust_elo(text, text, integer)       to anon, authenticated;
grant execute on function public.admin_delete_player(text, text)             to anon, authenticated;
grant execute on function public.get_current_season()                        to anon, authenticated;
grant execute on function public.get_seasons()                               to anon, authenticated;
grant execute on function public.get_season_standings(text[])                to anon, authenticated;
grant execute on function public.admin_new_season(text, text)                to anon, authenticated;
revoke all on function public._admin(text) from public, anon, authenticated;
revoke all on function public._valid_image(text, integer) from public, anon, authenticated;
grant execute on function public.get_messages(bigint, integer)               to anon, authenticated;
revoke all on sequence public.messages_id_seq from public, anon, authenticated;
