// Assistente de importação reutilizável: modelo para download (CSV/XLSX), leitura de
// CSV ou XLSX, mapeamento de colunas, pré-visualização, validação simulada no servidor,
// importação das linhas válidas e log de erros. Usado na tela de Importação e nos Cadastros.
import { post } from './api.js';
import { esc, toast, erroToast, baixarArquivo } from './ui.js';

// SheetJS 0.20.3 (Apache-2.0) incluído no pacote: funciona sem acesso à internet.
const SHEETJS = '../vendor/xlsx.mjs';

export async function carregarSheetJs() {
  try {
    return await import(SHEETJS);
  } catch {
    throw new Error('Não foi possível carregar o leitor de XLSX. Use o formato CSV.');
  }
}

const normalizarCabecalho = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
  .trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

// CSV com detecção de separador (; , tab), aspas e quebras de linha dentro de campos.
// Cada linha devolvida guarda o número da linha física em que começa no arquivo.
function lerCsv(texto) {
  texto = texto.replace(/^﻿/, '');
  const primeira = texto.split(/\r?\n/, 1)[0];
  const separador = [';', ',', '\t'].map((d) => [d, primeira.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
  const linhas = [];
  let campo = '';
  let linha = [];
  let aspas = false;
  let numero = 1;
  let inicio = 1;
  for (let i = 0; i < texto.length; i++) {
    const ch = texto[i];
    if (aspas) {
      if (ch === '"') {
        if (texto[i + 1] === '"') { campo += '"'; i++; } else aspas = false;
      } else {
        if (ch === '\n') numero++;
        campo += ch;
      }
    } else if (ch === '"') aspas = true;
    else if (ch === separador) { linha.push(campo); campo = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && texto[i + 1] === '\n') i++;
      linha.push(campo);
      linhas.push({ celulas: linha, numero: inicio });
      linha = [];
      campo = '';
      numero++;
      inicio = numero;
    } else campo += ch;
  }
  if (campo !== '' || linha.length) { linha.push(campo); linhas.push({ celulas: linha, numero: inicio }); }
  return linhas.filter((l) => l.celulas.some((c) => String(c).trim() !== ''));
}

function decodificar(buffer) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
  catch { return new TextDecoder('windows-1252').decode(buffer); }
}

const dataLocal = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

async function lerPlanilha(buffer) {
  const XLSX = await carregarSheetJs();
  const wb = XLSX.read(buffer, { cellDates: true });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const linhas = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '', blankrows: true });
  const primeiraLinha = XLSX.utils.decode_range(ws['!ref'] || 'A1').s.r + 1;
  return linhas
    .map((celulas, i) => ({ celulas: celulas.map((c) => (c instanceof Date ? dataLocal(c) : c)), numero: primeiraLinha + i }))
    .filter((l) => l.celulas.some((c) => String(c).trim() !== ''));
}

const campoCsv = (v) => {
  const s = String(v ?? '');
  return /[;"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function baixarCsv(nome, linhas) {
  baixarArquivo(`${nome}.csv`, '﻿' + linhas.map((l) => l.map(campoCsv).join(';')).join('\r\n'));
}

function instrucoes(layout) {
  return [
    ['Coluna', 'Obrigatória', 'Valores aceitos', 'Exemplo'],
    ...layout.colunas.map((c) => [
      c.nome,
      c.obrigatoria ? 'Sim' : 'Não',
      c.opcoes ? c.opcoes.join(', ') : c.referencia ? `Código existente (${c.referencia})` : '',
      c.exemplo ?? '',
    ]),
  ];
}

// Planilha XLSX com os dados na primeira aba e as instruções de preenchimento na segunda.
// Colunas de código são gravadas como texto para preservar zeros à esquerda (ex.: 0101).
export async function baixarXlsx(nome, layout, linhas) {
  try {
    const XLSX = await carregarSheetJs();
    const wb = XLSX.utils.book_new();
    const dados = XLSX.utils.aoa_to_sheet(linhas.map((l) => l.map((v) => (v === null || v === undefined ? '' : String(v)))));
    dados['!cols'] = layout.colunas.map((c) => ({ wch: Math.max(c.nome.length, String(c.exemplo ?? '').length, 12) + 2 }));
    XLSX.utils.book_append_sheet(wb, dados, 'Dados');
    const guia = XLSX.utils.aoa_to_sheet(instrucoes(layout));
    guia['!cols'] = [{ wch: 28 }, { wch: 12 }, { wch: 60 }, { wch: 28 }];
    XLSX.utils.book_append_sheet(wb, guia, 'Instruções');
    XLSX.writeFile(wb, `${nome}.xlsx`);
  } catch (e) {
    toast(e.message, 'erro', 7000);
  }
}

export function tabelaMensagens(erros, avisos, totalErros) {
  if (!erros.length && !avisos.length) return '';
  const linhas = [
    ...erros.slice(0, 300).map((e) => ({ tipo: 'Erro', ...e })),
    ...avisos.slice(0, 100).map((a) => ({ tipo: 'Aviso', coluna: '', valor: '', ...a })),
  ];
  return `<div class="tabela-wrap altura-limitada"><table class="tabela compacta">
    <thead><tr><th>Tipo</th><th class="num">Linha</th><th>Coluna</th><th>Valor</th><th>Mensagem</th></tr></thead>
    <tbody>${linhas.map((l) => `<tr><td><span class="selo ${l.tipo === 'Erro' ? 'selo-erro' : 'selo-andamento'}">${l.tipo}</span></td>
      <td class="num">${l.linha}</td><td>${l.coluna ? `<code>${esc(l.coluna)}</code>` : ''}</td><td>${esc(l.valor)}</td><td>${esc(l.mensagem)}</td></tr>`).join('')}</tbody>
  </table></div>${totalErros > 300 ? `<p class="muted">Exibindo 300 de ${totalErros} erros. Baixe o log completo.</p>` : ''}`;
}

export function baixarErros(erros, nome) {
  baixarCsv(`erros_${nome}`, [['linha', 'coluna', 'valor', 'mensagem'], ...erros.map((e) => [e.linha, e.coluna, e.valor, e.mensagem])]);
}

// Monta o assistente dentro de `el`.
//  layout: { titulo, descricao, colunas: [{ nome, obrigatoria, exemplo, opcoes?, referencia? }] }
//  url: endpoint que recebe { linhas, simular, arquivo }
//  nomeModelo: nome base dos arquivos de modelo e de erros
//  extras: botões adicionais no cabeçalho, [{ rotulo, acao }]
//  aoImportar(resultado): chamado após a gravação
export function montarAssistente(el, { layout, url, nomeModelo, extras = [], aoImportar }) {
  const s = { arquivo: null, cabecalho: [], linhas: [], mapa: {}, validacao: null };
  const temOpcoes = layout.colunas.some((c) => c.opcoes || c.referencia);

  el.innerHTML = `
    <div class="carga-cab">
      <div>
        <h2>${esc(layout.titulo)}</h2>
        <p class="sub">${esc(layout.descricao)}</p>
      </div>
      <div class="carga-modelos">
        <button type="button" class="btn" data-modelo="xlsx">Modelo XLSX</button>
        <button type="button" class="btn" data-modelo="csv">Modelo CSV</button>
        ${extras.map((x, i) => `<button type="button" class="btn" data-extra="${i}">${esc(x.rotulo)}</button>`).join('')}
      </div>
    </div>
    <details class="guia-colunas"${temOpcoes ? '' : ' open'}>
      <summary>Colunas do arquivo (${layout.colunas.length}) — <span class="muted">* obrigatória</span></summary>
      <div class="tabela-wrap"><table class="tabela compacta">
        <thead><tr><th>Coluna</th><th>Valores aceitos</th><th>Exemplo</th></tr></thead>
        <tbody>${layout.colunas.map((c) => `<tr><td><code>${c.nome}</code>${c.obrigatoria ? ' *' : ''}</td>
          <td>${c.opcoes ? c.opcoes.map((o) => `<code>${esc(o)}</code>`).join(' ') : c.referencia ? esc(`Código existente: ${c.referencia}`) : ''}</td>
          <td>${esc(c.exemplo ?? '')}</td></tr>`).join('')}</tbody>
      </table></div>
    </details>
    <label class="upload" data-zona>
      <input type="file" accept=".csv,.txt,.xlsx,.xls">
      <strong data-zona-titulo>Escolha ou arraste um arquivo CSV ou XLSX</strong>
      <small data-zona-sub>Separador ; , ou tab · valores em 1.234,56 ou 1234.56</small>
    </label>
    <div data-mapa></div>
    <div data-resultado></div>`;

  const elMapa = el.querySelector('[data-mapa]');
  const elResultado = el.querySelector('[data-resultado]');
  const modelo = [layout.colunas.map((c) => c.nome), layout.colunas.map((c) => c.exemplo ?? '')];

  el.querySelector('[data-modelo="csv"]').addEventListener('click', () => baixarCsv(nomeModelo, modelo));
  el.querySelector('[data-modelo="xlsx"]').addEventListener('click', () => baixarXlsx(nomeModelo, layout, modelo));
  el.querySelectorAll('[data-extra]').forEach((b) => b.addEventListener('click', () => extras[Number(b.dataset.extra)].acao()));

  const input = el.querySelector('input[type="file"]');
  input.addEventListener('change', () => input.files[0] && carregarArquivo(input.files[0]));
  const zona = el.querySelector('[data-zona]');
  zona.addEventListener('dragover', (e) => { e.preventDefault(); zona.classList.add('sobre'); });
  zona.addEventListener('dragleave', () => zona.classList.remove('sobre'));
  zona.addEventListener('drop', (e) => {
    e.preventDefault();
    zona.classList.remove('sobre');
    if (e.dataTransfer.files[0]) carregarArquivo(e.dataTransfer.files[0]);
  });

  async function carregarArquivo(arquivo) {
    try {
      const buffer = await arquivo.arrayBuffer();
      const linhas = /\.xlsx?$/i.test(arquivo.name) ? await lerPlanilha(buffer) : lerCsv(decodificar(buffer));
      if (linhas.length < 2) throw new Error('O arquivo não tem cabeçalho e linhas de dados.');
      s.arquivo = arquivo.name;
      s.cabecalho = linhas[0].celulas.map((c) => String(c).trim());
      s.linhas = linhas.slice(1);
      s.validacao = null;
      // Mapeamento automático por nome normalizado (sem acento, minúsculo).
      const normalizados = s.cabecalho.map(normalizarCabecalho);
      s.mapa = Object.fromEntries(layout.colunas.map((c) => {
        let i = normalizados.indexOf(c.nome);
        if (i < 0) i = normalizados.findIndex((n) => n.length > 3 && (n.includes(c.nome) || c.nome.includes(n)));
        return [c.nome, i];
      }));
      el.querySelector('[data-zona-titulo]').textContent = s.arquivo;
      el.querySelector('[data-zona-sub]').textContent = `${s.linhas.length} linha(s) de dados · ${s.cabecalho.length} coluna(s) · clique para trocar o arquivo`;
      elResultado.innerHTML = '';
      renderMapa();
    } catch (e) {
      toast(e.message, 'erro', 7000);
    } finally {
      input.value = '';
    }
  }

  // Só as colunas mapeadas vão para o servidor: colunas ausentes mantêm o valor atual; célula vazia apaga (cadastros).
  function linhasMapeadas() {
    return s.linhas.map((l) => {
      const obj = { _linha: l.numero };
      for (const [nome, i] of Object.entries(s.mapa)) if (i >= 0) obj[nome] = l.celulas[i] ?? '';
      return obj;
    });
  }

  function renderMapa() {
    const previa = linhasMapeadas().slice(0, 8);
    const faltando = layout.colunas.filter((c) => c.obrigatoria && s.mapa[c.nome] < 0);
    elMapa.innerHTML = `
      <h3>Mapeamento de colunas</h3>
      <div class="mapa-colunas">
        ${layout.colunas.map((c) => `<label class="campo"><span><code>${c.nome}</code>${c.obrigatoria ? ' *' : ''}</span>
          <select data-coluna="${c.nome}" class="${c.obrigatoria && s.mapa[c.nome] < 0 ? 'invalida' : ''}">
            <option value="-1">— não importar —</option>
            ${s.cabecalho.map((h, i) => `<option value="${i}"${s.mapa[c.nome] === i ? ' selected' : ''}>${esc(h || `Coluna ${i + 1}`)}</option>`).join('')}
          </select></label>`).join('')}
      </div>
      <h3>Pré-visualização <span class="muted">(primeiras ${previa.length} de ${s.linhas.length} linhas)</span></h3>
      <div class="tabela-wrap"><table class="tabela compacta">
        <thead><tr><th>Linha</th>${layout.colunas.map((c) => `<th>${c.nome}</th>`).join('')}</tr></thead>
        <tbody>${previa.map((l) => `<tr><td class="muted">${l._linha}</td>${layout.colunas.map((c) => `<td>${esc(l[c.nome] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody>
      </table></div>
      <div class="form-acoes">
        ${faltando.length ? `<span class="txt-erro">Mapeie as colunas obrigatórias: ${faltando.map((c) => c.nome).join(', ')}.</span>` : ''}
        <button type="button" class="btn btn-primario" data-validar ${faltando.length ? 'disabled' : ''}>Validar arquivo</button>
      </div>`;
    elMapa.querySelectorAll('[data-coluna]').forEach((sel) => sel.addEventListener('change', () => {
      s.mapa[sel.dataset.coluna] = Number(sel.value);
      s.validacao = null;
      elResultado.innerHTML = '';
      renderMapa();
    }));
    elMapa.querySelector('[data-validar]').addEventListener('click', (e) => enviar(true, e.currentTarget));
  }

  async function enviar(simular, botao) {
    botao.disabled = true;
    try {
      s.validacao = await post(url, { linhas: linhasMapeadas(), simular, arquivo: s.arquivo });
      renderResultado();
      if (!simular) {
        toast(`${s.validacao.importadas} linha(s) importada(s).`, 'sucesso');
        await aoImportar?.(s.validacao);
      }
    } catch (e) {
      erroToast(e);
    } finally {
      botao.disabled = false;
    }
  }

  function renderResultado() {
    const r = s.validacao;
    const detalhe = r.incluidas !== undefined
      ? `<small>${r.incluidas} inclusão(ões) · ${r.atualizadas} atualização(ões)${r.sem_alteracao ? ` · ${r.sem_alteracao} sem alteração` : ''}</small>` : '';
    elResultado.innerHTML = `
      <h3>${r.simulacao ? 'Resultado da validação (nada foi gravado)' : 'Importação concluída'}</h3>
      <div class="kpis kpis-mini">
        <div class="kpi"><span>Linhas lidas</span><strong>${r.total}</strong></div>
        <div class="kpi ok"><span>${r.simulacao ? 'Válidas' : 'Importadas'}</span><strong>${r.simulacao ? r.validas : r.importadas}</strong>${detalhe}</div>
        <div class="kpi ${r.linhas_com_erro ? 'erro' : ''}"><span>Linhas com erro</span><strong>${r.linhas_com_erro}</strong></div>
        <div class="kpi ${r.total_avisos ? 'alerta' : ''}"><span>Avisos</span><strong>${r.total_avisos}</strong></div>
      </div>
      ${tabelaMensagens(r.erros, r.avisos, r.total_erros)}
      <div class="form-acoes">
        ${r.erros.length ? '<button type="button" class="btn" data-baixar-erros>Baixar log de erros (CSV)</button>' : ''}
        ${r.simulacao ? `<button type="button" class="btn btn-primario" data-importar ${r.validas ? '' : 'disabled'}>
          Importar ${r.validas} linha(s) válida(s)${r.linhas_com_erro ? ` e ignorar ${r.linhas_com_erro} com erro` : ''}</button>` : ''}
      </div>`;
    elResultado.querySelector('[data-importar]')?.addEventListener('click', (e) => enviar(false, e.currentTarget));
    elResultado.querySelector('[data-baixar-erros]')?.addEventListener('click', () => baixarErros(r.erros, nomeModelo));
  }
}
