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

test('toda sugestão gerada fecha exatamente na meta da Matriz', () => {
  const db = novoBanco();
  for (const f of db.prepare('SELECT id FROM filiais').all()) {
    const r = mesa.resumoFilial(db, ANO, f.id);
    assert.equal(r.pares.length, 12);
    for (const p of r.pares) {
      assert.equal(p.erro, null);
      assert.equal(p.delta, 0, `${p.segmento_nome} · ${p.produto_nome}`);
      assert.equal(p.violacoes, 0);
    }
    assert.equal(r.pode_homologar, true);
  }
});

test('salvar bloqueia alçada e homologar exige soma zero', () => {
  const db = novoBanco();
  const filial = db.prepare("SELECT id FROM filiais WHERE codigo_filial = '0101'").get().id;
  const { pares } = mesa.resumoFilial(db, ANO, filial);
  const par = pares.find((p) => p.produto_codigo === 'CRED-PES' && p.segmento_codigo === 'PF-VAR');
  const dist = mesa.carregarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id);

  const [a] = dist.itens;
  const dobrado = a.meses.map((v) => v * 2);
  assert.throws(() => mesa.salvarDistribuicao(db, dist.id, [{ carteira_id: a.carteira_id, meses: dobrado }]), /alçada/);

  // Reduz 10% em uma carteira: dentro da alçada, mas deixa saldo.
  const reduzido = a.meses.map((v) => Math.round(v * 0.9));
  const situacao = mesa.salvarDistribuicao(db, dist.id, [{ carteira_id: a.carteira_id, meses: reduzido }]);
  assert.equal(situacao.delta, soma(a.meses) - soma(reduzido));
  assert.throws(() => mesa.homologarFilial(db, ANO, filial), /pendências/);

  mesa.regerarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id);
  const homologado = mesa.homologarFilial(db, ANO, filial);
  assert.ok(homologado.homologacao);
  assert.throws(() => mesa.regerarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id), /homologada/);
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
