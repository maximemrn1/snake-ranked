# Test en local (sans Supabase)

- `npm run dev` : lance un faux Supabase (PGlite + `supabase.sql`) sur http://localhost:54321 et construit `dev/dist` avec `dev/test-config.json`.
- `npm run dev -- --seed` : idem, avec 5 joueurs fictifs (code secret `1234`) et leurs parties.
- Classement : http://localhost:54321/ — script : http://localhost:54321/snake-ranked.user.js (à installer dans Tampermonkey pour jouer sur snake.fr contre le serveur local).
- Clé API de test : `sb_publishable_devkey`. Port : variable `PORT`. Dossier servi : variable `DIST` ou 1er argument.
- La base est en mémoire : tout est effacé à l'arrêt (Ctrl+C). Chaque appel RPC est affiché dans la console.
