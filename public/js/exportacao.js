import { get } from './api.js';
import { esc, toast, erroToast, estadoVazio, baixarArquivo } from './ui.js';
import { carregarSheetJs } from './assistente-importacao.js';

// Bases para o Power BI: históricos de vínculo (com vigência), realizado e metas por grupo de carteira.
export async function telaExportacao(raiz, ctx) {
  const tipos = await get('/api/exportacao');
  raiz.innerHTML = `
    <header class="tela-cab">
      <div>
        <h1>Exportar para Power BI</h1>
        <p class="sub">Bases para acompanhar o desempenho dos grupos de carteira no tempo, independente dos responsáveis,
          e a trajetória de cada gerente, assistente e promotor pelos grupos e carteiras. Vigências: início inclusivo, fim exclusivo (vazio = vigente).</p>
      </div>
    </header>
    <section class="cartao">
      <div class="tabela-wrap"><table class="tabela">
        <thead><tr><th>Base</th><th>Conteúdo</th><th></th></tr></thead>
        <tbody>${tipos.map((t) => `<tr>
          <td><strong>${esc(t.titulo)}</strong>${t.porCiclo ? `<br><small class="muted">Ciclo ${esc(ctx.ano ?? '—')}</small>` : ''}</td>
          <td class="muted">${esc(t.descricao)}</td>
          <td class="acoes-linha">
            <button class="btn btn-mini" data-tipo="${esc(t.tipo)}" data-formato="xlsx" ${t.porCiclo && !ctx.ano ? 'disabled' : ''}>XLSX</button>
            <button class="btn btn-mini" data-tipo="${esc(t.tipo)}" data-formato="csv" ${t.porCiclo && !ctx.ano ? 'disabled' : ''}>CSV</button>
          </td></tr>`).join('') || `<tr><td colspan="3">${estadoVazio('Nenhuma base disponível.')}</td></tr>`}</tbody>
      </table></div>
      <p class="sub">O CSV usa ponto e vírgula e vírgula decimal (padrão brasileiro do Excel e do Power BI em português).</p>
    </section>`;

  raiz.querySelectorAll('[data-tipo]').forEach((b) => b.addEventListener('click', async () => {
    const t = tipos.find((x) => x.tipo === b.dataset.tipo);
    b.disabled = true;
    try {
      const dados = await get(`/api/exportacao/${t.tipo}${t.porCiclo ? `?ano=${ctx.ano}` : ''}`);
      const nome = `${t.tipo}${t.porCiclo ? `_${ctx.ano}` : ''}`;
      if (b.dataset.formato === 'csv') baixarCsvDecimal(nome, dados);
      else await baixarXlsxDados(nome, dados);
      toast(`${dados.linhas.length} linha(s) exportada(s).`, 'sucesso');
    } catch (e) { erroToast(e); } finally { b.disabled = false; }
  }));
}

const campoCsv = (v) => {
  const s = typeof v === 'number' ? String(v).replace('.', ',') : String(v ?? '');
  return /[;"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

function baixarCsvDecimal(nome, { colunas, linhas }) {
  baixarArquivo(`${nome}.csv`, '﻿' + [colunas, ...linhas].map((l) => l.map(campoCsv).join(';')).join('\r\n'));
}

// Números ficam numéricos na planilha; códigos (texto) preservam zeros à esquerda.
async function baixarXlsxDados(nome, { titulo, colunas, linhas }) {
  const XLSX = await carregarSheetJs();
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([colunas, ...linhas.map((l) => l.map((v) => v ?? ''))]);
  ws['!cols'] = colunas.map((c) => ({ wch: Math.max(c.length + 2, 12) }));
  XLSX.utils.book_append_sheet(wb, ws, 'Dados');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([[titulo], [`Gerado em ${new Date().toLocaleString('pt-BR')}`]]), 'Sobre');
  XLSX.writeFile(wb, `${nome}.xlsx`);
}
