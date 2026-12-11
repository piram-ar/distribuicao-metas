// Tela "Mesa de distribuição": matriz segmento × produto da agência, grade editável por grupo e mês, conciliação
// com a meta em tempo real (mesmo motor do servidor), travas, fluxo de validação e repactuação.
import { get, post, put } from './api.js';
import {
  esc, toast, erroToast, confirmar, modal, opcoesHtml, estadoVazio, formatarValor, formatarComUnidade,
  formatarPct, formatarFracao, formatarDataHora, lerPreferencia, gravarPreferencia,
} from './ui.js';
import {
  MESES, soma, passoDaUnidade, violaLimite, variacaoPercentual, limitesAlcada, redistribuir, ajustarMesesDesde, aceitaNegativo,
  limiteAlcada,
} from '../shared/engine.js';
import { parseCentavos } from '../shared/numeros.js';
import { textoSituacao } from '../shared/calendario.js';
import { lerColagem, colagemMultipla, encaixarColagem } from './colagem.js';

const ETAPAS = [['RASCUNHO', 'Distribuição pela agência'], ['ENVIADA', 'Validação do GRD'], ['VALIDADA', 'Validada']];
const EVENTOS = { ENVIAR: 'Enviada para validação', VALIDAR: 'Validada', DEVOLVER: 'Devolvida para a agência', REABRIR: 'Reaberta' };
// Responsáveis do grupo (gerado na sugestão). A Mesa agrupa pelo gerente e filtra por qualquer um deles.
const PAPEIS = [['gerente', 'Gerente de negócios'], ['assistente', 'Assistente de negócios'], ['promotor', 'Promotor de negócios']];

// Selo da agência validada, com a origem (v2.4: na agência, sem o GRD, ou pelo GRD).
function textoValidada(fluxo) {
  const quem = fluxo.validado_por ? ` por ${fluxo.validado_por}` : '';
  const onde = fluxo.validado_pela === 'AGENCIA' ? 'Validada na agência' : 'Validada';
  return `${onde} em ${formatarDataHora(fluxo.validado_em)}${quem}`;
}

export async function telaMesa(raiz, ctx, params) {
  if (!ctx.ano) {
    raiz.innerHTML = estadoVazio('Nenhum ciclo de metas cadastrado.', 'Crie um ciclo em Parâmetros ou importe as metas da Matriz.');
    return;
  }
  const filiais = await get('/api/mesa/filiais');
  if (!filiais.length) {
    raiz.innerHTML = ctx.pode('cadastros.ver')
      ? estadoVazio('Nenhuma agência ativa.', 'Cadastre as agências em Cadastros.')
      : ctx.sessao.usuario.perfil === 'GRD'
        ? estadoVazio('Nenhuma agência sob a sua gestão.', 'Peça ao planejamento para vincular as suas agências ao seu cadastro de GRD.')
        : estadoVazio('Nenhuma agência vinculada ao seu usuário.', 'Peça ao administrador para vincular as agências que você distribui.');
    return;
  }

  const s = {
    filialId: Number(params.get('filial')) || lerPreferencia('mesa.filial'),
    segmentoId: Number(params.get('segmento')) || null,
    produtoId: Number(params.get('produto')) || null,
    resumo: null,
    dist: null,
    itens: [],
    passo: 1,
    sujo: false,
    filtros: { gerente: '', assistente: '', promotor: '' },
    refs: {},
  };
  if (!filiais.some((f) => f.id === s.filialId)) s.filialId = filiais[0].id;

  ctx.guarda = (silencioso) => !s.sujo || (!silencioso && confirm('Há alterações não salvas na mesa de distribuição. Descartar?'));

  raiz.innerHTML = `
    <header class="tela-cab">
      <div>
        <h1>Mesa de distribuição</h1>
        <p class="sub">Ciclo ${ctx.ano} · distribua a meta da Matriz entre os grupos de carteira, mês a mês.</p>
      </div>
      <label class="campo-inline">Agência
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

  // Edição conforme a etapa: rascunho = agência e GRD; enviada = só o GRD; validada = ninguém, salvo na janela de ajuste
  // (a alteração devolve a agência para nova validação). Calendário do ciclo (v2.3): fora das janelas só o administrador
  // edita; na janela de ajuste do mês M, só M em diante (o servidor confere o mesmo em exigirEdicao). Ciclo pausado
  // (v2.4): só o administrador edita e movimenta o fluxo.
  const ehAdmin = () => ctx.sessao.usuario.perfil === 'ADMINISTRADOR';
  const pausadoParaMim = () => s.resumo?.calendario?.modo === 'PAUSADO' && !ehAdmin();
  function podeEditarNaEtapa() {
    const status = s.resumo?.fluxo.status;
    const modo = s.resumo?.calendario?.modo;
    if (!ctx.pode('mesa.editar')) return false;
    if (pausadoParaMim()) return false;
    if (status === 'VALIDADA' && modo !== 'AJUSTE') return false;
    if (modo === 'FECHADO' && !ehAdmin()) return false;
    return status !== 'ENVIADA' || ctx.pode('mesa.validar');
  }
  // Primeiro mês editável: o início da repactuação ou o mês da janela de ajuste, o que vier depois.
  function mesTrava() {
    const cal = s.resumo?.calendario;
    const doCalendario = cal?.modo === 'AJUSTE' && !ehAdmin() ? cal.mes_minimo : 1;
    return Math.max(s.dist?.mes_inicio ?? 1, doCalendario);
  }

  // ---------------- Resumo da agência ----------------

  async function carregarResumo(abrirPar) {
    try {
      s.resumo = await get(`/api/mesa/resumo?ano=${ctx.ano}&filial_id=${s.filialId}`);
    } catch (e) {
      elResumo.innerHTML = estadoVazio('Não foi possível carregar a agência.', e.message);
      elMesa.innerHTML = '';
      return;
    }
    if (!s.resumo.pares.length) {
      elResumo.innerHTML = estadoVazio('Esta agência não recebeu metas da Matriz no ciclo.', 'Importe as metas anuais em Importação de dados.');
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
    if (p.violacoes) return { classe: 'violacao', texto: `${p.violacoes} fora da alçada`, titulo: `Há grupos com variação acima da trava do produto (±${p.alcada_bp / 100}%).` };
    if (p.desatualizada) return { classe: 'alerta', texto: 'Estrutura mudou', titulo: 'A estrutura de grupos e carteiras mudou após a geração: regere ou repactue.' };
    if (p.delta > 0) return { classe: 'falta', texto: `Saldo ${formatarValor(p.delta, p.unidade_medida)}`, titulo: 'Ainda falta distribuir.' };
    if (p.delta < 0) return { classe: 'excesso', texto: `Excedente ${formatarValor(-p.delta, p.unidade_medida)}`, titulo: 'Distribuído acima da meta.' };
    return {
      classe: 'ok', texto: 'Fechado',
      titulo: p.alcada_bp === null ? 'Soma igual à meta da Matriz (produto sem trava de alçada).' : 'Soma igual à meta da Matriz e dentro da alçada.',
    };
  }

  function acoesFluxo(r) {
    const { fluxo } = r;
    // Ciclo pausado (v2.4): os botões do fluxo ficam desabilitados com o motivo, para quem não é administrador.
    const pausado = pausadoParaMim();
    const bloqueio = pausado ? textoSituacao(r.calendario) : s.sujo ? 'Salve ou descarte as alterações antes.' : r.pendencias.join('\n');
    const botao = (id, texto, habilitado, dica, primario = true) => `<span class="dica-bloqueio" title="${esc(habilitado && !pausado ? '' : pausado ? bloqueio : dica)}">
      <button class="btn${primario ? ' btn-primario' : ''}" id="${id}" ${habilitado && !s.sujo && !pausado ? '' : 'disabled'}>${esc(texto)}</button></span>`;
    if (fluxo.status === 'VALIDADA') {
      return `<span class="selo selo-ok">${esc(textoValidada(fluxo))}</span>
        ${ctx.pode('mesa.reabrir') ? botao('m-reabrir', 'Reabrir distribuição', true, '', false) : ''}`;
    }
    const partes = [];
    if (fluxo.status === 'ENVIADA') {
      partes.push(`<span class="selo selo-enviada">Enviada em ${esc(formatarDataHora(fluxo.enviado_em))}${fluxo.enviado_por ? ` por ${esc(fluxo.enviado_por)}` : ''}</span>`);
      if (ctx.pode('mesa.devolver')) partes.push(botao('m-devolver', 'Devolver para a agência', true, '', false));
      if (ctx.pode('mesa.validar')) partes.push(botao('m-validar', 'Validar distribuição', r.pode_validar, bloqueio));
      if (!ctx.pode('mesa.validar')) partes.push('<span class="muted">Aguardando a validação do GRD.</span>');
      return partes.join('');
    }
    // v2.4: a agência escolhe entre enviar ao GRD e validar na própria agência (se o ciclo não exige o GRD).
    const validaNaAgencia = ctx.pode('mesa.validar_agencia') && !ctx.pode('mesa.validar') && !r.validacao_grd_obrigatoria;
    if (ctx.pode('mesa.enviar')) {
      const dica = !r.grd ? 'A agência não tem GRD vinculado no cadastro.' : bloqueio;
      partes.push(botao('m-enviar', 'Enviar para validação do GRD', r.pode_enviar, dica, !ctx.pode('mesa.validar') && !validaNaAgencia));
    }
    if (validaNaAgencia) partes.push(botao('m-validar-agencia', 'Validar na agência', r.pode_validar_agencia, bloqueio));
    if (ctx.pode('mesa.validar')) {
      partes.push(botao('m-validar', ctx.pode('mesa.enviar') ? 'Validar direto' : 'Validar (sem envio da agência)', r.pode_validar, bloqueio));
    }
    if (!partes.length) partes.push(`<span class="selo selo-andamento">${r.pode_validar ? 'Pronta para a agência enviar' : 'Em distribuição pela agência'}</span>`);
    return partes.join('');
  }

  // Faixa do calendário do ciclo (v2.3): janela aberta, fechada ou a próxima; ciclo pausado (v2.4). Sem calendário e sem
  // pausa, nada aparece.
  function faixaCalendario(r) {
    const cal = r.calendario;
    if (!cal || cal.modo === 'LIVRE') return '';
    const fechado = cal.modo === 'FECHADO' || cal.modo === 'PAUSADO';
    const extra = fechado && ehAdmin() && ctx.pode('mesa.editar') ? ' Como administrador, você pode editar mesmo assim (fica na auditoria).'
      : cal.modo === 'AJUSTE' && r.fluxo.status === 'VALIDADA' && ctx.pode('mesa.editar') ? ' Ao salvar um ajuste, a agência volta para o rascunho e precisa ser validada de novo.' : '';
    return `<div class="aviso ${fechado ? 'aviso-alerta' : 'aviso-ok'} faixa-calendario" role="status"><span class="icone i-calendario" aria-hidden="true"></span>
      <span>${esc(textoSituacao(cal) + extra)}</span></div>`;
  }

  function renderResumo() {
    const r = s.resumo;
    const segmentos = [...new Map(r.pares.map((p) => [p.segmento_id, p.segmento_nome])).entries()];
    const produtos = [...new Map(r.pares.map((p) => [p.produto_id, p.produto_nome])).entries()];
    const fechados = r.pares.filter((p) => situacaoPar(p).classe === 'ok').length;
    const indiceEtapa = ETAPAS.findIndex(([k]) => k === r.fluxo.status);
    // v2.4: a validação do GRD é opcional; validada na agência, a etapa do GRD aparece como dispensada.
    const rotuloEtapa = (k, rotulo) => (k === 'ENVIADA' && r.fluxo.validado_pela === 'AGENCIA' ? 'Validação do GRD (dispensada)'
      : k === 'ENVIADA' && !r.validacao_grd_obrigatoria && r.fluxo.status === 'RASCUNHO' ? 'Validação do GRD (opcional)' : rotulo);
    const devolucao = r.fluxo.status === 'RASCUNHO' && r.eventos[0]?.evento === 'DEVOLVER' ? r.eventos[0] : null;

    elResumo.innerHTML = `
      <div class="resumo-cab">
        <div>
          <h2>Agência ${esc(r.filial.codigo_filial)} · ${esc(r.filial.nome)}</h2>
          <p class="sub">${fechados} de ${r.pares.length} combinações Segmento × Produto fechadas · GRD: ${r.grd ? esc(r.grd.nome) : '<span class="txt-erro">não vinculado</span>'}.
            Clique em uma célula para abri-la na mesa.</p>
          <div class="fluxo-etapas" aria-label="Etapas do fluxo">${ETAPAS.map(([k, rotulo], i) =>
            `<span class="${i < indiceEtapa || r.fluxo.status === 'VALIDADA' ? 'feita' : i === indiceEtapa ? 'atual' : ''}">${i + 1}. ${esc(rotuloEtapa(k, rotulo))}</span>`).join('→')}</div>
        </div>
        <div class="resumo-acoes">${acoesFluxo(r)}</div>
      </div>
      ${faixaCalendario(r)}
      ${devolucao ? `<div class="aviso aviso-alerta motivo-devolucao"><strong>Devolvida pelo GRD em ${esc(formatarDataHora(devolucao.em))}${devolucao.por ? ` (${esc(devolucao.por)})` : ''}:</strong>
        <p>${esc(devolucao.observacao)}</p></div>` : ''}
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
          <tfoot><tr><th scope="row">Meta da agência<small>soma dos segmentos</small></th>${produtos.map(([prodId]) => {
            // Totalizador (v2.3.1): soma das metas da Matriz do produto em todos os segmentos (inteiros ×100).
            const doProduto = r.pares.filter((p) => p.produto_id === prodId);
            const total = doProduto.reduce((t, p) => t + p.meta, 0);
            return `<td class="total-agencia">${esc(formatarComUnidade(total, doProduto[0].unidade_medida))}</td>`;
          }).join('')}</tr></tfoot>
        </table>
      </div>
      ${r.fluxo.status !== 'VALIDADA' && r.pendencias.length ? `<details class="pendencias"><summary>${r.pendencias.length} pendência(s) impedem o envio e a validação</summary>
        <ul>${r.pendencias.map((p) => `<li>${esc(p)}</li>`).join('')}</ul></details>` : ''}
      ${r.eventos.length ? `<details class="eventos-fluxo"><summary>Histórico do fluxo (${r.eventos.length})</summary>
        <ul>${r.eventos.map((ev) => `<li>${esc(formatarDataHora(ev.em))} · <strong>${esc(EVENTOS[ev.evento])}</strong>${ev.por ? ` por ${esc(ev.por)}` : ''}${ev.observacao ? ` — ${esc(ev.observacao)}` : ''}</li>`).join('')}</ul></details>` : ''}`;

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
    elResumo.querySelector('#m-enviar')?.addEventListener('click', () => etapa('enviar', {
      mensagem: 'A distribuição de todos os segmentos e produtos vai para a validação do GRD. Depois do envio, a agência não edita mais, a menos que o GRD devolva.',
      titulo: 'Enviar para validação', ok: 'Enviar', sucesso: 'Distribuição enviada para o GRD.',
    }));
    elResumo.querySelector('#m-validar-agencia')?.addEventListener('click', () => etapa('validar-agencia', {
      mensagem: 'A distribuição da agência (sugestão do modelo e ajustes já salvos) será validada aqui mesmo, sem a validação do GRD, e ficará bloqueada para edição. Para mudar depois, o planejamento precisa reabrir. Confirma?',
      titulo: 'Validar na agência', ok: 'Validar', sucesso: 'Distribuição validada pela agência.',
    }));
    elResumo.querySelector('#m-validar')?.addEventListener('click', () => etapa('validar', {
      mensagem: r.fluxo.status === 'RASCUNHO'
        ? 'A distribuição atual (sugestão do modelo e ajustes já salvos) será validada sem o envio da agência e ficará bloqueada para edição. Confirma?'
        : 'Ao validar, a distribuição da agência fica bloqueada para edição. Confirma?',
      titulo: 'Validar distribuição', ok: 'Validar', sucesso: 'Distribuição validada.',
    }));
    elResumo.querySelector('#m-devolver')?.addEventListener('click', () => pedirMotivo('devolver', {
      titulo: 'Devolver para a agência', rotulo: 'Motivo da devolução (a agência verá esta mensagem) *', obrigatorio: true,
      ok: 'Devolver', sucesso: 'Distribuição devolvida para a agência.',
    }));
    elResumo.querySelector('#m-reabrir')?.addEventListener('click', () => pedirMotivo('reabrir', {
      titulo: 'Reabrir distribuição', rotulo: 'Motivo (opcional)', obrigatorio: false,
      ok: 'Reabrir', sucesso: 'Distribuição reaberta: voltou para rascunho da agência.',
    }));
  }

  async function etapa(acao, { mensagem, titulo, ok, sucesso }, motivo = null) {
    if (mensagem && !(await confirmar(mensagem, { titulo, ok }))) return;
    try {
      s.resumo = await post(`/api/mesa/${acao}`, { ano: ctx.ano, filial_id: s.filialId, motivo });
      toast(sucesso, 'sucesso');
      renderResumo();
      await carregarPar();
    } catch (e) { erroToast(e); }
  }

  function pedirMotivo(acao, { titulo, rotulo, obrigatorio, ok, sucesso }) {
    modal({
      titulo, largura: 520,
      montar(corpo, fechar) {
        corpo.innerHTML = `<form class="form-modal" novalidate>
          <label class="campo">${esc(rotulo)}<textarea name="motivo" rows="4" maxlength="1000" autofocus></textarea></label>
          <p class="erro-form" hidden></p>
          <div class="modal-acoes"><button type="button" class="btn" data-cancelar>Cancelar</button><button class="btn btn-primario">${esc(ok)}</button></div>
        </form>`;
        const form = corpo.querySelector('form');
        form.querySelector('[data-cancelar]').addEventListener('click', fechar);
        form.elements.motivo.focus();
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          const motivo = form.elements.motivo.value.trim();
          if (obrigatorio && !motivo) {
            const p = form.querySelector('.erro-form');
            p.hidden = false;
            p.textContent = 'Informe o motivo.';
            return;
          }
          fechar();
          await etapa(acao, { sucesso }, motivo);
        });
      },
    });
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

  const chaveDe = (it, papel) => it[`${papel}_id`] ?? 0;
  const chaveGerente = (it) => chaveDe(it, 'gerente');
  const filtrado = (it) => PAPEIS.some(([papel]) => s.filtros[papel] && String(chaveDe(it, papel)) !== s.filtros[papel]);

  function aplicarDistribuicao(d) {
    s.dist = d;
    s.passo = passoDaUnidade(d.produto.unidade_medida);
    // Grupo que saiu do segmento numa repactuação: só leitura e fora da redistribuição.
    s.itens = d.itens.map((i) => ({ ...i, meses: [...i.meses], travado: i.encerrado }));
    s.sujo = false;
    for (const [papel] of PAPEIS) {
      if (!new Set(s.itens.map((i) => String(chaveDe(i, papel)))).has(s.filtros[papel])) s.filtros[papel] = '';
    }
    montarMesa();
    recalcular();
  }

  function somenteLeitura() { return !podeEditarNaEtapa(); }
  function fmt(v) { return formatarValor(v, s.dist.produto.unidade_medida); }
  function fmtU(v) { return formatarComUnidade(v, s.dist.produto.unidade_medida); }
  // Trava de alçada do produto (v2.2): pontos-base, ou null quando o produto não respeita a trava (ajuste livre).
  function limiteBp() { return limiteAlcada(s.dist.produto); }
  const textoAlcada = () => (limiteBp() === null ? 'sem trava (ajuste livre)' : `±${(limiteBp() / 100).toLocaleString('pt-BR')}% por grupo`);

  function lerEntrada(texto) {
    if (String(texto).trim() === '') return 0;
    const v = parseCentavos(texto);
    if (v === null || v % s.passo !== 0) return null;
    if (v < 0 && !aceitaNegativo(s.dist.produto)) return null;
    return v;
  }

  function motivoLeitura() {
    const status = s.resumo.fluxo.status;
    if (pausadoParaMim()) return 'ciclo pausado para manutenção';
    if (status === 'VALIDADA') return s.resumo.fluxo.validado_pela === 'AGENCIA' ? 'validada pela agência' : 'validada pelo GRD';
    if (s.resumo.calendario?.modo === 'FECHADO' && ctx.pode('mesa.editar')) return 'fora das janelas do calendário do ciclo';
    if (status === 'ENVIADA' && ctx.pode('mesa.editar')) return 'enviada para validação do GRD';
    return 'seu perfil acompanha a distribuição';
  }

  // Meses pactuados (antes do início da repactuação) e, na janela de ajuste, os anteriores ao mês da janela não mudam.
  const pactuado = (m) => m < mesTrava() - 1;
  const tituloPactuado = (m) => (m < s.dist.mes_inicio - 1 ? 'Mês pactuado antes da repactuação' : 'Mês anterior à janela de ajuste: fica como está');

  function montarMesa() {
    const d = s.dist;
    const ro = somenteLeitura();
    const repactuacao = d.mes_inicio > 1 || d.repactuacoes.length ? `<div class="aviso">${d.mes_inicio > 1 ? `<strong>Repactuada a partir de ${MESES[d.mes_inicio - 1]} (versão ${d.versao}).</strong>
        ${MESES[0]} a ${MESES[d.mes_inicio - 2]} seguem como pactuados e não podem ser alterados; os ajustes valem de ${MESES[d.mes_inicio - 1]} em diante.`
    : `<strong>Versão ${d.versao} da distribuição.</strong>`}
        ${d.repactuacoes.length ? `<ul>${d.repactuacoes.map((v) => `<li>Versão ${v.versao}, a partir de ${MESES[v.mes_inicio - 1]} — ${esc(v.motivo)}
          (${esc(formatarDataHora(v.criada_em))}${v.criada_por ? `, ${esc(v.criada_por)}` : ''})</li>`).join('')}</ul>` : ''}</div>` : '';
    // Opções de filtro de cada papel; assistente e promotor só aparecem quando algum grupo do par os tem.
    const filtros = PAPEIS.filter(([papel]) => papel === 'gerente' || s.itens.some((i) => i[`${papel}_id`])).map(([papel, rotulo]) => {
      const opcoes = [...new Map(s.itens.map((i) => [String(chaveDe(i, papel)), i[`${papel}_nome`] ?? `Sem ${rotulo.toLowerCase()}`])).entries()]
        .sort((a, b) => a[1].localeCompare(b[1])).map(([id, nome]) => ({ id, nome }));
      return `<label>${rotulo}<select data-filtro="${papel}">${opcoesHtml(opcoes, s.filtros[papel], { vazio: 'Todos' })}</select></label>`;
    }).join('');
    const equipe = (it) => ['assistente', 'promotor'].filter((p) => it[`${p}_nome`])
      .map((p) => `${p === 'assistente' ? 'Assistente' : 'Promotor'}: ${it[`${p}_nome`]}`).join(' · ');
    const porGerente = new Map();
    for (const it of s.itens) {
      if (!porGerente.has(chaveGerente(it))) porGerente.set(chaveGerente(it), []);
      porGerente.get(chaveGerente(it)).push(it);
    }
    const natureza = d.produto.natureza_meta === 'ESTOQUE_SALDO'
      ? 'Estoque/saldo — valores mensais representam a variação líquida esperada no mês.'
      : 'Fluxo/produção — valores mensais somam no ano.';
    const semGrupo = d.observacoes.find((o) => o.startsWith('Carteiras ativas sem grupo'));

    elMesa.innerHTML = `
      <div class="mesa-cab">
        <div>
          <h2>${esc(d.segmento.nome)} · ${esc(d.produto.nome)}</h2>
          <p class="sub">${esc(natureza)} ${limiteBp() === null
            ? 'Produto sem trava de alçada: o ajuste de cada grupo é livre.'
            : `Alçada do produto: ±${(limiteBp() / 100).toLocaleString('pt-BR')}% sobre a meta sugerida de cada grupo.`}
            ${ro ? `<strong>Somente leitura (${esc(motivoLeitura())}).</strong>` : ''}</p>
        </div>
        <div class="filtros">
          ${filtros}
          ${ctx.pode('mesa.repactuar') ? '<button class="btn" id="b-repactuar" title="Refaz a distribuição a partir de um mês com a estrutura atual; os meses anteriores ficam como pactuados">Repactuar a partir de…</button>' : ''}
        </div>
      </div>
      ${repactuacao}
      ${semGrupo ? `<div class="aviso">${esc(semGrupo)} Inclua-as em um grupo em Cadastros → Grupos de Carteira e regere a sugestão.</div>` : ''}
      ${d.desatualizacao.motivos.length ? `<div class="aviso aviso-alerta"><strong>Sugestão desatualizada.</strong>
        <ul>${d.desatualizacao.motivos.map((m) => `<li>${esc(m)}</li>`).join('')}</ul>
        <p>No meio do ciclo, use “Repactuar a partir de…” (planejamento): os meses anteriores ficam como pactuados e o saldo é repartido
          entre os grupos atuais. ${ro ? '' : '“Regerar sugestão” recalcula com o cadastro e a meta atuais e descarta os ajustes.'}</p></div>` : ''}

      <div class="conciliacao" id="conc">
        <div class="conc-item"><span>Meta recebida da Matriz</span><strong data-c="meta"></strong></div>
        <div class="conc-item"><span>Total distribuído</span><strong data-c="dist"></strong></div>
        <div class="conc-item conc-delta" data-c="delta-box"><span>Saldo a distribuir / Excedente</span><strong data-c="delta"></strong><small data-c="delta-txt"></small></div>
        <div class="conc-item" data-c="alcada-box"><span>Trava de alçada</span><strong data-c="alcada"></strong><small data-c="alcada-txt"></small></div>
        <div class="conc-acoes">
          <button class="btn" id="b-redistribuir" title="Rateia o saldo entre os grupos não travados, proporcional à sugestão e respeitando a alçada">Redistribuir diferença proporcionalmente</button>
          <button class="btn" id="b-restaurar" title="Volta todos os valores para a sugestão do motor">Restaurar sugestão</button>
          <button class="btn" id="b-descartar">Descartar alterações</button>
          <button class="btn" id="b-regerar" title="Recalcula a sugestão com histórico, posição, composição dos grupos e parâmetros atuais">Regerar sugestão</button>
          <button class="btn btn-primario" id="b-salvar">Salvar rascunho</button>
        </div>
      </div>
      <div class="aviso aviso-erro" id="alertas" hidden></div>
      ${ro ? '' : `<p class="ajuda dica-colagem">Para colar valores copiados do Excel, clique no mês onde o trecho começa e cole (Ctrl+V):
        as colunas vão para os meses seguintes e as linhas para os grupos seguintes, na ordem da grade. Antes de aplicar, a Mesa
        mostra em qual grupo e mês cada valor vai entrar.</p>`}

      <div class="grade-wrap">
        <table class="grade">
          <thead>
            <tr>
              <th class="col-nome" scope="col">Gerente / Grupo de carteira</th>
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
                <th scope="rowgroup" class="col-nome">${esc(itens[0].gerente_nome ?? 'Sem gerente de negócios')} <span class="muted">· ${itens.length} grupo(s)</span></th>
                <td data-k="sug"></td><td data-k="aj"></td><td data-k="dp"></td>
                ${MESES.map((_, m) => `<td data-k="m${m}"></td>`).join('')}<td></td>
              </tr>
              ${itens.map((it) => `
                <tr class="linha-grupo${it.encerrado ? ' encerrado' : ''}" data-grupo="${it.grupo_id}">
                  <th scope="row" class="col-nome" title="${esc(it.carteiras.map((c) => `${c.codigo_carteira} · ${c.nome}`).join('\n'))}">${esc(it.grupo_nome)}
                    ${it.encerrado ? '<span class="selo">saiu do segmento</span>' : ''}
                    <small class="grupo-carteiras">${esc(it.carteiras.map((c) => c.codigo_carteira).join(', '))}</small>
                    ${equipe(it) ? `<small class="grupo-equipe">${esc(equipe(it))}</small>` : ''}</th>
                  <td class="num">${esc(fmt(it.sugerido_anual))}</td>
                  <td class="cel-anual"><input class="cel" data-col="anual" inputmode="decimal" aria-label="Meta ajustada anual ${esc(it.grupo_nome)}" ${ro || it.encerrado ? 'disabled' : ''}></td>
                  <td class="num" data-k="dp"></td>
                  ${MESES.map((m, i) => `<td${pactuado(i) ? ` class="pactuado" title="${tituloPactuado(i)}"` : ''}><input class="cel" data-col="${i}" inputmode="decimal" aria-label="${m} ${esc(it.grupo_nome)}"
                    ${ro || it.encerrado || pactuado(i) ? 'disabled' : ''}></td>`).join('')}
                  <td class="col-trava"><button class="btn-trava" type="button" ${ro || it.encerrado ? 'disabled' : ''}></button></td>
                </tr>`).join('')}`).join('')}
          </tbody>
          <tfoot>
            <tr class="linha-total" id="t-total">
              <th scope="row" class="col-nome">Total distribuído</th>
              <td data-k="sug"></td><td data-k="aj"></td><td data-k="dp"></td>
              ${MESES.map((_, m) => `<td data-k="m${m}"></td>`).join('')}<td></td>
            </tr>
            <tr class="linha-sugestao" id="t-sug">
              <th scope="row" class="col-nome">Sugestão do motor</th>
              <td></td><td></td><td></td>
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
      const tr = tbody.querySelector(`tr[data-grupo="${it.grupo_id}"]`);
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

    elMesa.querySelectorAll('[data-filtro]').forEach((sel) => sel.addEventListener('change', (e) => {
      s.filtros[e.target.dataset.filtro] = e.target.value;
      recalcular();
    }));
    s.refs.botoes.redistribuir.addEventListener('click', redistribuirDiferenca);
    s.refs.botoes.restaurar.addEventListener('click', restaurarSugestao);
    s.refs.botoes.descartar.addEventListener('click', descartar);
    s.refs.botoes.regerar.addEventListener('click', regerar);
    s.refs.botoes.salvar.addEventListener('click', salvar);
    elMesa.querySelector('#b-repactuar')?.addEventListener('click', pedirRepactuacao);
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
    // A meta anual recebe um valor só: várias células coladas aqui virariam um número emendado.
    r.anual.addEventListener('paste', (e) => {
      if (!colagemMultipla(lerColagem(e.clipboardData?.getData('text/plain')))) return;
      e.preventDefault();
      toast('A meta ajustada anual recebe um valor só. Para colar os meses, clique no primeiro mês do grupo e cole de novo.', 'erro', 8000);
    });
    r.anual.addEventListener('input', () => {
      const valor = lerEntrada(r.anual.value);
      r.anual.classList.toggle('invalida', valor === null);
      if (valor === null) return;
      // Sempre parte dos meses do momento do foco, para a digitação não acumular arredondamentos.
      it.meses = ajustarMesesDesde(mesesNoFoco, valor, s.dist.sazonalidade.pesos, mesTrava(), s.passo);
      it.travado = true;
      marcarSujo();
      recalcular();
    });

    r.meses.forEach((input, m) => {
      input.addEventListener('focus', () => aoFocar(input));
      input.addEventListener('blur', () => aoSair(input));
      input.addEventListener('keydown', navegar);
      input.addEventListener('paste', (e) => colarCelulas(e, it, m));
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

  // Colagem de várias células (v2.5): o trecho copiado da planilha entra a partir do mês focado, como no Excel (colunas
  // = meses seguintes; linhas = grupos seguintes visíveis, sem as linhas de subtotal do gerente). Tudo ou nada, e só
  // depois de o usuário conferir no diálogo qual grupo recebe cada linha e qual mês cada coluna.
  async function colarCelulas(e, it, m) {
    const matriz = lerColagem(e.clipboardData?.getData('text/plain'));
    if (!colagemMultipla(matriz)) return; // um valor só: segue como digitação
    e.preventDefault();
    const visiveis = s.itens.filter((i) => !i.refs.tr.hidden);
    const daqui = visiveis.slice(visiveis.indexOf(it));
    const r = encaixarColagem(matriz, {
      linhas: daqui.map((i) => ({ rotulo: i.grupo_nome, editavel: !i.encerrado })),
      colunas: MESES.slice(m),
      ler: lerEntrada,
    });
    if (r.erro) {
      toast(`${r.erro} Nada foi colado.`, 'erro', 9000);
      return;
    }
    const destinos = r.destinos.map((d) => ({ item: daqui[d.linha], valores: d.valores }));
    if (!await confirmarColagem(destinos, m)) return;
    for (const { item, valores } of destinos) {
      valores.forEach((v, j) => { item.meses[m + j] = v; });
      item.travado = true;
    }
    marcarSujo();
    recalcular();
    // A célula focada não é reescrita pelo recalcular (para não atrapalhar a digitação): escreve aqui.
    for (const { item, valores } of destinos) valores.forEach((v, j) => { item.refs.meses[m + j].value = fmt(v); });
    const meses = `${MESES[m]}${destinos[0].valores.length > 1 || destinos.length > 1 ? ` a ${MESES[m + Math.max(...destinos.map((d) => d.valores.length)) - 1]}` : ''}`;
    toast(`Valores colados em ${destinos.length === 1 ? `1 grupo (${destinos[0].item.grupo_nome})` : `${destinos.length} grupos`}, ${meses}. Salve o rascunho para gravar.`, 'sucesso');
  }

  // Lembrete antes de colar: mostra a grade que vai resultar, para o usuário conferir se os valores são do grupo certo
  // e, num bloco, se a ordem das linhas e colunas da planilha bate com a da Mesa.
  function confirmarColagem(destinos, m) {
    const largura = Math.max(...destinos.map((d) => d.valores.length));
    const meses = MESES.slice(m, m + largura);
    const bloco = destinos.length > 1;
    const grupo = destinos[0].item;
    const lembrete = bloco
      ? `<p><strong>Confira se a ordem das linhas e das colunas da planilha é a mesma da grade.</strong> Cada linha copiada vai para um
          grupo de carteira, na ordem em que eles aparecem na Mesa (as linhas de subtotal do gerente e os grupos escondidos pelo
          filtro não contam), e cada coluna vai para um mês, a partir de ${MESES[m]}. Se a planilha estiver em outra ordem, os
          valores vão para os grupos errados.</p>`
      : `<p><strong>Confira se os valores copiados são do grupo ${esc(grupo.grupo_nome)}</strong>
          (carteiras ${esc(grupo.carteiras.map((c) => c.codigo_carteira).join(', '))}). Cada coluna copiada vai para um mês,
          a partir de ${MESES[m]}.</p>`;
    return new Promise((resolve) => {
      modal({
        titulo: bloco ? `Colar ${destinos.length} linhas da planilha` : 'Colar valores da planilha',
        largura: 1100,
        montar(corpo, fechar) {
          corpo.innerHTML = `<div class="aviso aviso-alerta">${lembrete}</div>
            <div class="tabela-wrap colagem-previa"><table class="tabela compacta">
              <thead><tr><th scope="col">Grupo de carteira</th>${meses.map((n) => `<th scope="col" class="num">${n}</th>`).join('')}
                <th scope="col" class="num">Ano, depois de colar</th></tr></thead>
              <tbody>${destinos.map(({ item, valores }) => {
                const novos = item.meses.map((v, k) => (k >= m && k - m < valores.length ? valores[k - m] : v));
                return `<tr><th scope="row">${esc(item.grupo_nome)}<small class="muted"> · ${esc(item.gerente_nome ?? 'sem gerente')}</small></th>
                  ${meses.map((_, j) => `<td class="num">${j < valores.length ? esc(fmt(valores[j])) : '<span class="muted">—</span>'}</td>`).join('')}
                  <td class="num"><strong>${esc(fmt(soma(novos)))}</strong></td></tr>`;
              }).join('')}</tbody>
            </table></div>
            <p class="ajuda">Os grupos que receberem valores ficam travados (fora da redistribuição automática). Nada é gravado até salvar o rascunho.</p>
            <div class="modal-acoes"><button type="button" class="btn" data-nao>Cancelar</button>
              <button type="button" class="btn btn-primario" data-sim>Colar valores</button></div>`;
          let respondido = false;
          const responder = (v) => { if (!respondido) { respondido = true; fechar(); resolve(v); } };
          corpo.querySelector('[data-nao]').addEventListener('click', () => responder(false));
          corpo.querySelector('[data-sim]').addEventListener('click', () => responder(true));
          corpo.closest('dialog').addEventListener('close', () => responder(false));
          corpo.querySelector('[data-sim]').focus();
        },
      });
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
      r.trava.title = it.travado ? 'Travado: não recebe redistribuição automática (clique para destravar)' : 'Livre para redistribuição automática (clique para travar)';
      r.trava.setAttribute('aria-pressed', String(it.travado));
      r.tr.hidden = filtrado(it);
    }

    // Subtotais por gerente (considerando o filtro) e totais gerais (sempre o par inteiro).
    const preencher = (cel, itens, comVariacao = true) => {
      const sug = soma(itens.map((i) => i.sugerido_anual));
      const aj = soma(itens.map((i) => i.ajustado));
      cel.sug.textContent = fmt(sug);
      cel.aj.textContent = fmt(aj);
      if (comVariacao) cel.dp.textContent = formatarPct(variacaoPercentual(aj, sug));
      MESES.forEach((_, m) => { cel[`m${m}`].textContent = fmt(soma(itens.map((i) => i.meses[m]))); });
    };
    for (const [gerenteId, cel] of s.refs.gerentes) {
      const visiveis = s.itens.filter((i) => chaveGerente(i) === gerenteId && !i.refs.tr.hidden);
      cel.sug.closest('tr').hidden = visiveis.length === 0;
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
    c.alcada.textContent = lim === null ? 'Livre' : violacoes ? `${violacoes} violação(ões)` : 'Dentro do limite';
    c['alcada-box'].className = `conc-item ${violacoes ? 'excesso' : 'ok'}`;
    c['alcada-txt'].textContent = textoAlcada();

    s.refs.alertas.hidden = violacoes === 0;
    s.refs.alertas.innerHTML = violacoes ? `<strong>Salvamento bloqueado: ${violacoes} grupo(s) fora da alçada.</strong><ul>${violadas.map((it) => {
      const { min, max } = limitesAlcada(it.sugerido_anual, lim, s.passo);
      return `<li>${esc(it.grupo_nome)} (${esc(it.gerente_nome ?? 'sem gerente')}): ${formatarPct(variacaoPercentual(it.ajustado, it.sugerido_anual))} — faixa permitida ${esc(fmt(min))} a ${esc(fmt(max))}.</li>`;
    }).join('')}</ul>` : '';

    const ro = somenteLeitura();
    const b = s.refs.botoes;
    const algumLivre = s.itens.some((i) => !i.travado);
    b.redistribuir.disabled = ro || !algumLivre || (delta === 0 && !s.itens.some((i) => i.violado && !i.travado));
    b.restaurar.disabled = ro || s.itens.every((i) => i.meses.every((v, m) => v === i.sugerido_meses[m]));
    b.descartar.disabled = ro || !s.sujo;
    b.regerar.disabled = ro;
    b.salvar.disabled = ro || !s.sujo || violacoes > 0;
    b.salvar.title = violacoes > 0 ? 'Corrija os grupos fora da alçada para salvar.' : '';
    b.salvar.textContent = s.sujo ? 'Salvar rascunho •' : 'Salvar rascunho';
  }

  function redistribuirDiferenca() {
    const lim = limiteBp();
    const { ajustados, residuo } = redistribuir(
      s.itens.map((i) => ({ sugerido: i.sugerido_anual, ajustado: i.ajustado, travado: i.travado })),
      s.dist.meta_anual, lim, s.passo, { negativos: aceitaNegativo(s.dist.produto) });
    s.itens.forEach((it, k) => {
      if (ajustados[k] !== it.ajustado) it.meses = ajustarMesesDesde(it.meses, ajustados[k], s.dist.sazonalidade.pesos, mesTrava(), s.passo);
    });
    marcarSujo();
    recalcular();
    if (residuo === 0) toast('Diferença redistribuída: soma igual à meta da Matriz.', 'sucesso');
    else {
      toast(lim === null
        ? `Restou ${fmtU(residuo)} que não cabe nos grupos livres sem deixá-los negativos. Destrave grupos ou ajuste manualmente.`
        : `Restou ${fmtU(residuo)} que não cabe na alçada dos grupos livres. Destrave grupos ou ajuste manualmente.`, 'alerta', 8000);
    }
  }

  function restaurarSugestao() {
    for (const it of s.itens) {
      it.meses = [...it.sugerido_meses];
      it.travado = it.encerrado;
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
    // Na janela de ajuste (v2.3) o servidor refaz só do mês da janela em diante; os meses anteriores ficam como estão.
    const desde = s.resumo.calendario?.modo === 'AJUSTE' ? mesTrava() : s.dist.mes_inicio;
    const ok = await confirmar(`A sugestão será recalculada com o histórico, a posição das carteiras, a composição atual dos grupos e os parâmetros do ciclo. ${desde > 1
      ? `Os ajustes salvos de ${MESES[desde - 1]} a Dez desta combinação serão substituídos; Jan${desde > 2 ? ` a ${MESES[desde - 2]}` : ''} fica${desde > 2 ? 'm' : ''} como está${desde > 2 ? 'ão' : ''}.`
      : 'Todos os ajustes salvos desta combinação serão substituídos.'}${s.resumo.fluxo.status === 'VALIDADA' ? ' A agência volta para o rascunho e precisa ser validada de novo.' : ''}`,
    { titulo: 'Regerar sugestão', ok: 'Regerar', perigo: true });
    if (!ok) return;
    try {
      const d = await post('/api/mesa/distribuicao/regerar', { ano: ctx.ano, filial_id: s.filialId, segmento_id: s.segmentoId, produto_id: s.produtoId });
      aplicarDistribuicao(d);
      toast('Sugestão regerada.', 'sucesso');
      await carregarResumo(false);
    } catch (e) { erroToast(e); }
  }

  // Repactuação (planejamento): mês de início e motivo. Volta a agência para o rascunho se já enviada ou validada.
  function pedirRepactuacao() {
    if (!ctx.guarda()) return;
    const d = s.dist;
    const primeiro = Math.max(d.mes_inicio, 2);
    const hoje = new Date();
    const sugerido = hoje.getFullYear() === ctx.ano ? Math.min(Math.max(hoje.getMonth() + 1, primeiro), 12) : primeiro;
    const opcoes = MESES.map((m, i) => ({ id: i + 1, nome: m })).filter((o) => o.id >= primeiro);
    modal({
      titulo: `Repactuar ${d.segmento.nome} · ${d.produto.nome}`, largura: 560,
      montar(corpo, fechar) {
        corpo.innerHTML = `<form class="form-modal" novalidate>
          <p>Os meses anteriores ao escolhido ficam como estão (pactuados). O saldo da meta anual é repartido do mês escolhido
            até dezembro entre os grupos de carteira atuais do segmento, com o mesmo motor da sugestão.
            ${s.resumo.fluxo.status !== 'RASCUNHO' ? '<strong>A agência volta para o rascunho e precisa enviar e validar de novo.</strong>' : ''}</p>
          <label class="campo">A partir de<select name="mes">${opcoesHtml(opcoes, sugerido)}</select></label>
          <label class="campo">Motivo (fica no histórico) *<textarea name="motivo" rows="3" maxlength="1000"
            placeholder="Ex.: novo grupo Varejo Digital com carteiras do Varejo Centro"></textarea></label>
          <p class="erro-form" hidden></p>
          <div class="modal-acoes"><button type="button" class="btn" data-cancelar>Cancelar</button><button class="btn btn-primario">Repactuar</button></div>
        </form>`;
        const form = corpo.querySelector('form');
        form.querySelector('[data-cancelar]').addEventListener('click', fechar);
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          const erro = form.querySelector('.erro-form');
          const motivo = form.elements.motivo.value.trim();
          if (!motivo) { erro.hidden = false; erro.textContent = 'Informe o motivo.'; return; }
          try {
            const nova = await post('/api/mesa/distribuicao/repactuar', {
              ano: ctx.ano, filial_id: s.filialId, segmento_id: s.segmentoId, produto_id: s.produtoId, mes: Number(form.elements.mes.value), motivo,
            });
            fechar();
            aplicarDistribuicao(nova);
            toast(`Repactuada a partir de ${MESES[nova.mes_inicio - 1]}.`, 'sucesso');
            await carregarResumo(false);
          } catch (err) { erro.hidden = false; erro.textContent = err.message; }
        });
      },
    });
  }

  async function salvar() {
    // Janela de ajuste numa agência validada: salvar devolve a agência para o rascunho, para nova validação.
    if (s.resumo.fluxo.status === 'VALIDADA' && !(await confirmar(
      `A distribuição desta agência está validada. Ao salvar o ajuste, a agência volta para o rascunho e precisa ser validada de novo${s.resumo.validacao_grd_obrigatoria ? ' pelo GRD' : ' (na agência ou pelo GRD)'}. A versão atual fica guardada.`,
      { titulo: 'Ajuste na janela do calendário', ok: 'Salvar e reabrir' }))) return;
    try {
      const situacao = await put(`/api/mesa/distribuicao/${s.dist.id}`, {
        itens: s.itens.map((i) => ({ grupo_id: i.grupo_id, meses: i.meses })),
      });
      s.sujo = false;
      toast(situacao.delta === 0 ? 'Rascunho salvo. Combinação fechada.' : `Rascunho salvo. Ainda há diferença de ${fmtU(situacao.delta)}.`,
        situacao.delta === 0 ? 'sucesso' : 'alerta');
      await carregarResumo(false);
      recalcular();
    } catch (e) {
      if (Array.isArray(e.detalhes) && e.detalhes[0]?.grupo) {
        toast(`${e.message} ${e.detalhes.map((v) => v.grupo).join(', ')}`, 'erro', 8000);
      } else erroToast(e);
    }
  }

  function renderMemoria() {
    const d = s.dist;
    const p = d.parametros;
    const W = d.sazonalidade.pesos;
    const origem = { HISTORICA: 'histórica da agência', LINEAR: 'linear (1/12)', LINEAR_SEM_HISTORICO: 'linear (sem histórico)' }[d.sazonalidade.origem];
    elMesa.querySelector('#memoria').innerHTML = `
      <summary>Memória de cálculo da sugestão</summary>
      <div class="memoria-corpo">
        <p>Gerada em ${esc(formatarDataHora(d.gerada_em))}${d.atualizada_em ? ` · ajustes salvos em ${esc(formatarDataHora(d.atualizada_em))}` : ''}.
          Pesos do ciclo: histórico ${p.peso_historico_bp / 100}% · tamanho ${p.peso_tamanho_carteira_bp / 100}%
          (efetivos: ${formatarFracao(p.pesos_efetivos.historico)} / ${formatarFracao(p.pesos_efetivos.tamanho)})${p.peso_associados_bp !== undefined
    ? ` · tamanho: associados ${p.peso_associados_bp / 100}% · saldo ${(10000 - p.peso_associados_bp) / 100}%` : ''}.
          Curva sazonal ${esc(origem)}. Meta base da geração: ${esc(fmtU(d.meta_anual_base))}.
          Histórico e tamanho de cada grupo = soma das carteiras que o compõem.</p>
        <p class="formula">P<sub>g</sub> = (saldo<sub>g</sub> × peso_saldo + associados<sub>g</sub> × peso_associados) × (1 − inadimplência<sub>g</sub>) (normalizado) · S<sub>g</sub> = H<sub>g</sub> × peso_histórico + P<sub>g</sub> × peso_tamanho (normalizado) · M<sub>g,anual</sub> = M<sub>anual</sub> × S<sub>g</sub> · M<sub>g,m</sub> = M<sub>g,anual</sub> × W<sub>m</sub> · arredondamento por maiores restos</p>
        ${d.observacoes.length ? `<ul>${d.observacoes.map((o) => `<li>${esc(o)}</li>`).join('')}</ul>` : ''}
        <div class="tabela-wrap"><table class="tabela compacta">
          <thead><tr><th>Grupo de carteira</th><th>Carteiras</th><th>Gerente</th><th>Assistente</th><th>Promotor</th><th class="num">H<sub>g</sub> histórico</th><th class="num">Saldo</th><th class="num">Associados</th><th class="num">Inadimpl.</th><th class="num">P<sub>g</sub> tamanho</th><th class="num">S<sub>g</sub> final</th><th class="num">Meta sugerida</th></tr></thead>
          <tbody>${s.itens.map((i) => `<tr><td>${esc(i.grupo_nome)}</td><td>${esc(i.carteiras.map((c) => c.codigo_carteira).join(', '))}</td><td>${esc(i.gerente_nome ?? '—')}</td>
            <td>${esc(i.assistente_nome ?? '—')}</td><td>${esc(i.promotor_nome ?? '—')}</td>
            <td class="num">${formatarFracao(i.share_historico, 2)}</td>${['share_saldo', 'share_associados', 'inadimplencia']
    .map((k) => `<td class="num">${i[k] === null || i[k] === undefined ? '—' : formatarFracao(i[k], 2)}</td>`).join('')}
            <td class="num">${formatarFracao(i.share_tamanho, 2)}</td>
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
