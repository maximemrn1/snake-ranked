/* Snake Ranked a déménagé sur https://snake-ranked.netlify.app/ : ce fichier charge la nouvelle adresse. */
(function () {
  var s = document.createElement('script');
  s.src = "https://snake-ranked.netlify.app/snake-ranked.js" + '?t=' + Date.now();
  (document.body || document.documentElement).appendChild(s);
})();
