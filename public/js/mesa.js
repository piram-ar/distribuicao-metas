import { get, post, put } from './api.js';
import {
  esc, toast, erroToast, confirmar, opcoesHtml, estadoVazio, formatarValor, formatarComUnidade,
  formatarPct, formatarFracao, formatarDataHora, lerPreferencia, gravarPreferencia,
} from './ui.js';
import {
  MESES, soma, passoDaUnidade, violaLimite, variacaoPercentual, limitesAlcada, redistribuir, ajustarMeses,
} from '/shared/engine.js';
import { parseCentavos } from '/shared/numeros.js';

export async function telaMesa(raiz, ctx, params) {
  if (!ctx.ano) {
    raiz.innerHTML = estadoVazio('Nenhum ciclo de metas cadastrado.', 'Crie um ciclo em Parâmetros ou importe as metas da Matriz.');
    return;
  }
  const filiais = await get('/api/mesa/filiais');
  if (!filiais.length) {
    raiz.innerHTML = ctx.pode('cadastros.ver')
      ? estadoVazio('Nenhuma filial ativa.', 'Cadastre filiais em Cadastros.')
      : estadoVazio('Nenhuma filial vinculada ao seu usuário.', 'Peça ao administrador para vincular as filiais que você distribui.');
    return;
  }
  const podeEditar = ctx.pode('mesa.editar');

  const s = {
    filialId: Number(params.get('filial')) || lerPreferencia('mesa.filial'),
    segmentoId: Number(params.get('segmento')) || null,
    produtoId: Number(params.get('produto')) || null,
    resumo: null,
    dist: null,
    itens: [],
    passo: 1,
    sujo: false,
    filtroGrupo: '',
    filtroGerente: '',
    refs: {},
  };
  if (!filiais.some((f) => f.id === s.filialId)) s.filialId = filiais[0].id;

  ctx.guarda = (silencioso) => !s.sujo || (!silencioso && confirm('Há alterações não salvas na mesa de distribuição. Descartar?'));

  raiz.innerHTML = `
    <header class="tela-cab">
      <div>
        <h1>Mesa de distribuição</h1>
        <p class="sub">Ciclo ${ctx.ano} · distribua a meta da Matriz entre gerentes e carteiras, mês a mês.</p>
      </div>
      <label class="campo-inline">Filial
        <select id="m-filial">${opcoesHtml(filiais, s.filialId, { rotulo: (f) => `${f.codigo_filial} · ${f.nome}` })}</select>
      </label>
    </header>
    <section class="cartao" id="m-resumo" aria-live="polite"></section>
    <section class="cartao mesa" id="m-mesa"></section>`;

  const elResumo = raiz.querySelector('#m-resumo');
  const elMesa = raiz.querySelector('#m-mesa');

  raiz.querySelector('#m-filial').addEventListener('change', async (e) => {
    if (!ctx.guarda()) { e.target.value = s.filialId; return; }
    s.filialId = Number(e.target.value);
    s.segmentoId = s.produtoId = null;
    s.sujo = false;
    gravarPreferencia('mesa.filial', s.filialId);
    await carregarResumo(true);
  });

  // ---------------- Resumo da filial ----------------

  async function carregarResumo(abrirPar) {
    try {
      s.resumo = await get(`/api/mesa/resumo?ano=${ctx.ano}&filial_id=${s.filialId}`);
    } catch (e) {
      elResumo.innerHTML = estadoVazio('Não foi possível carregar a filial.', e.message);
      elMesa.innerHTML = '';
      return;
    }
    if (!s.resumo.pares.length) {
      elResumo.innerHTML = estadoVazio('Esta filial não recebeu metas da Matriz no ciclo.', 'Importe as metas anuais em Importação de dados.');
      elMesa.innerHTML = '';
      return;
    }
    const existe = s.resumo.pares.some((p) => p.segmento_id === s.segmentoId && p.produto_id === s.produtoId);
    if (!existe) {
      const primeiro = s.resumo.pares.find((p) => p.delta !== 0 || p.violacoes || p.erro) || s.resumo.pares[0];
      s.segmentoId = primeiro.segmento_id;
      s.produtoId = primeiro.produto_id;
    }
    renderResumo();
    if (abrirPar) await carregarPar();
  }

  function situacaoPar(p) {
    if (p.erro) return { classe: 'erro', texto: 'Indisponível', titulo: p.erro };
    if (p.violacoes) return { classe: 'violacao', texto: `${p.violacoes} fora da alçada`, titulo: 'Há carteiras com variação acima do limite.' };
    if (p.desatualizada) return { classe: 'alerta', texto: 'Regerar sugestão', titulo: 'A estrutura de carteiras mudou após a geração.' };
    if (p.delta > 0) return { classe: 'falta', texto: `Saldo ${formatarValor(p.delta, p.unidade_medida)}`, titulo: 'Ainda falta distribuir.' };
    if (p.delta < 0) return { classe: 'excesso', texto: `Excedente ${formatarValor(-p.delta, p.unidade_medida)}`, titulo: 'Distribuído acima da meta.' };
    return { classe: 'ok', texto: 'Fechado', titulo: 'Soma igual à meta da Matriz e dentro da alçada.' };
  }

  function renderResumo() {
    const r = s.resumo;
    const segmentos = [...new Map(r.pares.map((p) => [p.segmento_id, p.segmento_nome])).entries()];
    const produtos = [...new Map(r.pares.map((p) => [p.produto_id, p.produto_nome])).entries()];
    const fechados = r.pares.filter((p) => situacaoPar(p).classe === 'ok').length;
    const bloqueioHomologar = s.sujo ? 'Salve ou descarte as alterações antes de homologar.' : r.pendencias.join('\n');

    elResumo.innerHTML = `
      <div class="resumo-cab">
        <div>
          <h2>Situação da filial ${esc(r.filial.codigo_filial)} · ${esc(r.filial.nome)}</h2>
          <p class="sub">${fechados} de ${r.pares.length} combinações Segmento × Produto fechadas. Clique em uma célula para abri-la na mesa.</p>
        </div>
        <div class="resumo-acoes">
          ${r.homologacao
            ? `<span class="selo selo-ok">Homologada em ${esc(formatarDataHora(r.homologacao.homologado_em))}${r.homologacao.homologado_por ? ` por ${esc(r.homologacao.homologado_por)}` : ''}</span>
               ${ctx.pode('mesa.reabrir') ? '<button class="btn" id="m-reabrir">Reabrir distribuição</button>' : ''}`
            : ctx.pode('mesa.homologar')
              ? `<span class="dica-bloqueio" title="${esc(bloqueioHomologar)}">
                   <button class="btn btn-primario" id="m-homologar" ${r.pode_homologar && !s.sujo ? '' : 'disabled'}>Homologar / finalizar distribuição</button>
                 </span>`
              : `<span class="selo selo-${r.pode_homologar ? 'pronta' : 'andamento'}">${r.pode_homologar ? 'Pronta para a agência homologar' : 'Em distribuição pela agência'}</span>`}
        </div>
      </div>
      <div class="matriz-wrap">
        <table class="matriz">
          <thead><tr><th scope="col">Segmento \\ Produto</th>${produtos.map(([, nome]) => `<th scope="col">${esc(nome)}</th>`).join('')}</tr></thead>
          <tbody>
            ${segmentos.map(([segId, segNome]) => `<tr><th scope="row">${esc(segNome)}</th>${produtos.map(([prodId]) => {
              const p = r.pares.find((x) => x.segmento_id === segId && x.produto_id === prodId);
              if (!p) return '<td class="vazia">—</td>';
              const st = situacaoPar(p);
              const atual = segId === s.segmentoId && prodId === s.produtoId;
              return `<td><button class="par par-${st.classe}${atual ? ' atual' : ''}" data-seg="${segId}" data-prod="${prodId}" title="${esc(st.titulo)}">
                <span class="par-meta">${esc(formatarComUnidade(p.meta, p.unidade_medida))}</span>
                <span class="par-status">${esc(st.texto)}</span></button></td>`;
            }).join('')}</tr>`).join('')}
          </tbody>
        </table>
      </div>
      ${!r.homologacao && r.pendencias.length ? `<details class="pendencias"><summary>${r.pendencias.length} pendência(s) impedem a homologação</summary>
        <ul>${r.pendencias.map((p) => `<li>${esc(p)}</li>`).join('')}</ul></details>` : ''}`;

    elResumo.querySelectorAll('.par').forEach((b) => b.addEventListener('click', async () => {
      const seg = Number(b.dataset.seg);
      const prod = Number(b.dataset.prod);
      if (seg === s.segmentoId && prod === s.produtoId) return;
      if (!ctx.guarda()) return;
      s.segmentoId = seg;
      s.produtoId = prod;
      s.sujo = false;
      renderResumo();
      await carregarPar();
    }));
    elResumo.querySelector('#m-homologar')?.addEventListener('click', homologar);
    elResumo.querySelector('#m-reabrir')?.addEventListener('click', reabrir);
  }

  async function homologar() {
    const ok = await confirmar('Ao homologar, a distribuição de todos os segmentos e produtos da filial fica bloqueada para edição. Confirma?',
      { titulo: 'Homologar distribuição', ok: 'Homologar' });
    if (!ok) return;
    try {
      s.resumo = await post('/api/mesa/homologar', { ano: ctx.ano, filial_id: s.filialId });
      toast('Distribuição homologada.', 'sucesso');
      renderResumo();
      await carregarPar();
    } catch (e) { erroToast(e); }
  }

  async function reabrir() {
    const ok = await confirmar('A distribuição voltará para rascunho e poderá ser editada novamente.', { titulo: 'Reabrir distribuição', ok: 'Reabrir' });
    if (!ok) return;
    try {
      s.resumo = await post('/api/mesa/reabrir', { ano: ctx.ano, filial_id: s.filialId });
      toast('Distribuição reaberta.', 'info');
      renderResumo();
      await carregarPar();
    } catch (e) { erroToast(e); }
  }

  // ---------------- Mesa (par Segmento + Produto) ----------------

  async function carregarPar() {
    elMesa.innerHTML = '<div class="carregando">Carregando distribuição…</div>';
    const par = s.resumo.pares.find((p) => p.segmento_id === s.segmentoId && p.produto_id === s.produtoId);
    if (par?.erro) {
      elMesa.innerHTML = estadoVazio(`${par.segmento_nome} · ${par.produto_nome}`, par.erro);
      return;
    }
    try {
      const d = await get(`/api/mesa/distribuicao?ano=${ctx.ano}&filial_id=${s.filialId}&segmento_id=${s.segmentoId}&produto_id=${s.produtoId}`);
      aplicarDistribuicao(d);
    } catch (e) {
      elMesa.innerHTML = estadoVazio('Não foi possível carregar a distribuição.', e.message);
    }
  }

  function aplicarDistribuicao(d) {
    s.dist = d;
    s.passo = passoDaUnidade(d.produto.unidade_medida);
    s.itens = d.itens.map((i) => ({ ...i, meses: [...i.meses], travado: false }));
    s.sujo = false;
    const grupos = new Set(s.itens.map((i) => String(i.grupo_id)));
    const gerentes = new Set(s.itens.map((i) => String(i.gerente_id)));
    if (!grupos.has(s.filtroGrupo)) s.filtroGrupo = '';
    if (!gerentes.has(s.filtroGerente)) s.filtroGerente = '';
    montarMesa();
    recalcular();
  }

  function somenteLeitura() { return Boolean(s.dist?.homologacao) || !podeEditar; }
  function fmt(v) { return formatarValor(v, s.dist.produto.unidade_medida); }
  function fmtU(v) { return formatarComUnidade(v, s.dist.produto.unidade_medida); }
  function limiteBp() { return s.dist.ciclo.percentual_max_variacao_gn_bp; }

  function lerEntrada(texto) {
    if (String(texto).trim() === '') return 0;
    const v = parseCentavos(texto);
    if (v === null || v % s.passo !== 0) return null;
    return v;
  }

  function montarMesa() {
    const d = s.dist;
    const ro = somenteLeitura();
    const opcoesSel = (lista, rotulo) => [...new Map(lista).entries()].sort((a, b) => a[1].localeCompare(b[1]))
      .map(([id, nome]) => ({ id, nome })).map((o) => ({ ...o, rotulo: rotulo ? rotulo(o) : o.nome }));
    const grupos = opcoesSel(s.itens.map((i) => [String(i.grupo_id), i.grupo_nome]));
    const gerentes = opcoesSel(s.itens.map((i) => [String(i.gerente_id), i.gerente_nome]));
    const porGerente = new Map();
    for (const it of s.itens) {
      if (!porGerente.has(it.gerente_id)) porGerente.set(it.gerente_id, []);
      porGerente.get(it.gerente_id).push(it);
    }
    const natureza = d.produto.natureza_meta === 'ESTOQUE_SALDO'
      ? 'Estoque/saldo — valores mensais representam a variação líquida esperada no mês.'
      : 'Fluxo/produção — valores mensais somam no ano.';

    elMesa.innerHTML = `
      <div class="mesa-cab">
        <div>
          <h2>${esc(d.segmento.nome)} · ${esc(d.produto.nome)}</h2>
          <p class="sub">${esc(natureza)} Alçada: ±${(limiteBp() / 100).toLocaleString('pt-BR')}% sobre a meta sugerida.
            ${ro ? `<strong>Somente leitura (${s.dist.homologacao ? 'homologada' : 'seu perfil acompanha a distribuição'}).</strong>` : ''}</p>
        </div>
        <div class="filtros">
          <label>Grupo de carteira<select id="f-grupo">${opcoesHtml(grupos, s.filtroGrupo, { vazio: 'Todos' })}</select></label>
          <label>Gerente<select id="f-gerente">${opcoesHtml(gerentes, s.filtroGerente, { vazio: 'Todos' })}</select></label>
        </div>
      </div>
      ${d.desatualizacao.motivos.length ? `<div class="aviso aviso-alerta"><strong>Sugestão desatualizada.</strong>
        <ul>${d.desatualizacao.motivos.map((m) => `<li>${esc(m)}</li>`).join('')}</ul>
        ${ro ? '' : '<p>Use “Regerar sugestão” para recalcular com o cadastro e a meta atuais (os ajustes serão descartados).</p>'}</div>` : ''}

      <div class="conciliacao" id="conc">
        <div class="conc-item"><span>Meta recebida da Matriz</span><strong data-c="meta"></strong></div>
        <div class="conc-item"><span>Total distribuído</span><strong data-c="dist"></strong></div>
        <div class="conc-item conc-delta" data-c="delta-box"><span>Saldo a distribuir / Excedente</span><strong data-c="delta"></strong><small data-c="delta-txt"></small></div>
        <div class="conc-item" data-c="alcada-box"><span>Trava de alçada</span><strong data-c="alcada"></strong><small data-c="alcada-txt"></small></div>
        <div class="conc-acoes">
          <button class="btn" id="b-redistribuir" title="Rateia o saldo entre as carteiras não travadas, proporcional à sugestão e respeitando a alçada">Redistribuir diferença proporcionalmente</button>
          <button class="btn" id="b-restaurar" title="Volta todos os valores para a sugestão do motor">Restaurar sugestão</button>
          <button class="btn" id="b-descartar">Descartar alterações</button>
          <button class="btn" id="b-regerar" title="Recalcula a sugestão com histórico, posição e parâmetros atuais">Regerar sugestão</button>
          <button class="btn btn-primario" id="b-salvar">Salvar rascunho</button>
        </div>
      </div>
      <div class="aviso aviso-erro" id="alertas" hidden></div>

      <div class="grade-wrap">
        <table class="grade">
          <thead>
            <tr>
              <th class="col-nome" scope="col">Gerente / Carteira</th>
              <th scope="col">Realizado 12m</th>
              <th scope="col">Meta sugerida anual</th>
              <th scope="col">Meta ajustada anual</th>
              <th scope="col">% vs sugerido</th>
              ${MESES.map((m) => `<th scope="col">${m}</th>`).join('')}
              <th scope="col" class="col-trava"><span class="sr">Trava</span></th>
            </tr>
          </thead>
          <tbody>
            ${[...porGerente.entries()].map(([gerenteId, itens]) => `
              <tr class="linha-gerente" data-gerente="${gerenteId}">
                <th scope="rowgroup" class="col-nome">${esc(itens[0].gerente_nome)} <span class="muted">· ${itens.length} carteira(s)</span></th>
                <td data-k="real"></td><td data-k="sug"></td><td data-k="aj"></td><td data-k="dp"></td>
                ${MESES.map((_, m) => `<td data-k="m${m}"></td>`).join('')}<td></td>
              </tr>
              ${itens.map((it) => `
                <tr class="linha-carteira" data-cart="${it.carteira_id}">
                  <th scope="row" class="col-nome"><span class="cart-cod">${esc(it.codigo_carteira)}</span> ${esc(it.carteira_nome)}
                    <small>${esc(it.grupo_nome)}</small></th>
                  <td class="num">${esc(fmt(it.realizado_12m))}</td>
                  <td class="num">${esc(fmt(it.sugerido_anual))}</td>
                  <td class="cel-anual"><input class="cel" data-col="anual" inputmode="decimal" aria-label="Meta ajustada anual ${esc(it.codigo_carteira)}" ${ro ? 'disabled' : ''}></td>
                  <td class="num" data-k="dp"></td>
                  ${MESES.map((m, i) => `<td><input class="cel" data-col="${i}" inputmode="decimal" aria-label="${m} ${esc(it.codigo_carteira)}" ${ro ? 'disabled' : ''}></td>`).join('')}
                  <td class="col-trava"><button class="btn-trava" type="button" ${ro ? 'disabled' : ''}></button></td>
                </tr>`).join('')}`).join('')}
          </tbody>
          <tfoot>
            <tr class="linha-total" id="t-total">
              <th scope="row" class="col-nome">Total distribuído</th>
              <td data-k="real"></td><td data-k="sug"></td><td data-k="aj"></td><td data-k="dp"></td>
              ${MESES.map((_, m) => `<td data-k="m${m}"></td>`).join('')}<td></td>
            </tr>
            <tr class="linha-sugestao" id="t-sug">
              <th scope="row" class="col-nome">Sugestão do motor</th>
              <td></td><td></td><td></td><td></td>
              ${MESES.map((_, m) => `<td data-k="m${m}"></td>`).join('')}<td></td>
            </tr>
          </tfoot>
        </table>
      </div>
      <details class="memoria" id="memoria"></details>`;

    const tbody = elMesa.querySelector('.grade tbody');
    s.refs = {
      conc: Object.fromEntries([...elMesa.querySelectorAll('[data-c]')].map((e) => [e.dataset.c, e])),
      alertas: elMesa.querySelector('#alertas'),
      gerentes: new Map([...tbody.querySelectorAll('.linha-gerente')].map((tr) => [Number(tr.dataset.gerente), celulas(tr)])),
      total: celulas(elMesa.querySelector('#t-total')),
      sug: celulas(elMesa.querySelector('#t-sug')),
      botoes: {
        redistribuir: elMesa.querySelector('#b-redistribuir'),
        restaurar: elMesa.querySelector('#b-restaurar'),
        descartar: elMesa.querySelector('#b-descartar'),
        regerar: elMesa.querySelector('#b-regerar'),
        salvar: elMesa.querySelector('#b-salvar'),
      },
    };
    for (const it of s.itens) {
      const tr = tbody.querySelector(`tr[data-cart="${it.carteira_id}"]`);
      it.refs = {
        tr,
        anual: tr.querySelector('input[data-col="anual"]'),
        tdAnual: tr.querySelector('.cel-anual'),
        dp: tr.querySelector('[data-k="dp"]'),
        meses: [...tr.querySelectorAll('input[data-col]:not([data-col="anual"])')],
        trava: tr.querySelector('.btn-trava'),
      };
      ligarCelulas(it);
    }

    elMesa.querySelector('#f-grupo').addEventListener('change', (e) => { s.filtroGrupo = e.target.value; recalcular(); });
    elMesa.querySelector('#f-gerente').addEventListener('change', (e) => { s.filtroGerente = e.target.value; recalcular(); });
    s.refs.botoes.redistribuir.addEventListener('click', redistribuirDiferenca);
    s.refs.botoes.restaurar.addEventListener('click', restaurarSugestao);
    s.refs.botoes.descartar.addEventListener('click', descartar);
    s.refs.botoes.regerar.addEventListener('click', regerar);
    s.refs.botoes.salvar.addEventListener('click', salvar);
    renderMemoria();
  }

  function celulas(tr) {
    return Object.fromEntries([...tr.querySelectorAll('[data-k]')].map((td) => [td.dataset.k, td]));
  }

  function marcarSujo() {
    if (!s.sujo) {
      s.sujo = true;
      renderResumo();
    }
  }

  function ligarCelulas(it) {
    const r = it.refs;
    let mesesNoFoco = null;

    const aoFocar = (input) => {
      mesesNoFoco = [...it.meses];
      input.select();
    };
    const aoSair = (input) => {
      mesesNoFoco = null;
      input.classList.remove('invalida');
      recalcular();
    };
    const navegar = (e) => {
      if (e.key === 'Escape' && mesesNoFoco) {
        it.meses = [...mesesNoFoco];
        e.target.blur();
        return;
      }
      if (!['Enter', 'ArrowDown', 'ArrowUp'].includes(e.key)) return;
      e.preventDefault();
      const visiveis = s.itens.filter((i) => !i.refs.tr.hidden);
      const pos = visiveis.indexOf(it) + (e.key === 'ArrowUp' ? -1 : 1);
      const alvo = visiveis[pos];
      if (!alvo) { e.target.blur(); return; }
      const col = e.target.dataset.col;
      (col === 'anual' ? alvo.refs.anual : alvo.refs.meses[Number(col)]).focus();
    };

    r.anual.addEventListener('focus', () => aoFocar(r.anual));
    r.anual.addEventListener('blur', () => aoSair(r.anual));
    r.anual.addEventListener('keydown', navegar);
    r.anual.addEventListener('input', () => {
      const valor = lerEntrada(r.anual.value);
      r.anual.classList.toggle('invalida', valor === null);
      if (valor === null) return;
      // Sempre parte dos meses do momento do foco, para a digitação não acumular arredondamentos.
      it.meses = ajustarMeses(mesesNoFoco, valor, s.dist.sazonalidade.pesos, s.passo);
      it.travado = true;
      marcarSujo();
      recalcular();
    });

    r.meses.forEach((input, m) => {
      input.addEventListener('focus', () => aoFocar(input));
      input.addEventListener('blur', () => aoSair(input));
      input.addEventListener('keydown', navegar);
      input.addEventListener('input', () => {
        const valor = lerEntrada(input.value);
        input.classList.toggle('invalida', valor === null);
        if (valor === null) return;
        it.meses[m] = valor;
        it.travado = true;
        marcarSujo();
        recalcular();
      });
    });

    r.trava.addEventListener('click', () => {
      it.travado = !it.travado;
      recalcular();
    });
  }

  function recalcular() {
    const d = s.dist;
    const lim = limiteBp();
    let violacoes = 0;
    const violadas = [];

    for (const it of s.itens) {
      const r = it.refs;
      const ajustado = soma(it.meses);
      it.ajustado = ajustado;
      it.violado = violaLimite(ajustado, it.sugerido_anual, lim);
      if (it.violado) { violacoes++; violadas.push(it); }
      const variacao = variacaoPercentual(ajustado, it.sugerido_anual);

      if (document.activeElement !== r.anual) r.anual.value = fmt(ajustado);
      it.meses.forEach((v, m) => { if (document.activeElement !== r.meses[m]) r.meses[m].value = fmt(v); });
      r.meses.forEach((input, m) => input.classList.toggle('alterada', it.meses[m] !== it.sugerido_meses[m]));
      r.dp.textContent = formatarPct(variacao);
      r.dp.className = `num ${it.violado ? 'txt-erro' : variacao === 0 ? 'muted' : ''}`;
      r.tdAnual.classList.toggle('erro', it.violado);
      if (it.violado) {
        const { min, max } = limitesAlcada(it.sugerido_anual, lim, s.passo);
        r.tdAnual.title = `Variação de ${formatarPct(variacao)} excede a alçada de ±${lim / 100}%. Faixa permitida: ${fmt(min)} a ${fmt(max)}.`;
      } else r.tdAnual.removeAttribute('title');
      r.tr.classList.toggle('violada', it.violado);
      r.tr.classList.toggle('travada', it.travado);
      r.trava.textContent = it.travado ? '🔒' : '🔓';
      r.trava.title = it.travado ? 'Travada: não recebe redistribuição automática (clique para destravar)' : 'Livre para redistribuição automática (clique para travar)';
      r.trava.setAttribute('aria-pressed', String(it.travado));
      r.tr.hidden = (s.filtroGrupo && String(it.grupo_id) !== s.filtroGrupo) || (s.filtroGerente && String(it.gerente_id) !== s.filtroGerente);
    }

    // Subtotais por gerente (considerando os filtros) e totais gerais (sempre o par inteiro).
    const preencher = (cel, itens, comVariacao = true) => {
      const sug = soma(itens.map((i) => i.sugerido_anual));
      const aj = soma(itens.map((i) => i.ajustado));
      cel.real.textContent = fmt(soma(itens.map((i) => i.realizado_12m)));
      cel.sug.textContent = fmt(sug);
      cel.aj.textContent = fmt(aj);
      if (comVariacao) cel.dp.textContent = formatarPct(variacaoPercentual(aj, sug));
      MESES.forEach((_, m) => { cel[`m${m}`].textContent = fmt(soma(itens.map((i) => i.meses[m]))); });
    };
    for (const [gerenteId, cel] of s.refs.gerentes) {
      const visiveis = s.itens.filter((i) => i.gerente_id === gerenteId && !i.refs.tr.hidden);
      cel.real.closest('tr').hidden = visiveis.length === 0;
      if (visiveis.length) preencher(cel, visiveis);
    }
    preencher(s.refs.total, s.itens);
    MESES.forEach((_, m) => { s.refs.sug[`m${m}`].textContent = fmt(soma(s.itens.map((i) => i.sugerido_meses[m]))); });

    // Painel de conciliação (soma zero).
    const distribuido = soma(s.itens.map((i) => i.ajustado));
    const delta = d.meta_anual - distribuido;
    const c = s.refs.conc;
    c.meta.textContent = fmtU(d.meta_anual);
    c.dist.textContent = fmtU(distribuido);
    c.delta.textContent = fmtU(delta);
    c['delta-box'].className = `conc-item conc-delta ${delta === 0 ? 'ok' : delta > 0 ? 'falta' : 'excesso'}`;
    c['delta-txt'].textContent = delta === 0 ? 'Fechado: soma igual à meta' : delta > 0 ? 'Falta distribuir' : 'Distribuído acima da meta';
    c.alcada.textContent = violacoes ? `${violacoes} violação(ões)` : 'Dentro do limite';
    c['alcada-box'].className = `conc-item ${violacoes ? 'excesso' : 'ok'}`;
    c['alcada-txt'].textContent = `±${(lim / 100).toLocaleString('pt-BR')}% por carteira`;

    s.refs.alertas.hidden = violacoes === 0;
    s.refs.alertas.innerHTML = violacoes ? `<strong>Salvamento bloqueado: ${violacoes} carteira(s) fora da alçada.</strong><ul>${violadas.map((it) => {
      const { min, max } = limitesAlcada(it.sugerido_anual, lim, s.passo);
      return `<li>${esc(it.codigo_carteira)} · ${esc(it.carteira_nome)} (${esc(it.gerente_nome)}): ${formatarPct(variacaoPercentual(it.ajustado, it.sugerido_anual))} — faixa permitida ${esc(fmt(min))} a ${esc(fmt(max))}.</li>`;
    }).join('')}</ul>` : '';

    const ro = somenteLeitura();
    const b = s.refs.botoes;
    const algumLivre = s.itens.some((i) => !i.travado);
    b.redistribuir.disabled = ro || !algumLivre || (delta === 0 && !s.itens.some((i) => i.violado && !i.travado));
    b.restaurar.disabled = ro || s.itens.every((i) => i.meses.every((v, m) => v === i.sugerido_meses[m]));
    b.descartar.disabled = ro || !s.sujo;
    b.regerar.disabled = ro;
    b.salvar.disabled = ro || !s.sujo || violacoes > 0;
    b.salvar.title = violacoes > 0 ? 'Corrija as carteiras fora da alçada para salvar.' : '';
    b.salvar.textContent = s.sujo ? 'Salvar rascunho •' : 'Salvar rascunho';
  }

  function redistribuirDiferenca() {
    const lim = limiteBp();
    const { ajustados, residuo } = redistribuir(
      s.itens.map((i) => ({ sugerido: i.sugerido_anual, ajustado: i.ajustado, travado: i.travado })),
      s.dist.meta_anual, lim, s.passo);
    s.itens.forEach((it, k) => {
      if (ajustados[k] !== it.ajustado) it.meses = ajustarMeses(it.meses, ajustados[k], s.dist.sazonalidade.pesos, s.passo);
    });
    marcarSujo();
    recalcular();
    if (residuo === 0) toast('Diferença redistribuída: soma igual à meta da Matriz.', 'sucesso');
    else {
      toast(`Restou ${fmtU(residuo)} que não cabe na alçada das carteiras livres. Destrave carteiras ou ajuste manualmente.`, 'alerta', 8000);
    }
  }

  function restaurarSugestao() {
    for (const it of s.itens) {
      it.meses = [...it.sugerido_meses];
      it.travado = false;
    }
    marcarSujo();
    recalcular();
  }

  async function descartar() {
    if (!(await confirmar('Descartar as alterações não salvas desta mesa?', { ok: 'Descartar', perigo: true }))) return;
    s.sujo = false;
    renderResumo();
    await carregarPar();
  }

  async function regerar() {
    const ok = await confirmar('A sugestão será recalculada com o histórico, a posição das carteiras e os parâmetros atuais do ciclo. Todos os ajustes salvos desta combinação serão substituídos.',
      { titulo: 'Regerar sugestão', ok: 'Regerar', perigo: true });
    if (!ok) return;
    try {
      const d = await post('/api/mesa/distribuicao/regerar', { ano: ctx.ano, filial_id: s.filialId, segmento_id: s.segmentoId, produto_id: s.produtoId });
      aplicarDistribuicao(d);
      toast('Sugestão regerada.', 'sucesso');
      await carregarResumo(false);
    } catch (e) { erroToast(e); }
  }

  async function salvar() {
    try {
      const situacao = await put(`/api/mesa/distribuicao/${s.dist.id}`, {
        itens: s.itens.map((i) => ({ carteira_id: i.carteira_id, meses: i.meses })),
      });
      s.sujo = false;
      toast(situacao.delta === 0 ? 'Rascunho salvo. Combinação fechada.' : `Rascunho salvo. Ainda há diferença de ${fmtU(situacao.delta)}.`,
        situacao.delta === 0 ? 'sucesso' : 'alerta');
      await carregarResumo(false);
      recalcular();
    } catch (e) {
      if (Array.isArray(e.detalhes) && e.detalhes[0]?.carteira) {
        toast(`${e.message} ${e.detalhes.map((v) => v.carteira).join(', ')}`, 'erro', 8000);
      } else erroToast(e);
    }
  }

  function renderMemoria() {
    const d = s.dist;
    const p = d.parametros;
    const W = d.sazonalidade.pesos;
    const origem = { HISTORICA: 'histórica da filial', LINEAR: 'linear (1/12)', LINEAR_SEM_HISTORICO: 'linear (sem histórico)' }[d.sazonalidade.origem];
    elMesa.querySelector('#memoria').innerHTML = `
      <summary>Memória de cálculo da sugestão</summary>
      <div class="memoria-corpo">
        <p>Gerada em ${esc(formatarDataHora(d.gerada_em))}${d.atualizada_em ? ` · ajustes salvos em ${esc(formatarDataHora(d.atualizada_em))}` : ''}.
          Pesos do ciclo: histórico ${p.peso_historico_bp / 100}% · tamanho da carteira ${p.peso_tamanho_carteira_bp / 100}%
          (efetivos: ${formatarFracao(p.pesos_efetivos.historico)} / ${formatarFracao(p.pesos_efetivos.tamanho)}).
          Curva sazonal ${esc(origem)}. Meta base da geração: ${esc(fmtU(d.meta_anual_base))}.</p>
        <p class="formula">S<sub>i</sub> = H<sub>i</sub> × peso_histórico + P<sub>i</sub> × peso_tamanho (normalizado) · M<sub>i,anual</sub> = M<sub>anual</sub> × S<sub>i</sub> · M<sub>i,m</sub> = M<sub>i,anual</sub> × W<sub>m</sub> · arredondamento por maiores restos</p>
        ${d.observacoes.length ? `<ul>${d.observacoes.map((o) => `<li>${esc(o)}</li>`).join('')}</ul>` : ''}
        <div class="tabela-wrap"><table class="tabela compacta">
          <thead><tr><th>Carteira</th><th>Gerente</th><th class="num">H<sub>i</sub> histórico</th><th class="num">P<sub>i</sub> tamanho</th><th class="num">S<sub>i</sub> final</th><th class="num">Meta sugerida</th></tr></thead>
          <tbody>${s.itens.map((i) => `<tr><td>${esc(i.codigo_carteira)} · ${esc(i.carteira_nome)}</td><td>${esc(i.gerente_nome)}</td>
            <td class="num">${formatarFracao(i.share_historico, 2)}</td><td class="num">${formatarFracao(i.share_tamanho, 2)}</td>
            <td class="num"><strong>${formatarFracao(i.share_final, 2)}</strong></td><td class="num">${esc(fmt(i.sugerido_anual))}</td></tr>`).join('')}</tbody>
        </table></div>
        <div class="tabela-wrap"><table class="tabela compacta">
          <thead><tr><th>Peso sazonal W<sub>m</sub></th>${MESES.map((m) => `<th class="num">${m}</th>`).join('')}</tr></thead>
          <tbody><tr><td>% da meta anual</td>${W.map((w) => `<td class="num">${formatarFracao(w, 2)}</td>`).join('')}</tr></tbody>
        </table></div>
      </div>`;
  }

  await carregarResumo(true);
}
