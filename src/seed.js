// Dados de exemplo: cooperativa com 2 agências (sob o mesmo GRD), 3 segmentos atendidos por elas e 1 administrativo,
// 5 gerentes de negócio,
// 2 assistentes e 2 promotores de negócios, 8 grupos de carteira, 15 carteiras (uma ainda sem grupo), 4 produtos mais os de
// referência (1 Associados, com meta; 15 e 22 extras), 24 meses de histórico (out/2024 a set/2026), posição por produto em
// 30/09/2026 (associados, inadimplência, crédito total e RDC; os produtos de fluxo ficam sem posição) e metas da Matriz
// para o ciclo 2027.
// Mais o ciclo 2026 em andamento (simulado), com trocas no meio do ano: ver simularCicloEmAndamento.
// Gerador pseudoaleatório com semente fixa.
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { abrirBanco, transacao } from './db.js';
import { registrarVinculo } from './vinculos.js';
import { resumoFilial, validarFilial, repactuarDistribuicao } from './mesa.js';
import { somarAnoMes } from '../shared/engine.js';
import { janelaPelaRegra } from '../shared/calendario.js';
import { PRODUTOS_REFERENCIA, CODIGO_ASSOCIADOS, CODIGO_INADIMPLENCIA, CODIGO_SALDO_CREDITO } from '../shared/produtos-referencia.js';

const TABELAS = [
  'distribuicao_versoes', 'distribuicao_mensal', 'distribuicao_itens', 'distribuicoes', 'fluxo_eventos', 'fluxo_filial', 'import_logs',
  'posicao_carteira', 'historico_movimentacao', 'metas_matriz', 'ciclo_janelas', 'ciclos', 'filial_segmentos',
  'vinculos_carteira_grupo', 'vinculos_grupo_gerente', 'vinculos_filial_grd',
  'vinculos_gerente_filial', 'vinculos_gerente_segmento', 'vinculos_gerente_situacao', 'vinculos_grd_situacao',
  ...['assistente', 'promotor'].flatMap((p) => ['grupo', 'filial', 'segmento', 'situacao']
    .map((v) => (v === 'grupo' ? `vinculos_grupo_${p}` : `vinculos_${p}_${v}`))),
  'carteiras', 'grupos_carteira', 'gerentes', 'assistentes', 'promotores', 'produtos', 'segmentos', 'filiais', 'grds',
];
// Início dos vínculos de exemplo: o começo do histórico importado.
const INICIO_VINCULOS = '2024-10-01';

export const ANO_CICLO_EXEMPLO = 2027;
// Ciclo do ano corrente dos dados de exemplo, já validado e com movimentações no meio do ano.
export const ANO_CICLO_ANDAMENTO = 2026;

export async function bancoVazio(db) {
  return (await db.get('SELECT COUNT(*) AS n FROM filiais')).n === 0;
}

function gerador(semente) {
  return () => {
    semente = (semente + 0x6d2b79f5) | 0;
    let t = Math.imul(semente ^ (semente >>> 15), 1 | semente);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Curvas sazonais de referência (Jan..Dez) por produto; o agro tem safra própria no crédito.
const SAZONALIDADE = {
  CRED: [0.85, 0.9, 1.1, 1.0, 1.0, 0.95, 1.0, 1.05, 1.0, 1.0, 1.1, 1.25],
  RDC: [1.3, 0.8, 0.9, 0.95, 0.9, 0.85, 0.9, 0.95, 0.9, 1.0, 1.15, 1.5],
  SEG: [0.8, 0.9, 1.0, 1.0, 1.1, 1.0, 0.95, 1.0, 1.05, 1.1, 1.1, 1.0],
  CONS: [0.9, 0.95, 1.05, 1.0, 1.0, 0.95, 1.0, 1.05, 1.0, 1.0, 1.05, 1.05],
};
const SAFRA_AGRO = [0.7, 0.7, 0.8, 0.9, 1.0, 1.1, 1.3, 1.4, 1.3, 1.1, 0.9, 0.8];

// Produção mensal por unidade de "tamanho" de carteira (centavos; seguro em apólices).
const BASE_MENSAL = {
  CRED: { PF: 38_000_000, PJ: 52_000_000, AG: 45_000_000 },
  RDC: { PF: 60_000_000, PJ: 90_000_000, AG: 140_000_000 },
  SEG: { PF: 22, PJ: 9, AG: 7 },
  CONS: { PF: 16_000_000, PJ: 12_000_000, AG: 21_000_000 },
};
const ASSOCIADOS = { PF: 900, PJ: 180, AG: 120 };
const VOLUME = { PF: 1_800_000_000, PJ: 2_500_000_000, AG: 4_000_000_000 };
const PREMIO_SEGURO = 54_000;

export async function popularSeed(db) {
  const rnd = gerador(20270101);
  const entre = (a, b) => a + (b - a) * rnd();

  await transacao(db, async () => {
    await db.exec('UPDATE usuarios SET grd_id = NULL');
    await db.exec('UPDATE grupos_carteira SET carteira_principal_id = NULL'); // referência circular com carteiras
    for (const t of TABELAS) await db.exec(`DELETE FROM ${t}`);
    const inserir = async (sql, ...params) => (await db.run(sql, ...params)).lastInsertRowid;
    const vincular = (tipo, dono, alvo) => registrarVinculo(db, tipo, dono, alvo, { inicio: INICIO_VINCULOS, usuario: 'dados de exemplo' });

    const grdSql = 'INSERT INTO grds (matricula, nome, email) VALUES (?, ?, ?)';
    const grd = {
      OESTE: await inserir(grdSql, '30101', 'Marcos Regional', 'marcos.regional@coop.exemplo'),
      NORTE: await inserir(grdSql, '30102', 'Luciana Regional', 'luciana.regional@coop.exemplo'),
    };
    for (const r of Object.values(grd)) await vincular('grd_situacao', r, 'ATIVO');
    const filialSql = 'INSERT INTO filiais (codigo_filial, nome, cidade_uf, porte) VALUES (?, ?, ?, ?)';
    const filial = {
      F1: await inserir(filialSql, '0101', 'Agência Centro', 'Cascavel/PR', 'PORTE_V'),
      F2: await inserir(filialSql, '0102', 'Agência Vale Norte', 'Toledo/PR', 'PORTE_III'),
    };
    for (const f of Object.values(filial)) await vincular('filial_grd', f, grd.OESTE);

    const segmentoSql = 'INSERT INTO segmentos (codigo, nome, descricao) VALUES (?, ?, ?)';
    const seg = {
      PF: await inserir(segmentoSql, 'PF-VAR', 'PF Varejo', 'Pessoas físicas com renda mensal até R$ 15 mil.'),
      PJ: await inserir(segmentoSql, 'PJ-MIC', 'PJ Micro', 'Microempresas e MEIs com faturamento anual até R$ 360 mil.'),
      AG: await inserir(segmentoSql, 'AGRO', 'Agronegócio', 'Produtores rurais e cooperados do agro.'),
    };
    // Segmento administrativo (v2.1): não é atendido nem exigido nas agências.
    await inserir('INSERT INTO segmentos (codigo, nome, descricao, administrativo) VALUES (?, ?, ?, 1)', 'ADM', 'Administrativo',
      'Carteiras administrativas (cobrança, encerramento, transferência).');
    // As duas agências atendem os três segmentos de negócio.
    for (const f of Object.values(filial)) {
      for (const sg of Object.values(seg)) await db.run('INSERT INTO filial_segmentos (filial_id, segmento_id) VALUES (?, ?)', f, sg);
    }
    const produtoSql = 'INSERT INTO produtos (codigo, nome, familia_produto, natureza_meta, unidade_medida) VALUES (?, ?, ?, ?, ?)';
    const prod = {
      CRED: await inserir(produtoSql, 'CRED-PES', 'Crédito Pessoal', 'CREDITO', 'FLUXO_PRODUCAO', 'MONETARIO'),
      RDC: await inserir(produtoSql, 'CAPT-RDC', 'Depósito a Prazo (RDC)', 'CAPTACAO', 'ESTOQUE_SALDO', 'MONETARIO'),
      SEG: await inserir(produtoSql, 'SEG-VIDA', 'Seguro de Vida', 'SEGUROS', 'FLUXO_PRODUCAO', 'QUANTIDADE'),
      CONS: await inserir(produtoSql, 'CONS-AUTO', 'Consórcio Auto', 'CONSORCIOS', 'FLUXO_PRODUCAO', 'MONETARIO'),
    };
    // Produtos de referência do cálculo (v2.0): 1 Associados (recebe meta), 15 e 22 extras (só posição).
    const referencia = {};
    for (const p of PRODUTOS_REFERENCIA) {
      referencia[p.codigo] = await inserir('INSERT INTO produtos (codigo, nome, familia_produto, natureza_meta, unidade_medida, extra) VALUES (?, ?, ?, ?, ?, ?)',
        p.codigo, p.nome, p.familia_produto, p.natureza_meta, p.unidade_medida, p.extra);
    }
    const ASSOC = referencia[CODIGO_ASSOCIADOS];
    const gerenteSql = 'INSERT INTO gerentes (matricula, nome, email, filial_id, segmento_principal_id) VALUES (?, ?, ?, ?, ?)';
    const gn = {
      ANA: await inserir(gerenteSql, '10234', 'Ana Ribeiro', 'ana.ribeiro@coop.exemplo', filial.F1, seg.PF),
      BRUNO: await inserir(gerenteSql, '10457', 'Bruno Tavares', 'bruno.tavares@coop.exemplo', filial.F1, seg.PJ),
      CARLA: await inserir(gerenteSql, '10589', 'Carla Menezes', 'carla.menezes@coop.exemplo', filial.F1, seg.AG),
      DIEGO: await inserir(gerenteSql, '20113', 'Diego Farias', 'diego.farias@coop.exemplo', filial.F2, seg.PF),
      ELISA: await inserir(gerenteSql, '20376', 'Elisa Kovalski', 'elisa.kovalski@coop.exemplo', filial.F2, seg.AG),
    };
    // Assistentes e promotores de negócios (v1.7): respondem por grupos junto com o gerente.
    const pessoaSql = (tabela) => `INSERT INTO ${tabela} (matricula, nome, email, filial_id, segmento_principal_id) VALUES (?, ?, ?, ?, ?)`;
    const an = {
      BRUNA: await inserir(pessoaSql('assistentes'), '20418', 'Bruna Alves', 'bruna.alves@coop.exemplo', filial.F1, seg.PF),
      GUSTAVO: await inserir(pessoaSql('assistentes'), '20533', 'Gustavo Prado', 'gustavo.prado@coop.exemplo', filial.F2, seg.PF),
    };
    const pn = {
      CAIO: await inserir(pessoaSql('promotores'), '40127', 'Caio Mendes', 'caio.mendes@coop.exemplo', filial.F1, seg.PF),
      HELENA: await inserir(pessoaSql('promotores'), '40285', 'Helena Duarte', 'helena.duarte@coop.exemplo', filial.F2, seg.AG),
    };
    for (const [papel, tabela, ids] of [['gerente', 'gerentes', gn], ['assistente', 'assistentes', an], ['promotor', 'promotores', pn]]) {
      for (const id of Object.values(ids)) {
        const p = await db.get(`SELECT filial_id, segmento_principal_id FROM ${tabela} WHERE id = ?`, id);
        await vincular(`${papel}_filial`, id, p.filial_id);
        await vincular(`${papel}_segmento`, id, p.segmento_principal_id);
        await vincular(`${papel}_situacao`, id, 'ATIVO');
      }
    }

    // Os responsáveis atuam sobre o grupo: [chave, nome, agência, segmento, gerente, assistente, promotor].
    const grupo = {};
    for (const [k, nome, f, s, g, a, p] of [
      ['F1PF', 'Varejo Urbano Centro', 'F1', 'PF', 'ANA', 'BRUNA', 'CAIO'],
      ['F1UN', 'Varejo Universitário', 'F1', 'PF', 'BRUNO', 'BRUNA', null],
      ['F1PJ', 'Empresas Centro', 'F1', 'PJ', 'BRUNO', null, null],
      ['F1AG', 'Agro Centro', 'F1', 'AG', 'CARLA', null, null],
      ['F2PF', 'Varejo Vale Norte', 'F2', 'PF', 'DIEGO', 'GUSTAVO', null],
      ['F2PJ', 'Empresas Vale Norte', 'F2', 'PJ', 'DIEGO', null, null],
      ['F2AI', 'Agroindústria Vale', 'F2', 'PJ', 'ELISA', null, null],
      ['F2AG', 'Agro Vale Norte', 'F2', 'AG', 'ELISA', null, 'HELENA'],
    ]) {
      grupo[k] = await inserir('INSERT INTO grupos_carteira (nome, filial_id, segmento_id) VALUES (?, ?, ?)', nome, filial[f], seg[s]);
      await vincular('grupo_gerente', grupo[k], gn[g]);
      if (a) await vincular('grupo_assistente', grupo[k], an[a]);
      if (p) await vincular('grupo_promotor', grupo[k], pn[p]);
    }

    // [código, nome, grupo, segmento, agência, tamanho relativo]
    const definicoes = [
      ['C0101-01', 'Varejo Centro I', 'F1PF', 'PF', 'F1', 1.25],
      ['C0101-02', 'Varejo Centro II', 'F1PF', 'PF', 'F1', 0.95],
      ['C0101-03', 'Varejo Universitário', 'F1UN', 'PF', 'F1', 0.6],
      ['C0101-04', 'Micro Comércio', 'F1PJ', 'PJ', 'F1', 1.1],
      ['C0101-05', 'Micro Serviços', 'F1PJ', 'PJ', 'F1', 0.85],
      ['C0101-06', 'Agro Grãos', 'F1AG', 'AG', 'F1', 1.3],
      ['C0101-07', 'Agro Pecuária', 'F1AG', 'AG', 'F1', 0.8],
      ['C0101-08', 'Agro Integrados', 'F1AG', 'AG', 'F1', 0.55],
      ['C0102-01', 'Varejo Vale I', 'F2PF', 'PF', 'F2', 1.0],
      ['C0102-02', 'Varejo Vale II', 'F2PF', 'PF', 'F2', 0.75],
      ['C0102-03', 'Micro Vale', 'F2PJ', 'PJ', 'F2', 0.9],
      ['C0102-04', 'PJ Agroindústria', 'F2AI', 'PJ', 'F2', 0.7],
      ['C0102-05', 'Agro Vale Grãos', 'F2AG', 'AG', 'F2', 1.15],
      ['C0102-06', 'Agro Vale Leite', 'F2AG', 'AG', 'F2', 0.65],
    ];

    const carteiraSql = 'INSERT INTO carteiras (codigo_carteira, nome, filial_id, segmento_id) VALUES (?, ?, ?, ?)';
    const historico = []; // gravado em lotes no fim (menos idas ao banco)
    const posicoes = [];
    // Posição por produto em 30/09/2026: associados (quantidade ×100), saldo de crédito total (55% do volume),
    // saldo inadimplente (índice sobre o crédito) e saldo do RDC (30% do volume). Fluxo (crédito pessoal, seguro e
    // consórcio) sem posição: na sugestão, o tamanho deles vem só dos associados.
    const posicionar = (carteiraId, associados, volume, indice) => {
      const credito = Math.round(volume * 0.55);
      posicoes.push(['2026-09-30', carteiraId, ASSOC, associados * 100], ['2026-09-30', carteiraId, referencia[CODIGO_SALDO_CREDITO], credito],
        ['2026-09-30', carteiraId, referencia[CODIGO_INADIMPLENCIA], Math.round(credito * indice)],
        ['2026-09-30', carteiraId, prod.RDC, Math.round(volume * 0.3)]);
    };

    const primeiroMes = '2024-10';
    const ultimos12 = new Set(Array.from({ length: 12 }, (_, i) => somarAnoMes(primeiroMes, 12 + i)));
    const realizado12m = new Map(); // "agência|segmento|produto" → soma da métrica da meta

    for (const [indice, [codigo, nome, g, s, f, tamanho]] of definicoes.entries()) {
      const associados = Math.round(ASSOCIADOS[s] * tamanho * entre(0.9, 1.1));
      const volume = Math.round((VOLUME[s] * tamanho * entre(0.85, 1.15)) / 100) * 100;
      const carteiraId = await inserir(carteiraSql, codigo, nome, filial[f], seg[s]);
      await vincular('carteira_grupo', carteiraId, grupo[g]);
      posicionar(carteiraId, associados, volume, Math.round(entre(0.005, 0.06) * 10000) / 10000);

      // Associados: entrada líquida mensal (sem sorteio, para não mudar a sequência dos demais dados).
      for (let t = 0; t < 24; t++) {
        const anoMes = somarAnoMes(primeiroMes, t);
        const novos = Math.max(0, Math.round(associados * 0.006 * (1 + 0.4 * Math.sin(t + indice))));
        historico.push([anoMes, filial[f], carteiraId, ASSOC, 0, novos * 100]);
        if (ultimos12.has(anoMes)) realizado12m.set(`${f}|${s}|ASSOC`, (realizado12m.get(`${f}|${s}|ASSOC`) || 0) + novos * 100);
      }

      for (const p of Object.keys(prod)) {
        const desempenho = entre(0.75, 1.3); // diferencia histórico de tamanho
        for (let t = 0; t < 24; t++) {
          const anoMes = somarAnoMes(primeiroMes, t);
          const mes = Number(anoMes.slice(5)) - 1;
          const curva = SAZONALIDADE[p][mes] * (p === 'CRED' && s === 'AG' ? SAFRA_AGRO[mes] : 1);
          const fator = BASE_MENSAL[p][s] * tamanho * desempenho * curva * (1 + 0.007 * t);
          let valor;
          let quantidade = 0;
          if (p === 'SEG') {
            const apolices = Math.max(0, Math.round(fator * entre(0.7, 1.3)));
            quantidade = apolices * 100;
            valor = apolices * PREMIO_SEGURO;
          } else if (p === 'RDC') {
            valor = Math.round(fator * entre(-0.2, 1.6)); // variação líquida pode ser negativa
          } else {
            valor = Math.round(fator * entre(p === 'CONS' ? 0.6 : 0.85, p === 'CONS' ? 1.4 : 1.15));
          }
          historico.push([anoMes, filial[f], carteiraId, prod[p], valor, quantidade]);
          if (ultimos12.has(anoMes)) {
            const k = `${f}|${s}|${p}`;
            realizado12m.set(k, (realizado12m.get(k) || 0) + (p === 'SEG' ? quantidade : valor));
          }
        }
      }
    }
    for (let i = 0; i < historico.length; i += 500) {
      const lote = historico.slice(i, i + 500);
      await db.run(`INSERT INTO historico_movimentacao (ano_mes, filial_id, carteira_id, produto_id, valor_realizado, quantidade_realizada)
        VALUES ${lote.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')}`, ...lote.flat());
    }

    // Carteira nova, cadastrada na agência e ainda não incluída em nenhum grupo.
    const nova = await inserir(carteiraSql, 'C0101-09', 'Varejo Centro III', filial.F1, seg.PF);
    posicionar(nova, 310, 380_000_000, 0.012);
    for (let i = 0; i < posicoes.length; i += 500) {
      const lote = posicoes.slice(i, i + 500);
      await db.run(`INSERT INTO posicao_carteira (data_base, carteira_id, produto_id, saldo) VALUES ${lote.map(() => '(?, ?, ?, ?)').join(', ')}`, ...lote.flat());
    }

    await db.run(`INSERT INTO ciclos (ano, peso_historico_bp, peso_tamanho_carteira_bp, curva_sazonalidade, meses_historico, atualizado_em)
      VALUES (?, 6000, 4000, 'HISTORICA', 24, ?)`, ANO_CICLO_EXEMPLO, new Date().toISOString());

    for (const f of Object.keys(filial)) {
      for (const s of Object.keys(seg)) {
        for (const p of Object.keys(prod)) {
          const base = realizado12m.get(`${f}|${s}|${p}`) || 0;
          const crescimento = entre(1.06, 1.15);
          const meta = p === 'SEG'
            ? Math.round((base * crescimento) / 100) * 100 // apólices inteiras
            : Math.round((Math.max(base, BASE_MENSAL[p][s] * 3) * crescimento) / 100_000) * 100_000; // R$ mil
          await db.run(`INSERT INTO metas_matriz (ano_ciclo, filial_id, segmento_id, produto_id, valor_meta_anual, importado_em)
            VALUES (?, ?, ?, ?, ?, ?)`, ANO_CICLO_EXEMPLO, filial[f], seg[s], prod[p], meta, new Date().toISOString());
        }
      }
    }
    // Meta de associados (produto 1): entrada líquida dos últimos 12 meses com crescimento, em associados inteiros.
    for (const f of Object.keys(filial)) {
      for (const s of Object.keys(seg)) {
        const base = realizado12m.get(`${f}|${s}|ASSOC`) || 0;
        const meta = Math.max(Math.round((base * entre(1.05, 1.2)) / 100) * 100, 1200);
        await db.run(`INSERT INTO metas_matriz (ano_ciclo, filial_id, segmento_id, produto_id, valor_meta_anual, importado_em)
          VALUES (?, ?, ?, ?, ?, ?)`, ANO_CICLO_EXEMPLO, filial[f], seg[s], ASSOC, meta, new Date().toISOString());
      }
    }

    await simularCicloEmAndamento(db, { filial, seg, gn, an });
  });
}

// Ciclo 2026 em andamento (cenário simulado de meio de ano):
//  1. Metas da Matriz de 2026 (92% das de 2027), sugestão gerada com a estrutura do início do ano e validada pelo GRD.
//  2. 01/04/2026: a agência 0102 contrata a gerente Fernanda Lima, que assume o grupo Empresas Vale Norte do Diego.
//     A meta segue o grupo: não há repactuação, e o Power BI atribui a meta de abril em diante à Fernanda.
//  3. 01/07/2026: novo grupo Varejo Vale Digital (Diego, com o assistente Gustavo) recebe a carteira C0102-02, que sai
//     do Varejo Vale Norte. O planejamento repactua PF Varejo da 0102 a partir de julho: jan a jun ficam como
//     pactuados e o saldo é repartido entre os dois grupos. A agência 0102 volta para o rascunho (enviar e validar de novo).
//  4. Calendário (v2.3): distribuição de 15/12/2025 a 15/01/2026 e janelas mensais de ajuste do dia 20 ao penúltimo dia
//     de segunda a sexta do mês. O ciclo 2027 fica sem calendário (edição livre), para explorar a Mesa e para os testes.
async function simularCicloEmAndamento(db, { filial, seg, gn, an }) {
  const ano = ANO_CICLO_ANDAMENTO;
  const agora = new Date().toISOString();
  const em = (inicio) => ({ inicio, usuario: 'dados de exemplo' });
  await db.run(`INSERT INTO ciclos (ano, peso_historico_bp, peso_tamanho_carteira_bp, curva_sazonalidade, meses_historico,
      distribuicao_inicio, distribuicao_fim, atualizado_em)
    VALUES (?, 6000, 4000, 'HISTORICA', 12, ?, ?, ?)`, ano, `${ano - 1}-12-15`, `${ano}-01-15`, agora);
  for (let mes = 1; mes <= 12; mes++) {
    const j = janelaPelaRegra(ano, mes, 20, 2);
    await db.run(`INSERT INTO ciclo_janelas (ano_ciclo, mes, inicio, fim, observacao, atualizado_em, atualizado_por)
      VALUES (?, ?, ?, ?, NULL, ?, 'dados de exemplo')`, ano, mes, j.inicio, j.fim, agora);
  }
  await db.run(`INSERT INTO metas_matriz (ano_ciclo, filial_id, segmento_id, produto_id, valor_meta_anual, importado_em)
    SELECT ?, m.filial_id, m.segmento_id, m.produto_id,
      CASE WHEN p.unidade_medida = 'QUANTIDADE' THEN ROUND(m.valor_meta_anual * 0.92 / 100) * 100 ELSE ROUND(m.valor_meta_anual * 0.92 / 100000) * 100000 END, ?
    FROM metas_matriz m JOIN produtos p ON p.id = m.produto_id WHERE m.ano_ciclo = ?`, ano, agora, ANO_CICLO_EXEMPLO);
  for (const f of Object.values(filial)) {
    await resumoFilial(db, ano, f); // gera as sugestões com a estrutura de janeiro
    await validarFilial(db, ano, f, 'grd@exemplo.coop');
  }

  const fernanda = (await db.run('INSERT INTO gerentes (matricula, nome, email, filial_id, segmento_principal_id) VALUES (?, ?, ?, ?, ?)',
    '20641', 'Fernanda Lima', 'fernanda.lima@coop.exemplo', filial.F2, seg.PJ)).lastInsertRowid;
  await registrarVinculo(db, 'gerente_filial', fernanda, filial.F2, em('2026-04-01'));
  await registrarVinculo(db, 'gerente_segmento', fernanda, seg.PJ, em('2026-04-01'));
  await registrarVinculo(db, 'gerente_situacao', fernanda, 'ATIVO', em('2026-04-01'));
  const empresas = await db.get("SELECT id FROM grupos_carteira WHERE nome = 'Empresas Vale Norte'");
  await registrarVinculo(db, 'grupo_gerente', empresas.id, fernanda, em('2026-04-01'));

  const digital = (await db.run('INSERT INTO grupos_carteira (nome, filial_id, segmento_id) VALUES (?, ?, ?)',
    'Varejo Vale Digital', filial.F2, seg.PF)).lastInsertRowid;
  await registrarVinculo(db, 'grupo_gerente', digital, gn.DIEGO, em('2026-07-01'));
  await registrarVinculo(db, 'grupo_assistente', digital, an.GUSTAVO, em('2026-07-01'));
  const carteira = await db.get("SELECT id FROM carteiras WHERE codigo_carteira = 'C0102-02'");
  await registrarVinculo(db, 'carteira_grupo', carteira.id, digital, em('2026-07-01'));

  for (const { produto_id: produto } of await db.all('SELECT produto_id FROM metas_matriz WHERE ano_ciclo = ? AND filial_id = ? AND segmento_id = ?',
    ano, filial.F2, seg.PF)) {
    await repactuarDistribuicao(db, ano, filial.F2, seg.PF, produto, 7, {
      usuario: 'master@exemplo.coop', motivo: 'Novo grupo Varejo Vale Digital em 01/07/2026, com a carteira C0102-02 vinda do Varejo Vale Norte.',
    });
  }
}

// Usuários para testar os perfis no login simulado (desenvolvimento). Os vínculos com agências e
// GRD são refeitos pelo código/matrícula, pois a recarga recria os cadastros.
const USUARIOS_EXEMPLO = [
  ['admin@exemplo.coop', 'Administrador (exemplo)', 'ADMINISTRADOR', [], null],
  ['master@exemplo.coop', 'Patrícia Planejamento (master)', 'PLANEJADOR_MASTER', [], null],
  ['grd@exemplo.coop', 'Marcos Regional (GRD 0101 e 0102)', 'GRD', [], '30101'],
  ['agencia.0101@exemplo.coop', 'Rafael Centro (agência 0101)', 'PLANEJADOR_AGENCIA', ['0101'], null],
  ['agencia.0102@exemplo.coop', 'Juliana Vale Norte (agência 0102)', 'PLANEJADOR_AGENCIA', ['0102'], null],
];

export async function garantirUsuariosExemplo(db) {
  await transacao(db, async () => {
    for (const [login, nome, perfil, filiais, matriculaGrd] of USUARIOS_EXEMPLO) {
      let usuario = await db.get('SELECT id, grd_id FROM usuarios WHERE login = ?', login);
      const grd = matriculaGrd ? await db.get('SELECT id FROM grds WHERE matricula = ?', matriculaGrd) : null;
      if (!usuario) {
        const { lastInsertRowid } = await db.run('INSERT INTO usuarios (login, nome, perfil, grd_id, criado_em) VALUES (?, ?, ?, ?, ?)',
          login, nome, perfil, grd?.id ?? null, new Date().toISOString());
        usuario = { id: lastInsertRowid };
      } else if (grd && !usuario.grd_id) {
        await db.run('UPDATE usuarios SET grd_id = ? WHERE id = ?', grd.id, usuario.id);
      }
      if (await db.get('SELECT 1 FROM usuario_filiais WHERE usuario_id = ?', usuario.id)) continue;
      for (const codigo of filiais) {
        const filial = await db.get('SELECT id FROM filiais WHERE codigo_filial = ?', codigo);
        if (filial) await db.run('INSERT INTO usuario_filiais (usuario_id, filial_id) VALUES (?, ?)', usuario.id, filial.id);
      }
    }
  });
}

// Execução direta: `npm run seed` recria o banco com os dados de exemplo.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { carregarConfig } = await import('./config.js');
  const { banco, producao } = carregarConfig(raiz);
  if (producao) {
    console.error('Recusado: APP_ENV=production. O seed apaga o banco e carrega os dados de exemplo; use só em desenvolvimento.');
    process.exit(1);
  }
  const db = await abrirBanco(banco);
  await popularSeed(db);
  await db.fechar();
  console.log(`Banco ${banco.descricao} recriado com os dados de exemplo (ciclos 2026 e 2027).`);
}
