import { get, post, put, patch, del } from './api.js';
import {
  esc, modal, confirmar, confirmarDigitando, toast, erroToast, estadoVazio, formatarComUnidade, formatarValor, lerPreferencia, gravarPreferencia,
} from './ui.js';
import { montarAssistente, baixarCsv, baixarXlsx } from './assistente-importacao.js';

// Cadastros com histórico de vínculos: os que têm algum campo com vínculo (carteira → grupo → responsáveis,
// agência → GRD, movimentos de responsáveis e GRDs).
const temHistorico = (def) => def.campos.some((c) => c.vinculo);

// Aba especial: a estrutura de uma agência em árvore (agência → segmentos → grupos → carteiras).
const ESTRUTURA = 'estrutura';

const hoje = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
// Siglas (GRD) ficam como estão.
const minusculo = (t) => (t === t.toUpperCase() ? t : t.toLowerCase());
const dataBr = (iso) => (iso ? iso.slice(0, 10).split('-').reverse().join('/') : '');
// Percentual guardado em pontos-base (1500) → como se digita e se lê ("15", "12,5").
const percentualDeBp = (bp) => (Number(bp) / 100).toLocaleString('pt-BR', { maximumFractionDigits: 2, useGrouping: false });
const porNome = (campo) => (a, b) => String(a[campo] ?? '').localeCompare(String(b[campo] ?? ''), 'pt-BR');

export async function telaCadastros(raiz, ctx, params) {
  const entidades = ctx.meta.entidades;
  const pedida = params.get('e');
  const s = {
    atual: pedida === ESTRUTURA || entidades[pedida] ? pedida : lerPreferencia('cad.atual', ESTRUTURA),
    busca: '',
    inativos: lerPreferencia('cad.inativos', true),
    linhas: [],
    refs: {},
    selecionados: new Set(),
    filialEstrutura: lerPreferencia('cad.estrutura.filial', null),
  };
  if (s.atual !== ESTRUTURA && !entidades[s.atual]) s.atual = ESTRUTURA;
  const podeEditar = ctx.pode('cadastros.editar');

  // Opções de referência que dependem de outros campos do formulário. Os responsáveis e as carteiras do grupo
  // precisam ser da agência do grupo; o segmento do grupo precisa ser atendido pela agência (ou administrativo).
  const mesmaAgencia = (o, f) => o.filial_id === f.filial_id;
  const segmentoDaAgencia = (o, f) => Number(o.administrativo) === 1
    || Boolean(s.refs.filiais?.find((a) => a.id === f.filial_id)?.segmentos?.includes(o.id));
  const FILTROS_REF = {
    grupos_carteira: { segmento_id: segmentoDaAgencia, gerente_id: mesmaAgencia, assistente_id: mesmaAgencia, promotor_id: mesmaAgencia },
    carteiras: { grupo_carteira_id: mesmaAgencia },
  };

  raiz.innerHTML = `
    <header class="tela-cab">
      <div>
        <h1>Cadastros</h1>
        <p class="sub">A agência atende segmentos; cada segmento tem grupos de carteira, e cada grupo, carteiras. O GRD gere agências;
          gerente, assistente e promotor de negócios respondem por grupos de carteira. Trocas de vínculo ficam no histórico com a
          data de vigência. Registros com vínculos não podem ser excluídos — use a inativação.</p>
      </div>
    </header>
    <nav class="abas" role="tablist">
      <button role="tab" class="aba" data-ent="${ESTRUTURA}">Estrutura</button>
      ${Object.entries(entidades).map(([k, d]) => `<button role="tab" class="aba" data-ent="${k}">${esc(d.titulo)}</button>`).join('')}
    </nav>
    <section class="cartao" id="cad-corpo"></section>`;

  raiz.querySelectorAll('.aba').forEach((b) => b.addEventListener('click', () => {
    s.atual = b.dataset.ent;
    s.busca = '';
    s.selecionados.clear();
    gravarPreferencia('cad.atual', s.atual);
    carregar();
  }));

  // Rótulo legível de um registro referenciado (ex.: "0101 · Agência Centro").
  function rotuloRef(nomeEnt, id) {
    const reg = s.refs[nomeEnt]?.find((r) => r.id === id);
    if (!reg) return id ?? '';
    return entidades[nomeEnt].rotulo.map((c) => reg[c]).join(' · ');
  }
  const codigoRef = (nomeEnt, id) => s.refs[nomeEnt]?.find((r) => r.id === id)?.[entidades[nomeEnt].codigo] ?? '';

  function valorExibido(campo, reg) {
    const v = reg[campo.nome];
    switch (campo.tipo) {
      case 'ref': return v ? esc(rotuloRef(campo.ref, v)) : '<span class="muted">—</span>';
      case 'lista': return v?.length ? v.map((id) => `<span class="selo">${esc(codigoRef(campo.ref, id))}</span>`).join(' ') : '<span class="muted">—</span>';
      case 'enum': return campo.nome === 'status'
        ? `<span class="selo ${v === 'ATIVO' ? 'selo-ok' : ''}">${esc(campo.opcoes[v])}</span>` : esc(campo.opcoes[v] ?? v ?? '');
      case 'moeda': return esc(formatarComUnidade(v, 'MONETARIO'));
      case 'percentual': return v === null || v === undefined ? '<span class="muted">—</span>' : esc(`${percentualDeBp(v)}%`);
      case 'booleano': return Number(v) === 1 ? '<span class="selo selo-ok">Sim</span>' : '<span class="muted">Não</span>';
      case 'inteiro': return esc(Number(v ?? 0).toLocaleString('pt-BR'));
      default: return v === null || v === undefined || v === '' ? '<span class="muted">—</span>' : esc(v);
    }
  }
  const textoBusca = (c, r) => (c.tipo === 'ref' ? rotuloRef(c.ref, r[c.nome]) : c.tipo === 'lista' ? (r[c.nome] ?? []).map((id) => codigoRef(c.ref, id)).join(' ') : r[c.nome] ?? '');

  // Carrega as listas de que um cadastro precisa (o próprio e os referenciados).
  async function carregarRefs(nomes) {
    const faltam = [...new Set(nomes)];
    const listas = await Promise.all(faltam.map((n) => get(`/api/cad/${n}`)));
    faltam.forEach((n, i) => { s.refs[n] = listas[i]; });
  }
  const referenciados = (nome) => {
    const def = entidades[nome];
    const lista = def.campos.filter((c) => c.tipo === 'ref' || c.tipo === 'lista').map((c) => c.ref);
    if (nome === 'grupos_carteira') lista.push('carteiras');
    if (nome === 'grds') lista.push('filiais');
    return lista;
  };

  async function carregar() {
    raiz.querySelectorAll('.aba').forEach((b) => {
      b.classList.toggle('ativo', b.dataset.ent === s.atual);
      b.setAttribute('aria-selected', String(b.dataset.ent === s.atual));
    });
    if (s.atual === ESTRUTURA) {
      await carregarRefs(Object.keys(entidades));
      renderEstrutura();
      return;
    }
    await carregarRefs([s.atual, ...referenciados(s.atual)]);
    s.linhas = s.refs[s.atual];
    const existentes = new Set(s.linhas.map((r) => r.id));
    for (const id of [...s.selecionados]) if (!existentes.has(id)) s.selecionados.delete(id);
    renderLista();
  }

  // ---------------- Lista de um cadastro, com seleção para ações em lote ----------------

  function renderLista() {
    const def = entidades[s.atual];
    const corpo = raiz.querySelector('#cad-corpo');
    const colunas = [...def.campos.filter((c) => c.tipo !== 'textarea' && !c.virtual), ...(def.calculadas ?? [])];
    const numerica = (c) => ['inteiro', 'moeda', 'percentual'].includes(c.tipo);
    // Responsáveis e GRDs: o status tem histórico (desligamento e readmissão com data).
    const comSituacao = Boolean(def.campos.find((c) => c.nome === 'status')?.vinculo);
    const rotuloStatus = (r) => (r.status === 'ATIVO' ? (comSituacao ? 'Desligar' : 'Inativar') : (comSituacao ? 'Readmitir' : 'Reativar'));
    corpo.innerHTML = `
      <div class="lista-cab">
        <input type="search" id="cad-busca" placeholder="Buscar em ${esc(def.titulo.toLowerCase())}…" value="${esc(s.busca)}" aria-label="Buscar">
        <label class="check"><input type="checkbox" id="cad-inativos" ${s.inativos ? 'checked' : ''}> Mostrar inativos</label>
        ${podeEditar ? `<button class="btn" id="cad-importar">Importar CSV/XLSX</button>
          <button class="btn btn-primario" id="cad-novo">Nov${def.genero} ${esc(minusculo(def.singular))}</button>` : ''}
      </div>
      ${podeEditar ? `<div class="barra-lote" id="cad-lote" hidden>
        <strong data-qtd></strong>
        <button type="button" class="btn btn-mini" data-lote="ativar">${comSituacao ? 'Readmitir' : 'Ativar'}</button>
        <button type="button" class="btn btn-mini" data-lote="inativar">${comSituacao ? 'Desligar' : 'Inativar'}</button>
        <button type="button" class="btn btn-mini btn-perigo-texto" data-lote="excluir">Excluir</button>
        <button type="button" class="btn btn-mini" data-lote="limpar">Limpar seleção</button>
      </div>` : ''}
      <div class="tabela-wrap"><table class="tabela" id="cad-tabela">
        <thead><tr>${podeEditar ? '<th class="col-selecao"><input type="checkbox" id="cad-todos" aria-label="Selecionar todos os visíveis"></th>' : ''}
          ${colunas.map((c) => `<th class="${numerica(c) ? 'num' : ''}">${esc(c.rotulo)}</th>`).join('')}<th></th></tr></thead>
        <tbody></tbody>
      </table></div>`;
    const tbody = corpo.querySelector('tbody');
    let visiveis = [];

    const atualizarLote = () => {
      const barra = corpo.querySelector('#cad-lote');
      if (!barra) return;
      barra.hidden = !s.selecionados.size;
      barra.querySelector('[data-qtd]').textContent = `${s.selecionados.size} selecionado(s)`;
      const todos = corpo.querySelector('#cad-todos');
      const marcados = visiveis.filter((r) => s.selecionados.has(r.id)).length;
      todos.checked = visiveis.length > 0 && marcados === visiveis.length;
      todos.indeterminate = marcados > 0 && marcados < visiveis.length;
    };

    const desenharLinhas = () => {
      const termo = s.busca.trim().toLowerCase();
      visiveis = s.linhas.filter((r) => (s.inativos || r.status === 'ATIVO') &&
        (!termo || colunas.some((c) => String(textoBusca(c, r)).toLowerCase().includes(termo))));
      tbody.innerHTML = visiveis.length ? visiveis.map((r) => `<tr class="${r.status === 'INATIVO' ? 'inativo' : ''}${s.selecionados.has(r.id) ? ' selecionada' : ''}">
        ${podeEditar ? `<td class="col-selecao"><input type="checkbox" data-sel="${r.id}" aria-label="Selecionar"${s.selecionados.has(r.id) ? ' checked' : ''}></td>` : ''}
        ${colunas.map((c) => `<td class="${numerica(c) ? 'num' : ''}">${valorExibido(c, r)}</td>`).join('')}
        <td class="acoes-linha">
          ${s.atual === 'grds' && podeEditar ? `<button class="btn btn-mini" data-acao="agencias" data-id="${r.id}">Agências</button>` : ''}
          ${temHistorico(def) ? `<button class="btn btn-mini" data-acao="historico" data-id="${r.id}">Histórico</button>` : ''}
          ${podeEditar ? `<button class="btn btn-mini" data-acao="editar" data-id="${r.id}">Editar</button>
            <button class="btn btn-mini" data-acao="status" data-id="${r.id}">${rotuloStatus(r)}</button>
            <button class="btn btn-mini btn-perigo-texto" data-acao="excluir" data-id="${r.id}">Excluir</button>` : ''}
        </td></tr>`).join('')
        : `<tr><td colspan="${colunas.length + (podeEditar ? 2 : 1)}">${estadoVazio('Nenhum registro encontrado.')}</td></tr>`;
      atualizarLote();
    };
    desenharLinhas();

    corpo.querySelector('#cad-busca').addEventListener('input', (e) => { s.busca = e.target.value; desenharLinhas(); });
    corpo.querySelector('#cad-inativos').addEventListener('change', (e) => {
      s.inativos = e.target.checked;
      gravarPreferencia('cad.inativos', s.inativos);
      desenharLinhas();
    });
    corpo.querySelector('#cad-novo')?.addEventListener('click', () => abrirFormulario(s.atual, null));
    corpo.querySelector('#cad-importar')?.addEventListener('click', abrirImportacao);
    corpo.querySelector('#cad-todos')?.addEventListener('change', (e) => {
      for (const r of visiveis) {
        if (e.target.checked) s.selecionados.add(r.id); else s.selecionados.delete(r.id);
      }
      desenharLinhas();
    });
    corpo.querySelector('#cad-lote')?.addEventListener('click', (e) => {
      const b = e.target.closest('[data-lote]');
      if (!b) return;
      if (b.dataset.lote === 'limpar') { s.selecionados.clear(); desenharLinhas(); return; }
      executarLote(b.dataset.lote, comSituacao);
    });
    tbody.addEventListener('change', (e) => {
      const caixa = e.target.closest('[data-sel]');
      if (!caixa) return;
      const id = Number(caixa.dataset.sel);
      if (caixa.checked) s.selecionados.add(id); else s.selecionados.delete(id);
      caixa.closest('tr').classList.toggle('selecionada', caixa.checked);
      atualizarLote();
    });
    tbody.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-acao]');
      if (!b) return;
      const reg = s.linhas.find((r) => r.id === Number(b.dataset.id));
      const nome = entidades[s.atual].rotulo.map((c) => reg[c]).join(' · ');
      if (b.dataset.acao === 'editar') abrirFormulario(s.atual, reg);
      if (b.dataset.acao === 'historico') abrirHistorico(s.atual, reg, nome);
      if (b.dataset.acao === 'agencias') abrirAgenciasDoGrd(reg, nome);
      if (b.dataset.acao === 'status') alternarStatus(s.atual, reg, nome);
      if (b.dataset.acao === 'excluir') excluirRegistro(s.atual, reg, nome);
    });
  }

  async function alternarStatus(ent, reg, nome) {
    const def = entidades[ent];
    const status = reg.status === 'ATIVO' ? 'INATIVO' : 'ATIVO';
    if (def.campos.find((c) => c.nome === 'status')?.vinculo) {
      abrirMovimentoDeSituacao(ent, reg, nome, status);
      return;
    }
    try {
      await patch(`/api/cad/${ent}/${reg.id}/status`, { status });
      toast(reg.status === 'ATIVO' ? 'Registro inativado.' : 'Registro reativado.', 'sucesso');
      await carregar();
    } catch (err) { erroToast(err); }
  }

  async function excluirRegistro(ent, reg, nome) {
    if (!(await confirmar(`Excluir definitivamente "${nome}"?`, { titulo: 'Excluir registro', ok: 'Excluir', perigo: true }))) return;
    try {
      await del(`/api/cad/${ent}/${reg.id}`);
      toast('Registro excluído.', 'sucesso');
      await carregar();
    } catch (err) { erroToast(err); }
  }

  // Ação em lote com dupla confirmação: primeiro o resumo (e a data, quando o status tem histórico); depois a
  // digitação de um código aleatório. O servidor processa cada registro em separado e devolve os que não foi possível.
  async function executarLote(acao, comSituacao) {
    const def = entidades[s.atual];
    const ids = [...s.selecionados];
    const nomes = ids.map((id) => s.linhas.find((r) => r.id === id)).filter(Boolean).map((r) => def.rotulo.map((c) => r[c]).join(' · '));
    const verbo = { ativar: comSituacao ? 'Readmitir' : 'Ativar', inativar: comSituacao ? 'Desligar' : 'Inativar', excluir: 'Excluir' }[acao];
    const passo1 = await new Promise((resolve) => {
      modal({
        titulo: `${verbo} ${ids.length} registro(s) · ${def.titulo}`,
        largura: 560,
        montar(corpo, fechar) {
          corpo.innerHTML = `<form class="form-modal" novalidate>
            <p>${acao === 'excluir' ? 'A exclusão é definitiva. Registros com vínculos não serão excluídos (use a inativação).'
              : acao === 'inativar' ? 'Registros com vínculos vigentes que impedem a inativação ficam como estão, com o motivo.' : 'Os registros voltam a ficar ativos.'}</p>
            <ul class="lista-lote">${nomes.slice(0, 12).map((n) => `<li>${esc(n)}</li>`).join('')}${nomes.length > 12 ? `<li class="muted">e mais ${nomes.length - 12}…</li>` : ''}</ul>
            ${comSituacao && acao !== 'excluir' ? `<label class="campo">Data do ${acao === 'inativar' ? 'desligamento' : 'retorno'}<input name="vigencia" type="date" value="${hoje()}" max="${hoje()}" required></label>` : ''}
            <div class="modal-acoes"><button type="button" class="btn" data-nao>Cancelar</button>
              <button class="btn ${acao === 'ativar' ? 'btn-primario' : 'btn-perigo'}">Continuar</button></div>
          </form>`;
          const form = corpo.querySelector('form');
          let respondido = false;
          const responder = (v) => { if (!respondido) { respondido = true; fechar(); resolve(v); } };
          form.querySelector('[data-nao]').addEventListener('click', () => responder(null));
          form.addEventListener('submit', (e) => { e.preventDefault(); responder({ vigencia: form.elements.vigencia?.value || null }); });
          corpo.closest('dialog').addEventListener('close', () => responder(null));
        },
      });
    });
    if (!passo1) return;
    const ok = await confirmarDigitando(`${verbo} ${ids.length} registro(s) de ${def.titulo.toLowerCase()}.`, {
      titulo: `Confirmar: ${verbo.toLowerCase()} em lote`, ok: verbo, perigo: acao !== 'ativar',
    });
    if (!ok) return;
    try {
      const r = await post(`/api/cad/${s.atual}/lote`, { acao, ids, vigencia: passo1.vigencia });
      s.selecionados = new Set(r.falhas.map((f) => f.id));
      await carregar();
      if (!r.falhas.length) { toast(`${r.concluidos} registro(s) processado(s).`, 'sucesso'); return; }
      modal({
        titulo: `${r.concluidos} de ${r.total} registro(s) processado(s)`,
        largura: 760,
        montar(corpo) {
          corpo.innerHTML = `<p class="sub">Os registros abaixo ficaram como estavam (continuam selecionados):</p>
            <div class="tabela-wrap altura-limitada"><table class="tabela compacta"><thead><tr><th>Registro</th><th>Motivo</th></tr></thead>
            <tbody>${r.falhas.map((f) => `<tr><td>${esc(f.registro)}</td><td>${esc(f.mensagem)}</td></tr>`).join('')}</tbody></table></div>`;
        },
      });
    } catch (err) { erroToast(err); }
  }

  // ---------------- Estrutura: agência → segmentos → grupos → carteiras ----------------

  function renderEstrutura() {
    const corpo = raiz.querySelector('#cad-corpo');
    const filiais = [...s.refs.filiais].sort(porNome('codigo_filial'));
    if (!filiais.some((f) => f.id === s.filialEstrutura)) s.filialEstrutura = (filiais.find((f) => f.status === 'ATIVO') ?? filiais[0])?.id ?? null;
    const visivel = (r) => s.inativos || r.status === 'ATIVO';
    corpo.innerHTML = `
      <div class="lista-cab">
        <label class="campo campo-compacto">Agência
          <select id="est-filial">${filiais.filter((f) => visivel(f) || f.id === s.filialEstrutura).map((f) => `<option value="${f.id}"${f.id === s.filialEstrutura ? ' selected' : ''}>
            ${esc(f.codigo_filial)} · ${esc(f.nome)}${f.status === 'INATIVO' ? ' (inativa)' : ''}</option>`).join('')}</select></label>
        <label class="check"><input type="checkbox" id="est-inativos" ${s.inativos ? 'checked' : ''}> Mostrar inativos</label>
        ${podeEditar ? '<button class="btn btn-primario" data-novo="filiais">Nova agência</button>' : ''}
      </div>
      <div id="est-arvore"></div>`;
    corpo.querySelector('#est-filial')?.addEventListener('change', (e) => {
      s.filialEstrutura = Number(e.target.value);
      gravarPreferencia('cad.estrutura.filial', s.filialEstrutura);
      renderEstrutura();
    });
    corpo.querySelector('#est-inativos').addEventListener('change', (e) => {
      s.inativos = e.target.checked;
      gravarPreferencia('cad.inativos', s.inativos);
      renderEstrutura();
    });
    const arvore = corpo.querySelector('#est-arvore');
    const filial = filiais.find((f) => f.id === s.filialEstrutura);
    if (!filial) {
      arvore.innerHTML = estadoVazio('Nenhuma agência cadastrada.', 'Comece pela agência: depois os segmentos que ela atende, os grupos de carteira e as carteiras.');
      ligarAcoesEstrutura(corpo);
      return;
    }

    const grd = s.refs.grds.find((g) => g.id === filial.grd_id);
    const grupos = s.refs.grupos_carteira.filter((g) => g.filial_id === filial.id && visivel(g)).sort(porNome('nome'));
    const carteiras = s.refs.carteiras.filter((c) => c.filial_id === filial.id && visivel(c)).sort(porNome('codigo_carteira'));
    const segmentos = s.refs.segmentos;
    // Segmentos mostrados: os atendidos pela agência e os que têm grupo nela (administrativos ou não atendidos).
    const ids = new Set([...(filial.segmentos ?? []), ...grupos.map((g) => g.segmento_id)]);
    const lista = segmentos.filter((sg) => ids.has(sg.id)).sort((a, b) => Number(a.administrativo) - Number(b.administrativo) || porNome('nome')(a, b));
    const pessoa = (tabela, id) => s.refs[tabela]?.find((p) => p.id === id);
    const responsaveis = (g) => [['gerentes', 'gerente_id', 'Gerente'], ['assistentes', 'assistente_id', 'Assistente'], ['promotores', 'promotor_id', 'Promotor']]
      .map(([t, c, r]) => {
        const p = pessoa(t, g[c]);
        return p ? `<span class="resp"><span class="muted">${r}:</span> ${esc(p.nome)}</span>` : (c === 'gerente_id' ? `<span class="resp txt-erro">sem gerente</span>` : '');
      }).join('');
    const botao = (rotulo, dados, classe = 'btn-mini') => (podeEditar ? `<button type="button" class="btn ${classe}" ${Object.entries(dados).map(([k, v]) => `data-${k}="${esc(v)}"`).join(' ')}>${esc(rotulo)}</button>` : '');

    const carteiraHtml = (c, g) => `<li class="no-carteira${c.status === 'INATIVO' ? ' inativo' : ''}">
      <span><code>${esc(c.codigo_carteira)}</code> ${esc(c.nome)}
        ${g && c.segmento_id !== g.segmento_id ? `<small class="muted">(${esc(codigoRef('segmentos', c.segmento_id))})</small>` : ''}
        ${g?.carteira_principal_id === c.id ? '<span class="selo selo-ok">principal</span>' : ''}
        ${c.status === 'INATIVO' ? '<span class="selo">inativa</span>' : ''}</span>
      ${botao('Editar', { editar: 'carteiras', id: c.id })}</li>`;

    const grupoHtml = (g) => {
      const doGrupo = carteiras.filter((c) => c.grupo_carteira_id === g.id);
      return `<li class="no-grupo${g.status === 'INATIVO' ? ' inativo' : ''}"><details open>
        <summary><span class="no-titulo"><span class="icone i-usuarios" aria-hidden="true"></span>${esc(g.nome)}
          <small class="muted">${doGrupo.length} carteira(s)</small>${g.status === 'INATIVO' ? ' <span class="selo">inativo</span>' : ''}</span>
          <span class="no-resp">${responsaveis(g)}</span></summary>
        <div class="no-acoes">${botao('Editar grupo e responsáveis', { editar: 'grupos_carteira', id: g.id })}
          ${g.status === 'ATIVO' ? botao('Nova carteira', { novo: 'carteiras', filial: filial.id, segmento: g.segmento_id, grupo: g.id }) : ''}</div>
        <ul class="arvore-nivel">${doGrupo.map((c) => carteiraHtml(c, g)).join('') || '<li class="muted">Nenhuma carteira neste grupo.</li>'}</ul>
      </details></li>`;
    };

    const segmentoHtml = (sg) => {
      const doSeg = grupos.filter((g) => g.segmento_id === sg.id);
      const atendido = (filial.segmentos ?? []).includes(sg.id);
      const adm = Number(sg.administrativo) === 1;
      const comMeta = doSeg.some((g) => g.status === 'ATIVO' && carteiras.some((c) => c.grupo_carteira_id === g.id && c.status === 'ATIVO'));
      const aviso = adm ? '<span class="selo">administrativo</span>'
        : !atendido ? '<span class="selo selo-andamento">não atendido pela agência</span>'
          : comMeta ? '' : '<span class="selo selo-erro">sem grupo ativo com carteira</span>';
      return `<li class="no-segmento"><details open>
        <summary><span class="no-titulo"><span class="icone i-metas" aria-hidden="true"></span>${esc(sg.codigo)} · ${esc(sg.nome)}
          <small class="muted">${doSeg.length} grupo(s)</small> ${aviso}${sg.status === 'INATIVO' ? ' <span class="selo">inativo</span>' : ''}</span></summary>
        <div class="no-acoes">${atendido || adm ? botao('Novo grupo de carteira', { novo: 'grupos_carteira', filial: filial.id, segmento: sg.id }) : ''}</div>
        <ul class="arvore-nivel">${doSeg.map(grupoHtml).join('') || '<li class="muted">Nenhum grupo de carteira neste segmento.</li>'}</ul>
      </details></li>`;
    };

    const semGrupo = carteiras.filter((c) => !c.grupo_carteira_id);
    arvore.innerHTML = `
      <div class="arvore">
        <div class="no-agencia">
          <div><h2>${esc(filial.codigo_filial)} · ${esc(filial.nome)}${filial.status === 'INATIVO' ? ' <span class="selo">inativa</span>' : ''}</h2>
            <p class="sub">${esc(filial.cidade_uf || '')}${filial.cidade_uf ? ' · ' : ''}GRD: ${grd ? esc(grd.nome) : '<span class="txt-erro">sem GRD</span>'}
              · ${(filial.segmentos ?? []).length} segmento(s) atendido(s)</p></div>
          <div class="no-acoes">${botao('Editar agência, GRD e segmentos', { editar: 'filiais', id: filial.id })}
            ${botao('Nova carteira', { novo: 'carteiras', filial: filial.id })}</div>
        </div>
        <ul class="arvore-nivel">${lista.map(segmentoHtml).join('')
          || `<li>${estadoVazio('A agência ainda não atende nenhum segmento.', 'Edite a agência e marque os segmentos atendidos; depois crie os grupos de carteira.')}</li>`}</ul>
        ${semGrupo.length ? `<div class="no-sem-grupo"><h3>Carteiras sem grupo (${semGrupo.length})</h3>
          <p class="sub">Não recebem meta. Inclua cada uma num grupo (Editar grupo ou Editar carteira).</p>
          <ul class="arvore-nivel">${semGrupo.map((c) => carteiraHtml(c, null)).join('')}</ul></div>` : ''}
      </div>`;
    ligarAcoesEstrutura(corpo);
  }

  // Um só ouvinte no corpo da aba (ele é reaproveitado a cada desenho da Estrutura).
  function ligarAcoesEstrutura(corpo) {
    if (corpo.dataset.estruturaLigada) return;
    corpo.dataset.estruturaLigada = '1';
    corpo.addEventListener('click', (e) => {
      const b = e.target.closest('[data-editar], [data-novo]');
      if (!b || s.atual !== ESTRUTURA) return;
      if (b.dataset.editar) {
        const ent = b.dataset.editar;
        abrirFormulario(ent, s.refs[ent].find((r) => r.id === Number(b.dataset.id)));
        return;
      }
      const ent = b.dataset.novo;
      const preset = {};
      if (b.dataset.filial) preset.filial_id = Number(b.dataset.filial);
      if (b.dataset.segmento) preset.segmento_id = Number(b.dataset.segmento);
      if (b.dataset.grupo) preset.grupo_carteira_id = Number(b.dataset.grupo);
      abrirFormulario(ent, null, preset);
    });
  }

  // ---------------- Importação ----------------

  // Registros atuais no layout de importação (referências pelo código), para editar e reimportar.
  function linhasAtuais(layout) {
    const def = entidades[s.atual];
    const celula = (campo, reg) => {
      const v = reg[campo.nome];
      if (v === null || v === undefined) return '';
      if (campo.tipo === 'ref') return codigoRef(campo.ref, v);
      if (campo.tipo === 'lista') return v.map((id) => codigoRef(campo.ref, id)).join(',');
      if (campo.tipo === 'moeda') return formatarValor(v, 'MONETARIO');
      if (campo.tipo === 'percentual') return percentualDeBp(v);
      if (campo.tipo === 'booleano') return Number(v) === 1 ? 'SIM' : 'NAO';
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

  // ---------------- Formulário (qualquer cadastro; usado pela lista e pela Estrutura) ----------------

  function opcoesRef(ent, campo, v, form) {
    const filtro = FILTROS_REF[ent]?.[campo.nome];
    const valores = form ? lerFormulario(ent, form) : null;
    return (s.refs[campo.ref] || [])
      .filter((o) => o.status === 'ATIVO' || o.id === v)
      .filter((o) => !filtro || !valores || o.id === v || filtro(o, valores))
      .map((o) => `<option value="${o.id}"${o.id === v ? ' selected' : ''}>${esc(rotuloRef(campo.ref, o.id))}${o.status === 'INATIVO' ? ' (inativo)' : ''}</option>`).join('');
  }

  // `reg`: registro em edição; `inicial`: valores de partida de um registro novo (padrões e os da Estrutura).
  function campoHtml(ent, campo, reg, inicial) {
    const v = reg ? reg[campo.nome] : inicial[campo.nome] ?? campo.padrao ?? '';
    const req = campo.obrigatorio ? 'required' : '';
    const rotulo = `${esc(campo.rotulo)}${campo.obrigatorio ? ' *' : ''}`;
    switch (campo.tipo) {
      case 'textarea':
        return `<label class="campo campo-largo">${rotulo}<textarea name="${campo.nome}" rows="3">${esc(v ?? '')}</textarea></label>`;
      case 'enum':
        return `<label class="campo">${rotulo}<select name="${campo.nome}" ${req}>${campo.obrigatorio || campo.padrao ? '' : '<option value="">—</option>'}
          ${Object.entries(campo.opcoes).map(([k, r]) => `<option value="${k}"${k === v ? ' selected' : ''}>${esc(r)}</option>`).join('')}</select></label>`;
      case 'ref':
        return `<label class="campo">${rotulo}<select name="${campo.nome}" ${req} data-ref="${campo.nome}"><option value="">—</option>${opcoesRef(ent, campo, v === '' ? null : v, null)}</select></label>`;
      case 'lista': {
        // Segmentos atendidos: os ativos e não administrativos (e os já marcados). Agência nova: todos marcados.
        const marcados = new Set(reg ? v ?? [] : inicial[campo.nome] ?? []);
        const opcoes = (s.refs[campo.ref] || []).filter((o) => marcados.has(o.id) || (o.status === 'ATIVO' && Number(o.administrativo) !== 1));
        return `<fieldset class="campo campo-largo"><legend>${rotulo}</legend>
          <div class="lista-opcoes">${opcoes.map((o) => `<label class="check"><input type="checkbox" name="${campo.nome}" value="${o.id}"${marcados.has(o.id) ? ' checked' : ''}>
            ${esc(rotuloRef(campo.ref, o.id))}${o.status === 'INATIVO' ? ' (inativo)' : ''}</label>`).join('') || '<span class="muted">Nenhum segmento cadastrado.</span>'}</div>
          ${campo.ajuda ? `<small class="ajuda">${esc(campo.ajuda)}</small>` : ''}</fieldset>`;
      }
      case 'moeda':
        return `<label class="campo">${rotulo}<input name="${campo.nome}" inputmode="decimal" value="${esc(v === '' ? '' : formatarValor(v, 'MONETARIO'))}" ${req}></label>`;
      case 'inteiro':
        return `<label class="campo">${rotulo}<input name="${campo.nome}" type="number" min="0" step="1" value="${esc(v)}" ${req}></label>`;
      case 'percentual':
        return `<label class="campo">${rotulo}<input name="${campo.nome}" inputmode="decimal" value="${esc(v === '' || v === null ? '' : percentualDeBp(v))}" ${req}>
          ${campo.ajuda ? `<small class="ajuda">${esc(campo.ajuda)}</small>` : ''}</label>`;
      case 'booleano':
        return `<div class="campo campo-largo"><label class="check"><input name="${campo.nome}" type="checkbox" value="1"${Number(v) === 1 ? ' checked' : ''}>
          ${esc(campo.rotulo)}</label>${campo.ajuda ? `<small class="ajuda">${esc(campo.ajuda)}</small>` : ''}</div>`;
      case 'email':
        return `<label class="campo">${rotulo}<input name="${campo.nome}" type="email" value="${esc(v ?? '')}" ${req}></label>`;
      case 'data':
        return `<label class="campo">${rotulo}<input name="${campo.nome}" type="date" value="${hoje()}" max="${hoje()}">
          <small class="ajuda">${esc(campo.ajuda ?? '')}</small></label>`;
      default:
        return `<label class="campo">${rotulo}<input name="${campo.nome}" value="${esc(v ?? '')}" ${req}></label>`;
    }
  }

  // Valor de um campo do formulário; a caixa de seleção vale 1 ou 0; a lista, os ids marcados.
  function valorDoCampo(form, c) {
    if (c.tipo === 'lista') return [...form.querySelectorAll(`input[name="${c.nome}"]:checked`)].map((x) => Number(x.value));
    const el = form.elements[c.nome];
    if (c.tipo === 'booleano') return el?.checked ? 1 : 0;
    return el?.value ?? '';
  }

  function lerFormulario(ent, form) {
    return Object.fromEntries(entidades[ent].campos.map((c) => {
      const v = valorDoCampo(form, c);
      return [c.nome, c.tipo === 'ref' && v !== '' ? Number(v) : v];
    }));
  }

  // Grupo de carteira: seleção das carteiras ativas da agência, de qualquer segmento. Uma das marcadas pode ser a
  // principal (opcional; botão de opção: no máximo uma, e só entre as marcadas).
  function carteirasDoGrupoHtml(reg, form) {
    const f = lerFormulario('grupos_carteira', form);
    if (!f.filial_id) return '<span class="muted">Escolha a agência para listar as carteiras.</span>';
    const marcadas = new Set([...form.querySelectorAll('input[name="carteira"]:checked')].map((c) => Number(c.value)));
    const principal = form.dataset.carteirasIniciadas
      ? Number(form.querySelector('input[name="principal"]:checked')?.value ?? 0) : reg?.carteira_principal_id;
    const doGrupo = (c) => reg && c.grupo_carteira_id === reg.id;
    const candidatas = (s.refs.carteiras || []).filter((c) => c.filial_id === f.filial_id && (c.status === 'ATIVO' || doGrupo(c)));
    if (!candidatas.length) return '<span class="muted">Nenhuma carteira ativa nesta agência. Cadastre as carteiras antes de montar o grupo.</span>';
    const grupoNome = (id) => s.refs.grupos_carteira?.find((g) => g.id === id)?.nome ?? `grupo ${id}`;
    return `<label class="carteira-opcao carteira-sem-principal"><span class="muted">Sem carteira principal</span>
        <span class="carteira-principal"><input type="radio" name="principal" value=""${principal ? '' : ' checked'}> Nenhuma</span></label>`
      + [...candidatas].sort(porNome('codigo_carteira')).map((c) => {
        const marcada = form.dataset.carteirasIniciadas ? marcadas.has(c.id) : doGrupo(c);
        const situacao = doGrupo(c) ? '' : c.grupo_carteira_id ? `hoje em “${grupoNome(c.grupo_carteira_id)}” — será transferida` : 'sem grupo';
        return `<div class="carteira-opcao"><label><input type="checkbox" name="carteira" value="${c.id}"${marcada ? ' checked' : ''}>
          <span><code>${esc(c.codigo_carteira)}</code> ${esc(c.nome)} <small>${esc(rotuloRef('segmentos', c.segmento_id))}</small> ${situacao ? `<small>(${esc(situacao)})</small>` : ''}
          ${c.status === 'INATIVO' ? '<small>(inativa)</small>' : ''}</span></label>
          <label class="carteira-principal"><input type="radio" name="principal" value="${c.id}"${marcada && c.id === principal ? ' checked' : ''}${marcada ? '' : ' disabled'}> Principal</label></div>`;
      }).join('');
  }

  // Abre o formulário de qualquer cadastro. `preset`: valores iniciais de um registro novo (ex.: a Estrutura abre
  // "Novo grupo" já com a agência e o segmento, e "Nova carteira" com o grupo).
  async function abrirFormulario(ent, reg, preset = {}) {
    const def = entidades[ent];
    const faltam = [ent, ...referenciados(ent)].filter((n) => !s.refs[n]);
    if (faltam.length) await carregarRefs(faltam);
    const ehGrupo = ent === 'grupos_carteira';
    const temVinculo = def.campos.some((c) => c.vinculo);
    const inicial = { ...preset };
    // Agência nova: todos os segmentos de negócio ativos marcados (o usuário desmarca os que ela não atende).
    if (!reg && ent === 'filiais' && !inicial.segmentos) {
      inicial.segmentos = (s.refs.segmentos || []).filter((o) => o.status === 'ATIVO' && Number(o.administrativo) !== 1).map((o) => o.id);
    }
    modal({
      titulo: reg ? `Editar ${minusculo(def.singular)}` : `Nov${def.genero} ${minusculo(def.singular)}`,
      largura: ehGrupo ? 760 : 640,
      montar(corpo, fechar) {
        corpo.innerHTML = `<form class="form-modal" novalidate>
          <div class="grade-form">${def.campos.filter((c) => !c.virtual && c.formulario !== false).map((c) => campoHtml(ent, c, reg, inicial)).join('')}
            ${ehGrupo ? `<fieldset class="campo campo-largo"><legend>Carteiras contempladas neste grupo</legend>
              <div class="lista-carteiras" data-carteiras></div>
              <small class="ajuda">Marque as carteiras que o grupo contempla. Desmarcar retira a carteira do grupo; marcar uma carteira de outro grupo a transfere.
                A carteira principal é opcional: no máximo uma, entre as marcadas.</small>
            </fieldset>` : ''}
            ${temVinculo ? def.campos.filter((c) => c.virtual).map((c) => campoHtml(ent, c, reg, inicial)).join('') : ''}
          </div>
          <p class="erro-form" hidden></p>
          <div class="modal-acoes"><button type="button" class="btn" data-cancelar>Cancelar</button>
            <button class="btn btn-primario">${reg ? 'Salvar alterações' : 'Cadastrar'}</button></div>
        </form>`;
        const form = corpo.querySelector('form');
        const atualizarDependentes = () => {
          for (const campo of def.campos.filter((c) => c.tipo === 'ref' && FILTROS_REF[ent]?.[c.nome])) {
            const sel = form.elements[campo.nome];
            const atual = sel.value === '' ? null : Number(sel.value);
            sel.innerHTML = `<option value="">—</option>${opcoesRef(ent, campo, atual, form)}`;
            if (atual !== null && [...sel.options].some((o) => Number(o.value) === atual)) sel.value = String(atual);
            else sel.value = '';
          }
          if (ehGrupo) {
            const caixa = form.querySelector('[data-carteiras]');
            caixa.innerHTML = carteirasDoGrupoHtml(reg, form);
            form.dataset.carteirasIniciadas = '1';
          }
        };
        atualizarDependentes();
        form.elements.filial_id?.addEventListener('change', atualizarDependentes);
        if (ehGrupo) {
          // A principal só pode ser uma carteira marcada: desmarcar a carteira também tira a marcação de principal.
          form.querySelector('[data-carteiras]').addEventListener('change', (e) => {
            if (e.target.name !== 'carteira') return;
            const radio = e.target.closest('.carteira-opcao').querySelector('input[name="principal"]');
            radio.disabled = !e.target.checked;
            if (!e.target.checked && radio.checked) {
              radio.checked = false;
              form.querySelector('input[name="principal"][value=""]').checked = true;
            }
          });
        }
        form.querySelector('[data-cancelar]').addEventListener('click', fechar);
        form.querySelector('input, select, textarea')?.focus();
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          const dados = Object.fromEntries(def.campos.map((c) => [c.nome, valorDoCampo(form, c)]));
          if (ehGrupo) {
            dados.carteiras = [...form.querySelectorAll('input[name="carteira"]:checked')].map((c) => Number(c.value));
            dados.carteira_principal_id = form.querySelector('input[name="principal"]:checked')?.value ?? '';
          }
          try {
            if (reg) await put(`/api/cad/${ent}/${reg.id}`, dados);
            else await post(`/api/cad/${ent}`, dados);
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

  // Desligamento ou readmissão de responsável (gerente, assistente, promotor) ou GRD, com a data do movimento.
  function abrirMovimentoDeSituacao(ent, reg, nome, status) {
    const desligar = status === 'INATIVO';
    const def = entidades[ent];
    const aviso = !desligar ? '' : def.papel
      ? `Antes, indique outro ${def.papel.rotulo.toLowerCase()} (ou deixe vazio) em cada grupo pelo qual esta pessoa responde (Grupos de Carteira → Editar, com a mesma data).`
      : 'Antes, transfira as agências deste GRD para outro (botão "Agências", com a mesma data).';
    modal({
      titulo: `${desligar ? 'Desligar' : 'Readmitir'} ${minusculo(def.singular)} · ${nome}`,
      largura: 520,
      montar(corpo, fechar) {
        corpo.innerHTML = `<form class="form-modal" novalidate>
          ${aviso ? `<p class="sub">${esc(aviso)}</p>` : ''}
          <label class="campo">Data do ${desligar ? 'desligamento' : 'retorno'}<input name="vigencia" type="date" value="${hoje()}" max="${hoje()}" required></label>
          <p class="erro-form" hidden></p>
          <div class="modal-acoes"><button type="button" class="btn" data-cancelar>Cancelar</button>
            <button class="btn ${desligar ? 'btn-perigo' : 'btn-primario'}">${desligar ? 'Desligar' : 'Readmitir'}</button></div>
        </form>`;
        const form = corpo.querySelector('form');
        form.querySelector('[data-cancelar]').addEventListener('click', fechar);
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          try {
            await patch(`/api/cad/${ent}/${reg.id}/status`, { status, vigencia: form.elements.vigencia.value });
            fechar();
            toast(desligar ? 'Desligamento registrado.' : 'Readmissão registrada.', 'sucesso');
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

  // Promoção ou desligamento: marca as agências que passam a ser geridas por este GRD.
  function abrirAgenciasDoGrd(grd, nome) {
    const filiais = (s.refs.filiais || []).filter((f) => f.status === 'ATIVO' || f.grd_id === grd.id);
    const grdNome = (id) => s.refs.grds?.find((g) => g.id === id)?.nome ?? '';
    modal({
      titulo: `Agências sob gestão de ${nome}`,
      largura: 640,
      montar(corpo, fechar) {
        corpo.innerHTML = `<form class="form-modal" novalidate>
          <p class="sub">Marque as agências que este GRD passa a gerir. Agências de outro GRD são transferidas; as desmarcadas ficam sem GRD.
            A troca entra no histórico com a data de vigência.</p>
          <div class="lista-carteiras">${filiais.map((f) => `<label><input type="checkbox" name="filial" value="${f.id}"${f.grd_id === grd.id ? ' checked' : ''}>
            <span><code>${esc(f.codigo_filial)}</code> ${esc(f.nome)}
            ${f.grd_id && f.grd_id !== grd.id ? `<small>(hoje com ${esc(grdNome(f.grd_id))} — será transferida)</small>` : !f.grd_id ? '<small>(sem GRD)</small>' : ''}</span></label>`).join('')
            || '<span class="muted">Nenhuma agência cadastrada.</span>'}</div>
          <label class="campo">Vigência da troca<input name="vigencia" type="date" value="${hoje()}" max="${hoje()}"></label>
          <p class="erro-form" hidden></p>
          <div class="modal-acoes"><button type="button" class="btn" data-cancelar>Cancelar</button><button class="btn btn-primario">Salvar</button></div>
        </form>`;
        const form = corpo.querySelector('form');
        form.querySelector('[data-cancelar]').addEventListener('click', fechar);
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          try {
            const r = await post(`/api/grds/${grd.id}/agencias`, {
              filiais: [...form.querySelectorAll('input[name="filial"]:checked')].map((c) => Number(c.value)),
              vigencia: form.elements.vigencia.value,
            });
            fechar();
            toast(`${r.incluidas} agência(s) incluída(s), ${r.removidas} retirada(s).`, 'sucesso');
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

  async function abrirHistorico(ent, reg, nome) {
    try {
      const linhas = await get(`/api/vinculos/${ent}/${reg.id}`);
      modal({
        titulo: `Histórico de vínculos · ${nome}`,
        largura: 860,
        montar(corpo) {
          corpo.innerHTML = linhas.length ? `<div class="tabela-wrap"><table class="tabela compacta">
            <thead><tr><th>Vínculo</th><th>Relacionado</th><th>Início</th><th>Fim</th><th>Registrado</th></tr></thead>
            <tbody>${linhas.map((l) => `<tr><td>${esc(l.rotulo)}</td><td>${esc(l.relacionado)}</td>
              <td>${esc(dataBr(l.inicio))}</td><td>${l.fim ? esc(dataBr(l.fim)) : '<span class="selo selo-ok">vigente</span>'}</td>
              <td class="muted">${esc(new Date(l.registrado_em).toLocaleString('pt-BR'))}${l.registrado_por ? ` · ${esc(l.registrado_por)}` : ''}</td></tr>`).join('')}</tbody>
          </table></div>
          <p class="sub">O fim é a data em que o vínculo seguinte começou (exclusivo). Use Exportar para Power BI para analisar o histórico completo.</p>`
            : estadoVazio('Nenhum vínculo registrado.');
        },
      });
    } catch (e) { erroToast(e); }
  }

  // Só no fim: as constantes acima (referenciados, codigoRef, textoBusca) não existem antes da própria linha, e
  // carregar() as usa ao abrir direto numa aba de cadastro (preferência salva ou link ?e=…).
  await carregar();
}
