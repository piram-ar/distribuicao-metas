import { test } from 'node:test';
import assert from 'node:assert/strict';
import { abrirBanco } from '../src/db.js';
import { popularSeed, ANO_CICLO_EXEMPLO as ANO } from '../src/seed.js';
import * as mesa from '../src/mesa.js';
import * as cadastros from '../src/cadastros.js';
import { importar } from '../src/importacao.js';
import { soma } from '../shared/engine.js';

function novoBanco() {
  const db = abrirBanco(':memory:');
  popularSeed(db);
  return db;
}

const idFilial = (db, codigo) => db.prepare('SELECT id FROM filiais WHERE codigo_filial = ?').get(codigo).id;
const agencia = (db, codigo) => ({ login: `agencia.${codigo}`, perfil: 'PLANEJADOR_AGENCIA', filiais: [idFilial(db, codigo)] });
const grd = { login: 'grd', perfil: 'GRD', filiais: [] };

function parPfCredito(db, filial) {
  const { pares } = mesa.resumoFilial(db, ANO, filial);
  return pares.find((p) => p.produto_codigo === 'CRED-PES' && p.segmento_codigo === 'PF-VAR');
}

test('toda sugestão gerada fecha exatamente na meta da Matriz, distribuída por grupo de carteira', () => {
  const db = novoBanco();
  for (const f of db.prepare('SELECT id FROM filiais').all()) {
    const r = mesa.resumoFilial(db, ANO, f.id);
    assert.equal(r.pares.length, 12);
    for (const p of r.pares) {
      assert.equal(p.erro, null);
      assert.equal(p.delta, 0, `${p.segmento_nome} · ${p.produto_nome}`);
      assert.equal(p.violacoes, 0);
    }
    assert.equal(r.pode_enviar, true);
    assert.equal(r.fluxo.status, 'RASCUNHO');
  }
  // Agência 0101, PF Varejo: dois grupos (Ana e Bruno); a carteira sem grupo não recebe meta.
  const f1 = idFilial(db, '0101');
  const par = parPfCredito(db, f1);
  const dist = mesa.carregarDistribuicao(db, ANO, f1, par.segmento_id, par.produto_id);
  assert.deepEqual(dist.itens.map((i) => i.grupo_nome).sort(), ['Varejo Universitário', 'Varejo Urbano Centro']);
  assert.deepEqual(dist.itens.find((i) => i.grupo_nome === 'Varejo Urbano Centro').carteiras.map((c) => c.codigo_carteira), ['C0101-01', 'C0101-02']);
  assert.ok(dist.observacoes.some((o) => o.includes('C0101-09')));
});

test('salvar bloqueia alçada e o envio exige soma zero', () => {
  const db = novoBanco();
  const filial = idFilial(db, '0101');
  const par = parPfCredito(db, filial);
  const dist = mesa.carregarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id);

  const [a] = dist.itens;
  const dobrado = a.meses.map((v) => v * 2);
  assert.throws(() => mesa.salvarDistribuicao(db, dist.id, [{ grupo_id: a.grupo_id, meses: dobrado }]), /alçada/);

  // Reduz 10% em um grupo: dentro da alçada, mas deixa saldo.
  const reduzido = a.meses.map((v) => Math.round(v * 0.9));
  const situacao = mesa.salvarDistribuicao(db, dist.id, [{ grupo_id: a.grupo_id, meses: reduzido }]);
  assert.equal(situacao.delta, soma(a.meses) - soma(reduzido));
  assert.throws(() => mesa.enviarFilial(db, ANO, filial, 'agencia'), /pendências/);
  assert.throws(() => mesa.validarFilial(db, ANO, filial, 'grd'), /pendências/);

  mesa.regerarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id);
  assert.equal(mesa.enviarFilial(db, ANO, filial, 'agencia').fluxo.status, 'ENVIADA');
});

test('fluxo: agência envia, GRD ajusta, devolve ou valida e o planejamento reabre', () => {
  const db = novoBanco();
  const filial = idFilial(db, '0101');
  const par = parPfCredito(db, filial);
  const dist = mesa.carregarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id);
  const [a, b] = dist.itens;
  // Troca 1% entre dois grupos: soma zero mantida, dentro da alçada.
  const passo = Math.round(a.meses[0] * 0.01);
  const ajuste = [
    { grupo_id: a.grupo_id, meses: a.meses.map((v, m) => (m === 0 ? v - passo : v)) },
    { grupo_id: b.grupo_id, meses: b.meses.map((v, m) => (m === 0 ? v + passo : v)) },
  ];

  mesa.enviarFilial(db, ANO, filial, 'agencia.0101');
  assert.throws(() => mesa.enviarFilial(db, ANO, filial, 'agencia.0101'), /já foi enviada/);
  // Enviada: a agência não edita mais; o GRD sim.
  assert.throws(() => mesa.salvarDistribuicao(db, dist.id, ajuste, { usuario: agencia(db, '0101') }), /enviada para validação/);
  assert.throws(() => mesa.regerarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id, { usuario: agencia(db, '0101') }), /enviada/);
  assert.equal(mesa.salvarDistribuicao(db, dist.id, ajuste, { usuario: grd }).delta, 0);

  assert.throws(() => mesa.devolverFilial(db, ANO, filial, 'grd', '  '), /motivo/);
  const devolvida = mesa.devolverFilial(db, ANO, filial, 'grd', 'Rever Varejo Universitário.');
  assert.equal(devolvida.fluxo.status, 'RASCUNHO');
  assert.equal(devolvida.eventos[0].evento, 'DEVOLVER');
  assert.equal(devolvida.eventos[0].observacao, 'Rever Varejo Universitário.');

  // Devolvida: a agência volta a editar e reenvia; o GRD valida.
  mesa.salvarDistribuicao(db, dist.id, ajuste, { usuario: agencia(db, '0101') });
  mesa.enviarFilial(db, ANO, filial, 'agencia.0101');
  const validada = mesa.validarFilial(db, ANO, filial, 'grd');
  assert.equal(validada.fluxo.status, 'VALIDADA');
  assert.equal(validada.fluxo.validado_por, 'grd');
  assert.throws(() => mesa.salvarDistribuicao(db, dist.id, ajuste, { usuario: grd }), /validada/);
  const reimportacao = importar(db, 'metas', [{ ano_ciclo: String(ANO), codigo_filial: '0101', codigo_segmento: 'PF-VAR', codigo_produto: 'CRED-PES', valor_meta_anual: '1' }], { simular: true });
  assert.equal(reimportacao.linhas_com_erro, 1);
  assert.match(reimportacao.erros[0].mensagem, /validada/);

  const reaberta = mesa.reabrirFilial(db, ANO, filial, 'master', 'Meta revisada.');
  assert.equal(reaberta.fluxo.status, 'RASCUNHO');
  assert.deepEqual(reaberta.eventos.map((e) => e.evento), ['REABRIR', 'VALIDAR', 'ENVIAR', 'DEVOLVER', 'ENVIAR']);
});

test('GRD pode validar direto a sugestão do modelo, sem envio da agência', () => {
  const db = novoBanco();
  const filial = idFilial(db, '0102');
  const r = mesa.validarFilial(db, ANO, filial, 'grd');
  assert.equal(r.fluxo.status, 'VALIDADA');
  assert.match(r.eventos[0].observacao, /sem envio/);
  assert.throws(() => mesa.validarFilial(db, ANO, filial, 'grd'), /já está validada/);
});

test('agência sem GRD não envia para validação', () => {
  const db = novoBanco();
  const filial = idFilial(db, '0102');
  const f = db.prepare('SELECT * FROM filiais WHERE id = ?').get(filial);
  cadastros.atualizar(db, 'filiais', filial, { ...f, grd_id: null });
  const r = mesa.resumoFilial(db, ANO, filial);
  assert.equal(r.pode_enviar, false);
  assert.throws(() => mesa.enviarFilial(db, ANO, filial, 'agencia'), /não tem GRD/);
});

test('exclusão com vínculos é bloqueada', () => {
  const db = novoBanco();
  const filial = db.prepare('SELECT id FROM filiais LIMIT 1').get().id;
  assert.throws(() => cadastros.excluir(db, 'filiais', filial), /inativação/);
});

test('importação valida códigos e grava apenas linhas válidas', () => {
  const db = novoBanco();
  const linhas = [
    { _linha: 2, ano_ciclo: '2028', codigo_filial: '0101', codigo_segmento: 'PF-VAR', codigo_produto: 'CRED-PES', valor_meta_anual: '1.000.000,00' },
    { _linha: 3, ano_ciclo: '2028', codigo_filial: '9999', codigo_segmento: 'PF-VAR', codigo_produto: 'CRED-PES', valor_meta_anual: '10' },
    { _linha: 4, ano_ciclo: '2028', codigo_filial: '0101', codigo_segmento: 'PF-VAR', codigo_produto: 'SEG-VIDA', valor_meta_anual: '10,5' },
  ];
  const simulacao = importar(db, 'metas', linhas, { simular: true });
  assert.equal(simulacao.validas, 1);
  assert.equal(simulacao.linhas_com_erro, 2);
  assert.equal(simulacao.importadas, 0);
  const real = importar(db, 'metas', linhas, { simular: false, arquivo: 'teste.csv' });
  assert.equal(real.importadas, 1);
  assert.ok(db.prepare('SELECT 1 FROM ciclos WHERE ano = 2028').get());
});
