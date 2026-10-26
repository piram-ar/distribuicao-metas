import { ErroNegocio } from './erros.js';
import { transacao } from './db.js';
import {
  calcularShares, calcularSazonalidade, sugerirDistribuicao, violaLimite, passoDaUnidade, somarAnoMes, soma,
} from '../shared/engine.js';
import { formatarComUnidade } from '../shared/numeros.js';

const agora = () => new Date().toISOString();

export function obterCiclo(db, ano) {
  const ciclo = db.prepare('SELECT * FROM ciclos WHERE ano = ?').get(ano);
  if (!ciclo) throw new ErroNegocio(404, `Ciclo ${ano} não cadastrado.`);
  return ciclo;
}

export function homologacaoDaFilial(db, ano, filialId) {
  return db.prepare('SELECT * FROM homologacoes WHERE ano_ciclo = ? AND filial_id = ?').get(ano, filialId) || null;
}

function exigirFilialAberta(db, ano, filialId) {
  if (homologacaoDaFilial(db, ano, filialId)) {
    throw new ErroNegocio(409, 'A distribuição desta filial já foi homologada. Reabra a filial para alterar.');
  }
}

function buscarMeta(db, ano, filialId, segmentoId, produtoId) {
  return db.prepare('SELECT * FROM metas_matriz WHERE ano_ciclo = ? AND filial_id = ? AND segmento_id = ? AND produto_id = ?')
    .get(ano, filialId, segmentoId, produtoId);
}

function buscarDistribuicao(db, ano, filialId, segmentoId, produtoId) {
  return db.prepare('SELECT * FROM distribuicoes WHERE ano_ciclo = ? AND filial_id = ? AND segmento_id = ? AND produto_id = ?')
    .get(ano, filialId, segmentoId, produtoId);
}

// Carteiras que recebem meta de um par Filial + Segmento: ativas, de grupos da filial.
function carteirasDoPar(db, filialId, segmentoId) {
  return db.prepare(`SELECT c.* FROM carteiras c JOIN grupos_carteira g ON g.id = c.grupo_carteira_id
    WHERE g.filial_id = ? AND c.segmento_id = ? AND c.status = 'ATIVO' ORDER BY c.codigo_carteira`).all(filialId, segmentoId);
}

// Motor de sugestão: calcula shares e sazonalidade e grava a distribuição em
// rascunho (ajustado = sugerido), substituindo a anterior do mesmo par.
export function gerarDistribuicao(db, ano, filialId, segmentoId, produtoId) {
  const ciclo = obterCiclo(db, ano);
  exigirFilialAberta(db, ano, filialId);
  const meta = buscarMeta(db, ano, filialId, segmentoId, produtoId);
  if (!meta) throw new ErroNegocio(404, 'Não há meta da Matriz para esta combinação de filial, segmento e produto.');
  const produto = db.prepare('SELECT * FROM produtos WHERE id = ?').get(produtoId);
  const carteiras = carteirasDoPar(db, filialId, segmentoId);
  if (!carteiras.length) throw new ErroNegocio(422, 'Não há carteiras ativas neste segmento da filial para receber a meta.');

  const coluna = produto.unidade_medida === 'QUANTIDADE' ? 'quantidade_realizada' : 'valor_realizado';
  const observacoes = [];
  const historico = new Map();
  const realizado12m = new Map();
  const medias = new Array(12).fill(0);

  const { ultimo } = db.prepare(`SELECT MAX(ano_mes) AS ultimo FROM historico_movimentacao
    WHERE filial_id = ? AND produto_id = ? AND ano_mes < ?`).get(filialId, produtoId, `${ano}-01`);
  if (ultimo) {
    const inicio = somarAnoMes(ultimo, -(ciclo.meses_historico - 1));
    const inicio12 = somarAnoMes(ultimo, -11);
    const ids = carteiras.map((c) => c.id);
    const linhas = db.prepare(`SELECT carteira_id, SUM(${coluna}) AS total,
        SUM(CASE WHEN ano_mes >= ? THEN ${coluna} ELSE 0 END) AS r12
      FROM historico_movimentacao
      WHERE produto_id = ? AND ano_mes BETWEEN ? AND ? AND carteira_id IN (${ids.map(() => '?').join(', ')})
      GROUP BY carteira_id`).all(inicio12, produtoId, inicio, ultimo, ...ids);
    for (const l of linhas) { historico.set(l.carteira_id, l.total); realizado12m.set(l.carteira_id, l.r12); }

    const porMes = db.prepare(`SELECT CAST(substr(ano_mes, 6, 2) AS INTEGER) AS mes, SUM(${coluna}) AS total,
        COUNT(DISTINCT ano_mes) AS meses
      FROM historico_movimentacao WHERE filial_id = ? AND produto_id = ? AND ano_mes BETWEEN ? AND ?
      GROUP BY mes`).all(filialId, produtoId, inicio, ultimo);
    for (const l of porMes) medias[l.mes - 1] = l.total / l.meses;
    observacoes.push(`Histórico considerado: ${inicio} a ${ultimo} (${ciclo.meses_historico} meses).`);
  } else {
    observacoes.push('Não há histórico de movimentação do produto na filial antes do ciclo.');
  }

  const ultimaPosicao = db.prepare('SELECT * FROM posicao_carteira WHERE carteira_id = ? ORDER BY data_base DESC LIMIT 1');
  const posicoes = carteiras.map((c) => ultimaPosicao.get(c.id));
  const datasBase = [...new Set(posicoes.filter(Boolean).map((p) => p.data_base))];
  if (datasBase.length) observacoes.push(`Posição de carteira (baseline) de ${datasBase.join(', ')}.`);
  const semPosicao = carteiras.filter((_, i) => !posicoes[i]).map((c) => c.codigo_carteira);
  if (semPosicao.length) observacoes.push(`Sem posição importada para ${semPosicao.join(', ')}: usados associados e potencial do cadastro.`);

  const entrada = carteiras.map((c, i) => ({
    historico: historico.get(c.id) || 0,
    associados: posicoes[i]?.qtd_associados ?? c.qtd_associados_ativos,
    volume: posicoes[i]?.volume_carteira_atual ?? c.potencial_financeiro_estimado,
    inadimplencia: posicoes[i]?.indice_inadimplencia ?? 0,
  }));
  if (entrada.some((e) => e.inadimplencia > 0)) observacoes.push('Participação por tamanho descontada pelo índice de inadimplência de cada carteira.');

  const { shares, semHistorico, semPosicao: semTamanho, pesosEfetivos } =
    calcularShares(entrada, ciclo.peso_historico_bp / 10000, ciclo.peso_tamanho_carteira_bp / 10000);
  if (semHistorico && ciclo.peso_historico_bp > 0) observacoes.push('Sem histórico positivo das carteiras no produto: índice calculado 100% pelo tamanho da carteira.');
  if (semTamanho && ciclo.peso_tamanho_carteira_bp > 0) observacoes.push('Sem associados/volume nas carteiras: índice calculado 100% pelo histórico.');
  if (semHistorico && semTamanho) observacoes.push('Sem histórico nem tamanho: meta dividida igualmente entre as carteiras.');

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

  return transacao(db, () => {
    db.prepare('DELETE FROM distribuicoes WHERE ano_ciclo = ? AND filial_id = ? AND segmento_id = ? AND produto_id = ?')
      .run(ano, filialId, segmentoId, produtoId);
    const distId = Number(db.prepare(`INSERT INTO distribuicoes
        (ano_ciclo, filial_id, segmento_id, produto_id, status, meta_anual_base, parametros_json, sazonalidade_json, observacoes_json, gerada_em)
        VALUES (?, ?, ?, ?, 'RASCUNHO', ?, ?, ?, ?, ?)`)
      .run(ano, filialId, segmentoId, produtoId, meta.valor_meta_anual, JSON.stringify(parametros),
        JSON.stringify(sazonalidade), JSON.stringify(observacoes), agora()).lastInsertRowid);
    const inserirItem = db.prepare(`INSERT INTO distribuicao_itens
      (distribuicao_id, carteira_id, gerente_id, share_historico, share_tamanho, share_final, realizado_12m, meta_sugerida_anual)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const inserirMes = db.prepare('INSERT INTO distribuicao_mensal (item_id, mes, valor_sugerido, valor_ajustado) VALUES (?, ?, ?, ?)');
    carteiras.forEach((c, i) => {
      const s = shares[i];
      const itemId = inserirItem.run(distId, c.id, c.gerente_id, s.H, s.P, s.S, realizado12m.get(c.id) || 0, sugestao[i].anual).lastInsertRowid;
      sugestao[i].meses.forEach((v, m) => inserirMes.run(itemId, m + 1, v, v));
    });
    return distId;
  });
}

function itensComMeses(db, distId) {
  const itens = db.prepare(`SELECT i.*, c.codigo_carteira, c.nome AS carteira_nome, c.grupo_carteira_id, g.nome AS grupo_nome,
      c.gerente_id AS gerente_atual_id, ge.nome AS gerente_nome, ge.matricula AS gerente_matricula
    FROM distribuicao_itens i
    JOIN carteiras c ON c.id = i.carteira_id
    JOIN grupos_carteira g ON g.id = c.grupo_carteira_id
    JOIN gerentes ge ON ge.id = i.gerente_id
    WHERE i.distribuicao_id = ? ORDER BY ge.nome, c.codigo_carteira`).all(distId);
  const meses = db.prepare(`SELECT m.* FROM distribuicao_mensal m JOIN distribuicao_itens i ON i.id = m.item_id
    WHERE i.distribuicao_id = ?`).all(distId);
  const porItem = new Map(itens.map((i) => [i.id, { sugeridos: new Array(12).fill(0), ajustados: new Array(12).fill(0) }]));
  for (const m of meses) {
    const alvo = porItem.get(m.item_id);
    alvo.sugeridos[m.mes - 1] = m.valor_sugerido;
    alvo.ajustados[m.mes - 1] = m.valor_ajustado;
  }
  return itens.map((i) => ({ ...i, ...porItem.get(i.id) }));
}

// Motivos pelos quais a sugestão gravada não reflete mais o cadastro/meta atuais.
function motivosDesatualizacao(db, dist, itens, meta, unidade) {
  const motivos = [];
  const atuais = new Set(carteirasDoPar(db, dist.filial_id, dist.segmento_id).map((c) => c.id));
  const naDistribuicao = new Set(itens.map((i) => i.carteira_id));
  const novas = [...atuais].filter((id) => !naDistribuicao.has(id)).length;
  const removidas = [...naDistribuicao].filter((id) => !atuais.has(id)).length;
  if (novas) motivos.push(`${novas} carteira(s) ativa(s) do segmento não constam da distribuição.`);
  if (removidas) motivos.push(`${removidas} carteira(s) da distribuição foram inativadas ou mudaram de grupo/segmento.`);
  const trocas = itens.filter((i) => i.gerente_atual_id !== i.gerente_id).length;
  if (trocas) motivos.push(`${trocas} carteira(s) mudaram de gerente após a geração.`);
  if (meta && meta.valor_meta_anual !== dist.meta_anual_base) {
    motivos.push(`A meta da Matriz mudou de ${formatarComUnidade(dist.meta_anual_base, unidade)} para ${formatarComUnidade(meta.valor_meta_anual, unidade)} após a geração.`);
  }
  return { motivos, estrutural: novas + removidas + trocas > 0 };
}

export function carregarDistribuicao(db, ano, filialId, segmentoId, produtoId) {
  const ciclo = obterCiclo(db, ano);
  let dist = buscarDistribuicao(db, ano, filialId, segmentoId, produtoId);
  if (!dist) {
    gerarDistribuicao(db, ano, filialId, segmentoId, produtoId);
    dist = buscarDistribuicao(db, ano, filialId, segmentoId, produtoId);
  }
  const meta = buscarMeta(db, ano, filialId, segmentoId, produtoId);
  const produto = db.prepare('SELECT * FROM produtos WHERE id = ?').get(produtoId);
  const itens = itensComMeses(db, dist.id);
  const homologacao = homologacaoDaFilial(db, ano, filialId);
  return {
    id: dist.id,
    status: dist.status,
    homologacao,
    ciclo,
    filial: db.prepare('SELECT * FROM filiais WHERE id = ?').get(filialId),
    segmento: db.prepare('SELECT * FROM segmentos WHERE id = ?').get(segmentoId),
    produto,
    meta_anual: meta ? meta.valor_meta_anual : 0,
    meta_anual_base: dist.meta_anual_base,
    parametros: JSON.parse(dist.parametros_json),
    sazonalidade: JSON.parse(dist.sazonalidade_json),
    observacoes: JSON.parse(dist.observacoes_json),
    gerada_em: dist.gerada_em,
    atualizada_em: dist.atualizada_em,
    desatualizacao: motivosDesatualizacao(db, dist, itens, meta, produto.unidade_medida),
    itens: itens.map((i) => ({
      item_id: i.id,
      carteira_id: i.carteira_id,
      codigo_carteira: i.codigo_carteira,
      carteira_nome: i.carteira_nome,
      grupo_id: i.grupo_carteira_id,
      grupo_nome: i.grupo_nome,
      gerente_id: i.gerente_id,
      gerente_nome: i.gerente_nome,
      gerente_matricula: i.gerente_matricula,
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

export function regerarDistribuicao(db, ano, filialId, segmentoId, produtoId) {
  gerarDistribuicao(db, ano, filialId, segmentoId, produtoId);
  return carregarDistribuicao(db, ano, filialId, segmentoId, produtoId);
}

// Grava os meses ajustados pelo gestor. A trava de alçada bloqueia o salvamento;
// a soma zero é exigida apenas na homologação (o rascunho pode ficar com saldo).
export function salvarDistribuicao(db, distId, itensEntrada) {
  const dist = db.prepare('SELECT * FROM distribuicoes WHERE id = ?').get(distId);
  if (!dist) throw new ErroNegocio(404, 'Distribuição não encontrada.');
  exigirFilialAberta(db, dist.ano_ciclo, dist.filial_id);
  if (!Array.isArray(itensEntrada) || !itensEntrada.length) throw new ErroNegocio(400, 'Nenhum item enviado.');
  const ciclo = obterCiclo(db, dist.ano_ciclo);
  const produto = db.prepare('SELECT * FROM produtos WHERE id = ?').get(dist.produto_id);
  const passo = passoDaUnidade(produto.unidade_medida);
  const itens = new Map(itensComMeses(db, distId).map((i) => [i.carteira_id, i]));

  const violacoes = [];
  for (const entrada of itensEntrada) {
    const item = itens.get(entrada.carteira_id);
    if (!item) throw new ErroNegocio(422, `Carteira ${entrada.carteira_id} não pertence a esta distribuição.`);
    const meses = entrada.meses;
    if (!Array.isArray(meses) || meses.length !== 12 || !meses.every(Number.isSafeInteger)) {
      throw new ErroNegocio(422, `Carteira ${item.codigo_carteira}: informe 12 valores mensais inteiros (escala ×100).`);
    }
    if (meses.some((v) => v % passo !== 0)) throw new ErroNegocio(422, `Carteira ${item.codigo_carteira}: produto medido em quantidade aceita apenas unidades inteiras.`);
    const anual = soma(meses);
    if (violaLimite(anual, item.meta_sugerida_anual, ciclo.percentual_max_variacao_gn_bp)) {
      violacoes.push({ carteira: item.codigo_carteira, sugerido: item.meta_sugerida_anual, ajustado: anual });
    }
  }
  if (violacoes.length) {
    throw new ErroNegocio(422, `${violacoes.length} carteira(s) excedem a alçada de ±${ciclo.percentual_max_variacao_gn_bp / 100}% sobre a meta sugerida.`, violacoes);
  }

  transacao(db, () => {
    const atualizar = db.prepare('UPDATE distribuicao_mensal SET valor_ajustado = ? WHERE item_id = ? AND mes = ?');
    for (const entrada of itensEntrada) {
      const item = itens.get(entrada.carteira_id);
      entrada.meses.forEach((v, m) => atualizar.run(v, item.id, m + 1));
    }
    db.prepare('UPDATE distribuicoes SET atualizada_em = ? WHERE id = ?').run(agora(), distId);
  });
  return situacaoDistribuicao(db, dist, ciclo);
}

// Totais e pendências de uma distribuição gravada.
function situacaoDistribuicao(db, dist, ciclo) {
  const meta = buscarMeta(db, dist.ano_ciclo, dist.filial_id, dist.segmento_id, dist.produto_id);
  const linhas = db.prepare(`SELECT i.carteira_id, i.gerente_id, i.meta_sugerida_anual AS sugerido, SUM(m.valor_ajustado) AS ajustado
    FROM distribuicao_itens i JOIN distribuicao_mensal m ON m.item_id = i.id
    WHERE i.distribuicao_id = ? GROUP BY i.id`).all(dist.id);
  const distribuido = soma(linhas.map((l) => l.ajustado));
  const metaAnual = meta ? meta.valor_meta_anual : 0;
  return {
    distribuicao_id: dist.id,
    meta: metaAnual,
    distribuido,
    delta: metaAnual - distribuido,
    violacoes: linhas.filter((l) => violaLimite(l.ajustado, l.sugerido, ciclo.percentual_max_variacao_gn_bp)).length,
    carteiras: linhas.length,
    status: dist.status,
    atualizada_em: dist.atualizada_em,
  };
}

// Visão da filial: todos os pares Segmento + Produto com meta, gerando sob demanda
// a sugestão dos pares ainda não abertos, e as pendências que impedem homologar.
export function resumoFilial(db, ano, filialId) {
  const ciclo = obterCiclo(db, ano);
  const filial = db.prepare('SELECT * FROM filiais WHERE id = ?').get(filialId);
  if (!filial) throw new ErroNegocio(404, 'Filial não encontrada.');
  const homologacao = homologacaoDaFilial(db, ano, filialId);
  const metas = db.prepare(`SELECT m.*, s.codigo AS segmento_codigo, s.nome AS segmento_nome,
      p.codigo AS produto_codigo, p.nome AS produto_nome, p.unidade_medida, p.natureza_meta
    FROM metas_matriz m JOIN segmentos s ON s.id = m.segmento_id JOIN produtos p ON p.id = m.produto_id
    WHERE m.ano_ciclo = ? AND m.filial_id = ? ORDER BY s.nome, p.nome`).all(ano, filialId);

  const pares = metas.map((m) => {
    const par = {
      segmento_id: m.segmento_id, segmento_codigo: m.segmento_codigo, segmento_nome: m.segmento_nome,
      produto_id: m.produto_id, produto_codigo: m.produto_codigo, produto_nome: m.produto_nome,
      unidade_medida: m.unidade_medida, natureza_meta: m.natureza_meta,
      meta: m.valor_meta_anual, distribuido: 0, delta: m.valor_meta_anual, violacoes: 0, erro: null, desatualizada: false,
    };
    let dist = buscarDistribuicao(db, ano, filialId, m.segmento_id, m.produto_id);
    if (!dist && !homologacao) {
      try {
        gerarDistribuicao(db, ano, filialId, m.segmento_id, m.produto_id);
        dist = buscarDistribuicao(db, ano, filialId, m.segmento_id, m.produto_id);
      } catch (e) {
        if (!(e instanceof ErroNegocio)) throw e;
        par.erro = e.message;
      }
    }
    if (dist) {
      Object.assign(par, situacaoDistribuicao(db, dist, ciclo));
      const { estrutural } = motivosDesatualizacao(db, dist, itensComMeses(db, dist.id), m, m.unidade_medida);
      par.desatualizada = estrutural;
    } else if (!par.erro) {
      par.erro = 'Distribuição não gerada.';
    }
    return par;
  });

  const pendencias = [];
  if (!pares.length) pendencias.push('Não há metas da Matriz para esta filial no ciclo.');
  for (const p of pares) {
    const nome = `${p.segmento_nome} · ${p.produto_nome}`;
    if (p.erro) pendencias.push(`${nome}: ${p.erro}`);
    else {
      if (p.delta !== 0) pendencias.push(`${nome}: ${p.delta > 0 ? 'saldo a distribuir' : 'excedente'} de ${formatarComUnidade(Math.abs(p.delta), p.unidade_medida)}.`);
      if (p.violacoes) pendencias.push(`${nome}: ${p.violacoes} carteira(s) fora da alçada.`);
      if (p.desatualizada) pendencias.push(`${nome}: estrutura de carteiras mudou — regere a sugestão.`);
    }
  }
  return {
    ano, filial, ciclo, homologacao, pares, pendencias,
    pode_homologar: !homologacao && pendencias.length === 0,
  };
}

export function homologarFilial(db, ano, filialId, usuario = null) {
  const resumo = resumoFilial(db, ano, filialId);
  if (resumo.homologacao) throw new ErroNegocio(409, 'A filial já está homologada neste ciclo.');
  if (!resumo.pode_homologar) throw new ErroNegocio(422, 'A distribuição possui pendências e não pode ser homologada.', resumo.pendencias);
  transacao(db, () => {
    db.prepare('INSERT INTO homologacoes (ano_ciclo, filial_id, homologado_em, homologado_por) VALUES (?, ?, ?, ?)').run(ano, filialId, agora(), usuario);
    db.prepare("UPDATE distribuicoes SET status = 'HOMOLOGADA' WHERE ano_ciclo = ? AND filial_id = ?").run(ano, filialId);
  });
  return resumoFilial(db, ano, filialId);
}

export function reabrirFilial(db, ano, filialId) {
  transacao(db, () => {
    const { changes } = db.prepare('DELETE FROM homologacoes WHERE ano_ciclo = ? AND filial_id = ?').run(ano, filialId);
    if (!changes) throw new ErroNegocio(409, 'A filial não está homologada neste ciclo.');
    db.prepare("UPDATE distribuicoes SET status = 'RASCUNHO' WHERE ano_ciclo = ? AND filial_id = ?").run(ano, filialId);
  });
  return resumoFilial(db, ano, filialId);
}

// Regera todas as sugestões em rascunho do ciclo (após mudança de pesos/curva).
export function regerarCiclo(db, ano) {
  obterCiclo(db, ano);
  const dists = db.prepare(`SELECT d.* FROM distribuicoes d
    WHERE d.ano_ciclo = ? AND d.status = 'RASCUNHO'
      AND NOT EXISTS (SELECT 1 FROM homologacoes h WHERE h.ano_ciclo = d.ano_ciclo AND h.filial_id = d.filial_id)`).all(ano);
  let regeradas = 0;
  const falhas = [];
  for (const d of dists) {
    try {
      gerarDistribuicao(db, ano, d.filial_id, d.segmento_id, d.produto_id);
      regeradas++;
    } catch (e) {
      if (!(e instanceof ErroNegocio)) throw e;
      falhas.push(e.message);
    }
  }
  return { regeradas, falhas };
}

// `permitidas`: Set de ids das filiais visíveis ao usuário, ou null para todas.
export function painel(db, ano, permitidas = null) {
  obterCiclo(db, ano);
  const filiais = db.prepare("SELECT * FROM filiais WHERE status = 'ATIVO' ORDER BY codigo_filial").all()
    .filter((f) => !permitidas || permitidas.has(f.id));
  return filiais.map((f) => {
    const r = resumoFilial(db, ano, f.id);
    return {
      filial: f,
      homologacao: r.homologacao,
      pares: r.pares.length,
      pares_fechados: r.pares.filter((p) => !p.erro && p.delta === 0 && !p.violacoes && !p.desatualizada).length,
      pendencias: r.pendencias,
      pode_homologar: r.pode_homologar,
    };
  });
}
