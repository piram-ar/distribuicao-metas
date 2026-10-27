// Tema claro/escuro, compartilhado pelo sistema e pelas páginas de login.
// 1. Antes da página desenhar, aplica o tema salvo (evita piscar em claro).
// 2. Liga os interruptores [data-alternar-tema]: alternam entre claro e escuro a partir do tema que está na tela.
//    [data-tema-sistema] volta a seguir o sistema operacional (prefers-color-scheme no CSS).
// Script clássico (não módulo) para rodar no <head>; a preferência fica em localStorage "metas.tema".
(function () {
  var CHAVE = 'metas.tema';
  var raiz = document.documentElement;
  var escuroNoSistema = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function lerSalvo() {
    try {
      var valor = JSON.parse(localStorage.getItem(CHAVE));
      return valor === 'claro' || valor === 'escuro' ? valor : null;
    } catch (e) { return null; }
  }
  function salvar(valor) {
    try {
      if (valor) localStorage.setItem(CHAVE, JSON.stringify(valor));
      else localStorage.removeItem(CHAVE);
    } catch (e) { /* sem armazenamento: o tema vale só nesta página */ }
  }
  function efetivo() {
    var escolhido = raiz.getAttribute('data-tema');
    if (escolhido === 'claro' || escolhido === 'escuro') return escolhido;
    return escuroNoSistema && escuroNoSistema.matches ? 'escuro' : 'claro';
  }
  function aplicar(valor) {
    if (valor) raiz.setAttribute('data-tema', valor);
    else raiz.removeAttribute('data-tema');
    atualizarControles();
  }
  function atualizarControles() {
    var escuro = efetivo() === 'escuro';
    var interruptores = document.querySelectorAll('[data-alternar-tema]');
    for (var i = 0; i < interruptores.length; i++) {
      interruptores[i].setAttribute('aria-checked', String(escuro));
      interruptores[i].title = escuro ? 'Mudar para o modo claro' : 'Mudar para o modo escuro';
    }
    var sistema = document.querySelectorAll('[data-tema-sistema]');
    for (var j = 0; j < sistema.length; j++) sistema[j].hidden = !raiz.hasAttribute('data-tema');
  }

  aplicar(lerSalvo());

  document.addEventListener('click', function (evento) {
    var alvo = evento.target.closest ? evento.target.closest('[data-alternar-tema], [data-tema-sistema]') : null;
    if (!alvo) return;
    if (alvo.hasAttribute('data-tema-sistema')) {
      salvar(null);
      aplicar(null);
      return;
    }
    var novo = efetivo() === 'escuro' ? 'claro' : 'escuro';
    salvar(novo);
    aplicar(novo);
  });
  document.addEventListener('DOMContentLoaded', atualizarControles);
  // Seguindo o sistema: o interruptor acompanha quando o sistema troca de claro para escuro.
  if (escuroNoSistema && escuroNoSistema.addEventListener) escuroNoSistema.addEventListener('change', atualizarControles);
  // Outra aba mudou o tema.
  window.addEventListener('storage', function (evento) {
    if (evento.key === CHAVE) aplicar(lerSalvo());
  });
})();
