// Tela "Metas da Matriz": metas anuais por agência × segmento × produto do ciclo selecionado.
import { get, del } from './api.js';
import { esc, estadoVazio, opcoesHtml, formatarComUnidade, confirmar, toast, erroToast, lerPreferencia, gravarPreferencia } from './ui.js';

export async function telaMetas(raiz, ctx) {
  if (!ctx.ano) {
    raiz.innerHTML = estadoVazio('Nenhum ciclo de metas cadastrado.', 'Importe as metas da Matriz para criar o ciclo.');
    return;
  }
  const filiais = await get('/api/cad/filiais');
  let filialId = lerPreferencia('metas.filial', '');

  raiz.innerHTML = `
    <header class="tela-cab">
      <div>
        <h1>Metas da Matriz</h1>
        <p class="sub">Metas anuais Top-Down do ciclo ${ctx.ano} por Agência, Segmento e Produto.</p>
      </div>
      <div class="acoes">
        <label class="campo-inline">Agência<select id="mt-filial">${opcoesHtml(filiais, filialId, { vazio: 'Todas', rotulo: (f) => `${f.codigo_filial} · ${f.nome}` })}</select></label>
        <a class="btn btn-primario" href="#/importacao?tipo=metas">Importar metas</a>
      </div>
    </header>
    <section class="cartao" id="mt-lista"></section>`;

  const lista = raiz.querySelector('#mt-lista');
  raiz.querySelector('#mt-filial').addEventListener('change', (e) => {
    filialId = e.target.value;
    gravarPreferencia('metas.filial', filialId);
    carregar();
  });

  async function carregar() {
    const metas = await get(`/api/metas?ano=${ctx.ano}${filialId ? `&filial_id=${filialId}` : ''}`);
    if (!metas.length) {
      lista.innerHTML = estadoVazio('Nenhuma meta para o filtro.', 'Use Importação de dados → Metas Anuais da Matriz.');
      return;
    }
    const situacao = (m) => {
      if (m.fluxo_status === 'VALIDADA') return '<span class="selo selo-ok">Validada</span>';
      if (m.distribuido === null) return '<span class="selo">Não aberta</span>';
      if (m.fluxo_status === 'ENVIADA') return '<span class="selo selo-enviada">Enviada ao GRD</span>';
      const delta = m.valor_meta_anual - m.distribuido;
      if (delta === 0) return '<span class="selo selo-pronta">Fechada</span>';
      return `<span class="selo selo-andamento">${delta > 0 ? 'Saldo' : 'Excedente'} ${esc(formatarComUnidade(Math.abs(delta), m.unidade_medida))}</span>`;
    };
    lista.innerHTML = `<div class="tabela-wrap"><table class="tabela">
      <thead><tr><th>Agência</th><th>Segmento</th><th>Produto</th><th>Natureza</th><th class="num">Meta anual</th><th class="num">Distribuído</th><th>Situação</th><th></th></tr></thead>
      <tbody>${metas.map((m) => `<tr>
        <td>${esc(m.codigo_filial)} · ${esc(m.filial_nome)}</td>
        <td>${esc(m.segmento_nome)}</td>
        <td>${esc(m.produto_codigo)} · ${esc(m.produto_nome)}</td>
        <td>${m.natureza_meta === 'ESTOQUE_SALDO' ? 'Estoque/saldo' : 'Fluxo/produção'}</td>
        <td class="num">${esc(formatarComUnidade(m.valor_meta_anual, m.unidade_medida))}</td>
        <td class="num">${m.distribuido === null ? '—' : esc(formatarComUnidade(m.distribuido, m.unidade_medida))}</td>
        <td>${situacao(m)}</td>
        <td class="acoes-linha">
          <a class="btn btn-mini" href="#/mesa?filial=${m.filial_id}&segmento=${m.segmento_id}&produto=${m.produto_id}">Abrir</a>
          <button class="btn btn-mini btn-perigo-texto" data-excluir="${m.id}" ${m.fluxo_status !== 'RASCUNHO' ? 'disabled' : ''}>Excluir</button>
        </td></tr>`).join('')}</tbody>
    </table></div>`;
    lista.querySelectorAll('[data-excluir]').forEach((b) => b.addEventListener('click', async () => {
      const ok = await confirmar('A meta e a distribuição correspondente (com seus ajustes) serão excluídas.', { titulo: 'Excluir meta', ok: 'Excluir', perigo: true });
      if (!ok) return;
      try {
        await del(`/api/metas/${b.dataset.excluir}`);
        toast('Meta excluída.', 'sucesso');
        carregar();
      } catch (e) { erroToast(e); }
    }));
  }

  await carregar();
}
