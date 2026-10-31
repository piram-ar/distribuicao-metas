import { get, post, put, patch, del } from './api.js';
import { esc, modal, confirmar, toast, erroToast, estadoVazio, formatarComUnidade, formatarValor, lerPreferencia, gravarPreferencia } from './ui.js';
import { montarAssistente, baixarCsv, baixarXlsx } from './assistente-importacao.js';

// Cadastros com histórico de vínculos: os que têm algum campo com vínculo (carteira → grupo → responsáveis,
// agência → GRD, movimentos de responsáveis e GRDs).
const temHistorico = (def) => def.campos.some((c) => c.vinculo);

// Opções de referência que dependem de outros campos do formulário (mesma agência/segmento). Os responsáveis do
// grupo (gerente, assistente e promotor) precisam ser da agência do grupo.
const mesmaAgencia = (o, f) => o.filial_id === f.filial_id;
const FILTROS_REF = {
  grupos_carteira: { gerente_id: mesmaAgencia, assistente_id: mesmaAgencia, promotor_id: mesmaAgencia },
  carteiras: { grupo_carteira_id: (o, f) => o.filial_id === f.filial_id && (!o.segmento_id || o.segmento_id === f.segmento_id) },
};

const hoje = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
// Siglas (GRD) ficam como estão.
const minusculo = (t) => (t === t.toUpperCase() ? t : t.toLowerCase());
const dataBr = (iso) => (iso ? iso.slice(0, 10).split('-').reverse().join('/') : '');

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
  const podeEditar = ctx.pode('cadastros.editar');

  raiz.innerHTML = `
    <header class="tela-cab">
      <div>
        <h1>Cadastros</h1>
        <p class="sub">Estrutura da cooperativa: agências → segmentos → grupos de carteira → carteiras. O grupo tem até três responsáveis:
          gerente, assistente e promotor de negócios.
          Trocas de vínculo ficam no histórico com a data de vigência. Registros com vínculos não podem ser excluídos — use a inativação.</p>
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
      case 'booleano': return Number(v) === 1 ? '<span class="selo selo-ok">Sim</span>' : '<span class="muted">Não</span>';
      case 'inteiro': return esc(Number(v ?? 0).toLocaleString('pt-BR'));
      default: return v === null || v === undefined || v === '' ? '<span class="muted">—</span>' : esc(v);
    }
  }

  async function carregar() {
    raiz.querySelectorAll('.aba').forEach((b) => {
      b.classList.toggle('ativo', b.dataset.ent === s.atual);
      b.setAttribute('aria-selected', String(b.dataset.ent === s.atual));
    });
    const def = entidades[s.atual];
    const necessarias = new Set(def.campos.filter((c) => c.tipo === 'ref').map((c) => c.ref));
    if (s.atual === 'grupos_carteira') necessarias.add('carteiras');
    if (s.atual === 'grds') necessarias.add('filiais');
    const lista = [...necessarias].filter((r) => r !== s.atual);
    const [linhas, ...refs] = await Promise.all([get(`/api/cad/${s.atual}`), ...lista.map((r) => get(`/api/cad/${r}`))]);
    s.linhas = linhas;
    s.refs = Object.fromEntries(lista.map((r, i) => [r, refs[i]]));
    s.refs[s.atual] = linhas;
    renderLista();
  }

  function renderLista() {
    const def = entidades[s.atual];
    const corpo = raiz.querySelector('#cad-corpo');
    const colunas = [...def.campos.filter((c) => c.tipo !== 'textarea' && !c.virtual), ...(def.calculadas ?? [])];
    const numerica = (c) => ['inteiro', 'moeda'].includes(c.tipo);
    corpo.innerHTML = `
      <div class="lista-cab">
        <input type="search" id="cad-busca" placeholder="Buscar em ${esc(def.titulo.toLowerCase())}…" value="${esc(s.busca)}" aria-label="Buscar">
        <label class="check"><input type="checkbox" id="cad-inativos" ${s.inativos ? 'checked' : ''}> Mostrar inativos</label>
        ${podeEditar ? `<button class="btn" id="cad-importar">Importar CSV/XLSX</button>
          <button class="btn btn-primario" id="cad-novo">Nov${def.genero} ${esc(minusculo(def.singular))}</button>` : ''}
      </div>
      <div class="tabela-wrap"><table class="tabela" id="cad-tabela">
        <thead><tr>${colunas.map((c) => `<th class="${numerica(c) ? 'num' : ''}">${esc(c.rotulo)}</th>`).join('')}<th></th></tr></thead>
        <tbody></tbody>
      </table></div>`;
    const tbody = corpo.querySelector('tbody');
    // Responsáveis e GRDs: o status tem histórico (desligamento e readmissão com data).
    const comSituacao = Boolean(def.campos.find((c) => c.nome === 'status')?.vinculo);
    const rotuloStatus = (r) => (r.status === 'ATIVO' ? (comSituacao ? 'Desligar' : 'Inativar') : (comSituacao ? 'Readmitir' : 'Reativar'));

    const desenharLinhas = () => {
      const termo = s.busca.trim().toLowerCase();
      const visiveis = s.linhas.filter((r) => (s.inativos || r.status === 'ATIVO') &&
        (!termo || colunas.some((c) => String(c.tipo === 'ref' ? rotuloRef(c.ref, r[c.nome]) : r[c.nome] ?? '').toLowerCase().includes(termo))));
      tbody.innerHTML = visiveis.length ? visiveis.map((r) => `<tr class="${r.status === 'INATIVO' ? 'inativo' : ''}">
        ${colunas.map((c) => `<td class="${numerica(c) ? 'num' : ''}">${valorExibido(c, r)}</td>`).join('')}
        <td class="acoes-linha">
          ${s.atual === 'grds' && podeEditar ? `<button class="btn btn-mini" data-acao="agencias" data-id="${r.id}">Agências</button>` : ''}
          ${temHistorico(def) ? `<button class="btn btn-mini" data-acao="historico" data-id="${r.id}">Histórico</button>` : ''}
          ${podeEditar ? `<button class="btn btn-mini" data-acao="editar" data-id="${r.id}">Editar</button>
            <button class="btn btn-mini" data-acao="status" data-id="${r.id}">${rotuloStatus(r)}</button>
            <button class="btn btn-mini btn-perigo-texto" data-acao="excluir" data-id="${r.id}">Excluir</button>` : ''}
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
    corpo.querySelector('#cad-novo')?.addEventListener('click', () => abrirFormulario(null));
    corpo.querySelector('#cad-importar')?.addEventListener('click', abrirImportacao);
    tbody.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-acao]');
      if (!b) return;
      const reg = s.linhas.find((r) => r.id === Number(b.dataset.id));
      const nome = entidades[s.atual].rotulo.map((c) => reg[c]).join(' · ');
      if (b.dataset.acao === 'editar') abrirFormulario(reg);
      if (b.dataset.acao === 'historico') abrirHistorico(reg, nome);
      if (b.dataset.acao === 'agencias') abrirAgenciasDoGrd(reg, nome);
      if (b.dataset.acao === 'status') {
        const status = reg.status === 'ATIVO' ? 'INATIVO' : 'ATIVO';
        if (comSituacao) {
          abrirMovimentoDeSituacao(reg, nome, status);
          return;
        }
        try {
          await patch(`/api/cad/${s.atual}/${reg.id}/status`, { status });
          toast(reg.status === 'ATIVO' ? 'Registro inativado.' : 'Registro reativado.', 'sucesso');
          await carregar();
        } catch (err) { erroToast(err); }
      }
      if (b.dataset.acao === 'excluir') {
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

  function opcoesRef(campo, v, form) {
    const filtro = FILTROS_REF[s.atual]?.[campo.nome];
    const valores = form ? lerFormulario(form) : null;
    return (s.refs[campo.ref] || [])
      .filter((o) => o.status === 'ATIVO' || o.id === v)
      .filter((o) => !filtro || !valores || o.id === v || filtro(o, valores))
      .map((o) => `<option value="${o.id}"${o.id === v ? ' selected' : ''}>${esc(rotuloRef(campo.ref, o.id))}${o.status === 'INATIVO' ? ' (inativo)' : ''}</option>`).join('');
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
      case 'ref':
        return `<label class="campo">${rotulo}<select name="${campo.nome}" ${req} data-ref="${campo.nome}"><option value="">—</option>${opcoesRef(campo, v, null)}</select></label>`;
      case 'moeda':
        return `<label class="campo">${rotulo}<input name="${campo.nome}" inputmode="decimal" value="${esc(v === '' ? '' : formatarValor(v, 'MONETARIO'))}" ${req}></label>`;
      case 'inteiro':
        return `<label class="campo">${rotulo}<input name="${campo.nome}" type="number" min="0" step="1" value="${esc(v)}" ${req}></label>`;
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

  // Valor de um campo do formulário; a caixa de seleção vale 1 ou 0.
  function valorDoCampo(form, c) {
    const el = form.elements[c.nome];
    if (c.tipo === 'booleano') return el?.checked ? 1 : 0;
    return el?.value ?? '';
  }

  function lerFormulario(form) {
    const def = entidades[s.atual];
    return Object.fromEntries(def.campos.map((c) => {
      const v = valorDoCampo(form, c);
      return [c.nome, c.tipo === 'ref' && v !== '' ? Number(v) : v];
    }));
  }

  // Grupo de carteira: seleção das carteiras ativas da agência e do segmento do grupo. Uma das marcadas
  // pode ser a principal (botão de opção: no máximo uma, e só entre as marcadas).
  function carteirasDoGrupoHtml(reg, form) {
    const f = lerFormulario(form);
    if (!f.filial_id || !f.segmento_id) return '<span class="muted">Escolha a agência e o segmento para listar as carteiras.</span>';
    const marcadas = new Set([...form.querySelectorAll('input[name="carteira"]:checked')].map((c) => Number(c.value)));
    const principal = form.dataset.carteirasIniciadas
      ? Number(form.querySelector('input[name="principal"]:checked')?.value ?? 0) : reg?.carteira_principal_id;
    const doGrupo = (c) => reg && c.grupo_carteira_id === reg.id;
    const candidatas = (s.refs.carteiras || []).filter((c) => c.filial_id === f.filial_id && c.segmento_id === f.segmento_id && (c.status === 'ATIVO' || doGrupo(c)));
    if (!candidatas.length) return '<span class="muted">Nenhuma carteira ativa desta agência e segmento. Cadastre as carteiras antes de montar o grupo.</span>';
    const grupoNome = (id) => s.linhas.find((g) => g.id === id)?.nome ?? `grupo ${id}`;
    return candidatas.sort((a, b) => a.codigo_carteira.localeCompare(b.codigo_carteira)).map((c) => {
      const marcada = form.dataset.carteirasIniciadas ? marcadas.has(c.id) : doGrupo(c);
      const situacao = doGrupo(c) ? '' : c.grupo_carteira_id ? `hoje em “${grupoNome(c.grupo_carteira_id)}” — será transferida` : 'sem grupo';
      return `<div class="carteira-opcao"><label><input type="checkbox" name="carteira" value="${c.id}"${marcada ? ' checked' : ''}>
        <span><code>${esc(c.codigo_carteira)}</code> ${esc(c.nome)} ${situacao ? `<small>(${esc(situacao)})</small>` : ''}
        ${c.status === 'INATIVO' ? '<small>(inativa)</small>' : ''}</span></label>
        <label class="carteira-principal"><input type="radio" name="principal" value="${c.id}"${marcada && c.id === principal ? ' checked' : ''}${marcada ? '' : ' disabled'}> Principal</label></div>`;
    }).join('');
  }

  function abrirFormulario(reg) {
    const def = entidades[s.atual];
    const ehGrupo = s.atual === 'grupos_carteira';
    const temVinculo = def.campos.some((c) => c.vinculo);
    modal({
      titulo: reg ? `Editar ${minusculo(def.singular)}` : `Nov${def.genero} ${minusculo(def.singular)}`,
      largura: ehGrupo ? 760 : 640,
      montar(corpo, fechar) {
        corpo.innerHTML = `<form class="form-modal" novalidate>
          <div class="grade-form">${def.campos.filter((c) => !c.virtual && c.formulario !== false).map((c) => campoHtml(c, reg)).join('')}
            ${ehGrupo ? `<fieldset class="campo campo-largo"><legend>Carteiras contempladas neste grupo</legend>
              <div class="lista-carteiras" data-carteiras></div>
              <small class="ajuda">Marque as carteiras que o grupo contempla. Desmarcar retira a carteira do grupo; marcar uma carteira de outro grupo a transfere.
                Entre as marcadas, indique a carteira principal: obrigatória e apenas uma.</small>
            </fieldset>` : ''}
            ${temVinculo ? def.campos.filter((c) => c.virtual).map((c) => campoHtml(c, reg)).join('') : ''}
          </div>
          <p class="erro-form" hidden></p>
          <div class="modal-acoes"><button type="button" class="btn" data-cancelar>Cancelar</button>
            <button class="btn btn-primario">${reg ? 'Salvar alterações' : 'Cadastrar'}</button></div>
        </form>`;
        const form = corpo.querySelector('form');
        const atualizarDependentes = () => {
          for (const campo of def.campos.filter((c) => c.tipo === 'ref' && FILTROS_REF[s.atual]?.[c.nome])) {
            const sel = form.elements[campo.nome];
            const atual = sel.value === '' ? null : Number(sel.value);
            sel.innerHTML = `<option value="">—</option>${opcoesRef(campo, atual, form)}`;
            if (atual !== null && ![...sel.options].some((o) => Number(o.value) === atual)) sel.value = '';
          }
          if (ehGrupo) {
            const caixa = form.querySelector('[data-carteiras]');
            caixa.innerHTML = carteirasDoGrupoHtml(reg, form);
            form.dataset.carteirasIniciadas = '1';
          }
        };
        atualizarDependentes();
        ['filial_id', 'segmento_id'].forEach((n) => form.elements[n]?.addEventListener('change', atualizarDependentes));
        if (ehGrupo) {
          // A principal só pode ser uma carteira marcada: desmarcar a carteira também tira a marcação de principal;
          // a primeira carteira marcada sem principal escolhida vira a principal.
          form.querySelector('[data-carteiras]').addEventListener('change', (e) => {
            if (e.target.name !== 'carteira') return;
            const radio = e.target.closest('.carteira-opcao').querySelector('input[name="principal"]');
            radio.disabled = !e.target.checked;
            if (!e.target.checked) radio.checked = false;
            else if (!form.querySelector('input[name="principal"]:checked')) radio.checked = true;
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
          const erro = form.querySelector('.erro-form');
          if (ehGrupo && dados.carteiras.length && !dados.carteira_principal_id) {
            erro.hidden = false;
            erro.textContent = 'Indique a carteira principal do grupo (obrigatória quando o grupo tem carteiras).';
            return;
          }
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

  // Desligamento ou readmissão de responsável (gerente, assistente, promotor) ou GRD, com a data do movimento.
  function abrirMovimentoDeSituacao(reg, nome, status) {
    const desligar = status === 'INATIVO';
    const def = entidades[s.atual];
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
            await patch(`/api/cad/${s.atual}/${reg.id}/status`, { status, vigencia: form.elements.vigencia.value });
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
    const grdNome = (id) => s.linhas.find((g) => g.id === id)?.nome ?? '';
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

  async function abrirHistorico(reg, nome) {
    try {
      const linhas = await get(`/api/vinculos/${s.atual}/${reg.id}`);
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
}
