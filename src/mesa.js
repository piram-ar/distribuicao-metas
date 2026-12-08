// Mesa de distribuição: geração da sugestão por grupo de carteira (motor em shared/engine.js), ajustes, travas de
// alçada, repactuação no meio do ciclo e o fluxo de validação por agência (rascunho → enviada → validada).
import { ErroNegocio } from './erros.js';
import { transacao } from './db.js';
import { pode } from './acesso.js';
import {
  calcularShares, calcularSazonalidade, sugerirDistribuicao, violaLimite, passoDaUnidade, somarAnoMes, soma, aceitaNegativo, MESES,
  indiceInadimplencia, limiteAlcada,
} from '../shared/engine.js';
import { CODIGO_ASSOCIADOS, CODIGO_INADIMPLENCIA, CODIGO_SALDO_CREDITO } from '../shared/produtos-referencia.js';
import { formatarComUnidade } from '../shared/numeros.js';
import { PAPEIS } from './entidades.js';
import { segmentosSemGrupo } from './vinculos.js';
import { situacaoDoCiclo } from './calendario.js';
import { textoSituacao, mesPorExtenso, dataBr } from '../shared/calendario.js';

const agora = () => new Date().toISOString();
// A meta pertence ao grupo: trocar gerente, assistente ou promotor não desatualiza a sugestão. A Mesa mostra os
// responsáveis atuais do grupo; a sugestão guarda os da geração apenas como registro.

export async function obterCiclo(db, ano) {
  const ciclo = await db.get('SELECT * FROM ciclos WHERE ano = ?', ano);
  if (!ciclo) throw new ErroNegocio(404, `Ciclo ${ano} não cadastrado.`);
  return ciclo;
}

// ---------------------------------------------------------------- Fluxo de validação
// RASCUNHO: a agência (e o GRD) distribuem → ENVIADA: só o GRD ajusta, valida ou devolve →
// VALIDADA: bloqueada; o planejamento (master/administrador) pode reabrir. Desde a v2.4 a validação do GRD é opcional
// (ciclos.validacao_grd_obrigatoria, padrão não): a agência pode validar o próprio rascunho (validado_pela = AGENCIA).
// Com o ciclo pausado (v2.4), só o administrador edita e movimenta o fluxo.

export async function fluxoDaFilial(db, ano, filialId) {
  return await db.get('SELECT * FROM fluxo_filial WHERE ano_ciclo = ? AND filial_id = ?', ano, filialId)
    || { ano_ciclo: ano, filial_id: filialId, status: 'RASCUNHO', enviado_em: null, enviado_por: null, validado_em: null, validado_por: null, validado_pela: null };
}

async function eventosDaFilial(db, ano, filialId) {
  return await db.all('SELECT * FROM fluxo_eventos WHERE ano_ciclo = ? AND filial_id = ? ORDER BY id DESC LIMIT 30', ano, filialId);
}

// Quem pode alterar a distribuição em cada etapa e quando (calendário do ciclo, v2.3). `usuario` null = chamada
// interna (geração sob demanda, regerar o ciclo): sem calendário. Devolve:
//  - calendario: situação de hoje (null na chamada interna);
//  - mesMinimo: primeiro mês que o usuário pode mudar (na janela de ajuste do mês M, M; senão 1);
//  - reabrir: true quando a agência está validada e a janela de ajuste está aberta: a alteração a devolve para o
//    rascunho, para nova validação (decisão do usuário, 02/12/2026).
// O administrador edita fora das janelas, com o ciclo pausado e em qualquer mês; o planejador master prorroga as janelas
// e pausa o ciclo em Parâmetros.
export async function exigirEdicao(db, ano, filialId, usuario = null) {
  const { status } = await fluxoDaFilial(db, ano, filialId);
  const calendario = usuario ? await situacaoDoCiclo(db, ano) : null;
  const admin = usuario?.perfil === 'ADMINISTRADOR';
  const ajuste = calendario?.modo === 'AJUSTE';
  if (calendario?.modo === 'PAUSADO' && !admin) throw new ErroNegocio(409, textoSituacao(calendario));
  if (status === 'VALIDADA' && !ajuste) {
    throw new ErroNegocio(409, 'A distribuição desta agência já foi validada. Peça ao planejamento para reabrir antes de alterar.');
  }
  if (status === 'ENVIADA' && usuario && !pode(usuario, 'mesa.validar')) {
    throw new ErroNegocio(409, 'A distribuição foi enviada para validação do GRD. Aguarde a validação ou a devolução para alterar.');
  }
  if (calendario?.modo === 'FECHADO' && !admin) throw new ErroNegocio(409, textoSituacao(calendario));
  return { calendario, mesMinimo: ajuste && !admin ? calendario.mes_minimo : 1, reabrir: status === 'VALIDADA' };
}

// Ciclo pausado (v2.4): enviar, validar, devolver e reabrir param para quem não é administrador. `usuario`: o objeto da
// sessão (com perfil).
export async function exigirCicloSemPausa(db, ano, usuario) {
  if (usuario?.perfil === 'ADMINISTRADOR') return;
  const calendario = await situacaoDoCiclo(db, ano);
  if (calendario.modo === 'PAUSADO') throw new ErroNegocio(409, textoSituacao(calendario));
}

// Motivo gravado na versão da distribuição alterada numa janela de ajuste (uma versão por par e janela).
const motivoDaJanela = (janela, ano) => `Janela de ajuste de ${mesPorExtenso(janela.mes)}/${ano} (${dataBr(janela.inicio)} a ${dataBr(janela.fim)})`;

// Primeira alteração do par na janela de ajuste: guarda a versão anterior (como a repactuação) e, se a agência estava
// validada, devolve-a para o rascunho com o motivo (evento REABRIR, como a repactuação).
async function registrarAjusteDaJanela(db, dist, edicao, usuario) {
  const janela = edicao.calendario?.modo === 'AJUSTE' ? edicao.calendario.atual : null;
  if (!janela) return;
  const prefixo = `Janela de ajuste de ${mesPorExtenso(janela.mes)}/${dist.ano_ciclo}`;
  const ja = await db.get('SELECT 1 FROM distribuicao_versoes WHERE distribuicao_id = ? AND motivo LIKE ?', dist.id, `${prefixo}%`);
  if (!ja) {
    const antigos = await itensComMeses(db, dist.id);
    const anterior = {
      versao: dist.versao, mes_inicio: dist.mes_inicio, meta_anual_base: dist.meta_anual_base,
      itens: antigos.map((i) => ({
        grupo_id: i.grupo_carteira_id, ...Object.fromEntries(PAPEIS.map((p) => [p.coluna, i[p.coluna]])),
        carteiras: i.carteiras, sugeridos: i.sugeridos, ajustados: i.ajustados,
      })),
    };
    await db.run(`INSERT INTO distribuicao_versoes (distribuicao_id, versao, mes_inicio, motivo, anterior_json, criada_em, criada_por)
      VALUES (?, ?, ?, ?, ?, ?, ?)`, dist.id, dist.versao + 1, Math.max(janela.mes, dist.mes_inicio), motivoDaJanela(janela, dist.ano_ciclo),
    JSON.stringify(anterior), agora(), usuario?.login ?? null);
    await db.run('UPDATE distribuicoes SET versao = versao + 1 WHERE id = ?', dist.id);
  }
  if (edicao.reabrir && (await fluxoDaFilial(db, dist.ano_ciclo, dist.filial_id)).status === 'VALIDADA') {
    await gravarFluxo(db, dist.ano_ciclo, dist.filial_id, { status: 'RASCUNHO', enviado_em: null, enviado_por: null, validado_em: null, validado_por: null, validado_pela: null },
      'REABRIR', usuario?.login ?? null, `${motivoDaJanela(janela, dist.ano_ciclo)}: distribuição alterada; precisa ser validada de novo.`);
  }
}

async function gravarFluxo(db, ano, filialId, campos, evento, usuario, observacao = null) {
  const atual = await fluxoDaFilial(db, ano, filialId);
  const novo = { ...atual, ...campos, atualizado_em: agora() };
  await db.run(`INSERT INTO fluxo_filial (ano_ciclo, filial_id, status, enviado_em, enviado_por, validado_em, validado_por, validado_pela, atualizado_em)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ${db.sql.aoConflitar(['ano_ciclo', 'filial_id'],
    ['status', 'enviado_em', 'enviado_por', 'validado_em', 'validado_por', 'validado_pela', 'atualizado_em'])}`,
  ano, filialId, novo.status, novo.enviado_em, novo.enviado_por, novo.validado_em, novo.validado_por, novo.validado_pela ?? null, novo.atualizado_em);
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
const formatarData = (iso) => iso.split('-').reverse().join('/');
// Lista longa nas observações: os 10 primeiros e quantos faltam.
const resumirLista = (itens) => (itens.length > 10 ? `${itens.slice(0, 10).join(', ')} e mais ${itens.length - 10}` : itens.join(', '));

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

// Shares e sazonalidade de cada grupo de carteira do par, com a estrutura atual (base da geração e da repactuação).
async function calcularSugestao(db, ciclo, ano, filialId, segmentoId, produtoId) {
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

  // Tamanho do grupo = soma das carteiras na posição por produto (v2.0): para cada produto, a data-base mais
  // recente importada dele. Saldo do produto X, associados (produto 1) e inadimplência (15 ÷ 22); negativos = zero.
  const referencia = new Map((await db.all('SELECT id, codigo FROM produtos WHERE codigo IN (?, ?, ?)',
    CODIGO_ASSOCIADOS, CODIGO_INADIMPLENCIA, CODIGO_SALDO_CREDITO)).map((p) => [String(p.codigo), p.id]));
  const idAssociados = referencia.get(CODIGO_ASSOCIADOS);
  const idInadimplencia = referencia.get(CODIGO_INADIMPLENCIA);
  const idCredito = referencia.get(CODIGO_SALDO_CREDITO);
  const idsProdutos = [...new Set([produtoId, idAssociados, idInadimplencia, idCredito].filter((id) => id !== undefined))];
  const posicoes = await db.all(`SELECT p.produto_id, p.carteira_id, p.saldo, p.data_base FROM posicao_carteira p
    JOIN (SELECT produto_id, MAX(data_base) AS data_base FROM posicao_carteira WHERE produto_id IN (${marcadores(idsProdutos)})
      GROUP BY produto_id) u ON u.produto_id = p.produto_id AND u.data_base = p.data_base
    WHERE p.carteira_id IN (${marcadores(idsCarteiras)})`, ...idsProdutos, ...idsCarteiras);
  const saldos = new Map(); // produto_id → Map(carteira_id → saldo)
  const datasBase = new Map(); // produto_id → data-base usada
  for (const p of posicoes) {
    if (!saldos.has(p.produto_id)) saldos.set(p.produto_id, new Map());
    saldos.get(p.produto_id).set(p.carteira_id, Number(p.saldo));
    datasBase.set(p.produto_id, p.data_base);
  }
  const somaDoGrupo = (idProduto, g) => g.carteiras.reduce((t, c) => t + Math.max(saldos.get(idProduto)?.get(c.id) ?? 0, 0), 0);
  const temInadimplencia = saldos.has(idInadimplencia) && saldos.has(idCredito);
  const entrada = grupos.map((g) => ({
    historico: historico.get(g.id) || 0,
    saldo: somaDoGrupo(produtoId, g),
    associados: somaDoGrupo(idAssociados, g),
    inadimplencia: temInadimplencia ? indiceInadimplencia(somaDoGrupo(idInadimplencia, g), somaDoGrupo(idCredito, g)) : 0,
  }));

  const pesoAssociados = (ciclo.peso_associados_bp ?? 5000) / 10000;
  const { shares, semHistorico, semPosicao: semTamanho, semSaldo, semAssociados, pesosEfetivos } =
    calcularShares(entrada, ciclo.peso_historico_bp / 10000, ciclo.peso_tamanho_carteira_bp / 10000, pesoAssociados);

  const dataDe = (id) => (datasBase.has(id) ? formatarData(datasBase.get(id)) : null);
  const datas = [[produto.codigo, produtoId], [CODIGO_ASSOCIADOS, idAssociados], [CODIGO_INADIMPLENCIA, idInadimplencia], [CODIGO_SALDO_CREDITO, idCredito]]
    .filter(([, id], i, lista) => dataDe(id) && lista.findIndex(([, outro]) => outro === id) === i)
    .map(([codigo, id]) => `produto ${codigo} em ${dataDe(id)}`);
  if (datas.length) observacoes.push(`Posição da carteira usada: ${datas.join('; ')}.`);
  if (semSaldo) {
    observacoes.push(`Sem posição do produto ${produto.codigo} nos grupos: tamanho calculado só pelos associados (produto ${CODIGO_ASSOCIADOS}).`);
  } else {
    const semPosicao = grupos.flatMap((g) => g.carteiras).filter((c) => !saldos.get(produtoId)?.has(c.id)).map((c) => c.codigo_carteira);
    if (semPosicao.length) {
      observacoes.push(`Sem posição do produto ${produto.codigo} em ${resumirLista(semPosicao)}: saldo zero, entram só pelos associados.`);
    }
  }
  if (semAssociados) observacoes.push(`Sem posição de associados (produto ${CODIGO_ASSOCIADOS}) nos grupos: tamanho calculado só pelo saldo do produto.`);
  if (!temInadimplencia) {
    observacoes.push(`Inadimplência não considerada: falta a posição do produto ${CODIGO_INADIMPLENCIA} (saldo inadimplente) ou do ${CODIGO_SALDO_CREDITO} (saldo de crédito total).`);
  } else if (entrada.some((e) => e.inadimplencia > 0)) {
    observacoes.push(`Tamanho descontado pela inadimplência de cada grupo (produto ${CODIGO_INADIMPLENCIA} ÷ produto ${CODIGO_SALDO_CREDITO}).`);
  }
  if (semHistorico && ciclo.peso_historico_bp > 0) observacoes.push('Sem histórico positivo dos grupos no produto: índice calculado 100% pelo tamanho.');
  if (semTamanho && ciclo.peso_tamanho_carteira_bp > 0) observacoes.push('Sem saldo nem associados nos grupos: índice calculado 100% pelo histórico.');
  if (semHistorico && semTamanho) observacoes.push('Sem histórico nem tamanho: meta dividida igualmente entre os grupos.');

  const sazonalidade = calcularSazonalidade(medias, ciclo.curva_sazonalidade);
  if (sazonalidade.origem === 'LINEAR_SEM_HISTORICO') observacoes.push('Curva sazonal histórica indisponível: aplicada distribuição linear (1/12).');

  const parametros = {
    peso_historico_bp: ciclo.peso_historico_bp,
    peso_tamanho_carteira_bp: ciclo.peso_tamanho_carteira_bp,
    curva_sazonalidade: ciclo.curva_sazonalidade,
    meses_historico: ciclo.meses_historico,
    peso_associados_bp: ciclo.peso_associados_bp ?? 5000,
    pesos_efetivos: pesosEfetivos,
    datas_base: Object.fromEntries([...datasBase].map(([id, data]) => [id === produtoId ? produto.codigo
      : id === idAssociados ? CODIGO_ASSOCIADOS : id === idInadimplencia ? CODIGO_INADIMPLENCIA : CODIGO_SALDO_CREDITO, data])),
  };
  // Um item por grupo atual, ainda sem os meses.
  const linhas = grupos.map((g, i) => ({
    grupo_carteira_id: g.id,
    responsaveis: PAPEIS.map((p) => g[p.coluna]),
    carteiras: g.carteiras.map((c) => c.id),
    shares: [shares[i].H, shares[i].P, shares[i].S, shares[i].PS, shares[i].PA, entrada[i].inadimplencia],
    realizado12m: realizado12m.get(g.id) || 0,
  }));
  return { meta, produto, linhas, shares, sazonalidade, observacoes, parametros, passo: passoDaUnidade(produto.unidade_medida) };
}

// Grava os itens (um por grupo) com os 12 meses sugeridos e ajustados; a meta sugerida anual é a soma dos meses.
async function gravarItens(db, distId, linhas) {
  const meses = [];
  for (const l of linhas) {
    const { lastInsertRowid: itemId } = await db.run(`INSERT INTO distribuicao_itens
      (distribuicao_id, grupo_carteira_id, ${PAPEIS.map((p) => p.coluna).join(', ')}, carteiras_json, share_historico, share_tamanho, share_final,
        share_saldo, share_associados, inadimplencia, realizado_12m, meta_sugerida_anual)
      VALUES (?, ?, ${PAPEIS.map(() => '?').join(', ')}, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, distId, l.grupo_carteira_id, ...l.responsaveis, JSON.stringify(l.carteiras),
    ...l.shares, l.realizado12m, soma(l.sugeridos));
    l.sugeridos.forEach((v, m) => meses.push([itemId, m + 1, v, l.ajustados[m]]));
  }
  await db.run(`INSERT INTO distribuicao_mensal (item_id, mes, valor_sugerido, valor_ajustado) VALUES ${meses.map(() => '(?, ?, ?, ?)').join(', ')}`,
    ...meses.flat());
}

// Calcula shares e sazonalidade por grupo de carteira e grava a distribuição em rascunho
// (ajustado = sugerido), substituindo a anterior do mesmo par. Numa distribuição repactuada, refaz só os meses a
// partir do início da repactuação; os anteriores continuam como pactuados.
// Na janela de ajuste do mês M (v2.3), regerar refaz só de M em diante (os meses anteriores ficam como estão, como
// na repactuação) e registra a versão anterior; o administrador regera o ano todo.
export async function gerarDistribuicao(db, ano, filialId, segmentoId, produtoId, { usuario = null } = {}) {
  const ciclo = await obterCiclo(db, ano);
  const edicao = await exigirEdicao(db, ano, filialId, usuario);
  const atual = await buscarDistribuicao(db, ano, filialId, segmentoId, produtoId);
  if (atual && edicao.calendario?.modo === 'AJUSTE') {
    const desde = Math.max(atual.mes_inicio, edicao.mesMinimo);
    // refazerDesde (e não gerarDoZero) mantém a distribuição e as versões gravadas.
    return transacao(db, async () => {
      await registrarAjusteDaJanela(db, atual, edicao, usuario);
      return refazerDesde(db, ciclo, await buscarDistribuicao(db, ano, filialId, segmentoId, produtoId), desde);
    });
  }
  if (atual && atual.mes_inicio > 1) return refazerDesde(db, ciclo, atual, atual.mes_inicio);
  return gerarDoZero(db, ciclo, ano, filialId, segmentoId, produtoId);
}

async function gerarDoZero(db, ciclo, ano, filialId, segmentoId, produtoId) {
  const base = await calcularSugestao(db, ciclo, ano, filialId, segmentoId, produtoId);
  const sugestao = sugerirDistribuicao(base.meta.valor_meta_anual, base.shares.map((s) => s.S), base.sazonalidade.pesos, base.passo);

  return transacao(db, async () => {
    await db.run('DELETE FROM distribuicoes WHERE ano_ciclo = ? AND filial_id = ? AND segmento_id = ? AND produto_id = ?', ano, filialId, segmentoId, produtoId);
    const { lastInsertRowid: distId } = await db.run(`INSERT INTO distribuicoes
        (ano_ciclo, filial_id, segmento_id, produto_id, meta_anual_base, parametros_json, sazonalidade_json, observacoes_json, gerada_em)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, ano, filialId, segmentoId, produtoId, base.meta.valor_meta_anual, JSON.stringify(base.parametros),
    JSON.stringify(base.sazonalidade), JSON.stringify(base.observacoes), agora());
    await gravarItens(db, distId, base.linhas.map((l, i) => ({ ...l, sugeridos: sugestao[i].meses, ajustados: sugestao[i].meses })));
    return distId;
  });
}

// Refaz a distribuição a partir do mês `mes` com a estrutura atual: os meses anteriores ficam como pactuados
// (ajustados) e o saldo da meta anual é repartido entre os grupos atuais do par, de `mes` a dezembro. Grupos que
// saíram do par mantêm os meses pactuados e ficam zerados dali em diante. Com `motivo`, é uma repactuação: a versão
// anterior fica guardada em distribuicao_versoes.
async function refazerDesde(db, ciclo, dist, mes, { usuario = null, motivo = null } = {}) {
  const base = await calcularSugestao(db, ciclo, dist.ano_ciclo, dist.filial_id, dist.segmento_id, dist.produto_id);
  const antigos = await itensComMeses(db, dist.id);
  const pactuados = (item) => item.ajustados.slice(0, mes - 1);
  const congelado = soma(antigos.flatMap(pactuados));
  const saldo = base.meta.valor_meta_anual - congelado;
  const unidade = base.produto.unidade_medida;
  if (saldo < 0 && !aceitaNegativo(base.produto)) {
    throw new ErroNegocio(422, `Os meses já pactuados (até ${MESES[mes - 2]}) somam ${formatarComUnidade(congelado, unidade)}, mais que a meta anual de `
      + `${formatarComUnidade(base.meta.valor_meta_anual, unidade)}, e o produto não aceita valores negativos. Revise a meta da Matriz ou repactue a partir de um mês anterior.`);
  }
  const sugestao = sugerirDistribuicao(saldo, base.shares.map((s) => s.S), base.sazonalidade.pesos.slice(mes - 1), base.passo);
  const porGrupo = new Map(antigos.map((i) => [i.grupo_carteira_id, i]));
  const linhas = base.linhas.map((l, i) => {
    const antes = porGrupo.get(l.grupo_carteira_id);
    const meses = [...(antes ? pactuados(antes) : new Array(mes - 1).fill(0)), ...sugestao[i].meses];
    return { ...l, sugeridos: meses, ajustados: meses };
  });
  const atuais = new Set(base.linhas.map((l) => l.grupo_carteira_id));
  for (const item of antigos.filter((i) => !atuais.has(i.grupo_carteira_id) && pactuados(i).some((v) => v !== 0))) {
    const meses = [...pactuados(item), ...new Array(13 - mes).fill(0)];
    linhas.push({
      grupo_carteira_id: item.grupo_carteira_id, responsaveis: PAPEIS.map((p) => item[p.coluna]), carteiras: item.carteiras,
      shares: [0, 0, 0, null, null, null], realizado12m: item.realizado_12m, sugeridos: meses, ajustados: meses,
    });
  }
  const observacoes = [...(mes > 1 ? [`Repactuada a partir de ${MESES[mes - 1]}: os meses anteriores seguem como pactuados `
    + `(${formatarComUnidade(congelado, unidade)}) e o saldo de ${formatarComUnidade(saldo, unidade)} foi repartido entre `
    + `${base.linhas.length} grupo(s) com a estrutura atual e a sazonalidade de ${MESES[mes - 1]} a Dez.`] : []), ...base.observacoes];
  const versao = motivo ? dist.versao + 1 : dist.versao;

  return transacao(db, async () => {
    if (motivo) {
      const anterior = {
        versao: dist.versao, mes_inicio: dist.mes_inicio, meta_anual_base: dist.meta_anual_base,
        itens: antigos.map((i) => ({
          grupo_id: i.grupo_carteira_id, ...Object.fromEntries(PAPEIS.map((p) => [p.coluna, i[p.coluna]])),
          carteiras: i.carteiras, sugeridos: i.sugeridos, ajustados: i.ajustados,
        })),
      };
      await db.run(`INSERT INTO distribuicao_versoes (distribuicao_id, versao, mes_inicio, motivo, anterior_json, criada_em, criada_por)
        VALUES (?, ?, ?, ?, ?, ?, ?)`, dist.id, versao, mes, motivo, JSON.stringify(anterior), agora(), usuario);
    }
    await db.run(`UPDATE distribuicoes SET meta_anual_base = ?, parametros_json = ?, sazonalidade_json = ?, observacoes_json = ?,
      mes_inicio = ?, versao = ?, atualizada_em = ? WHERE id = ?`, base.meta.valor_meta_anual, JSON.stringify(base.parametros),
    JSON.stringify(base.sazonalidade), JSON.stringify(observacoes), mes, versao, agora(), dist.id);
    await db.run('DELETE FROM distribuicao_mensal WHERE item_id IN (SELECT id FROM distribuicao_itens WHERE distribuicao_id = ?)', dist.id);
    await db.run('DELETE FROM distribuicao_itens WHERE distribuicao_id = ?', dist.id);
    await gravarItens(db, dist.id, linhas);
    return dist.id;
  });
}

// Repactuação no meio do ciclo (grupo novo, carteiras transferidas, meta revisada): refaz a distribuição do par a
// partir do mês informado e devolve a agência para o rascunho, para passar de novo por envio e validação.
export async function repactuarDistribuicao(db, ano, filialId, segmentoId, produtoId, mes, { usuario = null, motivo = '' } = {}) {
  const ciclo = await obterCiclo(db, ano);
  const texto = String(motivo ?? '').trim().slice(0, 1000);
  if (!texto) throw new ErroNegocio(422, 'Informe o motivo da repactuação (ex.: novo grupo de carteira, carteiras transferidas).');
  const m = Number(mes);
  if (!Number.isInteger(m) || m < 2 || m > 12) {
    throw new ErroNegocio(422, 'Escolha o mês de início da repactuação entre fevereiro e dezembro (para refazer o ano todo, regere a sugestão).');
  }
  const dist = await buscarDistribuicao(db, ano, filialId, segmentoId, produtoId);
  if (!dist) throw new ErroNegocio(404, 'Gere a distribuição deste segmento e produto antes de repactuar.');
  if (m < dist.mes_inicio) {
    throw new ErroNegocio(422, `A distribuição já foi repactuada a partir de ${MESES[dist.mes_inicio - 1]}: os meses anteriores estão pactuados e não podem ser refeitos.`);
  }
  await transacao(db, async () => {
    await refazerDesde(db, ciclo, dist, m, { usuario, motivo: texto });
    if ((await fluxoDaFilial(db, ano, filialId)).status !== 'RASCUNHO') {
      const par = await db.get(`SELECT s.nome AS segmento, p.nome AS produto FROM segmentos s, produtos p WHERE s.id = ? AND p.id = ?`, segmentoId, produtoId);
      await gravarFluxo(db, ano, filialId, { status: 'RASCUNHO', enviado_em: null, enviado_por: null, validado_em: null, validado_por: null, validado_pela: null },
        'REABRIR', usuario, `Repactuação de ${par.segmento} · ${par.produto} a partir de ${MESES[m - 1]}: ${texto}`.slice(0, 1000));
    }
  });
  return carregarDistribuicao(db, ano, filialId, segmentoId, produtoId);
}

async function itensComMeses(db, distId) {
  // Responsáveis atuais do grupo (<papel>_atual_id, nome e matrícula); i.<coluna> = os da geração (registro).
  const itens = await db.all(`SELECT i.*, g.nome AS grupo_nome,
      ${PAPEIS.map(({ papel, coluna }) => `g.${coluna} AS ${papel}_atual_id, p_${papel}.nome AS ${papel}_nome, p_${papel}.matricula AS ${papel}_matricula`).join(',\n      ')}
    FROM distribuicao_itens i
    JOIN grupos_carteira g ON g.id = i.grupo_carteira_id
    ${PAPEIS.map(({ papel, tabela, coluna }) => `LEFT JOIN ${tabela} p_${papel} ON p_${papel}.id = g.${coluna}`).join('\n    ')}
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
  // Grupo que saiu do par numa repactuação: fica só com os meses pactuados (zerado a partir do início) e não pesa.
  const encerrado = (i) => dist.mes_inicio > 1 && i.ajustados.slice(dist.mes_inicio - 1).every((v) => v === 0);
  const novos = [...atuais.keys()].filter((id) => !naDistribuicao.has(id)).length;
  const removidos = [...naDistribuicao].filter(([id, i]) => !atuais.has(id) && !encerrado(i)).length;
  if (novos) motivos.push(`${novos} grupo(s) de carteira ativo(s) do segmento não constam da distribuição.`);
  if (removidos) motivos.push(`${removidos} grupo(s) da distribuição foram inativados, ficaram sem carteiras ou mudaram de segmento.`);
  let recompostos = 0;
  for (const [id, item] of naDistribuicao) {
    const g = atuais.get(id);
    const ordenar = (ids) => [...ids].sort((a, b) => a - b).join(',');
    if (g && ordenar(g.carteiras.map((c) => c.id)) !== ordenar(item.carteiras)) recompostos++;
  }
  if (recompostos) motivos.push(`${recompostos} grupo(s) tiveram carteiras incluídas ou retiradas após a geração.`);
  if (meta && meta.valor_meta_anual !== dist.meta_anual_base) {
    motivos.push(`A meta da Matriz mudou de ${formatarComUnidade(dist.meta_anual_base, unidade)} para ${formatarComUnidade(meta.valor_meta_anual, unidade)} após a geração.`);
  }
  return { motivos, estrutural: novos + removidos + recompostos > 0, atuais };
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
  const { atuais, ...desatualizacao } = await motivosDesatualizacao(db, dist, itens, meta, produto.unidade_medida);
  const repactuacoes = await db.all(`SELECT versao, mes_inicio, motivo, criada_em, criada_por FROM distribuicao_versoes
    WHERE distribuicao_id = ? ORDER BY versao DESC`, dist.id);
  return {
    id: dist.id,
    fluxo: await fluxoDaFilial(db, ano, filialId),
    ciclo,
    calendario: await situacaoDoCiclo(db, ano),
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
    mes_inicio: dist.mes_inicio,
    versao: dist.versao,
    repactuacoes,
    desatualizacao,
    itens: itens.map((i) => ({
      item_id: i.id,
      grupo_id: i.grupo_carteira_id,
      grupo_nome: i.grupo_nome,
      encerrado: !atuais.has(i.grupo_carteira_id),
      carteiras: i.carteiras.map((id) => codigos.get(id)).filter(Boolean),
      ...Object.fromEntries(PAPEIS.flatMap(({ papel, coluna }) => [
        [coluna, i[`${papel}_atual_id`]], [`${papel}_nome`, i[`${papel}_nome`]], [`${papel}_matricula`, i[`${papel}_matricula`]],
      ])),
      share_historico: i.share_historico,
      share_tamanho: i.share_tamanho,
      share_final: i.share_final,
      share_saldo: i.share_saldo,
      share_associados: i.share_associados,
      inadimplencia: i.inadimplencia,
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

// Grava os meses ajustados. A trava de alçada do produto (v2.2; produto sem trava = ajuste livre) bloqueia o
// salvamento; a soma zero é exigida apenas no envio/validação (o rascunho pode ficar com saldo).
export async function salvarDistribuicao(db, distId, itensEntrada, { usuario = null } = {}) {
  const dist = await db.get('SELECT * FROM distribuicoes WHERE id = ?', distId);
  if (!dist) throw new ErroNegocio(404, 'Distribuição não encontrada.');
  const edicao = await exigirEdicao(db, dist.ano_ciclo, dist.filial_id, usuario);
  if (!Array.isArray(itensEntrada) || !itensEntrada.length) throw new ErroNegocio(400, 'Nenhum item enviado.');
  await obterCiclo(db, dist.ano_ciclo);
  const produto = await db.get('SELECT * FROM produtos WHERE id = ?', dist.produto_id);
  const passo = passoDaUnidade(produto.unidade_medida);
  const negativos = aceitaNegativo(produto);
  const limite = limiteAlcada(produto);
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
    if (meses.slice(0, dist.mes_inicio - 1).some((v, m) => v !== item.ajustados[m])) {
      throw new ErroNegocio(422, `Grupo ${item.grupo_nome}: os meses até ${MESES[dist.mes_inicio - 2]} já foram pactuados e não podem mudar `
        + `(distribuição repactuada a partir de ${MESES[dist.mes_inicio - 1]}).`);
    }
    // Janela de ajuste do mês M (v2.3): os meses anteriores a M ficam como estão.
    if (meses.slice(0, edicao.mesMinimo - 1).some((v, m) => v !== item.ajustados[m])) {
      throw new ErroNegocio(422, `Grupo ${item.grupo_nome}: na janela de ajuste de ${mesPorExtenso(edicao.mesMinimo)}, só ${mesPorExtenso(edicao.mesMinimo)} `
        + `e os meses seguintes podem mudar (até ${mesPorExtenso(edicao.mesMinimo - 1)} ficam como estão).`);
    }
    const anual = soma(meses);
    if (violaLimite(anual, item.meta_sugerida_anual, limite)) {
      violacoes.push({ grupo: item.grupo_nome, sugerido: item.meta_sugerida_anual, ajustado: anual });
    }
  }
  if (violacoes.length) {
    throw new ErroNegocio(422, `${violacoes.length} grupo(s) excedem a alçada de ±${limite / 100}% do produto ${produto.codigo} sobre a meta sugerida.`, violacoes);
  }

  await transacao(db, async () => {
    await registrarAjusteDaJanela(db, dist, edicao, usuario);
    for (const entrada of itensEntrada) {
      const item = itens.get(entrada.grupo_id);
      for (const [m, v] of entrada.meses.entries()) {
        await db.run('UPDATE distribuicao_mensal SET valor_ajustado = ? WHERE item_id = ? AND mes = ?', v, item.id, m + 1);
      }
    }
    await db.run('UPDATE distribuicoes SET atualizada_em = ? WHERE id = ?', agora(), distId);
  });
  return situacaoDistribuicao(db, dist, limite);
}

// Totais e pendências de uma distribuição gravada. `limite` = trava de alçada do produto (null = sem trava).
async function situacaoDistribuicao(db, dist, limite) {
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
    violacoes: linhas.filter((l) => violaLimite(l.ajustado, l.sugerido, limite)).length,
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
      p.codigo AS produto_codigo, p.nome AS produto_nome, p.unidade_medida, p.natureza_meta, p.respeita_alcada, p.percentual_alcada_bp
    FROM metas_matriz m JOIN segmentos s ON s.id = m.segmento_id JOIN produtos p ON p.id = m.produto_id
    WHERE m.ano_ciclo = ? AND m.filial_id = ? ORDER BY s.nome, p.nome`, ano, filialId);

  const pares = [];
  for (const m of metas) {
    const par = {
      segmento_id: m.segmento_id, segmento_codigo: m.segmento_codigo, segmento_nome: m.segmento_nome,
      produto_id: m.produto_id, produto_codigo: m.produto_codigo, produto_nome: m.produto_nome,
      unidade_medida: m.unidade_medida, natureza_meta: m.natureza_meta, alcada_bp: limiteAlcada(m),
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
      Object.assign(par, await situacaoDistribuicao(db, dist, par.alcada_bp));
      const { estrutural } = await motivosDesatualizacao(db, dist, await itensComMeses(db, dist.id), m, m.unidade_medida);
      par.desatualizada = estrutural;
    } else if (!par.erro) {
      par.erro = 'Distribuição não gerada.';
    }
    pares.push(par);
  }

  const pendencias = [];
  if (!pares.length) pendencias.push('Não há metas da Matriz para esta agência no ciclo.');
  for (const s of await segmentosSemGrupo(db, filialId)) {
    pendencias.push(`${s.segmento_nome}: a agência não tem grupo ativo com carteira ativa neste segmento atendido. Ajuste os grupos ou retire o segmento do cadastro da agência.`);
  }
  for (const p of pares) {
    const nome = `${p.segmento_nome} · ${p.produto_nome}`;
    if (p.erro) pendencias.push(`${nome}: ${p.erro}`);
    else {
      if (p.delta !== 0) pendencias.push(`${nome}: ${p.delta > 0 ? 'saldo a distribuir' : 'excedente'} de ${formatarComUnidade(Math.abs(p.delta), p.unidade_medida)}.`);
      if (p.violacoes) pendencias.push(`${nome}: ${p.violacoes} grupo(s) fora da alçada.`);
      if (p.desatualizada) pendencias.push(`${nome}: estrutura de grupos e carteiras mudou — regere a sugestão ou repactue a partir do mês da mudança.`);
    }
  }
  const semPendencias = pendencias.length === 0;
  const validacaoGrdObrigatoria = Number(ciclo.validacao_grd_obrigatoria ?? 0) === 1;
  return {
    ano, filial, grd, ciclo, fluxo, pares, pendencias,
    calendario: await situacaoDoCiclo(db, ano),
    eventos: await eventosDaFilial(db, ano, filialId),
    validacao_grd_obrigatoria: validacaoGrdObrigatoria,
    pode_enviar: fluxo.status === 'RASCUNHO' && semPendencias && Boolean(grd),
    pode_validar: fluxo.status !== 'VALIDADA' && semPendencias,
    // v2.4: validação na própria agência, sem o GRD (só no rascunho e se o ciclo não exige o GRD; não precisa de GRD).
    pode_validar_agencia: fluxo.status === 'RASCUNHO' && semPendencias && !validacaoGrdObrigatoria,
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
  await transacao(db, () => gravarFluxo(db, ano, filialId, { status: 'VALIDADA', validado_em: agora(), validado_por: usuario, validado_pela: 'GRD' }, 'VALIDAR', usuario,
    direto ? 'Validada sem envio da agência (rascunho).' : null));
  return resumoFilial(db, ano, filialId);
}

// Agência: valida a própria distribuição sem enviar ao GRD (v2.4). Só no rascunho e se o ciclo não exige o GRD.
export async function validarNaAgencia(db, ano, filialId, usuario = null) {
  const resumo = await resumoFilial(db, ano, filialId);
  if (resumo.validacao_grd_obrigatoria) {
    throw new ErroNegocio(409, `No ciclo ${ano} a validação do GRD é obrigatória: envie a distribuição para o GRD.`);
  }
  if (resumo.fluxo.status === 'VALIDADA') throw new ErroNegocio(409, 'A distribuição desta agência já está validada neste ciclo.');
  if (resumo.fluxo.status === 'ENVIADA') throw new ErroNegocio(409, 'A distribuição foi enviada para o GRD: aguarde a validação ou a devolução.');
  exigirSemPendencias(resumo, 'validada');
  await transacao(db, () => gravarFluxo(db, ano, filialId, { status: 'VALIDADA', validado_em: agora(), validado_por: usuario, validado_pela: 'AGENCIA' },
    'VALIDAR', usuario, 'Validada pela agência, sem validação do GRD.'));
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
    { status: 'RASCUNHO', enviado_em: null, enviado_por: null, validado_em: null, validado_por: null, validado_pela: null }, 'REABRIR', usuario,
    String(motivo ?? '').trim().slice(0, 1000) || null));
  return resumoFilial(db, ano, filialId);
}

// ---------------------------------------------------------------- Metas da Matriz

// Exclui a meta e a distribuição do par. Só com a agência em rascunho no ciclo.
export async function excluirMeta(db, id) {
  const meta = await db.get('SELECT * FROM metas_matriz WHERE id = ?', id);
  if (!meta) throw new ErroNegocio(404, 'Meta não encontrada.');
  if ((await fluxoDaFilial(db, meta.ano_ciclo, meta.filial_id)).status !== 'RASCUNHO') {
    throw new ErroNegocio(409, 'A distribuição desta agência foi enviada ou validada neste ciclo: a meta não pode ser excluída.');
  }
  await transacao(db, async () => {
    await db.run('DELETE FROM distribuicoes WHERE ano_ciclo = ? AND filial_id = ? AND segmento_id = ? AND produto_id = ?',
      meta.ano_ciclo, meta.filial_id, meta.segmento_id, meta.produto_id);
    await db.run('DELETE FROM metas_matriz WHERE id = ?', meta.id);
  });
}

// Exclusão em massa (v2.3): cada meta em separado (savepoint próprio); as que não puderem sair voltam com o motivo.
export async function excluirMetasEmLote(db, ids) {
  if (!Array.isArray(ids) || !ids.length) throw new ErroNegocio(422, 'Selecione ao menos uma meta.');
  if (ids.length > 20000) throw new ErroNegocio(413, 'Selecione no máximo 20.000 metas por vez.');
  const unicos = [...new Set(ids.map(Number))];
  if (unicos.some((id) => !Number.isSafeInteger(id) || id <= 0)) throw new ErroNegocio(422, 'Lista de metas inválida.');
  let concluidos = 0;
  const falhas = [];
  for (const id of unicos) {
    try {
      await excluirMeta(db, id);
      concluidos++;
    } catch (e) {
      if (!(e instanceof ErroNegocio)) throw e;
      const m = await db.get(`SELECT f.codigo_filial, s.nome AS segmento, p.codigo AS produto FROM metas_matriz m
        JOIN filiais f ON f.id = m.filial_id JOIN segmentos s ON s.id = m.segmento_id JOIN produtos p ON p.id = m.produto_id WHERE m.id = ?`, id);
      falhas.push({ id, registro: m ? `${m.codigo_filial} · ${m.segmento} · ${m.produto}` : `#${id}`, mensagem: e.message });
    }
  }
  return { total: unicos.length, concluidos, falhas };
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

// Painel do ciclo, paginado (v2.1): o resumo de cada agência (resumoFilial) é caro, por isso só as agências da página
// são calculadas. Os totais de etapa do fluxo saem de uma consulta só, sobre todas as agências do filtro.
//  - `permitidas`: Set de ids das agências visíveis ao usuário, ou null para todas.
//  - `filiais` / `grds`: filtros (listas de ids; no GRD, 0 = agências sem GRD). Vazios = sem filtro.
export const POR_PAGINA_PAINEL = [10, 20, 50];
export async function painel(db, ano, permitidas = null, { pagina = 1, porPagina = 10, filiais: filtroFiliais = [], grds: filtroGrds = [] } = {}) {
  await obterCiclo(db, ano);
  if (!POR_PAGINA_PAINEL.includes(porPagina)) porPagina = POR_PAGINA_PAINEL[0];
  const doEscopo = (await db.all("SELECT * FROM filiais WHERE status = 'ATIVO' ORDER BY codigo_filial"))
    .filter((f) => !permitidas || permitidas.has(f.id));
  const grds = await db.all('SELECT id, matricula, nome FROM grds ORDER BY nome');
  const opcoes = {
    filiais: doEscopo.map((f) => ({ id: f.id, codigo_filial: f.codigo_filial, nome: f.nome, grd_id: f.grd_id })),
    grds: grds.filter((g) => doEscopo.some((f) => f.grd_id === g.id)),
    sem_grd: doEscopo.some((f) => !f.grd_id),
  };
  const selFiliais = new Set(filtroFiliais);
  const selGrds = new Set(filtroGrds);
  const filtradas = doEscopo.filter((f) => (!selFiliais.size || selFiliais.has(f.id)) && (!selGrds.size || selGrds.has(f.grd_id ?? 0)));

  const etapas = new Map((await db.all('SELECT filial_id, status FROM fluxo_filial WHERE ano_ciclo = ?', ano)).map((l) => [l.filial_id, l.status]));
  const paginas = Math.max(1, Math.ceil(filtradas.length / porPagina));
  pagina = Math.min(Math.max(1, pagina), paginas);

  const linhas = [];
  for (const f of filtradas.slice((pagina - 1) * porPagina, pagina * porPagina)) {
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
  // Os indicadores do topo valem para todas as agências do filtro (v2.3), não só para a página: a contagem das
  // combinações sai depois das agências da página, que geram as distribuições ainda não abertas.
  const combinacoes = await contarCombinacoes(db, ano, filtradas.map((f) => f.id));
  const resumo = {
    agencias: filtradas.length,
    validadas: filtradas.filter((f) => etapas.get(f.id) === 'VALIDADA').length,
    enviadas: filtradas.filter((f) => etapas.get(f.id) === 'ENVIADA').length,
    ...combinacoes,
  };
  return { itens: linhas, pagina, por_pagina: porPagina, paginas, total: filtradas.length, resumo, opcoes, calendario: await situacaoDoCiclo(db, ano) };
}

// Agências do escopo do usuário que passam nos filtros do Painel (v2.3, para os indicadores de estrutura).
// Devolve null quando não há escopo nem filtro (todas).
export async function filiaisDoFiltro(db, permitidas = null, { filiais = [], grds = [] } = {}) {
  if (!permitidas && !filiais.length && !grds.length) return null;
  const selFiliais = new Set(filiais);
  const selGrds = new Set(grds);
  return new Set((await db.all('SELECT id, grd_id FROM filiais')).filter((f) => (!permitidas || permitidas.has(f.id))
    && (!selFiliais.size || selFiliais.has(f.id)) && (!selGrds.size || selGrds.has(f.grd_id ?? 0))).map((f) => f.id));
}

// Combinações Segmento × Produto com meta nas agências informadas e quantas estão fechadas, com o mesmo critério do
// cartão da agência (resumoFilial): soma igual à meta, nenhum grupo fora da trava do produto e estrutura sem mudança.
// Faz poucas consultas para todas as agências (o resumoFilial por agência é caro). Combinação sem distribuição gerada
// conta como aberta (`sem_distribuicao`): o resumoFilial a geraria ao abrir a agência.
export async function contarCombinacoes(db, ano, idsFiliais) {
  const alvo = new Set(idsFiliais);
  const vazio = { pares: 0, pares_fechados: 0, sem_distribuicao: 0 };
  if (!alvo.size) return vazio;
  const chave = (f, s, p) => `${f}|${s}|${p}`;
  const metas = (await db.all(`SELECT m.filial_id, m.segmento_id, m.produto_id, m.valor_meta_anual, p.respeita_alcada, p.percentual_alcada_bp
    FROM metas_matriz m JOIN produtos p ON p.id = m.produto_id WHERE m.ano_ciclo = ?`, ano)).filter((m) => alvo.has(m.filial_id));
  const dists = new Map((await db.all('SELECT id, filial_id, segmento_id, produto_id, mes_inicio FROM distribuicoes WHERE ano_ciclo = ?', ano))
    .filter((d) => alvo.has(d.filial_id)).map((d) => [chave(d.filial_id, d.segmento_id, d.produto_id), d]));
  const itens = new Map();
  for (const i of await db.all(`SELECT i.distribuicao_id, i.grupo_carteira_id, i.carteiras_json, i.meta_sugerida_anual AS sugerido,
      SUM(m.valor_ajustado) AS ajustado,
      SUM(CASE WHEN m.mes >= d.mes_inicio AND m.valor_ajustado <> 0 THEN 1 ELSE 0 END) AS meses_abertos_com_valor
    FROM distribuicoes d JOIN distribuicao_itens i ON i.distribuicao_id = d.id JOIN distribuicao_mensal m ON m.item_id = i.id
    WHERE d.ano_ciclo = ? GROUP BY i.id, i.distribuicao_id, i.grupo_carteira_id, i.carteiras_json, i.meta_sugerida_anual`, ano)) {
    if (!itens.has(i.distribuicao_id)) itens.set(i.distribuicao_id, []);
    itens.get(i.distribuicao_id).push(i);
  }
  // Composição atual dos grupos (como gruposDoPar): grupos ativos com carteiras ativas, por agência e segmento.
  const atuais = new Map();
  for (const c of await db.all(`SELECT g.id AS grupo_id, g.filial_id, g.segmento_id, c.id AS carteira_id FROM grupos_carteira g
    JOIN carteiras c ON c.grupo_carteira_id = g.id WHERE g.status = 'ATIVO' AND c.status = 'ATIVO'`)) {
    if (!alvo.has(c.filial_id)) continue;
    const k = `${c.filial_id}|${c.segmento_id}`;
    if (!atuais.has(k)) atuais.set(k, new Map());
    const grupos = atuais.get(k);
    if (!grupos.has(c.grupo_id)) grupos.set(c.grupo_id, []);
    grupos.get(c.grupo_id).push(c.carteira_id);
  }
  const ordenar = (ids) => [...ids].map(Number).sort((a, b) => a - b).join(',');

  let fechados = 0;
  let semDistribuicao = 0;
  for (const m of metas) {
    const dist = dists.get(chave(m.filial_id, m.segmento_id, m.produto_id));
    if (!dist) { semDistribuicao++; continue; }
    const linhas = itens.get(dist.id) ?? [];
    const limite = limiteAlcada(m);
    if (soma(linhas.map((l) => Number(l.ajustado))) !== m.valor_meta_anual) continue;
    if (linhas.some((l) => violaLimite(Number(l.ajustado), l.sugerido, limite))) continue;
    const grupos = atuais.get(`${m.filial_id}|${m.segmento_id}`) ?? new Map();
    const naDistribuicao = new Map(linhas.map((l) => [l.grupo_carteira_id, l]));
    const encerrado = (l) => dist.mes_inicio > 1 && Number(l.meses_abertos_com_valor) === 0;
    const estrutural = [...grupos.keys()].some((id) => !naDistribuicao.has(id))
      || linhas.some((l) => !grupos.has(l.grupo_carteira_id) && !encerrado(l))
      || linhas.some((l) => grupos.has(l.grupo_carteira_id) && ordenar(grupos.get(l.grupo_carteira_id)) !== ordenar(JSON.parse(l.carteiras_json)));
    if (!estrutural) fechados++;
  }
  return { pares: metas.length, pares_fechados: fechados, sem_distribuicao: semDistribuicao };
}
