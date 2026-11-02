import { test } from 'node:test';
import assert from 'node:assert/strict';
import { popularSeed, ANO_CICLO_ANDAMENTO as ANO } from '../src/seed.js';
import * as mesa from '../src/mesa.js';
import { registrarVinculo, hoje } from '../src/vinculos.js';
import { exportar } from '../src/exportacao.js';
import { pode } from '../src/acesso.js';
import { soma, ajustarMesesDesde } from '../shared/engine.js';
import { bancoVazio } from './apoio.js';

// v1.8: repactuação no meio do ciclo (meses anteriores congelados como pactuados, saldo repartido entre os grupos
// atuais) e o ciclo 2026 simulado dos dados de exemplo, com troca de gerente e grupo novo no meio do ano.

async function novoBanco() {
  const db = await bancoVazio();
  await popularSeed(db);
  return db;
}

const um = (db, sql, ...p) => db.get(sql, ...p);
const id = async (db, tabela, coluna, valor) => (await um(db, `SELECT id FROM ${tabela} WHERE ${coluna} = ?`, valor)).id;
const parDe = async (db, filial, segmento, produto) => [ANO, await id(db, 'filiais', 'codigo_filial', filial),
  await id(db, 'segmentos', 'codigo', segmento), await id(db, 'produtos', 'codigo', produto)];
const item = (dist, grupo) => dist.itens.find((i) => i.grupo_nome === grupo);

test('ciclo simulado: grupo novo em julho repactuado a partir de julho, com jan–jun pactuados', async () => {
  const db = await novoBanco();
  const par = await parDe(db, '0102', 'PF-VAR', 'CRED-PES');
  const dist = await mesa.carregarDistribuicao(db, ...par);
  assert.equal(dist.mes_inicio, 7);
  assert.equal(dist.versao, 2);
  assert.equal(dist.repactuacoes.length, 1);
  assert.match(dist.repactuacoes[0].motivo, /Varejo Vale Digital/);
  assert.deepEqual(dist.desatualizacao.motivos, []);
  assert.equal(soma(dist.itens.flatMap((i) => i.meses)), dist.meta_anual); // fecha na meta

  // Jan–jun iguais aos da versão validada; o grupo novo só recebe meta de julho em diante.
  const anterior = JSON.parse((await um(db, 'SELECT anterior_json FROM distribuicao_versoes WHERE distribuicao_id = ?', dist.id)).anterior_json);
  assert.equal(anterior.versao, 1);
  assert.equal(anterior.itens.length, 1);
  const norte = item(dist, 'Varejo Vale Norte');
  assert.deepEqual(norte.meses.slice(0, 6), anterior.itens[0].ajustados.slice(0, 6));
  const digital = item(dist, 'Varejo Vale Digital');
  assert.deepEqual(digital.meses.slice(0, 6), [0, 0, 0, 0, 0, 0]);
  assert.ok(digital.meses.slice(6).every((v) => v > 0));
  assert.equal(digital.gerente_nome, 'Diego Farias');
  assert.equal(digital.assistente_nome, 'Gustavo Prado');

  // A repactuação devolveu a 0102 para o rascunho; a 0101 continua validada.
  const resumo = await mesa.resumoFilial(db, ANO, par[1]);
  assert.equal(resumo.fluxo.status, 'RASCUNHO');
  assert.deepEqual(resumo.eventos.map((e) => e.evento).slice(-2), ['REABRIR', 'VALIDAR']);
  assert.match(resumo.eventos.find((e) => e.evento === 'REABRIR').observacao, /a partir de Jul/);
  assert.equal(resumo.pendencias.length, 0);
  assert.equal((await mesa.fluxoDaFilial(db, ANO, await id(db, 'filiais', 'codigo_filial', '0101'))).status, 'VALIDADA');
  // As repactuações aparecem no Power BI (uma por produto do segmento).
  const repactuacoes = await exportar(db, 'repactuacoes', { ano: ANO });
  assert.equal(repactuacoes.linhas.length, 4);
});

test('ciclo simulado: troca de gerente em abril não repactua; a meta de cada mês vai para o gerente vigente', async () => {
  const db = await novoBanco();
  const dist = await mesa.carregarDistribuicao(db, ...await parDe(db, '0102', 'PJ-MIC', 'CRED-PES'));
  assert.equal(dist.mes_inicio, 1);
  assert.deepEqual(dist.desatualizacao.motivos, []);
  assert.equal(item(dist, 'Empresas Vale Norte').gerente_nome, 'Fernanda Lima');

  const metas = await exportar(db, 'metas_grupo_mes', { ano: ANO });
  const c = (nome) => metas.colunas.indexOf(nome);
  const gerenteNoMes = (mes) => metas.linhas.find((l) => l[c('grupo')] === 'Empresas Vale Norte' && l[c('codigo_produto')] === 'CRED-PES'
    && l[c('mes')] === mes)[c('gerente')];
  assert.equal(gerenteNoMes(3), 'Diego Farias');
  assert.equal(gerenteNoMes(4), 'Fernanda Lima');
  const linha = metas.linhas.find((l) => l[c('grupo')] === 'Varejo Vale Norte' && l[c('codigo_produto')] === 'CRED-PES' && l[c('mes')] === 6);
  assert.deepEqual([linha[c('versao')], linha[c('repactuada_desde_mes')], linha[c('periodo')]], [2, 7, 'PACTUADO']);
});

test('repactuação: meses pactuados não mudam ao salvar nem ao regerar; validações do pedido', async () => {
  const db = await novoBanco();
  const par = await parDe(db, '0102', 'PF-VAR', 'SEG-VIDA');
  const dist = await mesa.carregarDistribuicao(db, ...par);
  const entrada = (alterar) => dist.itens.map((i) => ({ grupo_id: i.grupo_id, meses: i.meses.map((v, m) => (alterar(i, m) ? v + 100 : v)) }));

  await assert.rejects(mesa.salvarDistribuicao(db, dist.id, entrada((i, m) => i.grupo_nome === 'Varejo Vale Norte' && m === 2)), /até Jun já foram pactuados/);
  await mesa.salvarDistribuicao(db, dist.id, entrada((i, m) => i.grupo_nome === 'Varejo Vale Norte' && m === 8));
  const ajustada = await mesa.carregarDistribuicao(db, ...par);
  assert.equal(item(ajustada, 'Varejo Vale Norte').meses[8], item(dist, 'Varejo Vale Norte').meses[8] + 100);

  // Regerar refaz só de julho em diante (o ajuste de setembro sai; jan–jun ficam).
  const regerada = await mesa.regerarDistribuicao(db, ...par);
  assert.equal(regerada.mes_inicio, 7);
  assert.equal(regerada.versao, 2);
  assert.deepEqual(item(regerada, 'Varejo Vale Norte').meses, item(dist, 'Varejo Vale Norte').meses);

  await assert.rejects(mesa.repactuarDistribuicao(db, ...par, 9, { motivo: ' ' }), /motivo/);
  await assert.rejects(mesa.repactuarDistribuicao(db, ...par, 1, { motivo: 'x' }), /entre fevereiro e dezembro/);
  await assert.rejects(mesa.repactuarDistribuicao(db, ...par, 5, { motivo: 'x' }), /já foi repactuada a partir de Jul/);
});

test('repactuação: grupo que sai do segmento mantém os meses pactuados e fica zerado dali em diante', async () => {
  const db = await novoBanco();
  const par = await parDe(db, '0102', 'PF-VAR', 'CONS-AUTO');
  const antes = await mesa.carregarDistribuicao(db, ...par);
  const julhoADigital = item(antes, 'Varejo Vale Digital').meses;

  // A carteira volta para o Varejo Vale Norte: o Varejo Vale Digital fica vazio e sai do par.
  const carteira = await id(db, 'carteiras', 'codigo_carteira', 'C0102-02');
  await registrarVinculo(db, 'carteira_grupo', carteira, await id(db, 'grupos_carteira', 'nome', 'Varejo Vale Norte'), { inicio: hoje() });
  assert.ok((await mesa.carregarDistribuicao(db, ...par)).desatualizacao.estrutural);

  const dist = await mesa.repactuarDistribuicao(db, ...par, 11, { motivo: 'Carteira C0102-02 voltou ao Varejo Vale Norte.', usuario: 'master' });
  assert.equal(dist.versao, 3);
  assert.deepEqual(dist.desatualizacao.motivos, []);
  const digital = item(dist, 'Varejo Vale Digital');
  assert.equal(digital.encerrado, true);
  assert.deepEqual(digital.meses.slice(0, 10), julhoADigital.slice(0, 10));
  assert.deepEqual(digital.meses.slice(10), [0, 0]);
  assert.equal(soma(dist.itens.flatMap((i) => i.meses)), dist.meta_anual);
  // Com a agência em rascunho, a repactuação não gera evento de reabertura.
  assert.equal((await mesa.resumoFilial(db, ANO, par[1])).eventos.filter((e) => e.evento === 'REABRIR').length, 1);
});

test('repactuação: só o planejamento repactua; motor ajusta o anual sem mexer nos meses pactuados', () => {
  assert.ok(pode({ perfil: 'PLANEJADOR_MASTER' }, 'mesa.repactuar'));
  assert.ok(pode({ perfil: 'ADMINISTRADOR' }, 'mesa.repactuar'));
  assert.ok(!pode({ perfil: 'GRD' }, 'mesa.repactuar'));
  assert.ok(!pode({ perfil: 'PLANEJADOR_AGENCIA' }, 'mesa.repactuar'));

  const meses = [10, 10, 10, 10, 10, 10, 20, 20, 20, 20, 20, 20];
  const novo = ajustarMesesDesde(meses, 240, new Array(12).fill(1 / 12), 7);
  assert.deepEqual(novo.slice(0, 6), [10, 10, 10, 10, 10, 10]);
  assert.equal(soma(novo), 240);
  assert.deepEqual(novo.slice(6), [30, 30, 30, 30, 30, 30]);
});
