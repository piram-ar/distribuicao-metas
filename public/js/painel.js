import { get, post } from './api.js';
import { esc, estadoVazio, formatarDataHora, confirmar, toast, erroToast } from './ui.js';

export async function telaPainel(raiz, ctx) {
  if (!ctx.ano) {
    raiz.innerHTML = estadoVazio('Nenhum ciclo de metas cadastrado.', 'Crie um ciclo em Parâmetros do ciclo ou importe metas da Matriz.');
    return;
  }
  const [filiais, ciclo] = await Promise.all([
    get(`/api/painel?ano=${ctx.ano}`),
    Promise.resolve(ctx.ciclos.find((c) => c.ano === ctx.ano)),
  ]);
  const homologadas = filiais.filter((f) => f.homologacao).length;
  const pares = filiais.reduce((a, f) => a + f.pares, 0);
  const fechados = filiais.reduce((a, f) => a + f.pares_fechados, 0);

  raiz.innerHTML = `
    <header class="tela-cab">
      <div>
        <h1>Painel do ciclo ${ctx.ano}</h1>
        <p class="sub">Acompanhamento do desdobramento das metas da Matriz por filial.</p>
      </div>
      ${ctx.meta.recursos?.recarregarExemplo && ctx.pode('admin.exemplo') ? '<button class="btn" id="p-exemplo" title="Apaga todos os dados e recarrega a cooperativa de exemplo">Recarregar dados de exemplo</button>' : ''}
    </header>
    <section class="kpis">
      <div class="kpi"><span>Filiais homologadas</span><strong>${homologadas} / ${filiais.length}</strong></div>
      <div class="kpi"><span>Combinações fechadas</span><strong>${fechados} / ${pares}</strong></div>
      <div class="kpi"><span>Trava de alçada</span><strong>±${(ciclo.percentual_max_variacao_gn_bp / 100).toLocaleString('pt-BR')}%</strong></div>
      <div class="kpi"><span>Pesos histórico / tamanho</span><strong>${ciclo.peso_historico_bp / 100}% / ${ciclo.peso_tamanho_carteira_bp / 100}%</strong></div>
    </section>
    <section class="cartoes-filiais">
      ${filiais.length ? filiais.map((f) => {
        const pct = f.pares ? Math.round((f.pares_fechados / f.pares) * 100) : 0;
        const situacao = f.homologacao ? ['ok', `Homologada em ${formatarDataHora(f.homologacao.homologado_em)}${f.homologacao.homologado_por ? ` por ${f.homologacao.homologado_por}` : ''}`]
          : f.pode_homologar ? ['pronta', 'Pronta para homologar'] : ['andamento', 'Em distribuição'];
        return `<article class="cartao cartao-filial">
          <div class="cartao-filial-cab">
            <div><h2>${esc(f.filial.codigo_filial)} · ${esc(f.filial.nome)}</h2><p class="sub">${esc(f.filial.cidade_uf || '')}</p></div>
            <span class="selo selo-${situacao[0]}">${esc(situacao[1])}</span>
          </div>
          <div class="progresso" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" aria-label="Combinações fechadas">
            <span style="width:${pct}%"></span></div>
          <p class="sub">${f.pares_fechados} de ${f.pares} combinações Segmento × Produto fechadas.</p>
          ${f.pendencias.length && !f.homologacao ? `<ul class="lista-pendencias">${f.pendencias.slice(0, 4).map((p) => `<li>${esc(p)}</li>`).join('')}
            ${f.pendencias.length > 4 ? `<li class="muted">e mais ${f.pendencias.length - 4}…</li>` : ''}</ul>` : ''}
          <a class="btn btn-primario" href="#/mesa?filial=${f.filial.id}">Abrir mesa de distribuição</a>
        </article>`;
      }).join('') : estadoVazio(ctx.pode('cadastros.ver') ? 'Nenhuma filial ativa.' : 'Nenhuma filial vinculada ao seu usuário.', ctx.pode('cadastros.ver') ? '' : 'Peça ao administrador para vincular as suas filiais.')}
    </section>`;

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
