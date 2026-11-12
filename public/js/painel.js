import { get, post } from './api.js';
import { esc, estadoVazio, formatarDataHora, confirmar, toast, erroToast, modal } from './ui.js';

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
  grupos_sem_principal: {
    titulo: 'Grupos sem carteira principal', icone: 'i-alerta', coluna: 'Grupo de carteira', cadastro: 'grupos_carteira', destino: 'grupos de carteira',
    ajuda: 'Grupos com carteiras e sem a carteira principal (obrigatória). Indique a principal no formulário do grupo.',
  },
  segmentos_sem_grupo: {
    titulo: 'Segmentos sem grupo na agência', icone: 'i-alerta', coluna: 'Agência segmentada', cadastro: 'grupos_carteira', destino: 'grupos de carteira',
    ajuda: 'Toda agência precisa, em cada segmento, de ao menos um grupo ativo com carteira ativa, e a falta dele impede enviar e validar. Ajuste os grupos ou marque a agência como segmentada no cadastro dela.',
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
  if (fluxo.status === 'VALIDADA') return ['ok', `Validada em ${formatarDataHora(fluxo.validado_em)}${fluxo.validado_por ? ` por ${fluxo.validado_por}` : ''}`];
  if (fluxo.status === 'ENVIADA') return ['enviada', `Aguardando o GRD desde ${formatarDataHora(fluxo.enviado_em)}`];
  return f.pode_validar ? ['pronta', 'Pronta para enviar'] : ['andamento', 'Em distribuição'];
}

export async function telaPainel(raiz, ctx) {
  if (!ctx.ano) {
    raiz.innerHTML = estadoVazio('Nenhum ciclo de metas cadastrado.', 'Crie um ciclo em Parâmetros do ciclo ou importe metas da Matriz.');
    return;
  }
  const [filiais, ciclo, estrutura] = await Promise.all([
    get(`/api/painel?ano=${ctx.ano}`),
    Promise.resolve(ctx.ciclos.find((c) => c.ano === ctx.ano)),
    get('/api/painel/estrutura'),
  ]);
  const validadas = filiais.filter((f) => f.fluxo.status === 'VALIDADA').length;
  const enviadas = filiais.filter((f) => f.fluxo.status === 'ENVIADA').length;
  const pares = filiais.reduce((a, f) => a + f.pares, 0);
  const fechados = filiais.reduce((a, f) => a + f.pares_fechados, 0);
  const ehGrd = ctx.sessao.usuario.perfil === 'GRD';
  const semEscopo = ctx.pode('cadastros.ver') ? ['Nenhuma agência ativa.', '']
    : ehGrd ? ['Nenhuma agência sob a sua gestão.', 'Peça ao planejamento para vincular as suas agências ao seu cadastro de GRD.']
      : ['Nenhuma agência vinculada ao seu usuário.', 'Peça ao administrador para vincular as suas agências.'];

  raiz.innerHTML = `
    <header class="tela-cab">
      <div>
        <h1>Painel do ciclo ${ctx.ano}</h1>
        <p class="sub">${ehGrd ? 'Agências sob a sua gestão: ajuste, valide ou devolva a distribuição de cada uma.'
          : 'Acompanhamento do desdobramento das metas da Matriz por agência: distribuição → validação do GRD.'}</p>
      </div>
      ${ctx.meta.recursos?.recarregarExemplo && ctx.pode('admin.exemplo') ? '<button class="btn" id="p-exemplo" title="Apaga todos os dados e recarrega a cooperativa de exemplo">Recarregar dados de exemplo</button>' : ''}
    </header>
    <section class="kpis">
      <div class="kpi"><span class="icone i-check" aria-hidden="true"></span><span>Agências validadas</span><strong>${validadas} / ${filiais.length}</strong></div>
      <div class="kpi ${enviadas ? 'alerta' : ''}"><span class="icone i-relogio" aria-hidden="true"></span><span>Aguardando validação do GRD</span><strong>${enviadas}</strong></div>
      <div class="kpi"><span class="icone i-documento-check" aria-hidden="true"></span><span>Combinações fechadas</span><strong>${fechados} / ${pares}</strong></div>
      <div class="kpi"><span class="icone i-risco" aria-hidden="true"></span><span>Trava de alçada · pesos histórico / tamanho</span><strong>±${(ciclo.percentual_max_variacao_gn_bp / 100).toLocaleString('pt-BR')}% · ${ciclo.peso_historico_bp / 100}/${ciclo.peso_tamanho_carteira_bp / 100}</strong>
        <small>Tamanho: associados ${(ciclo.peso_associados_bp ?? 5000) / 100}% · saldo ${(10000 - (ciclo.peso_associados_bp ?? 5000)) / 100}%</small></div>
    </section>
    <h2 class="titulo-secao">Estrutura das carteiras</h2>
    <section class="kpis">
      ${Object.entries(INDICADORES).map(([chave, ind]) => {
        const n = estrutura[chave].length;
        return `<button type="button" class="kpi kpi-botao ${n ? 'alerta' : 'ok'}" data-indicador="${chave}" ${n ? '' : 'disabled'}>
          <span class="icone ${ind.icone}" aria-hidden="true"></span><span>${esc(ind.titulo)}</span><strong>${n}</strong>
          <small>${n ? 'Ver a lista' : 'Nenhuma pendência'}</small></button>`;
      }).join('')}
    </section>
    <section class="cartoes-filiais">
      ${filiais.length ? filiais.map((f) => {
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
      }).join('') : estadoVazio(...semEscopo)}
    </section>`;

  // A CSP não aceita atributo style no HTML: a largura da barra é aplicada pelo DOM.
  raiz.querySelectorAll('.progresso [data-pct]').forEach((barra) => { barra.style.width = `${barra.dataset.pct}%`; });

  raiz.querySelectorAll('[data-indicador]').forEach((b) => b.addEventListener('click', () => {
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
  }));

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
}
