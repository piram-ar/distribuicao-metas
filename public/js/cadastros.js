import { get, post, put, patch, del } from './api.js';
import { esc, modal, confirmar, toast, erroToast, estadoVazio, formatarComUnidade, formatarValor, lerPreferencia, gravarPreferencia } from './ui.js';
import { montarAssistente, baixarCsv, baixarXlsx } from './assistente-importacao.js';

export async function telaCadastros(raiz, ctx, params) {
  const entidades = ctx.meta.entidades;
  const s = {
    atual: entidades[params.get('e')] ? params.get('e') : lerPreferencia('cad.atual', 'filiais'),
    busca: '',
    inativos: lerPreferencia('cad.inativos', true),
    linhas: [],
    refs: {},
  };
  if (!entidades[s.atual]) s.atual = 'filiais';

  raiz.innerHTML = `
    <header class="tela-cab">
      <div>
        <h1>Cadastros</h1>
        <p class="sub">Estrutura da cooperativa. Registros com vínculos não podem ser excluídos — use a inativação.</p>
      </div>
    </header>
    <nav class="abas" role="tablist">
      ${Object.entries(entidades).map(([k, d]) => `<button role="tab" class="aba" data-ent="${k}">${esc(d.titulo)}</button>`).join('')}
    </nav>
    <section class="cartao" id="cad-corpo"></section>`;

  raiz.querySelectorAll('.aba').forEach((b) => b.addEventListener('click', () => {
    s.atual = b.dataset.ent;
    s.busca = '';
    gravarPreferencia('cad.atual', s.atual);
    carregar();
  }));

  await carregar();

  // Rótulo legível de um registro referenciado (ex.: "0101 · Agência Centro").
  function rotuloRef(nomeEnt, id) {
    const reg = s.refs[nomeEnt]?.find((r) => r.id === id);
    if (!reg) return id ?? '';
    return entidades[nomeEnt].rotulo.map((c) => reg[c]).join(' · ');
  }

  function valorExibido(campo, reg) {
    const v = reg[campo.nome];
    switch (campo.tipo) {
      case 'ref': return v ? esc(rotuloRef(campo.ref, v)) : '<span class="muted">—</span>';
      case 'enum': return campo.nome === 'status'
        ? `<span class="selo ${v === 'ATIVO' ? 'selo-ok' : ''}">${esc(campo.opcoes[v])}</span>` : esc(campo.opcoes[v] ?? v ?? '');
      case 'moeda': return esc(formatarComUnidade(v, 'MONETARIO'));
      case 'inteiro': return esc(Number(v).toLocaleString('pt-BR'));
      default: return esc(v ?? '');
    }
  }

  async function carregar() {
    raiz.querySelectorAll('.aba').forEach((b) => {
      b.classList.toggle('ativo', b.dataset.ent === s.atual);
      b.setAttribute('aria-selected', String(b.dataset.ent === s.atual));
    });
    const def = entidades[s.atual];
    const necessarias = [...new Set(def.campos.filter((c) => c.tipo === 'ref').map((c) => c.ref))];
    const [linhas, ...refs] = await Promise.all([get(`/api/cad/${s.atual}`), ...necessarias.map((r) => get(`/api/cad/${r}`))]);
    s.linhas = linhas;
    s.refs = Object.fromEntries(necessarias.map((r, i) => [r, refs[i]]));
    renderLista();
  }

  function renderLista() {
    const def = entidades[s.atual];
    const corpo = raiz.querySelector('#cad-corpo');
    const colunas = def.campos.filter((c) => c.tipo !== 'textarea');
    corpo.innerHTML = `
      <div class="lista-cab">
        <input type="search" id="cad-busca" placeholder="Buscar em ${esc(def.titulo.toLowerCase())}…" value="${esc(s.busca)}" aria-label="Buscar">
        <label class="check"><input type="checkbox" id="cad-inativos" ${s.inativos ? 'checked' : ''}> Mostrar inativos</label>
        <button class="btn" id="cad-importar">Importar CSV/XLSX</button>
        <button class="btn btn-primario" id="cad-novo">Novo(a) ${esc(def.singular.toLowerCase())}</button>
      </div>
      <div class="tabela-wrap"><table class="tabela" id="cad-tabela">
        <thead><tr>${colunas.map((c) => `<th class="${['inteiro', 'moeda'].includes(c.tipo) ? 'num' : ''}">${esc(c.rotulo)}</th>`).join('')}<th></th></tr></thead>
        <tbody></tbody>
      </table></div>`;
    const tbody = corpo.querySelector('tbody');

    const desenharLinhas = () => {
      const termo = s.busca.trim().toLowerCase();
      const visiveis = s.linhas.filter((r) => (s.inativos || r.status === 'ATIVO') &&
        (!termo || colunas.some((c) => String(c.tipo === 'ref' ? rotuloRef(c.ref, r[c.nome]) : r[c.nome] ?? '').toLowerCase().includes(termo))));
      tbody.innerHTML = visiveis.length ? visiveis.map((r) => `<tr class="${r.status === 'INATIVO' ? 'inativo' : ''}">
        ${colunas.map((c) => `<td class="${['inteiro', 'moeda'].includes(c.tipo) ? 'num' : ''}">${valorExibido(c, r)}</td>`).join('')}
        <td class="acoes-linha">
          <button class="btn btn-mini" data-acao="editar" data-id="${r.id}">Editar</button>
          <button class="btn btn-mini" data-acao="status" data-id="${r.id}">${r.status === 'ATIVO' ? 'Inativar' : 'Reativar'}</button>
          <button class="btn btn-mini btn-perigo-texto" data-acao="excluir" data-id="${r.id}">Excluir</button>
        </td></tr>`).join('')
        : `<tr><td colspan="${colunas.length + 1}">${estadoVazio('Nenhum registro encontrado.')}</td></tr>`;
    };
    desenharLinhas();

    corpo.querySelector('#cad-busca').addEventListener('input', (e) => { s.busca = e.target.value; desenharLinhas(); });
    corpo.querySelector('#cad-inativos').addEventListener('change', (e) => {
      s.inativos = e.target.checked;
      gravarPreferencia('cad.inativos', s.inativos);
      desenharLinhas();
    });
    corpo.querySelector('#cad-novo').addEventListener('click', () => abrirFormulario(null));
    corpo.querySelector('#cad-importar').addEventListener('click', abrirImportacao);
    tbody.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-acao]');
      if (!b) return;
      const reg = s.linhas.find((r) => r.id === Number(b.dataset.id));
      if (b.dataset.acao === 'editar') abrirFormulario(reg);
      if (b.dataset.acao === 'status') {
        try {
          await patch(`/api/cad/${s.atual}/${reg.id}/status`, { status: reg.status === 'ATIVO' ? 'INATIVO' : 'ATIVO' });
          toast(reg.status === 'ATIVO' ? 'Registro inativado.' : 'Registro reativado.', 'sucesso');
          await carregar();
        } catch (err) { erroToast(err); }
      }
      if (b.dataset.acao === 'excluir') {
        const nome = entidades[s.atual].rotulo.map((c) => reg[c]).join(' · ');
        if (!(await confirmar(`Excluir definitivamente "${nome}"?`, { titulo: 'Excluir registro', ok: 'Excluir', perigo: true }))) return;
        try {
          await del(`/api/cad/${s.atual}/${reg.id}`);
          toast('Registro excluído.', 'sucesso');
          await carregar();
        } catch (err) { erroToast(err); }
      }
    });
  }

  // Registros atuais no layout de importação (referências pelo código), para editar e reimportar.
  function linhasAtuais(layout) {
    const def = entidades[s.atual];
    const celula = (campo, reg) => {
      const v = reg[campo.nome];
      if (v === null || v === undefined) return '';
      if (campo.tipo === 'ref') return s.refs[campo.ref]?.find((r) => r.id === v)?.[entidades[campo.ref].codigo] ?? '';
      if (campo.tipo === 'moeda') return formatarValor(v, 'MONETARIO');
      return v;
    };
    return [layout.colunas.map((c) => c.nome), ...s.linhas.map((reg) => def.campos.map((c) => celula(c, reg)))];
  }

  function abrirImportacao() {
    const layout = ctx.meta.layoutsCadastro[s.atual];
    const nomeBase = s.atual;
    modal({
      titulo: `Importar ${entidades[s.atual].titulo}`,
      largura: 1000,
      montar(corpo) {
        montarAssistente(corpo, {
          layout,
          url: `/api/cad/${s.atual}/importar`,
          nomeModelo: `modelo_${nomeBase}`,
          extras: [
            { rotulo: 'Registros atuais (XLSX)', acao: () => baixarXlsx(`${nomeBase}_atuais`, layout, linhasAtuais(layout)) },
            { rotulo: 'Registros atuais (CSV)', acao: () => baixarCsv(`${nomeBase}_atuais`, linhasAtuais(layout)) },
          ],
          aoImportar: () => carregar(),
        });
      },
    });
  }

  function campoHtml(campo, reg) {
    const v = reg ? reg[campo.nome] : campo.padrao ?? '';
    const req = campo.obrigatorio ? 'required' : '';
    const rotulo = `${esc(campo.rotulo)}${campo.obrigatorio ? ' *' : ''}`;
    switch (campo.tipo) {
      case 'textarea':
        return `<label class="campo campo-largo">${rotulo}<textarea name="${campo.nome}" rows="3">${esc(v ?? '')}</textarea></label>`;
      case 'enum':
        return `<label class="campo">${rotulo}<select name="${campo.nome}" ${req}>${campo.obrigatorio || campo.padrao ? '' : '<option value="">—</option>'}
          ${Object.entries(campo.opcoes).map(([k, r]) => `<option value="${k}"${k === v ? ' selected' : ''}>${esc(r)}</option>`).join('')}</select></label>`;
      case 'ref': {
        const opcoes = (s.refs[campo.ref] || []).filter((o) => o.status === 'ATIVO' || o.id === v);
        return `<label class="campo">${rotulo}<select name="${campo.nome}" ${req}><option value="">—</option>
          ${opcoes.map((o) => `<option value="${o.id}"${o.id === v ? ' selected' : ''}>${esc(rotuloRef(campo.ref, o.id))}${o.status === 'INATIVO' ? ' (inativo)' : ''}</option>`).join('')}</select></label>`;
      }
      case 'moeda':
        return `<label class="campo">${rotulo}<input name="${campo.nome}" inputmode="decimal" value="${esc(v === '' ? '' : formatarValor(v, 'MONETARIO'))}" ${req}></label>`;
      case 'inteiro':
        return `<label class="campo">${rotulo}<input name="${campo.nome}" type="number" min="0" step="1" value="${esc(v)}" ${req}></label>`;
      case 'email':
        return `<label class="campo">${rotulo}<input name="${campo.nome}" type="email" value="${esc(v ?? '')}" ${req}></label>`;
      default:
        return `<label class="campo">${rotulo}<input name="${campo.nome}" value="${esc(v ?? '')}" ${req}></label>`;
    }
  }

  function abrirFormulario(reg) {
    const def = entidades[s.atual];
    modal({
      titulo: reg ? `Editar ${def.singular.toLowerCase()}` : `Novo(a) ${def.singular.toLowerCase()}`,
      largura: 640,
      montar(corpo, fechar) {
        corpo.innerHTML = `<form class="form-modal" novalidate>
          <div class="grade-form">${def.campos.map((c) => campoHtml(c, reg)).join('')}</div>
          <p class="erro-form" hidden></p>
          <div class="modal-acoes"><button type="button" class="btn" data-cancelar>Cancelar</button>
            <button class="btn btn-primario">${reg ? 'Salvar alterações' : 'Cadastrar'}</button></div>
        </form>`;
        const form = corpo.querySelector('form');
        form.querySelector('[data-cancelar]').addEventListener('click', fechar);
        form.querySelector('input, select, textarea')?.focus();
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          const dados = Object.fromEntries(def.campos.map((c) => [c.nome, form.elements[c.nome].value]));
          try {
            if (reg) await put(`/api/cad/${s.atual}/${reg.id}`, dados);
            else await post(`/api/cad/${s.atual}`, dados);
            fechar();
            toast(reg ? 'Alterações salvas.' : 'Registro cadastrado.', 'sucesso');
            await carregar();
          } catch (err) {
            const p = form.querySelector('.erro-form');
            p.hidden = false;
            p.textContent = err.message;
          }
        });
      },
    });
  }
}
