import { ErroNegocio } from './erros.js';
import { transacao } from './db.js';
import { pode } from './acesso.js';
import {
  calcularShares, calcularSazonalidade, sugerirDistribuicao, violaLimite, passoDaUnidade, somarAnoMes, soma, aceitaNegativo,
} from '../shared/engine.js';
import { formatarComUnidade } from '../shared/numeros.js';
import { PAPEIS } from './entidades.js';

const agora = () => new Date().toISOString();
// Só a troca de gerente desatualiza a sugestão. Assistente e promotor não mudam a meta do grupo: a Mesa mostra os
// atuais do grupo, e a sugestão guarda os da geração apenas como registro.
const naMeta = (papel) => papel === 'gerente';

export async function obterCiclo(db, ano) {
  const ciclo = await db.get('SELECT * FROM ciclos WHERE ano = ?', ano);
  if (!ciclo) throw new ErroNegocio(404, `Ciclo ${ano} não cadastrado.`);
  return ciclo;
}

// ---------------------------------------------------------------- Fluxo de validação
// RASCUNHO: a agência (e o GRD) distribuem → ENVIADA: só o GRD ajusta, valida ou devolve →
// VALIDADA: bloqueada; o planejamento (master/administrador) pode reabrir.

export async function fluxoDaFilial(db, ano, filialId) {
  return await db.get('SELECT * FROM fluxo_filial WHERE ano_ciclo = ? AND filial_id = ?', ano, filialId)
    || { ano_ciclo: ano, filial_id: filialId, status: 'RASCUNHO', enviado_em: null, enviado_por: null, validado_em: null, validado_por: null };
}

async function eventosDaFilial(db, ano, filialId) {
  return await db.all('SELECT * FROM fluxo_eventos WHERE ano_ciclo = ? AND filial_id = ? ORDER BY id DESC LIMIT 30', ano, filialId);
}

// Quem pode alterar a distribuição em cada etapa. `usuario` null = chamada interna (sem perfil).
export async function exigirEdicao(db, ano, filialId, usuario = null) {
  const { status } = await fluxoDaFilial(db, ano, filialId);
  if (status === 'VALIDADA') {
    throw new ErroNegocio(409, 'A distribuição desta agência já foi validada pelo GRD. Peça ao planejamento para reabrir antes de alterar.');
  }
  if (status === 'ENVIADA' && usuario && !pode(usuario, 'mesa.validar')) {
    throw new ErroNegocio(409, 'A distribuição foi enviada para validação do GRD. Aguarde a validação ou a devolução para alterar.');
  }
}

async function gravarFluxo(db, ano, filialId, campos, evento, usuario, observacao = null) {
  const atual = await fluxoDaFilial(db, ano, filialId);
  const novo = { ...atual, ...campos, atualizado_em: agora() };
  await db.run(`INSERT INTO fluxo_filial (ano_ciclo, filial_id, status, enviado_em, enviado_por, validado_em, validado_por, atualizado_em)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ${db.sql.aoConflitar(['ano_ciclo', 'filial_id'],
    ['status', 'enviado_em', 'enviado_por', 'validado_em', 'validado_por', 'atualizado_em'])}`,
  ano, filialId, novo.status, novo.enviado_em, novo.enviado_por, novo.validado_em, novo.validado_por, novo.atualizado_em);
  await db.run('INSERT INTO fluxo_eventos (ano_ciclo, filial_id, evento, em, por, observacao) VALUES (?, ?, ?, ?, ?, ?)',
    ano, filialId, evento, novo.atualizado_em, usuario, observacao);
}

// ---------------------------------------------------------------- Motor de sugestão

async function buscarMeta(db, ano, filialId, segmentoId, produtoId) {
  return db.get('SELECT * FROM metas_matriz WHERE ano_ciclo = ? AND filial_id = ? AND segmento_id = ? AND produto_id = ?',
    ano, filialId, segmentoId, produtoId);
}

async function buscarDistribuicao(db, ano, filialId, segmentoId, produtoId) {
  return db.get('SELECT * FROM distribuicoes WHERE ano_ciclo = ? AND filial_id = ? AND segmento_id = ? AND produto_id = ?',
    ano, filialId, segmentoId, produtoId);
}

const marcadores = (lista) => lista.map(() => '?').join(', ');

// Grupos que recebem meta de um par Agência + Segmento: ativos e com ao menos uma carteira ativa.
// A composição considerada é a vigente (as carteiras que estão no grupo hoje).
async function gruposDoPar(db, filialId, segmentoId) {
  const grupos = await db.all(`SELECT * FROM grupos_carteira WHERE filial_id = ? AND segmento_id = ? AND status = 'ATIVO' ORDER BY nome`,
    filialId, segmentoId);
  const carteiras = await db.all(`SELECT c.* FROM carteiras c JOIN grupos_carteira g ON g.id = c.grupo_carteira_id
    WHERE g.filial_id = ? AND g.segmento_id = ? AND g.status = 'ATIVO' AND c.status = 'ATIVO' ORDER BY c.codigo_carteira`, filialId, segmentoId);
  return grupos.map((g) => ({ ...g, carteiras: carteiras.filter((c) => c.grupo_carteira_id === g.id) })).filter((g) => g.carteiras.length);
}

async function carteirasSemGrupo(db, filialId, segmentoId) {
  return (await db.all(`SELECT codigo_carteira FROM carteiras WHERE filial_id = ? AND segmento_id = ? AND status = 'ATIVO'
    AND grupo_carteira_id IS NULL ORDER BY codigo_carteira`, filialId, segmentoId)).map((c) => c.codigo_carteira);
}

// Calcula shares e sazonalidade por grupo de carteira e grava a distribuição em rascunho
// (ajustado = sugerido), substituindo a anterior do mesmo par.
export async function gerarDistribuicao(db, ano, filialId, segmentoId, produtoId, { usuario = null } = {}) {
  const ciclo = await obterCiclo(db, ano);
  await exigirEdicao(db, ano, filialId, usuario);
  const meta = await buscarMeta(db, ano, filialId, segmentoId, produtoId);
  if (!meta) throw new ErroNegocio(404, 'Não há meta da Matriz para esta combinação de agência, segmento e produto.');
  const produto = await db.get('SELECT * FROM produtos WHERE id = ?', produtoId);
  const grupos = await gruposDoPar(db, filialId, segmentoId);
  if (!grupos.length) throw new ErroNegocio(422, 'Não há grupos de carteira ativos (com carteiras) neste segmento da agência para receber a meta.');
  const idsCarteiras = grupos.flatMap((g) => g.carteiras.map((c) => c.id));

  const coluna = produto.unidade_medida === 'QUANTIDADE' ? 'quantidade_realizada' : 'valor_realizado';
  const observacoes = [];
  const semGrupo = await carteirasSemGrupo(db, filialId, segmentoId);
  if (semGrupo.length) observacoes.push(`Carteiras ativas sem grupo não recebem meta: ${semGrupo.join(', ')}.`);

  const historico = new Map();
  const realizado12m = new Map();
  const medias = new Array(12).fill(0);
  const { ultimo } = await db.get(`SELECT MAX(ano_mes) AS ultimo FROM historico_movimentacao
    WHERE filial_id = ? AND produto_id = ? AND ano_mes < ?`, filialId, produtoId, `${ano}-01`);
  if (ultimo) {
    const inicio = somarAnoMes(ultimo, -(ciclo.meses_historico - 1));
    const inicio12 = somarAnoMes(ultimo, -11);
    const porCarteira = new Map((await db.all(`SELECT carteira_id, SUM(${coluna}) AS total, SUM(CASE WHEN ano_mes >= ? THEN ${coluna} ELSE 0 END) AS r12
      FROM historico_movimentacao WHERE carteira_id IN (${marcadores(idsCarteiras)}) AND produto_id = ? AND ano_mes BETWEEN ? AND ?
      GROUP BY carteira_id`, inicio12, ...idsCarteiras, produtoId, inicio, ultimo)).map((l) => [l.carteira_id, l]));
    for (const g of grupos) {
      let total = 0;
      let r12 = 0;
      for (const c of g.carteiras) {
        total += porCarteira.get(c.id)?.total || 0;
        r12 += porCarteira.get(c.id)?.r12 || 0;
      }
      historico.set(g.id, total);
      realizado12m.set(g.id, r12);
    }
    const porMes = await db.all(`SELECT ${db.sql.inteiro('substr(ano_mes, 6, 2)')} AS mes, SUM(${coluna}) AS total,
        COUNT(DISTINCT ano_mes) AS meses
      FROM historico_movimentacao WHERE filial_id = ? AND produto_id = ? AND ano_mes BETWEEN ? AND ?
      GROUP BY mes`, filialId, produtoId, inicio, ultimo);
    for (const l of porMes) medias[l.mes - 1] = l.total / l.meses;
    observacoes.push(`Histórico considerado: ${inicio} a ${ultimo} (${ciclo.meses_historico} meses), somando as carteiras que compõem cada grupo hoje.`);
  } else {
    observacoes.push('Não há histórico de movimentação do produto na agência antes do ciclo.');
  }

  // Tamanho do grupo = soma das carteiras (última posição; sem posição, o cadastro). Inadimplência ponderada pelo volume.
  const ultimaPosicao = new Map((await db.all(`SELECT p.* FROM posicao_carteira p WHERE p.carteira_id IN (${marcadores(idsCarteiras)})
    AND p.data_base = (SELECT MAX(x.data_base) FROM posicao_carteira x WHERE x.carteira_id = p.carteira_id)`, ...idsCarteiras))
    .map((p) => [p.carteira_id, p]));
  const datasBase = new Set();
  const semPosicao = [];
  const entrada = grupos.map((g) => {
    let associados = 0;
    let volume = 0;
    let inadimplenciaPonderada = 0;
    for (const c of g.carteiras) {
      const p = ultimaPosicao.get(c.id);
      if (p) datasBase.add(p.data_base); else semPosicao.push(c.codigo_carteira);
      const v = p?.volume_carteira_atual ?? c.potencial_financeiro_estimado;
      associados += p?.qtd_associados ?? c.qtd_associados_ativos;
      volume += v;
      inadimplenciaPonderada += (p?.indice_inadimplencia ?? 0) * Math.max(v, 0);
    }
    return { historico: historico.get(g.id) || 0, associados, volume, inadimplencia: volume > 0 ? inadimplenciaPonderada / volume : 0 };
  });
  if (datasBase.size) observacoes.push(`Posição de carteira (baseline) de ${[...datasBase].join(', ')}.`);
  if (semPosicao.length) observacoes.push(`Sem posição importada para ${semPosicao.join(', ')}: usados associados e potencial do cadastro.`);
  if (entrada.some((e) => e.inadimplencia > 0)) observacoes.push('Participação por tamanho descontada pela inadimplência média (ponderada pelo volume) de cada grupo.');

  const { shares, semHistorico, semPosicao: semTamanho, pesosEfetivos } =
    calcularShares(entrada, ciclo.peso_historico_bp / 10000, ciclo.peso_tamanho_carteira_bp / 10000);
  if (semHistorico && ciclo.peso_historico_bp > 0) observacoes.push('Sem histórico positivo dos grupos no produto: índice calculado 100% pelo tamanho.');
  if (semTamanho && ciclo.peso_tamanho_carteira_bp > 0) observacoes.push('Sem associados/volume nos grupos: índice calculado 100% pelo histórico.');
  if (semHistorico && semTamanho) observacoes.push('Sem histórico nem tamanho: meta dividida igualmente entre os grupos.');

  const sazonalidade = calcularSazonalidade(medias, ciclo.curva_sazonalidade);
  if (sazonalidade.origem === 'LINEAR_SEM_HISTORICO') observacoes.push('Curva sazonal histórica indisponível: aplicada distribuição linear (1/12).');

  const passo = passoDaUnidade(produto.unidade_medida);
  const sugestao = sugerirDistribuicao(meta.valor_meta_anual, shares.map((s) => s.S), sazonalidade.pesos, passo);
  const parametros = {
    peso_historico_bp: ciclo.peso_historico_bp,
    peso_tamanho_carteira_bp: ciclo.peso_tamanho_carteira_bp,
    curva_sazonalidade: ciclo.curva_sazonalidade,
    meses_historico: ciclo.meses_historico,
    pesos_efetivos: pesosEfetivos,
  };

  return transacao(db, async () => {
    await db.run('DELETE FROM distribuicoes WHERE ano_ciclo = ? AND filial_id = ? AND segmento_id = ? AND produto_id = ?', ano, filialId, segmentoId, produtoId);
    const { lastInsertRowid: distId } = await db.run(`INSERT INTO distribuicoes
        (ano_ciclo, filial_id, segmento_id, produto_id, meta_anual_base, parametros_json, sazonalidade_json, observacoes_json, gerada_em)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, ano, filialId, segmentoId, produtoId, meta.valor_meta_anual, JSON.stringify(parametros),
    JSON.stringify(sazonalidade), JSON.stringify(observacoes), agora());
    const meses = [];
    for (const [i, g] of grupos.entries()) {
      const s = shares[i];
      const { lastInsertRowid: itemId } = await db.run(`INSERT INTO distribuicao_itens
        (distribuicao_id, grupo_carteira_id, ${PAPEIS.map((p) => p.coluna).join(', ')}, carteiras_json, share_historico, share_tamanho, share_final,
          realizado_12m, meta_sugerida_anual)
        VALUES (?, ?, ${PAPEIS.map(() => '?').join(', ')}, ?, ?, ?, ?, ?, ?)`, distId, g.id, ...PAPEIS.map((p) => g[p.coluna]), JSON.stringify(g.carteiras.map((c) => c.id)),
      s.H, s.P, s.S, realizado12m.get(g.id) || 0, sugestao[i].anual);
      sugestao[i].meses.forEach((v, m) => meses.push([itemId, m + 1, v, v]));
    }
    await db.run(`INSERT INTO distribuicao_mensal (item_id, mes, valor_sugerido, valor_ajustado) VALUES ${meses.map(() => '(?, ?, ?, ?)').join(', ')}`,
      ...meses.flat());
    return distId;
  });
}

async function itensComMeses(db, distId) {
  // Gerente gravado na geração (p_gerente); assistente e promotor atuais do grupo. <papel>_atual_id = atual do grupo.
  const itens = await db.all(`SELECT i.*, g.nome AS grupo_nome,
      ${PAPEIS.map(({ papel, coluna }) => `g.${coluna} AS ${papel}_atual_id, p_${papel}.nome AS ${papel}_nome, p_${papel}.matricula AS ${papel}_matricula`).join(',\n      ')}
    FROM distribuicao_itens i
    JOIN grupos_carteira g ON g.id = i.grupo_carteira_id
    ${PAPEIS.map(({ papel, tabela, coluna }) => `LEFT JOIN ${tabela} p_${papel} ON p_${papel}.id = ${naMeta(papel) ? 'i' : 'g'}.${coluna}`).join('\n    ')}
    WHERE i.distribuicao_id = ? ORDER BY p_gerente.nome IS NULL, p_gerente.nome, g.nome`, distId);
  const meses = await db.all(`SELECT m.* FROM distribuicao_mensal m JOIN distribuicao_itens i ON i.id = m.item_id
    WHERE i.distribuicao_id = ?`, distId);
  const porItem = new Map(itens.map((i) => [i.id, { sugeridos: new Array(12).fill(0), ajustados: new Array(12).fill(0) }]));
  for (const m of meses) {
    const alvo = porItem.get(m.item_id);
    alvo.sugeridos[m.mes - 1] = m.valor_sugerido;
    alvo.ajustados[m.mes - 1] = m.valor_ajustado;
  }
  return itens.map((i) => ({ ...i, carteiras: JSON.parse(i.carteiras_json), ...porItem.get(i.id) }));
}

// Motivos pelos quais a sugestão gravada não reflete mais o cadastro/meta atuais.
async function motivosDesatualizacao(db, dist, itens, meta, unidade) {
  const motivos = [];
  const atuais = new Map((await gruposDoPar(db, dist.filial_id, dist.segmento_id)).map((g) => [g.id, g]));
  const naDistribuicao = new Map(itens.map((i) => [i.grupo_carteira_id, i]));
  const novos = [...atuais.keys()].filter((id) => !naDistribuicao.has(id)).length;
  const removidos = [...naDistribuicao.keys()].filter((id) => !atuais.has(id)).length;
  if (novos) motivos.push(`${novos} grupo(s) de carteira ativo(s) do segmento não constam da distribuição.`);
  if (removidos) motivos.push(`${removidos} grupo(s) da distribuição foram inativados, ficaram sem carteiras ou mudaram de segmento.`);
  let recompostos = 0;
  for (const [id, item] of naDistribuicao) {
    const g = atuais.get(id);
    const ordenar = (ids) => [...ids].sort((a, b) => a - b).join(',');
    if (g && ordenar(g.carteiras.map((c) => c.id)) !== ordenar(item.carteiras)) recompostos++;
  }
  if (recompostos) motivos.push(`${recompostos} grupo(s) tiveram carteiras incluídas ou retiradas após a geração.`);
  let trocas = 0;
  for (const { papel, coluna, rotulo } of PAPEIS.filter((p) => naMeta(p.papel))) {
    const n = itens.filter((i) => atuais.has(i.grupo_carteira_id) && (i[`${papel}_atual_id`] ?? null) !== (i[coluna] ?? null)).length;
    if (n) motivos.push(`${n} grupo(s) mudaram de ${rotulo.toLowerCase()} após a geração.`);
    trocas += n;
  }
  if (meta && meta.valor_meta_anual !== dist.meta_anual_base) {
    motivos.push(`A meta da Matriz mudou de ${formatarComUnidade(dist.meta_anual_base, unidade)} para ${formatarComUnidade(meta.valor_meta_anual, unidade)} após a geração.`);
  }
  return { motivos, estrutural: novos + removidos + recompostos + trocas > 0 };
}

export async function carregarDistribuicao(db, ano, filialId, segmentoId, produtoId) {
  const ciclo = await obterCiclo(db, ano);
  let dist = await buscarDistribuicao(db, ano, filialId, segmentoId, produtoId);
  if (!dist) {
    await gerarDistribuicao(db, ano, filialId, segmentoId, produtoId);
    dist = await buscarDistribuicao(db, ano, filialId, segmentoId, produtoId);
  }
  const meta = await buscarMeta(db, ano, filialId, segmentoId, produtoId);
  const produto = await db.get('SELECT * FROM produtos WHERE id = ?', produtoId);
  const itens = await itensComMeses(db, dist.id);
  const codigos = new Map((await db.all('SELECT id, codigo_carteira, nome FROM carteiras WHERE filial_id = ?', filialId)).map((c) => [c.id, c]));
  return {
    id: dist.id,
    fluxo: await fluxoDaFilial(db, ano, filialId),
    ciclo,
    filial: await db.get('SELECT * FROM filiais WHERE id = ?', filialId),
    segmento: await db.get('SELECT * FROM segmentos WHERE id = ?', segmentoId),
    produto,
    meta_anual: meta ? meta.valor_meta_anual : 0,
    meta_anual_base: dist.meta_anual_base,
    parametros: JSON.parse(dist.parametros_json),
    sazonalidade: JSON.parse(dist.sazonalidade_json),
    observacoes: JSON.parse(dist.observacoes_json),
    gerada_em: dist.gerada_em,
    atualizada_em: dist.atualizada_em,
    desatualizacao: await motivosDesatualizacao(db, dist, itens, meta, produto.unidade_medida),
    itens: itens.map((i) => ({
      item_id: i.id,
      grupo_id: i.grupo_carteira_id,
      grupo_nome: i.grupo_nome,
      carteiras: i.carteiras.map((id) => codigos.get(id)).filter(Boolean),
      ...Object.fromEntries(PAPEIS.flatMap(({ papel, coluna }) => [
        [coluna, naMeta(papel) ? i[coluna] : i[`${papel}_atual_id`]], [`${papel}_nome`, i[`${papel}_nome`]], [`${papel}_matricula`, i[`${papel}_matricula`]],
      ])),
      share_historico: i.share_historico,
      share_tamanho: i.share_tamanho,
      share_final: i.share_final,
      realizado_12m: i.realizado_12m,
      sugerido_anual: i.meta_sugerida_anual,
      sugerido_meses: i.sugeridos,
      meses: i.ajustados,
    })),
  };
}

export async function regerarDistribuicao(db, ano, filialId, segmentoId, produtoId, { usuario = null } = {}) {
  await gerarDistribuicao(db, ano, filialId, segmentoId, produtoId, { usuario });
  return carregarDistribuicao(db, ano, filialId, segmentoId, produtoId);
}

// Grava os meses ajustados. A trava de alçada bloqueia o salvamento;
// a soma zero é exigida apenas no envio/validação (o rascunho pode ficar com saldo).
export async function salvarDistribuicao(db, distId, itensEntrada, { usuario = null } = {}) {
  const dist = await db.get('SELECT * FROM distribuicoes WHERE id = ?', distId);
  if (!dist) throw new ErroNegocio(404, 'Distribuição não encontrada.');
  await exigirEdicao(db, dist.ano_ciclo, dist.filial_id, usuario);
  if (!Array.isArray(itensEntrada) || !itensEntrada.length) throw new ErroNegocio(400, 'Nenhum item enviado.');
  const ciclo = await obterCiclo(db, dist.ano_ciclo);
  const produto = await db.get('SELECT * FROM produtos WHERE id = ?', dist.produto_id);
  const passo = passoDaUnidade(produto.unidade_medida);
  const negativos = aceitaNegativo(produto);
  const itens = new Map((await itensComMeses(db, distId)).map((i) => [i.grupo_carteira_id, i]));

  const violacoes = [];
  for (const entrada of itensEntrada) {
    const item = itens.get(entrada.grupo_id);
    if (!item) throw new ErroNegocio(422, `Grupo ${entrada.grupo_id} não pertence a esta distribuição.`);
    const meses = entrada.meses;
    if (!Array.isArray(meses) || meses.length !== 12 || !meses.every(Number.isSafeInteger)) {
      throw new ErroNegocio(422, `Grupo ${item.grupo_nome}: informe 12 valores mensais inteiros (escala ×100).`);
    }
    if (meses.some((v) => v % passo !== 0)) throw new ErroNegocio(422, `Grupo ${item.grupo_nome}: produto medido em quantidade aceita apenas unidades inteiras.`);
    if (!negativos && meses.some((v) => v < 0)) {
      throw new ErroNegocio(422, `Grupo ${item.grupo_nome}: o produto não aceita valores negativos (opção "Aceita números negativos" no cadastro do produto).`);
    }
    const anual = soma(meses);
    if (violaLimite(anual, item.meta_sugerida_anual, ciclo.percentual_max_variacao_gn_bp)) {
      violacoes.push({ grupo: item.grupo_nome, sugerido: item.meta_sugerida_anual, ajustado: anual });
    }
  }
  if (violacoes.length) {
    throw new ErroNegocio(422, `${violacoes.length} grupo(s) excedem a alçada de ±${ciclo.percentual_max_variacao_gn_bp / 100}% sobre a meta sugerida.`, violacoes);
  }

  await transacao(db, async () => {
    for (const entrada of itensEntrada) {
      const item = itens.get(entrada.grupo_id);
      for (const [m, v] of entrada.meses.entries()) {
        await db.run('UPDATE distribuicao_mensal SET valor_ajustado = ? WHERE item_id = ? AND mes = ?', v, item.id, m + 1);
      }
    }
    await db.run('UPDATE distribuicoes SET atualizada_em = ? WHERE id = ?', agora(), distId);
  });
  return situacaoDistribuicao(db, dist, ciclo);
}

// Totais e pendências de uma distribuição gravada.
async function situacaoDistribuicao(db, dist, ciclo) {
  const meta = await buscarMeta(db, dist.ano_ciclo, dist.filial_id, dist.segmento_id, dist.produto_id);
  const linhas = await db.all(`SELECT i.grupo_carteira_id, i.meta_sugerida_anual AS sugerido, SUM(m.valor_ajustado) AS ajustado
    FROM distribuicao_itens i JOIN distribuicao_mensal m ON m.item_id = i.id
    WHERE i.distribuicao_id = ? GROUP BY i.id, i.grupo_carteira_id, i.meta_sugerida_anual`, dist.id);
  const distribuido = soma(linhas.map((l) => l.ajustado));
  const metaAnual = meta ? meta.valor_meta_anual : 0;
  return {
    distribuicao_id: dist.id,
    meta: metaAnual,
    distribuido,
    delta: metaAnual - distribuido,
    violacoes: linhas.filter((l) => violaLimite(l.ajustado, l.sugerido, ciclo.percentual_max_variacao_gn_bp)).length,
    grupos: linhas.length,
    atualizada_em: dist.atualizada_em,
  };
}

// Visão da agência: todos os pares Segmento + Produto com meta, gerando sob demanda
// a sugestão dos pares ainda não abertos, e as pendências que impedem enviar/validar.
export async function resumoFilial(db, ano, filialId) {
  const ciclo = await obterCiclo(db, ano);
  const filial = await db.get('SELECT * FROM filiais WHERE id = ?', filialId);
  if (!filial) throw new ErroNegocio(404, 'Agência não encontrada.');
  const fluxo = await fluxoDaFilial(db, ano, filialId);
  const grd = filial.grd_id ? await db.get('SELECT id, matricula, nome FROM grds WHERE id = ?', filial.grd_id) : null;
  const metas = await db.all(`SELECT m.*, s.codigo AS segmento_codigo, s.nome AS segmento_nome,
      p.codigo AS produto_codigo, p.nome AS produto_nome, p.unidade_medida, p.natureza_meta
    FROM metas_matriz m JOIN segmentos s ON s.id = m.segmento_id JOIN produtos p ON p.id = m.produto_id
    WHERE m.ano_ciclo = ? AND m.filial_id = ? ORDER BY s.nome, p.nome`, ano, filialId);

  const pares = [];
  for (const m of metas) {
    const par = {
      segmento_id: m.segmento_id, segmento_codigo: m.segmento_codigo, segmento_nome: m.segmento_nome,
      produto_id: m.produto_id, produto_codigo: m.produto_codigo, produto_nome: m.produto_nome,
      unidade_medida: m.unidade_medida, natureza_meta: m.natureza_meta,
      meta: m.valor_meta_anual, distribuido: 0, delta: m.valor_meta_anual, violacoes: 0, erro: null, desatualizada: false,
    };
    let dist = await buscarDistribuicao(db, ano, filialId, m.segmento_id, m.produto_id);
    if (!dist && fluxo.status !== 'VALIDADA') {
      try {
        await gerarDistribuicao(db, ano, filialId, m.segmento_id, m.produto_id);
        dist = await buscarDistribuicao(db, ano, filialId, m.segmento_id, m.produto_id);
      } catch (e) {
        if (!(e instanceof ErroNegocio)) throw e;
        par.erro = e.message;
      }
    }
    if (dist) {
      Object.assign(par, await situacaoDistribuicao(db, dist, ciclo));
      const { estrutural } = await motivosDesatualizacao(db, dist, await itensComMeses(db, dist.id), m, m.unidade_medida);
      par.desatualizada = estrutural;
    } else if (!par.erro) {
      par.erro = 'Distribuição não gerada.';
    }
    pares.push(par);
  }

  const pendencias = [];
  if (!pares.length) pendencias.push('Não há metas da Matriz para esta agência no ciclo.');
  for (const p of pares) {
    const nome = `${p.segmento_nome} · ${p.produto_nome}`;
    if (p.erro) pendencias.push(`${nome}: ${p.erro}`);
    else {
      if (p.delta !== 0) pendencias.push(`${nome}: ${p.delta > 0 ? 'saldo a distribuir' : 'excedente'} de ${formatarComUnidade(Math.abs(p.delta), p.unidade_medida)}.`);
      if (p.violacoes) pendencias.push(`${nome}: ${p.violacoes} grupo(s) fora da alçada.`);
      if (p.desatualizada) pendencias.push(`${nome}: estrutura de grupos e carteiras mudou — regere a sugestão.`);
    }
  }
  const semPendencias = pendencias.length === 0;
  return {
    ano, filial, grd, ciclo, fluxo, pares, pendencias,
    eventos: await eventosDaFilial(db, ano, filialId),
    pode_enviar: fluxo.status === 'RASCUNHO' && semPendencias && Boolean(grd),
    pode_validar: fluxo.status !== 'VALIDADA' && semPendencias,
  };
}

const exigirSemPendencias = (resumo, acao) => {
  if (resumo.pendencias.length) throw new ErroNegocio(422, `A distribuição possui pendências e não pode ser ${acao}.`, resumo.pendencias);
};

// Agência → GRD.
export async function enviarFilial(db, ano, filialId, usuario = null) {
  const resumo = await resumoFilial(db, ano, filialId);
  if (resumo.fluxo.status !== 'RASCUNHO') throw new ErroNegocio(409, 'A distribuição desta agência já foi enviada.');
  if (!resumo.grd) throw new ErroNegocio(422, 'A agência não tem GRD vinculado. Peça ao planejamento para indicar o GRD no cadastro da agência.');
  exigirSemPendencias(resumo, 'enviada');
  await transacao(db, () => gravarFluxo(db, ano, filialId, { status: 'ENVIADA', enviado_em: agora(), enviado_por: usuario }, 'ENVIAR', usuario));
  return resumoFilial(db, ano, filialId);
}

// GRD: valida o que a agência enviou ou, direto no rascunho, o que o modelo sugeriu.
export async function validarFilial(db, ano, filialId, usuario = null) {
  const resumo = await resumoFilial(db, ano, filialId);
  if (resumo.fluxo.status === 'VALIDADA') throw new ErroNegocio(409, 'A distribuição desta agência já está validada neste ciclo.');
  exigirSemPendencias(resumo, 'validada');
  const direto = resumo.fluxo.status === 'RASCUNHO';
  await transacao(db, () => gravarFluxo(db, ano, filialId, { status: 'VALIDADA', validado_em: agora(), validado_por: usuario }, 'VALIDAR', usuario,
    direto ? 'Validada sem envio da agência (rascunho).' : null));
  return resumoFilial(db, ano, filialId);
}

export async function devolverFilial(db, ano, filialId, usuario = null, motivo = '') {
  const texto = String(motivo ?? '').trim();
  if (!texto) throw new ErroNegocio(422, 'Informe o motivo da devolução para a agência.');
  if ((await fluxoDaFilial(db, ano, filialId)).status !== 'ENVIADA') throw new ErroNegocio(409, 'Só é possível devolver uma distribuição enviada para validação.');
  await transacao(db, () => gravarFluxo(db, ano, filialId, { status: 'RASCUNHO', enviado_em: null, enviado_por: null }, 'DEVOLVER', usuario, texto.slice(0, 1000)));
  return resumoFilial(db, ano, filialId);
}

export async function reabrirFilial(db, ano, filialId, usuario = null, motivo = '') {
  if ((await fluxoDaFilial(db, ano, filialId)).status !== 'VALIDADA') throw new ErroNegocio(409, 'A distribuição desta agência não está validada neste ciclo.');
  await transacao(db, () => gravarFluxo(db, ano, filialId,
    { status: 'RASCUNHO', enviado_em: null, enviado_por: null, validado_em: null, validado_por: null }, 'REABRIR', usuario,
    String(motivo ?? '').trim().slice(0, 1000) || null));
  return resumoFilial(db, ano, filialId);
}

// Regera todas as sugestões das agências em rascunho no ciclo (após mudança de pesos/curva).
export async function regerarCiclo(db, ano) {
  await obterCiclo(db, ano);
  const dists = await db.all(`SELECT d.* FROM distribuicoes d
    WHERE d.ano_ciclo = ? AND NOT EXISTS (SELECT 1 FROM fluxo_filial f
      WHERE f.ano_ciclo = d.ano_ciclo AND f.filial_id = d.filial_id AND f.status <> 'RASCUNHO')`, ano);
  let regeradas = 0;
  const falhas = [];
  for (const d of dists) {
    try {
      await gerarDistribuicao(db, ano, d.filial_id, d.segmento_id, d.produto_id);
      regeradas++;
    } catch (e) {
      if (!(e instanceof ErroNegocio)) throw e;
      falhas.push(e.message);
    }
  }
  return { regeradas, falhas };
}

// `permitidas`: Set de ids das agências visíveis ao usuário, ou null para todas.
export async function painel(db, ano, permitidas = null) {
  await obterCiclo(db, ano);
  const filiais = (await db.all("SELECT * FROM filiais WHERE status = 'ATIVO' ORDER BY codigo_filial"))
    .filter((f) => !permitidas || permitidas.has(f.id));
  const linhas = [];
  for (const f of filiais) {
    const r = await resumoFilial(db, ano, f.id);
    linhas.push({
      filial: f,
      grd: r.grd,
      fluxo: r.fluxo,
      pares: r.pares.length,
      pares_fechados: r.pares.filter((p) => !p.erro && p.delta === 0 && !p.violacoes && !p.desatualizada).length,
      pendencias: r.pendencias,
      pode_enviar: r.pode_enviar,
      pode_validar: r.pode_validar,
    });
  }
  return linhas;
}
