// Ponto de entrada da interface: roteador por hash (#/tela), controle de acesso às telas, sessão do usuário,
// seletor de ciclo e menu lateral (gaveta em telas estreitas).
import { get, post, endereco } from './api.js';
import { esc, erroToast, estadoVazio, lerPreferencia, gravarPreferencia } from './ui.js';
import { telaPainel } from './painel.js';
import { telaMesa } from './mesa.js';
import { telaMetas } from './metas.js';
import { telaParametros } from './parametros.js';
import { telaImportacao } from './importacao.js';
import { telaCadastros } from './cadastros.js';
import { telaExportacao } from './exportacao.js';
import { telaUsuarios } from './usuarios.js';

// Tela → [função, permissão necessária]. O servidor valida as mesmas permissões em cada rota.
const TELAS = {
  painel: [telaPainel, 'painel.ver'],
  mesa: [telaMesa, 'mesa.ver'],
  metas: [telaMetas, 'metas.ver'],
  parametros: [telaParametros, 'parametros.ver'],
  importacao: [telaImportacao, 'importacao'],
  cadastros: [telaCadastros, 'cadastros.ver'],
  exportacao: [telaExportacao, 'exportacao'],
  usuarios: [telaUsuarios, 'usuarios'],
};

// Contexto compartilhado entre as telas. `guarda` é definida pela tela ativa
// e devolve false para impedir a saída (ex.: alterações não salvas na Mesa).
const ctx = {
  meta: null,
  sessao: null,
  ciclos: [],
  ano: null,
  guarda: null,
  pode: (permissao) => Boolean(ctx.sessao?.permissoes.includes(permissao)),
  async recarregarCiclos() {
    ctx.ciclos = await get('/api/ciclos');
    const preferido = lerPreferencia('ano');
    ctx.ano = ctx.ciclos.some((c) => c.ano === ctx.ano) ? ctx.ano
      : ctx.ciclos.some((c) => c.ano === preferido) ? preferido : ctx.ciclos[0]?.ano ?? null;
    const seletor = document.getElementById('ciclo');
    seletor.innerHTML = ctx.ciclos.length
      ? ctx.ciclos.map((c) => `<option value="${c.ano}"${c.ano === ctx.ano ? ' selected' : ''}>${c.ano}</option>`).join('')
      : '<option value="">Nenhum ciclo</option>';
  },
  navegar(hash) { location.hash = hash; },
  renderizar: () => renderizar(),
};

let hashAtual = location.hash;

function rotaAtual() {
  const [caminho, busca = ''] = location.hash.replace(/^#\/?/, '').split('?');
  return { tela: TELAS[caminho] ? caminho : 'painel', params: new URLSearchParams(busca) };
}

async function renderizar() {
  const { tela, params } = rotaAtual();
  document.querySelectorAll('#menu a').forEach((a) => {
    a.classList.toggle('ativo', a.dataset.tela === tela);
    if (a.dataset.tela === tela) {
      a.setAttribute('aria-current', 'page');
      document.title = `${a.textContent.trim()} · Distribuição de Metas`;
    } else a.removeAttribute('aria-current');
  });
  const area = document.getElementById('conteudo');
  ctx.guarda = null;
  const [funcao, permissao] = TELAS[tela];
  if (!ctx.pode(permissao)) {
    area.innerHTML = estadoVazio('Acesso não permitido.', 'Seu perfil não tem acesso a esta tela. Fale com o administrador se precisar.');
    return;
  }
  // Cada abertura de tela ganha um contêiner próprio. Se o usuário troca de tela enquanto a anterior ainda espera
  // a API (comum com o MySQL na rede), a anterior termina num contêiner já fora da página, sem achar null nem
  // apagar a tela nova.
  const raiz = document.createElement('div');
  raiz.className = 'tela';
  raiz.innerHTML = '<div class="carregando">Carregando…</div>';
  area.replaceChildren(raiz);
  try {
    await funcao(raiz, ctx, params);
  } catch (e) {
    if (!raiz.isConnected) return; // erro de uma tela que o usuário já deixou
    raiz.innerHTML = `<div class="vazio erro"><strong>Não foi possível abrir a tela.</strong><p>${esc(e.message)}</p></div>`;
    erroToast(e);
  }
}

function montarUsuario() {
  const { usuario, modo } = ctx.sessao;
  const perfil = ctx.meta.perfis[usuario.perfil]?.rotulo ?? usuario.perfil;
  const el = document.getElementById('usuario');
  el.innerHTML = `<strong title="${esc(usuario.login)}">${esc(usuario.nome)}</strong>
    <small>${esc(perfil)}${modo === 'simulado' ? ' · login simulado' : ''}</small>
    ${modo === 'desativado' ? '<small class="txt-erro">Autenticação desativada</small>'
    : `<span class="acoes-usuario">${modo === 'local' ? `<a class="btn btn-mini" href="${endereco('/auth/trocar-senha')}">Alterar senha</a>` : ''}<button class="btn btn-mini" id="sair" type="button">Sair</button></span>`}`;
  el.querySelector('#sair')?.addEventListener('click', async () => {
    if (ctx.guarda && !ctx.guarda()) return;
    ctx.guarda = null;
    try {
      const { redirecionar } = await post('/api/sessao/sair');
      location.href = redirecionar;
    } catch (e) { erroToast(e); }
  });
  document.querySelectorAll('#menu a').forEach((a) => { a.hidden = !ctx.pode(TELAS[a.dataset.tela][1]); });
}

// Em telas estreitas (até 1024 px, ver styles.css) o menu lateral vira uma gaveta aberta pelo botão "Menu".
const botaoMenu = document.getElementById('abrir-menu');
function alternarMenu(aberto) {
  document.body.classList.toggle('menu-aberto', aberto);
  botaoMenu.setAttribute('aria-expanded', String(aberto));
  if (aberto) document.querySelector('#menu a:not([hidden])')?.focus();
}
botaoMenu.addEventListener('click', () => alternarMenu(!document.body.classList.contains('menu-aberto')));
document.getElementById('veu').addEventListener('click', () => alternarMenu(false));
document.getElementById('menu').addEventListener('click', (e) => { if (e.target.closest('a')) alternarMenu(false); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.body.classList.contains('menu-aberto')) { alternarMenu(false); botaoMenu.focus(); }
});

window.addEventListener('hashchange', () => {
  if (ctx.guarda && !ctx.guarda()) {
    history.replaceState(null, '', hashAtual);
    return;
  }
  hashAtual = location.hash;
  renderizar();
});

window.addEventListener('beforeunload', (e) => {
  if (ctx.guarda && !ctx.guarda(true)) e.preventDefault();
});

document.getElementById('ciclo').addEventListener('change', (e) => {
  if (ctx.guarda && !ctx.guarda()) { e.target.value = ctx.ano; return; }
  ctx.ano = Number(e.target.value);
  gravarPreferencia('ano', ctx.ano);
  renderizar();
});

(async function iniciar() {
  try {
    [ctx.sessao, ctx.meta] = await Promise.all([get('/api/sessao'), get('/api/meta')]);
    if (ctx.sessao.trocar_senha) { location.href = endereco('/auth/trocar-senha'); return; }
    montarUsuario();
    document.getElementById('versao').textContent = `Distribuição de Metas · versão ${ctx.meta.versao}`;
    await ctx.recarregarCiclos();
  } catch (e) {
    erroToast(e);
    if (!ctx.sessao) return;
  }
  // Volta para a tela em que o usuário estava quando a sessão expirou.
  let retorno = null;
  try { retorno = sessionStorage.getItem('metas.retorno'); sessionStorage.removeItem('metas.retorno'); } catch { /* sem armazenamento */ }
  if (retorno && retorno !== location.hash) {
    history.replaceState(null, '', retorno);
    hashAtual = retorno;
  }
  renderizar();
})();
