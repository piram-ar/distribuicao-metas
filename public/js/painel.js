import { get, post } from './api.js';
import { textoSituacao, nomeJanela, dataBr, dataDoInstante } from '../shared/calendario.js';
import { esc, estadoVazio, formatarDataHora, confirmar, toast, erroToast, modal, multiSelecao, lerPreferencia, gravarPreferencia } from './ui.js';

// Pendências de estrutura (GET /api/painel/estrutura), nas agências do escopo do usuário.
const INDICADORES = {
  carteiras_sem_grupo: {
    titulo: 'Carteiras sem grupo', icone: 'i-cadastros', coluna: 'Carteira', cadastro: 'carteiras', destino: 'carteiras',
    ajuda: 'Carteiras ativas que não pertencem a nenhum grupo: não recebem meta. Inclua cada uma num grupo (formulário do grupo ou da carteira).',
  },
  grupos_sem_gerente: {
    titulo: 'Grupos sem gerente', icone: 'i-avatar', coluna: 'Grupo de carteira', cadastro: 'grupos_carteira', destino: 'grupos de carteira',
    ajuda: 'Grupos ativos sem gerente de negócios. Indique o gerente no formulário do grupo, com a data do movimento.',
  },
  segmentos_sem_grupo: {
    titulo: 'Segmentos atendidos sem grupo', icone: 'i-alerta', coluna: 'Grupo ativo com carteira', cadastro: 'estrutura', destino: 'a estrutura das agências',
    ajuda: 'Cada segmento atendido pela agência precisa de ao menos um grupo ativo com carteira ativa, e a falta dele impede enviar e validar. Crie o grupo (Cadastros → Estrutura) ou retire o segmento de "Segmentos atendidos" no cadastro da agência.',
    valor: () => 'Não',
  },
  carteiras_sem_associados: {
    titulo: 'Carteiras sem posição de associados', icone: 'i-cadastros', coluna: 'Carteira', cadastro: 'carteiras', destino: 'carteiras',
    ajuda: 'Carteiras ativas sem o produto 1 (associados) na posição mais recente importada: na sugestão, entram só pelo saldo do produto. Importe a posição em Importação de dados.',
  },
};

// Selo da etapa do fluxo de cada agência no ciclo.
function situacao(f) {
  const { fluxo } = f;
  if (fluxo.status === 'VALIDADA') {
    const onde = fluxo.validado_pela === 'AGENCIA' ? 'Validada na agência' : 'Validada';
    return ['ok', `${onde} em ${formatarDataHora(fluxo.validado_em)}${fluxo.validado_por ? ` por ${fluxo.validado_por}` : ''}`];
  }
  if (fluxo.status === 'ENVIADA') return ['enviada', `Aguardando o GRD desde ${formatarDataHora(fluxo.enviado_em)}`];
  return f.pode_validar ? ['pronta', 'Pronta para enviar'] : ['andamento', 'Em distribuição'];
}

// Cartão de uma agência no Painel.
function cartaoFilial(f, ehGrd) {
  const pct = f.pares ? Math.round((f.pares_fechados / f.pares) * 100) : 0;
  const [classe, texto] = situacao(f);
  return `<article class="cartao cartao-filial">
    <div class="cartao-filial-cab">
      <div><h2>${esc(f.filial.codigo_filial)} · ${esc(f.filial.nome)}</h2>
        <p class="sub">${esc(f.filial.cidade_uf || '')}${f.grd ? ` · GRD ${esc(f.grd.nome)}` : ' · <span class="txt-erro">sem GRD</span>'}</p></div>
      <span class="selo selo-${classe}">${esc(texto)}</span>
    </div>
    <div class="progresso" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" aria-label="Combinações fechadas">
      <span data-pct="${pct}"></span></div>
    <p class="sub">${f.pares_fechados} de ${f.pares} combinações Segmento × Produto fechadas.</p>
    ${f.pendencias.length && f.fluxo.status !== 'VALIDADA' ? `<ul class="lista-pendencias">${f.pendencias.slice(0, 4).map((p) => `<li>${esc(p)}</li>`).join('')}
      ${f.pendencias.length > 4 ? `<li class="muted">e mais ${f.pendencias.length - 4}…</li>` : ''}</ul>` : ''}
    <a class="btn btn-primario" href="#/mesa?filial=${f.filial.id}">${ehGrd && f.fluxo.status === 'ENVIADA' ? 'Revisar e validar' : 'Abrir mesa de distribuição'}</a>
  </article>`;
}

// Painel paginado (v2.1): o servidor calcula só as agências da página; os filtros de agência e GRD (multisseleção) e o
// tamanho da página ficam salvos no navegador.
export async function telaPainel(raiz, ctx) {
  if (!ctx.ano) {
    raiz.innerHTML = estadoVazio('Nenhum ciclo de metas cadastrado.', 'Crie um ciclo em Parâmetros do ciclo ou importe metas da Matriz.');
    return;
  }
  const filtros = { filiais: [], grds: [], porPagina: 10, ...lerPreferencia('painel.filtros', {}) };
  let pagina = 1;
  const ciclo = ctx.ciclos.find((c) => c.ano === ctx.ano);
  const ehGrd = ctx.sessao.usuario.perfil === 'GRD';
  const semEscopo = ctx.pode('cadastros.ver') ? ['Nenhuma agência ativa.', '']
    : ehGrd ? ['Nenhuma agência sob a sua gestão.', 'Peça ao planejamento para vincular as suas agências ao seu cadastro de GRD.']
      : ['Nenhuma agência vinculada ao seu usuário.', 'Peça ao administrador para vincular as suas agências.'];

  raiz.innerHTML = `
    <header class="tela-cab">
      <div>
        <h1>Painel do ciclo ${ctx.ano}</h1>
        <p class="sub">${ehGrd ? 'Agências sob a sua gestão: ajuste, valide ou devolva a distribuição de cada uma.'
          : 'Acompanhamento do desdobramento das metas da Matriz por agência: distribuição → validação (na agência ou pelo GRD).'}</p>
      </div>
      ${ctx.meta.recursos?.recarregarExemplo && ctx.pode('admin.exemplo') ? '<button class="btn" id="p-exemplo" title="Apaga todos os dados e recarrega a cooperativa de exemplo">Recarregar dados de exemplo</button>' : ''}
    </header>
    <section class="kpis" id="p-kpis"></section>
    <h2 class="titulo-secao">Estrutura das carteiras</h2>
    <section class="kpis" id="p-estrutura"></section>
    <div class="filtros-painel" id="p-filtros">
      <div data-filtro="filiais"></div>
      <div data-filtro="grds"></div>
      <label class="campo campo-compacto">Agências por página
        <select id="p-por-pagina">${[10, 20, 50].map((n) => `<option value="${n}"${n === filtros.porPagina ? ' selected' : ''}>${n}</option>`).join('')}</select></label>
      <button type="button" class="btn btn-mini" id="p-limpar">Limpar filtros</button>
    </div>
    <section class="cartoes-filiais" id="p-cartoes" aria-live="polite"></section>
    <nav class="paginacao" id="p-paginacao" aria-label="Páginas de agências"></nav>`;

  const salvar = () => gravarPreferencia('painel.filtros', filtros);
  let opcoesMontadas = false;
  let estrutura = null;
  const comFiltros = (q) => {
    if (filtros.filiais.length) q.set('filiais', filtros.filiais.join(','));
    if (filtros.grds.length) q.set('grds', filtros.grds.join(','));
    return q;
  };
  // Filtro mudou: a lista, os indicadores do topo e os de estrutura são recalculados (v2.3).
  const aplicarFiltros = () => Promise.all([carregarPagina(), carregarEstrutura()]);

  async function carregarPagina() {
    const q = comFiltros(new URLSearchParams({ ano: ctx.ano, pagina, por_pagina: filtros.porPagina }));
    const cartoes = raiz.querySelector('#p-cartoes');
    cartoes.classList.add('carregando');
    let dados;
    try {
      dados = await get(`/api/painel?${q}`);
    } catch (e) {
      erroToast(e);
      return;
    } finally {
      cartoes.classList.remove('carregando');
    }
    // Filtro salvo que não existe mais (agência fora do escopo, GRD sem agências) é descartado.
    const validos = (lista, opcoes) => lista.filter((v) => opcoes.some((o) => String(o) === String(v)));
    const idsFiliais = dados.opcoes.filiais.map((f) => f.id);
    const idsGrds = [...dados.opcoes.grds.map((g) => g.id), ...(dados.opcoes.sem_grd ? [0] : [])];
    if (!opcoesMontadas) {
      opcoesMontadas = true;
      filtros.filiais = validos(filtros.filiais, idsFiliais).map(Number);
      filtros.grds = validos(filtros.grds, idsGrds).map(Number);
      multiSelecao(raiz.querySelector('[data-filtro="filiais"]'), {
        rotulo: 'Agências', todos: 'Todas',
        opcoes: dados.opcoes.filiais.map((f) => ({ valor: f.id, rotulo: `${f.codigo_filial} · ${f.nome}` })),
        selecionados: filtros.filiais,
        aoMudar: (lista) => { filtros.filiais = lista.map(Number); pagina = 1; salvar(); aplicarFiltros(); },
      });
      multiSelecao(raiz.querySelector('[data-filtro="grds"]'), {
        rotulo: 'GRD', todos: 'Todos',
        opcoes: [...dados.opcoes.grds.map((g) => ({ valor: g.id, rotulo: g.nome })), ...(dados.opcoes.sem_grd ? [{ valor: 0, rotulo: 'Sem GRD' }] : [])],
        selecionados: filtros.grds,
        aoMudar: (lista) => { filtros.grds = lista.map(Number); pagina = 1; salvar(); aplicarFiltros(); },
      });
      // Esconde os filtros quando o usuário só vê uma agência.
      raiz.querySelector('#p-filtros').hidden = dados.opcoes.filiais.length <= 1;
    }
    pagina = dados.pagina;
    renderKpis(dados);
    cartoes.innerHTML = dados.itens.length ? dados.itens.map((f) => cartaoFilial(f, ehGrd)).join('')
      : dados.opcoes.filiais.length ? estadoVazio('Nenhuma agência com estes filtros.', 'Ajuste ou limpe os filtros de agência e GRD.') : estadoVazio(...semEscopo);
    // A CSP não aceita atributo style no HTML: a largura da barra é aplicada pelo DOM.
    cartoes.querySelectorAll('.progresso [data-pct]').forEach((barra) => { barra.style.width = `${barra.dataset.pct}%`; });
    renderPaginacao(dados);
  }

  const filtrado = () => filtros.filiais.length || filtros.grds.length;
  const marcaFiltro = () => (filtrado() ? ' (filtro)' : '');

  // Calendário do ciclo (v2.3): janela aberta (até quando), ou fechado e a próxima janela; ciclo pausado (v2.4).
  function kpiCalendario(cal) {
    if (!cal || cal.modo === 'LIVRE') return '';
    if (cal.modo === 'PAUSADO') {
      return `<div class="kpi alerta" title="${esc(textoSituacao(cal))}"><span class="icone i-calendario" aria-hidden="true"></span>
        <span>Ciclo pausado</span><strong>${esc(dataDoInstante(cal.pausa.inicio))}</strong><small class="uma-linha">${esc(cal.pausa.motivo)}</small></div>`;
    }
    const titulo = cal.atual ? `${nomeJanela(cal.atual)} aberta` : 'Fora das janelas';
    const valor = cal.atual ? `até ${dataBr(cal.atual.fim)}` : cal.proxima ? `abre ${dataBr(cal.proxima.inicio)}` : '—';
    return `<div class="kpi ${cal.atual ? '' : 'alerta'}" title="${esc(textoSituacao(cal))}"><span class="icone i-calendario" aria-hidden="true"></span>
      <span>${esc(titulo)}</span><strong>${esc(valor)}</strong>
      <small>${esc(cal.atual ? (cal.modo === 'AJUSTE' ? 'Ajustes de ' + nomeJanela(cal.atual).replace('Ajuste de ', '') + ' em diante' : 'Todos os meses') : cal.proxima ? nomeJanela(cal.proxima) : 'Nenhuma janela futura')}</small></div>`;
  }

  function renderKpis(dados) {
    const r = dados.resumo;
    raiz.querySelector('#p-kpis').innerHTML = `
      <div class="kpi"><span class="icone i-check" aria-hidden="true"></span><span>Agências validadas${marcaFiltro()}</span><strong>${r.validadas} / ${r.agencias}</strong></div>
      <div class="kpi ${r.enviadas ? 'alerta' : ''}"><span class="icone i-relogio" aria-hidden="true"></span><span>Aguardando validação do GRD${marcaFiltro()}</span><strong>${r.enviadas}</strong></div>
      <div class="kpi"><span class="icone i-documento-check" aria-hidden="true"></span><span>Combinações fechadas${marcaFiltro()}</span><strong>${r.pares_fechados} / ${r.pares}</strong>
        ${r.sem_distribuicao ? `<small>${r.sem_distribuicao} ainda sem distribuição gerada</small>` : ''}</div>
      ${kpiCalendario(dados.calendario)}
      <div class="kpi"><span class="icone i-metas" aria-hidden="true"></span><span>Pesos histórico / tamanho</span><strong>${ciclo.peso_historico_bp / 100}/${ciclo.peso_tamanho_carteira_bp / 100}</strong>
        <small>Tamanho: associados ${(ciclo.peso_associados_bp ?? 5000) / 100}% · saldo ${(10000 - (ciclo.peso_associados_bp ?? 5000)) / 100}%</small></div>`;
  }

  function renderPaginacao(dados) {
    const nav = raiz.querySelector('#p-paginacao');
    if (dados.paginas <= 1) { nav.innerHTML = dados.total ? `<span class="muted">${dados.total} agência(s)</span>` : ''; return; }
    const inicio = (dados.pagina - 1) * dados.por_pagina + 1;
    const fim = Math.min(dados.pagina * dados.por_pagina, dados.total);
    nav.innerHTML = `<button type="button" class="btn btn-mini" data-ir="${dados.pagina - 1}" ${dados.pagina === 1 ? 'disabled' : ''}>‹ Anterior</button>
      <span>Agências ${inicio}–${fim} de ${dados.total} · página ${dados.pagina} de ${dados.paginas}</span>
      <button type="button" class="btn btn-mini" data-ir="${dados.pagina + 1}" ${dados.pagina === dados.paginas ? 'disabled' : ''}>Próxima ›</button>`;
  }

  raiz.querySelector('#p-paginacao').addEventListener('click', (e) => {
    const b = e.target.closest('[data-ir]');
    if (!b || b.disabled) return;
    pagina = Number(b.dataset.ir);
    carregarPagina();
    raiz.querySelector('#p-filtros').scrollIntoView({ block: 'start' });
  });
  raiz.querySelector('#p-por-pagina').addEventListener('change', (e) => {
    filtros.porPagina = Number(e.target.value);
    pagina = 1;
    salvar();
    carregarPagina();
  });
  raiz.querySelector('#p-limpar').addEventListener('click', () => {
    filtros.filiais = [];
    filtros.grds = [];
    salvar();
    opcoesMontadas = false;
    pagina = 1;
    aplicarFiltros();
  });

  // Indicadores de estrutura, nas agências do filtro (v2.3).
  async function carregarEstrutura() {
    try {
      estrutura = await get(`/api/painel/estrutura?${comFiltros(new URLSearchParams())}`);
    } catch (e) {
      erroToast(e);
      return;
    }
    raiz.querySelector('#p-estrutura').innerHTML = Object.entries(INDICADORES).map(([chave, ind]) => {
      const n = estrutura[chave].length;
      return `<button type="button" class="kpi kpi-botao ${n ? 'alerta' : 'ok'}" data-indicador="${chave}" ${n ? '' : 'disabled'}>
        <span class="icone ${ind.icone}" aria-hidden="true"></span><span>${esc(ind.titulo)}${marcaFiltro()}</span><strong>${n}</strong>
        <small>${n ? 'Ver a lista' : 'Nenhuma pendência'}</small></button>`;
    }).join('');
  }

  raiz.querySelector('#p-estrutura').addEventListener('click', (e) => {
    const b = e.target.closest('[data-indicador]');
    if (!b || b.disabled || !estrutura) return;
    const ind = INDICADORES[b.dataset.indicador];
    const linhas = estrutura[b.dataset.indicador];
    const podeCorrigir = ctx.pode('cadastros.editar');
    modal({
      titulo: `${ind.titulo} (${linhas.length})`,
      largura: 760,
      montar(corpo, fechar) {
        corpo.innerHTML = `<p class="sub">${esc(ind.ajuda)}</p>
          <div class="tabela-wrap"><table class="tabela compacta">
            <thead><tr><th>Agência</th><th>Segmento</th><th>${ind.coluna}</th></tr></thead>
            <tbody>${linhas.map((l) => `<tr><td>${esc(l.codigo_filial)} · ${esc(l.filial_nome)}</td><td>${esc(l.segmento_nome ?? '—')}</td>
              <td>${ind.valor ? esc(ind.valor(l)) : `${l.codigo_carteira ? `<code>${esc(l.codigo_carteira)}</code> ` : ''}${esc(l.nome)}`}</td></tr>`).join('')}</tbody>
          </table></div>
          ${podeCorrigir ? `<div class="modal-acoes"><a class="btn btn-primario" href="#/cadastros?e=${ind.cadastro}">Abrir ${esc(ind.destino)}</a></div>` : ''}`;
        corpo.querySelector('a')?.addEventListener('click', fechar);
      },
    });
  });

  raiz.querySelector('#p-exemplo')?.addEventListener('click', async () => {
    const ok = await confirmar('Todos os cadastros, metas, históricos e distribuições serão apagados e substituídos pelos dados de exemplo.',
      { titulo: 'Recarregar dados de exemplo', ok: 'Apagar e recarregar', perigo: true });
    if (!ok) return;
    try {
      await post('/api/admin/recarregar-exemplo');
      await ctx.recarregarCiclos();
      toast('Dados de exemplo recarregados.', 'sucesso');
      ctx.renderizar();
    } catch (e) { erroToast(e); }
  });

  // A lista vem primeiro: ela descarta os filtros salvos que não existem mais, antes da carga da estrutura.
  await carregarPagina();
  await carregarEstrutura();
}
