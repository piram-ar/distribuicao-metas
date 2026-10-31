import { test } from 'node:test';
import assert from 'node:assert/strict';
import { popularSeed, ANO_CICLO_EXEMPLO as ANO } from '../src/seed.js';
import * as cadastros from '../src/cadastros.js';
import * as mesa from '../src/mesa.js';
import { importar } from '../src/importacao.js';
import { historicoVinculos, hoje } from '../src/vinculos.js';
import { exportar, listarExportacoes } from '../src/exportacao.js';
import { soma, ajustarMeses, aceitaNegativo } from '../shared/engine.js';
import { bancoVazio } from './apoio.js';

// v1.7: assistentes e promotores de negócios como responsáveis do grupo de carteira (junto com o gerente), e
// produtos de Fluxo/Produção que aceitam números negativos.

async function novoBanco() {
  const db = await bancoVazio();
  await popularSeed(db);
  return db;
}

const um = (db, sql, ...p) => db.get(sql, ...p);
const grupo = (db, nome) => um(db, 'SELECT * FROM grupos_carteira WHERE nome = ?', nome);
const pessoa = (db, tabela, matricula) => um(db, `SELECT * FROM ${tabela} WHERE matricula = ?`, matricula);
const idFilial = async (db, codigo) => (await um(db, 'SELECT id FROM filiais WHERE codigo_filial = ?', codigo)).id;
const idSegmento = async (db, codigo) => (await um(db, 'SELECT id FROM segmentos WHERE codigo = ?', codigo)).id;
const produto = (db, codigo) => um(db, 'SELECT * FROM produtos WHERE codigo = ?', codigo);

test('assistente e promotor: cadastro com movimentos, até um de cada papel por grupo e vários grupos por pessoa', async () => {
  const db = await novoBanco();
  const f1 = await idFilial(db, '0101');
  const pf = await idSegmento(db, 'PF-VAR');

  // Admissão com data: o cadastro abre o histórico de agência, segmento e situação.
  const nova = await cadastros.criar(db, 'assistentes',
    { matricula: '20999', nome: 'Paula Nunes', filial_id: f1, segmento_principal_id: pf, vigencia: '2026-08-01' }, { usuario: 'master' });
  const tiposDela = (await historicoVinculos(db, 'assistentes', nova.id)).map((l) => [l.tipo, l.inicio]).sort();
  assert.deepEqual(tiposDela, [['assistente_filial', '2026-08-01'], ['assistente_segmento', '2026-08-01'], ['assistente_situacao', '2026-08-01']]);

  // O grupo tem gerente, assistente e promotor ao mesmo tempo; a mesma assistente responde por dois grupos.
  const centro = await grupo(db, 'Varejo Urbano Centro');
  const universitario = await grupo(db, 'Varejo Universitário');
  assert.ok(centro.gerente_id && centro.assistente_id && centro.promotor_id);
  await cadastros.atualizar(db, 'grupos_carteira', centro.id, { ...centro, assistente_id: nova.id, vigencia: '2026-09-01' });
  await cadastros.atualizar(db, 'grupos_carteira', universitario.id, { ...universitario, assistente_id: nova.id, vigencia: '2026-09-01' });
  assert.equal((await grupo(db, 'Varejo Urbano Centro')).assistente_id, nova.id);
  assert.equal((await grupo(db, 'Varejo Urbano Centro')).gerente_id, centro.gerente_id); // os outros papéis não mudam
  const lista = (await cadastros.listar(db, 'assistentes')).find((a) => a.id === nova.id);
  assert.equal(lista.grupos, 'Varejo Universitário, Varejo Urbano Centro');

  // A troca fica no histórico do grupo, com a assistente anterior encerrada na data do movimento.
  const bruna = await pessoa(db, 'assistentes', '20418');
  const h = await db.all('SELECT * FROM vinculos_grupo_assistente WHERE grupo_carteira_id = ? ORDER BY inicio', centro.id);
  assert.deepEqual(h.map((v) => [v.assistente_id, v.fim]), [[bruna.id, '2026-09-01'], [nova.id, null]]);
  assert.ok((await historicoVinculos(db, 'assistentes', bruna.id)).some((l) => l.tipo === 'grupo_assistente' && l.fim === '2026-09-01'));

  // Responsável de outra agência não entra no grupo; quem responde por grupos não é desligado.
  const helena = await pessoa(db, 'promotores', '40285'); // agência 0102
  await assert.rejects(cadastros.atualizar(db, 'grupos_carteira', centro.id, { ...centro, assistente_id: nova.id, promotor_id: helena.id }), /promotor de negócios pertence a outra agência/);
  await assert.rejects(cadastros.alterarStatus(db, 'assistentes', nova.id, 'INATIVO'), /responde por 2 grupo/);

  // Deixar o papel vazio no grupo também entra no histórico; depois disso o desligamento é aceito.
  for (const g of [centro, universitario]) {
    const atual = await grupo(db, g.nome);
    await cadastros.atualizar(db, 'grupos_carteira', g.id, { ...atual, assistente_id: null });
  }
  const desligada = await cadastros.alterarStatus(db, 'assistentes', nova.id, 'INATIVO', { vigencia: hoje() });
  assert.equal(desligada.status, 'INATIVO');
  // Desligada, não assume grupo novo.
  const atual = await grupo(db, 'Varejo Urbano Centro');
  await assert.rejects(cadastros.atualizar(db, 'grupos_carteira', centro.id, { ...atual, assistente_id: nova.id }), /desligado/);
});

test('mesa e exportação: só a troca de gerente desatualiza a sugestão; assistente e promotor não mudam a meta', async () => {
  const db = await novoBanco();
  const f1 = await idFilial(db, '0101');
  const { pares } = await mesa.resumoFilial(db, ANO, f1);
  const par = pares.find((p) => p.produto_codigo === 'CRED-PES' && p.segmento_codigo === 'PF-VAR');
  let dist = await mesa.carregarDistribuicao(db, ANO, f1, par.segmento_id, par.produto_id);
  const item = dist.itens.find((i) => i.grupo_nome === 'Varejo Urbano Centro');
  assert.equal(item.gerente_nome, 'Ana Ribeiro');
  assert.equal(item.assistente_nome, 'Bruna Alves');
  assert.equal(item.promotor_nome, 'Caio Mendes');
  assert.equal(dist.itens.find((i) => i.grupo_nome === 'Varejo Universitário').promotor_id, null);
  assert.deepEqual(dist.desatualizacao.motivos, []);

  // Sai o promotor do grupo: a meta e os ajustes continuam valendo, e a Mesa já mostra o grupo sem promotor.
  const centro = await grupo(db, 'Varejo Urbano Centro');
  await cadastros.atualizar(db, 'grupos_carteira', centro.id, { ...centro, promotor_id: null });
  dist = await mesa.carregarDistribuicao(db, ANO, f1, par.segmento_id, par.produto_id);
  assert.deepEqual(dist.desatualizacao.motivos, []);
  const semPromotor = dist.itens.find((i) => i.grupo_nome === 'Varejo Urbano Centro');
  assert.equal(semPromotor.promotor_id, null);
  assert.equal(semPromotor.promotor_nome, null);
  assert.equal(semPromotor.assistente_nome, 'Bruna Alves');
  const parDepois = (await mesa.resumoFilial(db, ANO, f1)).pares.find((p) => p.segmento_id === par.segmento_id && p.produto_id === par.produto_id);
  assert.equal(parDepois.desatualizada, false);

  // A troca de gerente continua desatualizando.
  const outro = await um(db, "SELECT id FROM gerentes WHERE filial_id = ? AND status = 'ATIVO' AND id <> ?", f1, centro.gerente_id);
  await cadastros.atualizar(db, 'grupos_carteira', centro.id, { ...(await grupo(db, 'Varejo Urbano Centro')), gerente_id: outro.id });
  dist = await mesa.carregarDistribuicao(db, ANO, f1, par.segmento_id, par.produto_id);
  assert.deepEqual(dist.desatualizacao.motivos, ['1 grupo(s) mudaram de gerente de negócios após a geração.']);
  dist = await mesa.regerarDistribuicao(db, ANO, f1, par.segmento_id, par.produto_id);
  assert.deepEqual(dist.desatualizacao.motivos, []);

  // Bases do Power BI: históricos de cada papel e as colunas dos três responsáveis no realizado e nas metas.
  const tipos = listarExportacoes().map((e) => e.tipo);
  for (const t of ['vinculos_grupo_gerente', 'situacao_gerentes', 'vinculos_grupo_assistente', 'vinculos_assistente_agencia',
    'vinculos_promotor_segmento', 'situacao_promotores']) assert.ok(tipos.includes(t), t);
  const historico = await exportar(db, 'vinculos_grupo_promotor');
  assert.deepEqual(historico.colunas.slice(5, 7), ['matricula_promotor', 'promotor']);
  assert.ok(historico.linhas.some((l) => l[6] === 'Caio Mendes' && l[8] === hoje())); // encerrado hoje
  const metas = await exportar(db, 'metas_grupo_mes', { ano: ANO });
  const col = (nome) => metas.colunas.indexOf(nome);
  assert.ok(col('assistente') > 0 && col('promotor') > 0);
  assert.ok(metas.linhas.some((l) => l[col('grupo')] === 'Varejo Urbano Centro' && l[col('assistente')] === 'Bruna Alves' && l[col('promotor')] === null));
  const realizado = await exportar(db, 'realizado_grupo_mes');
  const r = (nome) => realizado.colunas.indexOf(nome);
  assert.ok(realizado.linhas.some((l) => l[r('grupo')] === 'Varejo Urbano Centro' && l[r('assistente')] === 'Bruna Alves' && l[r('promotor')] === 'Caio Mendes'));
});

test('produto de Fluxo/Produção aceita números negativos só com a opção marcada', async () => {
  const db = await novoBanco();
  const f1 = await idFilial(db, '0101');
  const pf = await idSegmento(db, 'PF-VAR');
  const meta = (valor) => [{ ano_ciclo: String(ANO), codigo_filial: '0101', codigo_segmento: 'PF-VAR', codigo_produto: 'CONS-AUTO', valor_meta_anual: valor }];

  const cons = await produto(db, 'CONS-AUTO');
  assert.equal(cons.aceita_negativo, 0);
  assert.equal(aceitaNegativo(cons), false);
  assert.equal(aceitaNegativo(await produto(db, 'CAPT-RDC')), true); // Estoque/Saldo sempre aceita
  const recusada = await importar(db, 'metas', meta('-1.200.000,00'), { simular: true });
  assert.match(recusada.erros[0].mensagem, /Aceita números negativos/);

  // Mesa: produto sem a opção não aceita mês negativo.
  const { pares } = await mesa.resumoFilial(db, ANO, f1);
  const par = pares.find((p) => p.produto_codigo === 'CONS-AUTO' && p.segmento_codigo === 'PF-VAR');
  let dist = await mesa.carregarDistribuicao(db, ANO, f1, pf, par.produto_id);
  const [a] = dist.itens;
  const comNegativo = a.meses.map((v, m) => (m === 0 ? -100 : v));
  await assert.rejects(mesa.salvarDistribuicao(db, dist.id, [{ grupo_id: a.grupo_id, meses: comNegativo }]), /não aceita valores negativos/);

  // Marcada a opção (pela importação do cadastro, com SIM), a meta negativa entra e a sugestão fecha nela.
  const cadastro = await cadastros.importarCadastro(db, 'produtos', [{ codigo: 'CONS-AUTO', aceita_negativo: 'SIM' }], { simular: false });
  assert.equal(cadastro.atualizadas, 1);
  assert.equal((await produto(db, 'CONS-AUTO')).aceita_negativo, 1);
  const aceita = await importar(db, 'metas', meta('-1.200.000,00'), { simular: false });
  assert.equal(aceita.importadas, 1);
  dist = await mesa.regerarDistribuicao(db, ANO, f1, pf, par.produto_id);
  assert.equal(dist.meta_anual, -120_000_000);
  assert.equal(soma(dist.itens.map((i) => i.sugerido_anual)), -120_000_000);
  for (const i of dist.itens) {
    assert.equal(soma(i.meses), i.sugerido_anual);
    assert.ok(i.meses.every((v) => v <= 0), i.grupo_nome);
  }
  // Ajuste dentro da alçada, com mês negativo, é salvo.
  const [b] = dist.itens;
  const ajustado = ajustarMeses(b.meses, Math.round(b.sugerido_anual * 1.05), dist.sazonalidade.pesos);
  const situacao = await mesa.salvarDistribuicao(db, dist.id, [{ grupo_id: b.grupo_id, meses: ajustado }]);
  assert.equal(situacao.violacoes, 0);

  // Com meta negativa gravada, a opção não pode ser desmarcada.
  const atual = await produto(db, 'CONS-AUTO');
  await assert.rejects(cadastros.atualizar(db, 'produtos', atual.id, { ...atual, aceita_negativo: 0 }), /valores negativos/);
  const invalido = await cadastros.importarCadastro(db, 'produtos', [{ codigo: 'CONS-AUTO', aceita_negativo: 'talvez' }], { simular: true });
  assert.match(invalido.erros[0].mensagem, /SIM ou NAO/);
});

test('motor: ajustar o anual de um grupo com meta negativa mantém o desenho mensal', () => {
  const meses = [-100, -300, 0, -600];
  assert.deepEqual(ajustarMeses(meses, -2000, [1, 1, 1, 1]), [-200, -600, 0, -1200]);
  assert.deepEqual(ajustarMeses([100, 300, 0, 600], 2000, [1, 1, 1, 1]), [200, 600, 0, 1200]); // positivo: como antes
  assert.deepEqual(ajustarMeses([100, -300], 400, [1, 1]), [200, 200]); // sinais mistos: curva sazonal
});
