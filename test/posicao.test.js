// v2.0: posição da carteira por produto, produtos de referência (1 associados, 15 inadimplência, 22 crédito total),
// produto extra e o tamanho do grupo na sugestão.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bancoVazio, MYSQL } from './apoio.js';
import { abrirBanco } from '../src/db.js';
import { popularSeed, ANO_CICLO_EXEMPLO as ANO } from '../src/seed.js';
import * as mesa from '../src/mesa.js';
import * as cadastros from '../src/cadastros.js';
import { importar } from '../src/importacao.js';
import { soma } from '../shared/engine.js';

async function novoBanco() {
  const db = await bancoVazio();
  await popularSeed(db);
  return db;
}

const id = async (db, tabela, coluna, valor) => (await db.get(`SELECT id FROM ${tabela} WHERE ${coluna} = ?`, valor)).id;
const produto = (db, codigo) => db.get('SELECT * FROM produtos WHERE codigo = ?', codigo);

async function distribuicao(db, filial, segmento, codigoProduto) {
  const [f, s, p] = [await id(db, 'filiais', 'codigo_filial', filial), await id(db, 'segmentos', 'codigo', segmento), (await produto(db, codigoProduto)).id];
  await mesa.gerarDistribuicao(db, ANO, f, s, p);
  return { f, s, p, dist: await mesa.carregarDistribuicao(db, ANO, f, s, p) };
}

test('produto extra: fora das metas, não marcável com meta gravada; o produto 1 nunca é extra', async () => {
  const db = await novoBanco();
  const linha = (codigo) => [{ ano_ciclo: String(ANO), codigo_filial: '0101', codigo_segmento: 'PF-VAR', codigo_produto: codigo, valor_meta_anual: '1.000,00' }];
  const recusada = await importar(db, 'metas', linha('15'), { simular: true });
  assert.equal(recusada.validas, 0);
  assert.match(recusada.erros[0].mensagem, /produto extra/);
  assert.equal((await importar(db, 'metas', linha('1'), { simular: true })).validas, 1);

  const cred = await produto(db, 'CRED-PES');
  await assert.rejects(cadastros.atualizar(db, 'produtos', cred.id, { ...cred, extra: 1 }), /já tem metas ou distribuições/);
  const associados = await produto(db, '1');
  await assert.rejects(cadastros.atualizar(db, 'produtos', associados.id, { ...associados, extra: 1 }), /não pode ser produto extra/);
  // Produto novo, sem metas: pode ser extra (e a importação de cadastros aceita SIM/NAO).
  const r = await cadastros.importarCadastro(db, 'produtos', [{
    codigo: 'SALDO-POUP', nome: 'Saldo Poupança', familia_produto: 'CAPTACAO', natureza_meta: 'ESTOQUE_SALDO', unidade_medida: 'MONETARIO', extra: 'SIM',
  }], { simular: false });
  assert.equal(r.incluidas, 1);
  assert.equal((await produto(db, 'SALDO-POUP')).extra, 1);
  // A Mesa só tem os produtos com meta: nenhum extra.
  const { pares } = await mesa.resumoFilial(db, ANO, await id(db, 'filiais', 'codigo_filial', '0101'));
  assert.ok(!pares.some((p) => ['15', '22', 'SALDO-POUP'].includes(p.produto_codigo)));
  assert.ok(pares.some((p) => p.produto_codigo === '1'));
});

test('produtos 1, 15 e 22: não mudam de código, não são excluídos nem inativados', async () => {
  const db = await novoBanco();
  for (const codigo of ['1', '15', '22']) {
    const p = await produto(db, codigo);
    await assert.rejects(cadastros.atualizar(db, 'produtos', p.id, { ...p, codigo: `${codigo}-X` }), /cálculo da sugestão depende dele/);
    await assert.rejects(cadastros.atualizar(db, 'produtos', p.id, { ...p, status: 'INATIVO' }), /cálculo da sugestão depende dele/);
    await assert.rejects(cadastros.alterarStatus(db, 'produtos', p.id, 'INATIVO'), /cálculo da sugestão depende dele/);
    await assert.rejects(cadastros.excluir(db, 'produtos', p.id), /cálculo da sugestão depende dele/);
  }
  // O nome pode mudar.
  const p = await produto(db, '22');
  assert.equal((await cadastros.atualizar(db, 'produtos', p.id, { ...p, nome: 'Carteira de Crédito Total' })).nome, 'Carteira de Crédito Total');
});

test('importação de posição: layout por produto, validações e regravação da mesma chave', async () => {
  const db = await novoBanco();
  const linhas = [
    { data_base: '31/10/2026', codigo_carteira: 'C0101-01', codigo_produto: '1', saldo: '1.300' },
    { data_base: '31/10/2026', codigo_carteira: 'C0101-01', codigo_produto: '22', saldo: '10.000.000,00' },
    { data_base: '31/10/2026', codigo_carteira: 'C0101-01', codigo_produto: '15', saldo: '-5,00' }, // aviso: conta como zero
    { data_base: '31/10/2026', codigo_carteira: 'C0101-01', codigo_produto: '1', saldo: '12,5' }, // quantidade fracionada
    { data_base: '31/10/2026', codigo_carteira: 'XXX', codigo_produto: '1', saldo: '1' },
    { data_base: '31/10/2026', codigo_carteira: 'C0101-02', codigo_produto: 'NAO-EXISTE', saldo: '1' },
    { data_base: '2026-13-40', codigo_carteira: 'C0101-02', codigo_produto: '1', saldo: '1' },
  ];
  const r = await importar(db, 'posicao', linhas, { simular: false });
  assert.equal(r.validas, 3); // a linha 4 (mesma chave da 1) tem erro, então a 1 vale
  assert.equal(r.linhas_com_erro, 4); // linhas 4, 5, 6 e 7
  assert.ok(r.avisos.some((a) => /conta como zero/.test(a.mensagem)));
  assert.deepEqual(r.erros.map((e) => e.coluna).sort(), ['codigo_carteira', 'codigo_produto', 'data_base', 'saldo']);
  const carteira = await id(db, 'carteiras', 'codigo_carteira', 'C0101-01');
  const gravado = await db.get(`SELECT saldo FROM posicao_carteira WHERE carteira_id = ? AND data_base = '2026-10-31'
    AND produto_id = (SELECT id FROM produtos WHERE codigo = '1')`, carteira);
  assert.equal(gravado.saldo, 130_000);
  // Reimportar a mesma chave atualiza o saldo.
  await importar(db, 'posicao', [{ data_base: '2026-10-31', codigo_carteira: 'C0101-01', codigo_produto: '1', saldo: '1400' }], { simular: false });
  assert.equal((await db.get(`SELECT COUNT(*) AS n, MAX(saldo) AS s FROM posicao_carteira WHERE carteira_id = ? AND data_base = '2026-10-31'
    AND produto_id = (SELECT id FROM produtos WHERE codigo = '1')`, carteira)).s, 140_000);
  // O cadastro da carteira não é mais atualizado pela posição.
  assert.ok(!('qtd_associados_ativos' in await db.get('SELECT * FROM carteiras WHERE id = ?', carteira)));
});

test('sugestão: saldo do produto, associados e inadimplência 15 ÷ 22, com o peso associados × saldo do ciclo', async () => {
  const db = await novoBanco();
  await db.run('UPDATE ciclos SET peso_historico_bp = 0, peso_tamanho_carteira_bp = 10000, peso_associados_bp = 0 WHERE ano = ?', ANO);
  // PF Varejo da 0101 (estoque): 100% saldo do RDC.
  let { dist } = await distribuicao(db, '0101', 'PF-VAR', 'CAPT-RDC');
  const somaS = soma(dist.itens.map((i) => i.share_final));
  assert.ok(Math.abs(somaS - 1) < 1e-9);
  for (const i of dist.itens) {
    assert.ok(i.share_saldo > 0 && i.share_associados > 0 && i.inadimplencia > 0 && i.inadimplencia < 1);
  }
  assert.equal(dist.parametros.peso_associados_bp, 0);
  assert.equal(dist.parametros.pesos_efetivos.saldo, 1);
  assert.equal(dist.parametros.datas_base['CAPT-RDC'], '2026-09-30');
  assert.ok(dist.observacoes.some((o) => /produto 15 ÷ produto 22/.test(o)));
  // Conferência manual: P = saldo × (1 − inadimplência), normalizado.
  const base = dist.itens.map((i) => i.share_saldo * (1 - i.inadimplencia));
  dist.itens.forEach((i, k) => assert.ok(Math.abs(i.share_final - base[k] / soma(base)) < 1e-9));

  // 100% associados: o saldo não importa.
  await db.run('UPDATE ciclos SET peso_associados_bp = 10000 WHERE ano = ?', ANO);
  ({ dist } = await distribuicao(db, '0101', 'PF-VAR', 'CAPT-RDC'));
  const baseA = dist.itens.map((i) => i.share_associados * (1 - i.inadimplencia));
  dist.itens.forEach((i, k) => assert.ok(Math.abs(i.share_final - baseA[k] / soma(baseA)) < 1e-9));
});

test('sugestão: produto de fluxo sem posição vai pelos associados; carteira sem posição do produto entra com saldo zero', async () => {
  const db = await novoBanco();
  await db.run('UPDATE ciclos SET peso_historico_bp = 0, peso_tamanho_carteira_bp = 10000, peso_associados_bp = 2000 WHERE ano = ?', ANO);
  let { dist } = await distribuicao(db, '0101', 'PF-VAR', 'CRED-PES');
  assert.ok(dist.observacoes.some((o) => /Sem posição do produto CRED-PES nos grupos: tamanho calculado só pelos associados/.test(o)));
  assert.equal(dist.parametros.pesos_efetivos.associados, 1);
  for (const i of dist.itens) assert.equal(i.share_saldo, null);

  // Uma carteira do par sem posição de RDC: saldo zero, mas os associados continuam contando.
  const sem = await id(db, 'carteiras', 'codigo_carteira', 'C0101-03'); // único do grupo Varejo Universitário
  await db.run("DELETE FROM posicao_carteira WHERE carteira_id = ? AND produto_id = (SELECT id FROM produtos WHERE codigo = 'CAPT-RDC')", sem);
  ({ dist } = await distribuicao(db, '0101', 'PF-VAR', 'CAPT-RDC'));
  assert.ok(dist.observacoes.some((o) => /Sem posição do produto CAPT-RDC em C0101-03/.test(o)));
  const universitario = dist.itens.find((i) => i.grupo_nome === 'Varejo Universitário');
  assert.equal(universitario.share_saldo, 0);
  assert.ok(universitario.share_final > 0);

  // Data-base mais recente do produto, no banco todo: uma carga nova só com uma carteira deixa as outras com zero.
  await importar(db, 'posicao', [{ data_base: '2026-10-31', codigo_carteira: 'C0101-01', codigo_produto: 'CAPT-RDC', saldo: '1.000,00' }], { simular: false });
  ({ dist } = await distribuicao(db, '0101', 'PF-VAR', 'CAPT-RDC'));
  assert.equal(dist.parametros.datas_base['CAPT-RDC'], '2026-10-31');
  assert.equal(dist.itens.find((i) => i.grupo_nome === 'Varejo Urbano Centro').share_saldo, 1);
});

test('sugestão: o produto 1 distribui a própria meta; sem 15 ou 22 a inadimplência não entra', async () => {
  const db = await novoBanco();
  await db.run('UPDATE ciclos SET peso_historico_bp = 0, peso_tamanho_carteira_bp = 10000 WHERE ano = ?', ANO);
  const { dist } = await distribuicao(db, '0102', 'AGRO', '1');
  assert.equal(soma(dist.itens.map((i) => i.sugerido_anual)), dist.meta_anual_base);
  for (const i of dist.itens) assert.ok(Math.abs(i.share_saldo - i.share_associados) < 1e-12);
  assert.ok(dist.itens.every((i) => i.sugerido_anual % 100 === 0)); // associados inteiros

  await db.run("DELETE FROM posicao_carteira WHERE produto_id = (SELECT id FROM produtos WHERE codigo = '22')");
  const sem = await distribuicao(db, '0102', 'AGRO', '1');
  assert.ok(sem.dist.observacoes.some((o) => /Inadimplência não considerada/.test(o)));
  assert.ok(sem.dist.itens.every((i) => i.inadimplencia === 0));
});

test('painel: carteiras ativas sem posição de associados', async () => {
  const db = await novoBanco();
  assert.equal((await cadastros.pendenciasEstrutura(db)).carteiras_sem_associados.length, 0);
  await db.run("DELETE FROM posicao_carteira WHERE produto_id = (SELECT id FROM produtos WHERE codigo = '1') AND carteira_id = (SELECT id FROM carteiras WHERE codigo_carteira = 'C0102-01')");
  const { carteiras_sem_associados: lista } = await cadastros.pendenciasEstrutura(db);
  assert.deepEqual(lista.map((c) => c.codigo_carteira), ['C0102-01']);
});

// Banco da v1.9 (esquema 6): posição antiga, carteira com associados e potencial, e um produto 15 com meta (conflito).
test('migração da v1.9: posições descartadas, carteira sem as colunas e produtos de referência', { skip: MYSQL ? 'migração do arquivo SQLite' : false }, async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const arquivo = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'metas-v19-')), 'v19.db');
  // Parte de um banco atual e volta ao formato da v1.9.
  const atual = await abrirBanco(arquivo);
  await popularSeed(atual);
  await atual.fechar();
  const con = new DatabaseSync(arquivo);
  con.exec(`PRAGMA foreign_keys = OFF;
    DROP TABLE posicao_carteira;
    CREATE TABLE posicao_carteira (id INTEGER PRIMARY KEY, data_base TEXT NOT NULL, carteira_id INTEGER NOT NULL, segmento_id INTEGER NOT NULL,
      qtd_associados INTEGER NOT NULL, volume_carteira_atual INTEGER NOT NULL, indice_inadimplencia REAL, UNIQUE (data_base, carteira_id));
    INSERT INTO posicao_carteira (data_base, carteira_id, segmento_id, qtd_associados, volume_carteira_atual)
      SELECT '2026-09-30', id, segmento_id, 100, 1000 FROM carteiras;
    ALTER TABLE carteiras ADD COLUMN qtd_associados_ativos INTEGER NOT NULL DEFAULT 0 CHECK (qtd_associados_ativos >= 0);
    ALTER TABLE carteiras ADD COLUMN potencial_financeiro_estimado INTEGER NOT NULL DEFAULT 0;
    DELETE FROM metas_matriz WHERE produto_id IN (SELECT id FROM produtos WHERE codigo IN ('1', '22'));
    DELETE FROM distribuicao_mensal WHERE item_id IN (SELECT i.id FROM distribuicao_itens i JOIN distribuicoes d ON d.id = i.distribuicao_id
      JOIN produtos p ON p.id = d.produto_id WHERE p.codigo IN ('1', '22'));
    DELETE FROM distribuicao_itens WHERE distribuicao_id IN (SELECT d.id FROM distribuicoes d JOIN produtos p ON p.id = d.produto_id WHERE p.codigo IN ('1', '22'));
    DELETE FROM distribuicao_versoes WHERE distribuicao_id IN (SELECT d.id FROM distribuicoes d JOIN produtos p ON p.id = d.produto_id WHERE p.codigo IN ('1', '22'));
    DELETE FROM distribuicoes WHERE produto_id IN (SELECT id FROM produtos WHERE codigo IN ('1', '22'));
    DELETE FROM historico_movimentacao WHERE produto_id IN (SELECT id FROM produtos WHERE codigo IN ('1', '22'));
    DELETE FROM produtos WHERE codigo IN ('1', '22');
    UPDATE produtos SET extra = 0, nome = 'Produto antigo 15' WHERE codigo = '15';
    INSERT INTO metas_matriz (ano_ciclo, filial_id, segmento_id, produto_id, valor_meta_anual)
      SELECT ${ANO}, (SELECT MIN(id) FROM filiais), (SELECT MIN(id) FROM segmentos), id, 100000 FROM produtos WHERE codigo = '15';
    DELETE FROM filial_segmentos;
    ALTER TABLE segmentos DROP COLUMN administrativo;
    ALTER TABLE filiais ADD COLUMN segmentada INTEGER NOT NULL DEFAULT 0 CHECK (segmentada IN (0, 1));
    UPDATE filiais SET segmentada = 1 WHERE codigo_filial = '0102';
    ALTER TABLE produtos DROP COLUMN respeita_alcada;
    ALTER TABLE produtos DROP COLUMN percentual_alcada_bp;
    UPDATE ciclos SET percentual_max_variacao_gn_bp = CASE WHEN ano = ${ANO} THEN 1200 ELSE 2000 END;
    DROP TABLE ciclo_janelas;
    ALTER TABLE ciclos DROP COLUMN distribuicao_inicio;
    ALTER TABLE ciclos DROP COLUMN distribuicao_fim;
    DROP TABLE ciclo_pausas;
    ALTER TABLE ciclos DROP COLUMN validacao_grd_obrigatoria;
    ALTER TABLE fluxo_filial DROP COLUMN validado_pela;
    CREATE TABLE versoes_antes AS SELECT * FROM distribuicao_versoes;
    DROP TABLE distribuicao_versoes;
    CREATE TABLE distribuicao_versoes (
      id INTEGER PRIMARY KEY,
      distribuicao_id INTEGER NOT NULL REFERENCES distribuicoes(id) ON DELETE CASCADE,
      versao INTEGER NOT NULL,
      mes_inicio INTEGER NOT NULL CHECK (mes_inicio BETWEEN 2 AND 12),
      motivo TEXT NOT NULL, anterior_json TEXT NOT NULL, criada_em TEXT NOT NULL, criada_por TEXT,
      UNIQUE (distribuicao_id, versao));
    INSERT INTO distribuicao_versoes SELECT * FROM versoes_antes;
    DROP TABLE versoes_antes;
    PRAGMA user_version = 6;`);
  const versoesAntes = con.prepare('SELECT COUNT(*) AS n FROM distribuicao_versoes').get().n;
  con.close();

  const avisos = [];
  const avisoOriginal = console.warn;
  console.warn = (m) => avisos.push(m);
  let db;
  try {
    db = await abrirBanco(arquivo);
  } finally {
    console.warn = avisoOriginal;
  }
  try {
    assert.equal((await db.get('PRAGMA user_version')).user_version, 11);
    // v2.4: pausas do ciclo, validação do GRD opcional (padrão: não) e as validações anteriores marcadas como do GRD.
    assert.ok(await db.get("SELECT 1 AS x FROM sqlite_master WHERE name = 'ciclo_pausas'"));
    assert.equal((await db.get('SELECT MAX(validacao_grd_obrigatoria) AS v FROM ciclos')).v, 0);
    const validadas = await db.all("SELECT validado_pela FROM fluxo_filial WHERE status = 'VALIDADA'");
    assert.ok(validadas.length > 0);
    assert.ok(validadas.every((v) => v.validado_pela === 'GRD'));
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM posicao_carteira')).n, 0);
    // v2.3: calendário do ciclo e versão de distribuição a partir de janeiro (tabela recriada, versões preservadas).
    assert.ok(await db.get("SELECT 1 AS x FROM pragma_table_info('ciclos') WHERE name = 'distribuicao_inicio'"));
    assert.ok(await db.get("SELECT 1 AS x FROM sqlite_master WHERE name = 'ciclo_janelas'"));
    assert.match((await db.get("SELECT sql FROM sqlite_master WHERE name = 'distribuicao_versoes'")).sql, /BETWEEN 1 AND 12/);
    assert.ok(versoesAntes > 0);
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM distribuicao_versoes')).n, versoesAntes);
    assert.ok(await db.get("SELECT 1 AS x FROM pragma_table_info('posicao_carteira') WHERE name = 'saldo'"));
    assert.ok(!(await db.get("SELECT 1 AS x FROM pragma_table_info('carteiras') WHERE name IN ('qtd_associados_ativos', 'potencial_financeiro_estimado')")));
    const produtos = await db.all("SELECT codigo, nome, extra FROM produtos WHERE codigo IN ('1', '15', '22') ORDER BY codigo");
    assert.deepEqual(produtos.map((p) => [p.codigo, p.nome, p.extra]),
      [['1', 'Associados', 0], ['15', 'Produto antigo 15', 0], ['22', 'Saldo Crédito Total', 1]]);
    assert.match(avisos.join(' '), /15 já têm metas/);
    const nota = JSON.parse((await db.get("SELECT detalhe FROM auditoria WHERE acao = 'MIGRACAO' AND detalhe LIKE '%2.0.0%'")).detalhe);
    assert.equal(nota.versao, '2.0.0');
    assert.equal(nota.posicoes_descartadas, 15);
    assert.deepEqual(nota.produtos_criados, ['1', '22']);
    assert.deepEqual(nota.produtos_nao_marcados_extra, ['15']);
    assert.equal((await db.get('SELECT peso_associados_bp FROM ciclos WHERE ano = ?', ANO)).peso_associados_bp, 5000);
    // v2.1: a agência não segmentada atende todos os segmentos; a segmentada, os que têm grupo ativo nela.
    const atendidos = async (codigo) => (await db.all(`SELECT s.codigo FROM filial_segmentos fs JOIN filiais f ON f.id = fs.filial_id
      JOIN segmentos s ON s.id = fs.segmento_id WHERE f.codigo_filial = ? ORDER BY s.codigo`, codigo)).map((l) => l.codigo);
    assert.deepEqual(await atendidos('0101'), ['ADM', 'AGRO', 'PF-VAR', 'PJ-MIC']);
    const comGrupo = (await db.all("SELECT DISTINCT s.codigo FROM grupos_carteira g JOIN segmentos s ON s.id = g.segmento_id JOIN filiais f ON f.id = g.filial_id WHERE f.codigo_filial = '0102' AND g.status = 'ATIVO' ORDER BY s.codigo")).map((l) => l.codigo);
    assert.deepEqual(await atendidos('0102'), comGrupo);
    assert.ok(!(await db.get("SELECT 1 AS x FROM pragma_table_info('filiais') WHERE name = 'segmentada'")));
    // v2.2: a trava sai do ciclo para o produto. Todos os produtos continuam com a trava, com o percentual do ciclo mais
    // recente (${ANO}: 12%); o de cada ciclo fica registrado na auditoria.
    const travas = await db.all('SELECT DISTINCT respeita_alcada, percentual_alcada_bp FROM produtos');
    assert.deepEqual(travas.map((p) => [p.respeita_alcada, p.percentual_alcada_bp]), [[1, 1200]]);
    const nota22 = JSON.parse((await db.get("SELECT detalhe FROM auditoria WHERE acao = 'MIGRACAO' AND detalhe LIKE '%2.2.0%'")).detalhe);
    assert.equal(nota22.percentual_bp, 1200);
    assert.deepEqual(nota22.percentual_por_ciclo, { [ANO - 1]: 2000, [ANO]: 1200 });
    assert.equal(nota22.produtos, (await db.get('SELECT COUNT(*) AS n FROM produtos')).n);
  } finally {
    await db.fechar();
  }
  // Abrir de novo não repete a migração.
  const outra = await abrirBanco(arquivo);
  assert.equal((await outra.get("SELECT COUNT(*) AS n FROM auditoria WHERE acao = 'MIGRACAO'")).n, 3); // 2.0, 2.1 e 2.2
  await outra.fechar();
});
