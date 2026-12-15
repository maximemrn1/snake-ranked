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
  v_saison text := 'Saison 1';   -- <<< À REMPLACER (ex. 'Saison 1 — automne 2026')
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
         p.name, p.elo, count(g.id), coalesce(max(g.score), 0)
  from public.players p
  left join public.games g on g.player_id = p.id and g.ranked
  group by p.id;
  get diagnostics v_nb = row_count;

  delete from public.games where true;
  update public.players set elo = 1000 where true;
  raise notice 'Saison % archivée (% joueurs), nouvelle saison lancée', v_saison, v_nb;
end $$;

commit;


