import { ErroNegocio } from './erros.js';
import { PAPEIS } from './entidades.js';

// Bases para análise no Power BI. Valores monetários saem em reais e quantidades em unidades
// (o banco guarda ×100). Vigências: início inclusivo, fim exclusivo (vazio = vínculo vigente).
// O realizado é atribuído ao grupo e aos responsáveis (gerente, assistente e promotor) vigentes no último dia de
// cada mês. `sql` pode ser uma função do banco, para os trechos que mudam entre SQLite e MySQL.

// Históricos de cada papel de responsável (ex.: vinculos_grupo_gerente, vinculos_gerente_agencia,
// vinculos_gerente_segmento, situacao_gerentes), com as colunas matricula_<papel> e <papel>.
const historicosDoPapel = ({ papel, tabela, coluna, rotulo, titulo }) => {
  const nome = rotulo.toLowerCase();
  const plural = titulo.toLowerCase().replace('negócio', 'negócios');
  const pessoa = `pe.matricula AS matricula_${papel}, pe.nome AS ${papel}`;
  return {
    [`vinculos_grupo_${papel}`]: {
      titulo: `Histórico: grupo de carteira → ${nome}`,
      descricao: `Quem foi o ${nome} de cada grupo em cada período (desempenho do grupo independente da pessoa e trajetória da pessoa).`,
      sql: `SELECT f.codigo_filial, f.nome AS agencia, s.codigo AS codigo_segmento, g.id AS id_grupo, g.nome AS grupo,
          ${pessoa}, v.inicio, v.fim, v.registrado_em, v.registrado_por
        FROM vinculos_grupo_${papel} v JOIN grupos_carteira g ON g.id = v.grupo_carteira_id JOIN ${tabela} pe ON pe.id = v.${coluna}
        JOIN filiais f ON f.id = g.filial_id LEFT JOIN segmentos s ON s.id = g.segmento_id
        ORDER BY f.codigo_filial, g.nome, v.inicio`,
    },
    [`vinculos_${papel}_agencia`]: {
      titulo: `Histórico: ${nome} → agência`,
      descricao: `Em qual agência cada ${papel} esteve em cada período (transferências entre agências).`,
      sql: `SELECT ${pessoa}, f.codigo_filial, f.nome AS agencia, v.inicio, v.fim, v.registrado_em, v.registrado_por
        FROM vinculos_${papel}_filial v JOIN ${tabela} pe ON pe.id = v.${coluna} JOIN filiais f ON f.id = v.filial_id
        ORDER BY pe.matricula, v.inicio`,
    },
    [`vinculos_${papel}_segmento`]: {
      titulo: `Histórico: ${nome} → segmento`,
      descricao: `Segmento principal de cada ${papel} em cada período.`,
      sql: `SELECT ${pessoa}, s.codigo AS codigo_segmento, s.nome AS segmento, v.inicio, v.fim, v.registrado_em, v.registrado_por
        FROM vinculos_${papel}_segmento v JOIN ${tabela} pe ON pe.id = v.${coluna} JOIN segmentos s ON s.id = v.segmento_id
        ORDER BY pe.matricula, v.inicio`,
    },
    [`situacao_${tabela}`]: {
      titulo: `Histórico: admissão e desligamento de ${plural}`,
      descricao: `Períodos de cada ${papel} como ativo ou desligado (o início de um período desligado é a data do desligamento).`,
      sql: `SELECT ${pessoa}, v.situacao, v.inicio, v.fim, v.registrado_em, v.registrado_por
        FROM vinculos_${papel}_situacao v JOIN ${tabela} pe ON pe.id = v.${coluna}
        ORDER BY pe.matricula, v.inicio`,
    },
  };
};

// Colunas matricula_<papel> e <papel> de cada responsável, a partir dos apelidos p_<papel>.
const colunasResponsaveis = PAPEIS.map(({ papel }) => `p_${papel}.matricula AS matricula_${papel}, p_${papel}.nome AS ${papel}`).join(', ');

export const EXPORTACOES = {
  vinculos_carteira_grupo: {
    titulo: 'Histórico: carteira → grupo de carteira',
    descricao: 'Por quais grupos cada carteira passou, com as datas de início e fim.',
    sql: `SELECT f.codigo_filial, f.nome AS agencia, c.codigo_carteira, c.nome AS carteira, s.codigo AS codigo_segmento,
        g.id AS id_grupo, g.nome AS grupo, v.inicio, v.fim, v.registrado_em, v.registrado_por
      FROM vinculos_carteira_grupo v JOIN carteiras c ON c.id = v.carteira_id JOIN grupos_carteira g ON g.id = v.grupo_carteira_id
      JOIN filiais f ON f.id = g.filial_id LEFT JOIN segmentos s ON s.id = g.segmento_id
      ORDER BY f.codigo_filial, c.codigo_carteira, v.inicio`,
  },
  vinculos_agencia_grd: {
    titulo: 'Histórico: agência → GRD',
    descricao: 'Qual GRD geriu cada agência em cada período.',
    sql: `SELECT f.codigo_filial, f.nome AS agencia, r.matricula AS matricula_grd, r.nome AS grd, v.inicio, v.fim, v.registrado_em, v.registrado_por
      FROM vinculos_filial_grd v JOIN filiais f ON f.id = v.filial_id JOIN grds r ON r.id = v.grd_id
      ORDER BY f.codigo_filial, v.inicio`,
  },
  ...Object.assign({}, ...PAPEIS.map(historicosDoPapel)),
  situacao_grds: {
    titulo: 'Histórico: admissão e desligamento de GRDs',
    descricao: 'Períodos de cada GRD como ativo ou desligado.',
    sql: `SELECT r.matricula AS matricula_grd, r.nome AS grd, v.situacao, v.inicio, v.fim, v.registrado_em, v.registrado_por
      FROM vinculos_grd_situacao v JOIN grds r ON r.id = v.grd_id
      ORDER BY r.matricula, v.inicio`,
  },
  realizado_grupo_mes: {
    titulo: 'Realizado mensal por grupo de carteira',
    descricao: 'Histórico importado por carteira, somado no grupo e nos responsáveis (gerente, assistente e promotor) vigentes em cada mês. Carteiras sem grupo no mês aparecem com o grupo vazio.',
    sql: (db, FIM_DO_MES = db.sql.fimDoMes('h.ano_mes')) => `SELECT h.ano_mes, f.codigo_filial, f.nome AS agencia, s.codigo AS codigo_segmento, g.id AS id_grupo, g.nome AS grupo,
        ${colunasResponsaveis}, p.codigo AS codigo_produto, p.nome AS produto,
        SUM(h.valor_realizado) / 100.0 AS valor_realizado, SUM(h.quantidade_realizada) / 100.0 AS quantidade_realizada,
        COUNT(DISTINCT h.carteira_id) AS carteiras
      FROM historico_movimentacao h
      JOIN filiais f ON f.id = h.filial_id JOIN produtos p ON p.id = h.produto_id
      LEFT JOIN vinculos_carteira_grupo vc ON vc.carteira_id = h.carteira_id AND vc.inicio <= ${FIM_DO_MES} AND (vc.fim IS NULL OR vc.fim > ${FIM_DO_MES})
      LEFT JOIN grupos_carteira g ON g.id = vc.grupo_carteira_id
      LEFT JOIN segmentos s ON s.id = g.segmento_id
      ${PAPEIS.map(({ papel, tabela, coluna }) => `LEFT JOIN vinculos_grupo_${papel} v_${papel} ON v_${papel}.grupo_carteira_id = g.id
        AND v_${papel}.inicio <= ${FIM_DO_MES} AND (v_${papel}.fim IS NULL OR v_${papel}.fim > ${FIM_DO_MES})
      LEFT JOIN ${tabela} p_${papel} ON p_${papel}.id = v_${papel}.${coluna}`).join('\n      ')}
      GROUP BY h.ano_mes, f.id, g.id, s.id, ${PAPEIS.map(({ papel }) => `p_${papel}.id`).join(', ')}, p.id
      ORDER BY h.ano_mes, f.codigo_filial, g.nome, p.codigo`,
  },
  metas_grupo_mes: {
    titulo: 'Metas mensais por grupo de carteira',
    descricao: 'Meta sugerida pelo modelo e meta ajustada de cada grupo, mês a mês, com os responsáveis (gerente, assistente e promotor) vigentes no último dia de cada mês, a versão da distribuição (repactuações) e a etapa do fluxo da agência no ciclo (validado_pela: AGENCIA, sem o GRD, ou GRD).',
    // A meta pertence ao grupo; quem responde por ela em cada mês vem do histórico, como no realizado.
    sql: (db, FIM_DO_MES = db.sql.fimDoMes("d.ano_ciclo || '-' || CASE WHEN m.mes < 10 THEN '0' ELSE '' END || m.mes")) => `SELECT d.ano_ciclo, m.mes,
        f.codigo_filial, f.nome AS agencia, s.codigo AS codigo_segmento, g.id AS id_grupo, g.nome AS grupo,
        ${colunasResponsaveis}, p.codigo AS codigo_produto, p.nome AS produto,
        m.valor_sugerido / 100.0 AS meta_sugerida, m.valor_ajustado / 100.0 AS meta_ajustada,
        d.versao, d.mes_inicio AS repactuada_desde_mes, CASE WHEN m.mes < d.mes_inicio THEN 'PACTUADO' ELSE 'VIGENTE' END AS periodo,
        COALESCE(ff.status, 'RASCUNHO') AS situacao, ff.validado_em, ff.validado_por, ff.validado_pela
      FROM distribuicao_mensal m JOIN distribuicao_itens i ON i.id = m.item_id JOIN distribuicoes d ON d.id = i.distribuicao_id
      JOIN grupos_carteira g ON g.id = i.grupo_carteira_id
      ${PAPEIS.map(({ papel, tabela, coluna }) => `LEFT JOIN vinculos_grupo_${papel} v_${papel} ON v_${papel}.grupo_carteira_id = g.id
        AND v_${papel}.inicio <= ${FIM_DO_MES} AND (v_${papel}.fim IS NULL OR v_${papel}.fim > ${FIM_DO_MES})
      LEFT JOIN ${tabela} p_${papel} ON p_${papel}.id = v_${papel}.${coluna}`).join('\n      ')}
      JOIN filiais f ON f.id = d.filial_id JOIN segmentos s ON s.id = d.segmento_id JOIN produtos p ON p.id = d.produto_id
      LEFT JOIN fluxo_filial ff ON ff.ano_ciclo = d.ano_ciclo AND ff.filial_id = d.filial_id
      WHERE d.ano_ciclo = ?
      ORDER BY f.codigo_filial, s.codigo, g.nome, p.codigo, m.mes`,
    porCiclo: true,
  },
  repactuacoes: {
    titulo: 'Repactuações de metas no ciclo',
    descricao: 'Cada repactuação de agência, segmento e produto: a partir de qual mês os valores foram refeitos, o motivo, quem fez e quando.',
    sql: `SELECT d.ano_ciclo, f.codigo_filial, f.nome AS agencia, s.codigo AS codigo_segmento, p.codigo AS codigo_produto, p.nome AS produto,
        v.versao, v.mes_inicio AS a_partir_do_mes, v.motivo, v.criada_em, v.criada_por
      FROM distribuicao_versoes v JOIN distribuicoes d ON d.id = v.distribuicao_id
      JOIN filiais f ON f.id = d.filial_id JOIN segmentos s ON s.id = d.segmento_id JOIN produtos p ON p.id = d.produto_id
      WHERE d.ano_ciclo = ?
      ORDER BY f.codigo_filial, s.codigo, p.codigo, v.versao`,
    porCiclo: true,
  },
  calendario_ciclo: {
    titulo: 'Calendário do ciclo',
    descricao: 'Janela de distribuição e janelas mensais de ajuste do ciclo (abertura e fechamento inclusivos; no ajuste do mês, ele e os seguintes podem mudar).',
    sql: `SELECT u.ano_ciclo, u.tipo, u.mes_referencia, u.abertura, u.fechamento, u.observacao FROM (
        SELECT ano AS ano_ciclo, 'DISTRIBUICAO' AS tipo, NULL AS mes_referencia, distribuicao_inicio AS abertura, distribuicao_fim AS fechamento,
          NULL AS observacao FROM ciclos WHERE distribuicao_inicio IS NOT NULL
        UNION ALL
        SELECT ano_ciclo, 'AJUSTE', mes, inicio, fim, observacao FROM ciclo_janelas) u
      WHERE u.ano_ciclo = ?
      ORDER BY u.abertura, u.tipo`,
    porCiclo: true,
  },
  pausas_ciclo: {
    titulo: 'Pausas do ciclo',
    descricao: 'Cada pausa do ciclo para manutenção (v2.4): início, retomada (vazia enquanto o ciclo está pausado), motivo e quem pausou e retomou.',
    sql: `SELECT ano_ciclo, inicio, fim AS retomada, motivo, pausado_por, retomado_por FROM ciclo_pausas
      WHERE ano_ciclo = ? ORDER BY inicio, id`,
    porCiclo: true,
  },
};

export function listarExportacoes() {
  return Object.entries(EXPORTACOES).map(([tipo, e]) => ({ tipo, titulo: e.titulo, descricao: e.descricao, porCiclo: Boolean(e.porCiclo) }));
}

export async function exportar(db, tipo, { ano = null } = {}) {
  const e = EXPORTACOES[tipo];
  if (!e) throw new ErroNegocio(404, `Exportação "${tipo}" desconhecida.`);
  const sql = typeof e.sql === 'function' ? e.sql(db) : e.sql;
  const { colunas, linhas } = e.porCiclo ? await db.consultar(sql, Number(ano)) : await db.consultar(sql);
  return { tipo, titulo: e.titulo, colunas, linhas: linhas.map((l) => colunas.map((c) => l[c])) };
}
