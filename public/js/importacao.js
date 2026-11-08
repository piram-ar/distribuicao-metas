// Tela "Importação de dados": escolhe o tipo de carga (metas, histórico, posição) e abre o assistente de importação.
import { get } from './api.js';
import { esc, erroToast, modal, formatarDataHora, estadoVazio } from './ui.js';
import { montarAssistente, tabelaMensagens, baixarErros } from './assistente-importacao.js';

export async function telaImportacao(raiz, ctx, params) {
  const layouts = ctx.meta.layouts;
  let tipo = layouts[params.get('tipo')] ? params.get('tipo') : 'metas';

  raiz.innerHTML = `
    <header class="tela-cab">
      <div>
        <h1>Importação de dados</h1>
        <p class="sub">Cargas em CSV ou XLSX com pré-validação, mapeamento de colunas e log de erros. Nada é gravado antes de você confirmar.
          Para importar cadastros (agências, GRDs, gerentes, assistentes, promotores, carteiras, grupos…), use o botão Importar de cada cadastro.</p>
      </div>
    </header>
    <section class="tipos-carga" role="tablist">
      ${Object.entries(layouts).map(([k, l], i) => `<button role="tab" class="tipo-carga" data-tipo="${k}">
        <span class="passo">${i + 1}</span><strong>${esc(l.titulo)}</strong><small>${esc(l.descricao)}</small></button>`).join('')}
    </section>
    <section class="cartao" id="im-carga"></section>
    <section class="cartao" id="im-logs"></section>`;

  raiz.querySelectorAll('.tipo-carga').forEach((b) => b.addEventListener('click', () => {
    tipo = b.dataset.tipo;
    render();
  }));

  render();
  carregarLogs();

  function render() {
    raiz.querySelectorAll('.tipo-carga').forEach((b) => {
      b.classList.toggle('ativo', b.dataset.tipo === tipo);
      b.setAttribute('aria-selected', String(b.dataset.tipo === tipo));
    });
    montarAssistente(raiz.querySelector('#im-carga'), {
      layout: layouts[tipo],
      url: `/api/importacao/${tipo}`,
      nomeModelo: `modelo_${tipo}`,
      async aoImportar() {
        await ctx.recarregarCiclos();
        carregarLogs();
      },
    });
  }

  async function carregarLogs() {
    const elLogs = raiz.querySelector('#im-logs');
    const logs = await get('/api/importacao/logs');
    const titulo = (t) => (t.startsWith('cad:') ? `Cadastro · ${ctx.meta.entidades[t.slice(4)]?.titulo ?? t.slice(4)}` : layouts[t]?.titulo ?? t);
    elLogs.innerHTML = `<h2>Histórico de cargas</h2>${logs.length ? `<div class="tabela-wrap"><table class="tabela">
      <thead><tr><th>Data</th><th>Carga</th><th>Arquivo</th><th>Usuário</th><th class="num">Linhas</th><th class="num">Importadas</th><th class="num">Com erro</th><th></th></tr></thead>
      <tbody>${logs.map((l) => `<tr><td>${esc(formatarDataHora(l.criado_em))}</td><td>${esc(titulo(l.tipo))}</td>
        <td>${esc(l.arquivo || '')}</td><td>${esc(l.usuario || '')}</td><td class="num">${l.total_linhas}</td><td class="num">${l.linhas_importadas}</td>
        <td class="num ${l.linhas_com_erro ? 'txt-erro' : ''}">${l.linhas_com_erro}</td>
        <td><button class="btn btn-mini" data-log="${l.id}">Detalhes</button></td></tr>`).join('')}</tbody>
    </table></div>` : estadoVazio('Nenhuma carga realizada ainda.', 'Os dados de exemplo foram gerados diretamente no banco.')}`;
    elLogs.querySelectorAll('[data-log]').forEach((b) => b.addEventListener('click', async () => {
      try {
        const log = await get(`/api/importacao/logs/${b.dataset.log}`);
        modal({
          titulo: `Carga de ${formatarDataHora(log.criado_em)}`,
          largura: 900,
          montar(corpo) {
            corpo.innerHTML = `<p>${esc(titulo(log.tipo))} · ${esc(log.arquivo || '')} · ${log.linhas_importadas} de ${log.total_linhas} linha(s) importada(s).</p>
              ${tabelaMensagens(log.erros, log.avisos, log.erros.length) || '<p class="muted">Sem erros nem avisos.</p>'}
              ${log.erros.length ? '<div class="modal-acoes"><button class="btn" data-baixar>Baixar log de erros (CSV)</button></div>' : ''}`;
            corpo.querySelector('[data-baixar]')?.addEventListener('click', () => baixarErros(log.erros, log.tipo.replace(':', '_')));
          },
        });
      } catch (e) { erroToast(e); }
    }));
  }
}
