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

test('simulação não grava e a importação inclui e atualiza pela chave (porte I a VI)', () => {
  const db = novoBanco();
  const linhas = [
    { _linha: 2, codigo_filial: '0103', nome: 'Agência Lago Azul', porte: 'Porte II', matricula_grd: '30102', status: '' },
    { _linha: 3, codigo_filial: '0101', nome: 'Agência Centro (renomeada)' },
    { _linha: 4, codigo_filial: '0104', nome: 'Agência Nova', porte: 'GRANDE' },
  ];
  const simulacao = importarCadastro(db, 'filiais', linhas, { simular: true });
  assert.equal(simulacao.incluidas, 1);
  assert.equal(simulacao.atualizadas, 1);
  assert.equal(simulacao.linhas_com_erro, 1);
  assert.match(simulacao.erros[0].mensagem, /Porte I, Porte II/);
  assert.equal(contar(db, 'filiais'), 2);
  assert.equal(contar(db, 'vinculos_filial_grd'), 2);

  const real = importarCadastro(db, 'filiais', linhas, { simular: false, arquivo: 'agencias.csv', usuario: 'master' });
  assert.equal(real.importadas, 2);
  const centro = db.prepare("SELECT * FROM filiais WHERE codigo_filial = '0101'").get();
  assert.equal(centro.nome, 'Agência Centro (renomeada)');
  assert.equal(centro.porte, 'PORTE_V'); // coluna ausente mantém o valor atual
  const nova = db.prepare("SELECT * FROM filiais WHERE codigo_filial = '0103'").get();
  assert.equal(nova.porte, 'PORTE_II');
  // O GRD da agência nova entra no histórico de vínculos, registrado pelo usuário da carga.
  const vinculo = db.prepare('SELECT * FROM vinculos_filial_grd WHERE filial_id = ?').get(nova.id);
  assert.equal(vinculo.registrado_por, 'master');
  assert.equal(contar(db, 'import_logs'), 1);
});

test('carteiras são cadastradas na agência e o grupo é validado pela agência e pelo segmento', () => {
  const db = novoBanco();
  const r = importarCadastro(db, 'carteiras', [
    {
      _linha: 2, codigo_carteira: 'c0101-10', nome: 'Varejo Centro IV', codigo_filial: '0101', codigo_segmento: 'PF-VAR',
      grupo_carteira: 'Varejo Urbano Centro', qtd_associados_ativos: '1.200', potencial_financeiro_estimado: '18.500.000,00', data_vigencia: '01/10/2026',
    },
    // Sem grupo: fica disponível para ser incluída depois no cadastro do grupo.
    { _linha: 3, codigo_carteira: 'C0101-11', nome: 'Avulsa', codigo_filial: '0101', codigo_segmento: 'PF-VAR' },
    // Grupo de outro segmento.
    { _linha: 4, codigo_carteira: 'C0101-12', nome: 'Inválida', codigo_filial: '0101', codigo_segmento: 'PF-VAR', grupo_carteira: 'Empresas Centro' },
    { _linha: 5, codigo_carteira: 'C0101-13', nome: 'Sem agência', codigo_filial: '9999', codigo_segmento: 'PF-VAR' },
    { _linha: 6, codigo_carteira: 'C0101-14', nome: 'Data futura', codigo_filial: '0101', codigo_segmento: 'PF-VAR', data_vigencia: '01/01/2999' },
  ], { simular: false });
  assert.equal(r.incluidas, 2);
  assert.equal(r.linhas_com_erro, 3);
  const nova = db.prepare("SELECT * FROM carteiras WHERE codigo_carteira = 'C0101-10'").get();
  assert.equal(nova.qtd_associados_ativos, 1200);
  assert.equal(nova.potencial_financeiro_estimado, 1_850_000_000);
  assert.equal(db.prepare('SELECT inicio FROM vinculos_carteira_grupo WHERE carteira_id = ?').get(nova.id).inicio, '2026-10-01');
  assert.equal(db.prepare("SELECT grupo_carteira_id FROM carteiras WHERE codigo_carteira = 'C0101-11'").get().grupo_carteira_id, null);
  assert.match(r.erros.find((e) => e.linha === 4).mensagem, /segmento/);
  assert.match(r.erros.find((e) => e.linha === 5).mensagem, /não cadastrada/);
  assert.match(r.erros.find((e) => e.linha === 6).mensagem, /futura/);
});
