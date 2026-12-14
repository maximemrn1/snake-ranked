// ==UserScript==
// @name         Snake Ranked
// @namespace    snake-ranked
// @version      2026.12.14.1906
// @description  Capture automatique des scores Google Snake (snake.fr) et classement elo entre amis.
// @match        https://www.snake.fr/jeux/google-snake*
// @match        https://snake.fr/jeux/google-snake*
// @match        https://www.snake.fr/game/*
// @noframes
// @run-at       document-idle
// @grant        none
// @downloadURL  https://snake-ranked.netlify.app/snake-ranked.user.js
// @updateURL    https://snake-ranked.netlify.app/snake-ranked.user.js
// ==/UserScript==
(function () {
  'use strict';
  if (window.top !== window) return;
  window.__snakeRankedLoader = { v: 2, kind: 'tm' };
  var s = document.createElement('script');
  s.src = "https://snake-ranked.netlify.app/snake-ranked.js" + '?t=' + Date.now();
  s.onerror = function () { console.warn('Snake Ranked : impossible de charger ' + s.src); };
  (document.body || document.documentElement).appendChild(s);
})();
