import { get, post } from './api.js';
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
  document.querySelectorAll('#menu a').forEach((a) => a.classList.toggle('ativo', a.dataset.tela === tela));
  const raiz = document.getElementById('conteudo');
  ctx.guarda = null;
  const [funcao, permissao] = TELAS[tela];
  if (!ctx.pode(permissao)) {
    raiz.innerHTML = estadoVazio('Acesso não permitido.', 'Seu perfil não tem acesso a esta tela. Fale com o administrador se precisar.');
    return;
  }
  raiz.innerHTML = '<div class="carregando">Carregando…</div>';
  try {
    await funcao(raiz, ctx, params);
  } catch (e) {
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
    : `<span class="acoes-usuario">${modo === 'local' ? '<a class="btn btn-mini" href="/auth/trocar-senha">Alterar senha</a>' : ''}<button class="btn btn-mini" id="sair" type="button">Sair</button></span>`}`;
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

// Aparência: claro, escuro ou o padrão do sistema operacional (tema.js aplica antes de desenhar).
function montarTema() {
  const seletor = document.getElementById('tema');
  const atual = lerPreferencia('tema', 'sistema');
  seletor.value = ['claro', 'escuro'].includes(atual) ? atual : 'sistema';
  seletor.addEventListener('change', () => {
    const tema = seletor.value;
    if (tema === 'sistema') document.documentElement.removeAttribute('data-tema');
    else document.documentElement.setAttribute('data-tema', tema);
    gravarPreferencia('tema', tema);
  });
}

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
  montarTema();
  try {
    [ctx.sessao, ctx.meta] = await Promise.all([get('/api/sessao'), get('/api/meta')]);
    if (ctx.sessao.trocar_senha) { location.href = '/auth/trocar-senha'; return; }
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
