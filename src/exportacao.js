import { ErroNegocio } from './erros.js';

// Bases para análise no Power BI. Valores monetários saem em reais e quantidades em unidades
// (o banco guarda ×100). Vigências: início inclusivo, fim exclusivo (vazio = vínculo vigente).
// O realizado é atribuído ao grupo e ao gerente vigentes no último dia de cada mês.
const FIM_DO_MES = "date(h.ano_mes || '-01', '+1 month', '-1 day')";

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
  vinculos_grupo_gerente: {
    titulo: 'Histórico: grupo de carteira → gerente de negócios',
    descricao: 'Quem conduziu cada grupo em cada período (desempenho do grupo independente do gerente e trajetória do gerente).',
    sql: `SELECT f.codigo_filial, f.nome AS agencia, s.codigo AS codigo_segmento, g.id AS id_grupo, g.nome AS grupo,
        ge.matricula AS matricula_gerente, ge.nome AS gerente, v.inicio, v.fim, v.registrado_em, v.registrado_por
      FROM vinculos_grupo_gerente v JOIN grupos_carteira g ON g.id = v.grupo_carteira_id JOIN gerentes ge ON ge.id = v.gerente_id
      JOIN filiais f ON f.id = g.filial_id LEFT JOIN segmentos s ON s.id = g.segmento_id
      ORDER BY f.codigo_filial, g.nome, v.inicio`,
  },
  vinculos_agencia_grd: {
    titulo: 'Histórico: agência → GRD',
    descricao: 'Qual GRD geriu cada agência em cada período.',
    sql: `SELECT f.codigo_filial, f.nome AS agencia, r.matricula AS matricula_grd, r.nome AS grd, v.inicio, v.fim, v.registrado_em, v.registrado_por
      FROM vinculos_filial_grd v JOIN filiais f ON f.id = v.filial_id JOIN grds r ON r.id = v.grd_id
      ORDER BY f.codigo_filial, v.inicio`,
  },
  realizado_grupo_mes: {
    titulo: 'Realizado mensal por grupo de carteira',
    descricao: 'Histórico importado por carteira, somado no grupo e no gerente vigentes em cada mês. Carteiras sem grupo no mês aparecem com o grupo vazio.',
    sql: `SELECT h.ano_mes, f.codigo_filial, f.nome AS agencia, s.codigo AS codigo_segmento, g.id AS id_grupo, g.nome AS grupo,
        ge.matricula AS matricula_gerente, ge.nome AS gerente, p.codigo AS codigo_produto, p.nome AS produto,
        SUM(h.valor_realizado) / 100.0 AS valor_realizado, SUM(h.quantidade_realizada) / 100.0 AS quantidade_realizada,
        COUNT(DISTINCT h.carteira_id) AS carteiras
      FROM historico_movimentacao h
      JOIN filiais f ON f.id = h.filial_id JOIN produtos p ON p.id = h.produto_id
      LEFT JOIN vinculos_carteira_grupo vc ON vc.carteira_id = h.carteira_id AND vc.inicio <= ${FIM_DO_MES} AND (vc.fim IS NULL OR vc.fim > ${FIM_DO_MES})
      LEFT JOIN grupos_carteira g ON g.id = vc.grupo_carteira_id
      LEFT JOIN segmentos s ON s.id = g.segmento_id
      LEFT JOIN vinculos_grupo_gerente vg ON vg.grupo_carteira_id = g.id AND vg.inicio <= ${FIM_DO_MES} AND (vg.fim IS NULL OR vg.fim > ${FIM_DO_MES})
      LEFT JOIN gerentes ge ON ge.id = vg.gerente_id
      GROUP BY h.ano_mes, f.id, g.id, ge.id, p.id
      ORDER BY h.ano_mes, f.codigo_filial, g.nome, p.codigo`,
  },
  metas_grupo_mes: {
    titulo: 'Metas mensais por grupo de carteira',
    descricao: 'Meta sugerida pelo modelo e meta ajustada de cada grupo, mês a mês, com a etapa do fluxo da agência no ciclo.',
    sql: `SELECT d.ano_ciclo, m.mes, f.codigo_filial, f.nome AS agencia, s.codigo AS codigo_segmento, g.id AS id_grupo, g.nome AS grupo,
        ge.matricula AS matricula_gerente, ge.nome AS gerente, p.codigo AS codigo_produto, p.nome AS produto,
        m.valor_sugerido / 100.0 AS meta_sugerida, m.valor_ajustado / 100.0 AS meta_ajustada,
        COALESCE(ff.status, 'RASCUNHO') AS situacao, ff.validado_em, ff.validado_por
      FROM distribuicao_mensal m JOIN distribuicao_itens i ON i.id = m.item_id JOIN distribuicoes d ON d.id = i.distribuicao_id
      JOIN grupos_carteira g ON g.id = i.grupo_carteira_id LEFT JOIN gerentes ge ON ge.id = i.gerente_id
      JOIN filiais f ON f.id = d.filial_id JOIN segmentos s ON s.id = d.segmento_id JOIN produtos p ON p.id = d.produto_id
      LEFT JOIN fluxo_filial ff ON ff.ano_ciclo = d.ano_ciclo AND ff.filial_id = d.filial_id
      WHERE d.ano_ciclo = ?
      ORDER BY f.codigo_filial, s.codigo, g.nome, p.codigo, m.mes`,
    porCiclo: true,
  },
};

export function listarExportacoes() {
  return Object.entries(EXPORTACOES).map(([tipo, e]) => ({ tipo, titulo: e.titulo, descricao: e.descricao, porCiclo: Boolean(e.porCiclo) }));
}

export function exportar(db, tipo, { ano = null } = {}) {
  const e = EXPORTACOES[tipo];
  if (!e) throw new ErroNegocio(404, `Exportação "${tipo}" desconhecida.`);
  const consulta = db.prepare(e.sql);
  const linhas = e.porCiclo ? consulta.all(Number(ano)) : consulta.all();
  // columns() existe a partir do Node 22.16; antes disso, os nomes vêm da primeira linha.
  const colunas = typeof consulta.columns === 'function' ? consulta.columns().map((c) => c.name) : Object.keys(linhas[0] ?? {});
  return { tipo, titulo: e.titulo, colunas, linhas: linhas.map((l) => colunas.map((c) => l[c])) };
}
