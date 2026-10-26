import { test } from 'node:test';
import assert from 'node:assert/strict';
import { abrirBanco } from '../src/db.js';
import { popularSeed } from '../src/seed.js';
import { importarCadastro } from '../src/cadastros.js';

function novoBanco() {
  const db = abrirBanco(':memory:');
  popularSeed(db);
  return db;
}

const contar = (db, tabela) => db.prepare(`SELECT COUNT(*) AS n FROM ${tabela}`).get().n;

test('simulação não grava e a importação inclui e atualiza pela chave', () => {
  const db = novoBanco();
  const linhas = [
    { _linha: 2, codigo_filial: '0103', nome: 'Agência Lago Azul', porte: 'Pequeno', status: '' },
    { _linha: 3, codigo_filial: '0101', nome: 'Agência Centro (renomeada)' },
    { _linha: 4, codigo_filial: '0104', nome: '', porte: 'GIGANTE' },
  ];
  const simulacao = importarCadastro(db, 'filiais', linhas, { simular: true });
  assert.equal(simulacao.incluidas, 1);
  assert.equal(simulacao.atualizadas, 1);
  assert.equal(simulacao.linhas_com_erro, 1);
  assert.equal(contar(db, 'filiais'), 2);

  const real = importarCadastro(db, 'filiais', linhas, { simular: false, arquivo: 'filiais.csv' });
  assert.equal(real.importadas, 2);
  const centro = db.prepare("SELECT * FROM filiais WHERE codigo_filial = '0101'").get();
  assert.equal(centro.nome, 'Agência Centro (renomeada)');
  assert.equal(centro.porte, 'GRANDE'); // coluna ausente mantém o valor atual
  assert.equal(db.prepare("SELECT porte, status FROM filiais WHERE codigo_filial = '0103'").get().porte, 'PEQUENO');
  assert.equal(contar(db, 'import_logs'), 1);
});

test('carteiras resolvem referências por código e aplicam as regras do formulário', () => {
  const db = novoBanco();
  const r = importarCadastro(db, 'carteiras', [
    {
      _linha: 2, codigo_carteira: 'c0101-09', nome: 'Varejo Centro III', grupo_carteira: 'Varejo Urbano Centro',
      matricula_gerente: '10234', codigo_segmento: 'PF-VAR', qtd_associados_ativos: '1.200', potencial_financeiro_estimado: '18.500.000,00',
    },
    // Gerente da filial 0102 em grupo da filial 0101: regra de consistência.
    { _linha: 3, codigo_carteira: 'C0101-10', nome: 'Inválida', grupo_carteira: 'Varejo Urbano Centro', matricula_gerente: '20113', codigo_segmento: 'PF-VAR' },
    { _linha: 4, codigo_carteira: 'C0101-11', nome: 'Sem gerente', grupo_carteira: 'Varejo Urbano Centro', matricula_gerente: '99999', codigo_segmento: 'PF-VAR' },
  ], { simular: false });
  assert.equal(r.incluidas, 1);
  assert.equal(r.linhas_com_erro, 2);
  const nova = db.prepare("SELECT * FROM carteiras WHERE codigo_carteira = 'C0101-09'").get();
  assert.equal(nova.qtd_associados_ativos, 1200);
  assert.equal(nova.potencial_financeiro_estimado, 1_850_000_000);
  assert.match(r.erros.find((e) => e.linha === 3).mensagem, /filial diferente/);
  assert.match(r.erros.find((e) => e.linha === 4).mensagem, /não cadastrado/);
});
