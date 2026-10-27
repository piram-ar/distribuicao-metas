// Aplica o tema escolhido antes da página desenhar (evita piscar em claro).
// Sem escolha salva, vale o padrão do sistema operacional (prefers-color-scheme no CSS).
(function () {
  var tema = null;
  try { tema = JSON.parse(localStorage.getItem('metas.tema')); } catch (e) { /* sem armazenamento */ }
  if (tema === 'claro' || tema === 'escuro') document.documentElement.setAttribute('data-tema', tema);
})();
