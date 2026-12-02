// Tela "Metas da Matriz": metas anuais por agência × segmento × produto do ciclo selecionado. Desde a v2.3 tem
// pesquisa (textos e valores), seleção múltipla e exclusão em massa com dupla confirmação, como nos Cadastros.
import { get, del, post } from './api.js';
import {
  esc, estadoVazio, opcoesHtml, formatarComUnidade, confirmar, confirmarDigitando, toast, erroToast, modal, lerPreferencia, gravarPreferencia,
} from './ui.js';

const natureza = (m) => (m.natureza_meta === 'ESTOQUE_SALDO' ? 'Estoque/saldo' : 'Fluxo/produção');
const excluivel = (m) => m.fluxo_status === 'RASCUNHO';

// Situação da meta: [texto do selo, classe].
function situacao(m) {
  if (m.fluxo_status === 'VALIDADA') return ['Validada', 'selo-ok'];
  if (m.distribuido === null) return ['Não aberta', ''];
  if (m.fluxo_status === 'ENVIADA') return ['Enviada ao GRD', 'selo-enviada'];
  const delta = m.valor_meta_anual - m.distribuido;
  if (delta === 0) return ['Fechada', 'selo-pronta'];
  return [`${delta > 0 ? 'Saldo' : 'Excedente'} ${formatarComUnidade(Math.abs(delta), m.unidade_medida)}`, 'selo-andamento'];
}

// Texto em que a pesquisa procura. Valores entram formatados ("R$ 1.500,00") e sem o separador de milhar
// ("1500,00"), para que "1500", "1.500" e "1500,5" encontrem a meta.
function textoDaMeta(m) {
  const valores = [m.valor_meta_anual, m.distribuido].filter((v) => v !== null).map((v) => formatarComUnidade(v, m.unidade_medida));
  return [m.codigo_filial, m.filial_nome, m.segmento_codigo, m.segmento_nome, m.produto_codigo, m.produto_nome, natureza(m), situacao(m)[0],
    ...valores, ...valores.map((v) => v.replace(/\./g, ''))].join(' ').toLowerCase();
}

function combina(m, termo) {
  if (!termo) return true;
  const texto = m._busca ??= textoDaMeta(m);
  // Número digitado com ponto de milhar ("1.500") procura também sem ele.
  return termo.split(/\s+/).every((t) => texto.includes(t) || (/^[\d.,-]+$/.test(t) && texto.includes(t.replace(/\./g, ''))));
}

export async function telaMetas(raiz, ctx) {
  if (!ctx.ano) {
    raiz.innerHTML = estadoVazio('Nenhum ciclo de metas cadastrado.', 'Importe as metas da Matriz para criar o ciclo.');
    return;
  }
  const filiais = await get('/api/cad/filiais');
  const podeEditar = ctx.pode('metas.editar');
  let filialId = lerPreferencia('metas.filial', '');
  let metas = [];
  let visiveis = [];
  let busca = '';
  const selecionados = new Set();

  raiz.innerHTML = `
    <header class="tela-cab">
      <div>
        <h1>Metas da Matriz</h1>
        <p class="sub">Metas anuais Top-Down do ciclo ${ctx.ano} por Agência, Segmento e Produto.</p>
      </div>
      <div class="acoes">
        <label class="campo-inline">Agência<select id="mt-filial">${opcoesHtml(filiais, filialId, { vazio: 'Todas', rotulo: (f) => `${f.codigo_filial} · ${f.nome}` })}</select></label>
        ${podeEditar ? '<a class="btn btn-primario" href="#/importacao?tipo=metas">Importar metas</a>' : ''}
      </div>
    </header>
    <section class="cartao">
      <div class="lista-cab">
        <input type="search" id="mt-busca" placeholder="Pesquisar agência, segmento, produto, situação ou valor…" aria-label="Pesquisar metas">
        <span class="muted" id="mt-contagem" aria-live="polite"></span>
      </div>
      ${podeEditar ? `<div class="barra-lote" id="mt-lote" hidden>
        <strong data-qtd></strong>
        <button type="button" class="btn btn-mini btn-perigo-texto" data-lote="excluir">Excluir selecionadas</button>
        <button type="button" class="btn btn-mini" data-lote="limpar">Limpar seleção</button>
      </div>` : ''}
      <div id="mt-lista"></div>
    </section>`;

  const lista = raiz.querySelector('#mt-lista');

  const atualizarLote = () => {
    const barra = raiz.querySelector('#mt-lote');
    if (!barra) return;
    barra.hidden = !selecionados.size;
    barra.querySelector('[data-qtd]').textContent = `${selecionados.size} selecionada(s)`;
    const todos = raiz.querySelector('#mt-todos');
    if (!todos) return;
    const elegiveis = visiveis.filter(excluivel);
    const marcados = elegiveis.filter((m) => selecionados.has(m.id)).length;
    todos.disabled = !elegiveis.length;
    todos.checked = elegiveis.length > 0 && marcados === elegiveis.length;
    todos.indeterminate = marcados > 0 && marcados < elegiveis.length;
  };

  function desenhar() {
    const termo = busca.trim().toLowerCase();
    visiveis = metas.filter((m) => combina(m, termo));
    raiz.querySelector('#mt-contagem').textContent = metas.length
      ? (termo ? `${visiveis.length} de ${metas.length} meta(s)` : `${metas.length} meta(s)`) : '';
    if (!metas.length) {
      lista.innerHTML = estadoVazio('Nenhuma meta para o filtro.', 'Use Importação de dados → Metas Anuais da Matriz.');
      atualizarLote();
      return;
    }
    const colunas = podeEditar ? 9 : 8;
    lista.innerHTML = `<div class="tabela-wrap"><table class="tabela">
      <thead><tr>${podeEditar ? '<th class="col-selecao"><input type="checkbox" id="mt-todos" aria-label="Selecionar todas as metas visíveis que podem ser excluídas"></th>' : ''}
        <th>Agência</th><th>Segmento</th><th>Produto</th><th>Natureza</th><th class="num">Meta anual</th><th class="num">Distribuído</th><th>Situação</th><th></th></tr></thead>
      <tbody>${visiveis.length ? visiveis.map((m) => {
    const [texto, classe] = situacao(m);
    const marcada = selecionados.has(m.id);
    return `<tr${marcada ? ' class="selecionada"' : ''}>
        ${podeEditar ? `<td class="col-selecao"><input type="checkbox" data-sel="${m.id}" aria-label="Selecionar"${marcada ? ' checked' : ''}
          ${excluivel(m) ? '' : 'disabled title="Agência enviada ou validada: a meta não pode ser excluída"'}></td>` : ''}
        <td>${esc(m.codigo_filial)} · ${esc(m.filial_nome)}</td>
        <td>${esc(m.segmento_nome)}</td>
        <td>${esc(m.produto_codigo)} · ${esc(m.produto_nome)}</td>
        <td>${natureza(m)}</td>
        <td class="num">${esc(formatarComUnidade(m.valor_meta_anual, m.unidade_medida))}</td>
        <td class="num">${m.distribuido === null ? '—' : esc(formatarComUnidade(m.distribuido, m.unidade_medida))}</td>
        <td><span class="selo ${classe}">${esc(texto)}</span></td>
        <td class="acoes-linha">
          <a class="btn btn-mini" href="#/mesa?filial=${m.filial_id}&segmento=${m.segmento_id}&produto=${m.produto_id}">Abrir</a>
          ${podeEditar ? `<button class="btn btn-mini btn-perigo-texto" data-excluir="${m.id}" ${excluivel(m) ? '' : 'disabled'}>Excluir</button>` : ''}
        </td></tr>`;
  }).join('') : `<tr><td colspan="${colunas}">${estadoVazio('Nenhuma meta encontrada na pesquisa.')}</td></tr>`}</tbody>
    </table></div>`;
    atualizarLote();
  }

  async function carregar() {
    metas = await get(`/api/metas?ano=${ctx.ano}${filialId ? `&filial_id=${filialId}` : ''}`);
    // A seleção só guarda metas que ainda existem e podem ser excluídas.
    const ids = new Set(metas.filter(excluivel).map((m) => m.id));
    for (const id of [...selecionados]) if (!ids.has(id)) selecionados.delete(id);
    desenhar();
  }

  // Dupla confirmação: o resumo das metas e depois a digitação de um código. O servidor exclui uma a uma e devolve
  // as que ficaram (agência enviada ou validada no meio do caminho).
  async function excluirSelecionadas() {
    const escolhidas = metas.filter((m) => selecionados.has(m.id));
    const nomes = escolhidas.map((m) => `${m.codigo_filial} · ${m.segmento_nome} · ${m.produto_codigo} · ${m.produto_nome}`);
    const seguir = await new Promise((resolve) => {
      modal({
        titulo: `Excluir ${escolhidas.length} meta(s)`,
        largura: 560,
        montar(corpo, fechar) {
          corpo.innerHTML = `<p>As metas e as distribuições correspondentes (com seus ajustes) serão excluídas. A exclusão é definitiva.</p>
            <ul class="lista-lote">${nomes.slice(0, 12).map((n) => `<li>${esc(n)}</li>`).join('')}${nomes.length > 12 ? `<li class="muted">e mais ${nomes.length - 12}…</li>` : ''}</ul>
            <div class="modal-acoes"><button type="button" class="btn" data-nao>Cancelar</button>
              <button type="button" class="btn btn-perigo" data-sim>Continuar</button></div>`;
          let respondido = false;
          const responder = (v) => { if (!respondido) { respondido = true; fechar(); resolve(v); } };
          corpo.querySelector('[data-nao]').addEventListener('click', () => responder(false));
          corpo.querySelector('[data-sim]').addEventListener('click', () => responder(true));
          corpo.closest('dialog').addEventListener('close', () => responder(false));
        },
      });
    });
    if (!seguir) return;
    const ok = await confirmarDigitando(`Excluir ${escolhidas.length} meta(s) da Matriz do ciclo ${ctx.ano}.`, { titulo: 'Confirmar: excluir em lote', ok: 'Excluir' });
    if (!ok) return;
    try {
      const r = await post('/api/metas/lote', { ids: escolhidas.map((m) => m.id) });
      selecionados.clear();
      r.falhas.forEach((f) => selecionados.add(f.id));
      await carregar();
      if (!r.falhas.length) { toast(`${r.concluidos} meta(s) excluída(s).`, 'sucesso'); return; }
      modal({
        titulo: `${r.concluidos} de ${r.total} meta(s) excluída(s)`,
        largura: 760,
        montar(corpo) {
          corpo.innerHTML = `<p class="sub">As metas abaixo ficaram como estavam:</p>
            <div class="tabela-wrap altura-limitada"><table class="tabela compacta"><thead><tr><th>Meta</th><th>Motivo</th></tr></thead>
            <tbody>${r.falhas.map((f) => `<tr><td>${esc(f.registro)}</td><td>${esc(f.mensagem)}</td></tr>`).join('')}</tbody></table></div>`;
        },
      });
    } catch (e) { erroToast(e); }
  }

  raiz.querySelector('#mt-filial').addEventListener('change', (e) => {
    filialId = e.target.value;
    gravarPreferencia('metas.filial', filialId);
    carregar().catch(erroToast);
  });
  raiz.querySelector('#mt-busca').addEventListener('input', (e) => { busca = e.target.value; desenhar(); });
  raiz.querySelector('#mt-lote')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-lote]');
    if (!b) return;
    if (b.dataset.lote === 'limpar') { selecionados.clear(); desenhar(); return; }
    excluirSelecionadas();
  });
  lista.addEventListener('change', (e) => {
    if (e.target.id === 'mt-todos') {
      for (const m of visiveis.filter(excluivel)) {
        if (e.target.checked) selecionados.add(m.id); else selecionados.delete(m.id);
      }
      desenhar();
      return;
    }
    const caixa = e.target.closest('[data-sel]');
    if (!caixa) return;
    const id = Number(caixa.dataset.sel);
    if (caixa.checked) selecionados.add(id); else selecionados.delete(id);
    caixa.closest('tr').classList.toggle('selecionada', caixa.checked);
    atualizarLote();
  });
  lista.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-excluir]');
    if (!b) return;
    const ok = await confirmar('A meta e a distribuição correspondente (com seus ajustes) serão excluídas.', { titulo: 'Excluir meta', ok: 'Excluir', perigo: true });
    if (!ok) return;
    try {
      await del(`/api/metas/${b.dataset.excluir}`);
      toast('Meta excluída.', 'sucesso');
      await carregar();
    } catch (err) { erroToast(err); }
  });

  await carregar();
}
