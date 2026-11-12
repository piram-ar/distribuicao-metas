import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bancoVazio } from './apoio.js';
import { popularSeed } from '../src/seed.js';
import { importarCadastro } from '../src/cadastros.js';

async function novoBanco() {
  const db = await bancoVazio();
  await popularSeed(db);
  return db;
}

const contar = async (db, tabela) => (await db.get(`SELECT COUNT(*) AS n FROM ${tabela}`)).n;

test('simulação não grava e a importação inclui e atualiza pela chave (porte I a VI)', async () => {
  const db = await novoBanco();
  const linhas = [
    { _linha: 2, codigo_filial: '0103', nome: 'Agência Lago Azul', porte: 'Porte II', matricula_grd: '30102', status: '' },
    { _linha: 3, codigo_filial: '0101', nome: 'Agência Centro (renomeada)' },
    { _linha: 4, codigo_filial: '0104', nome: 'Agência Nova', porte: 'GRANDE' },
  ];
  const simulacao = await importarCadastro(db, 'filiais', linhas, { simular: true });
  assert.equal(simulacao.incluidas, 1);
  assert.equal(simulacao.atualizadas, 1);
  assert.equal(simulacao.linhas_com_erro, 1);
  assert.match(simulacao.erros[0].mensagem, /Porte I, Porte II/);
  assert.equal(await contar(db, 'filiais'), 2);
  assert.equal(await contar(db, 'vinculos_filial_grd'), 2);

  const real = await importarCadastro(db, 'filiais', linhas, { simular: false, arquivo: 'agencias.csv', usuario: 'master' });
  assert.equal(real.importadas, 2);
  const centro = await db.get("SELECT * FROM filiais WHERE codigo_filial = '0101'");
  assert.equal(centro.nome, 'Agência Centro (renomeada)');
  assert.equal(centro.porte, 'PORTE_V'); // coluna ausente mantém o valor atual
  const nova = await db.get("SELECT * FROM filiais WHERE codigo_filial = '0103'");
  assert.equal(nova.porte, 'PORTE_II');
  // O GRD da agência nova entra no histórico de vínculos, registrado pelo usuário da carga.
  const vinculo = await db.get('SELECT * FROM vinculos_filial_grd WHERE filial_id = ?', nova.id);
  assert.equal(vinculo.registrado_por, 'master');
  assert.equal(await contar(db, 'import_logs'), 1);
});

test('carteiras são cadastradas na agência e o grupo pode ser de outro segmento', async () => {
  const db = await novoBanco();
  const r = await importarCadastro(db, 'carteiras', [
    {
      _linha: 2, codigo_carteira: 'c0101-10', nome: 'Varejo Centro IV', codigo_filial: '0101', codigo_segmento: 'PF-VAR',
      grupo_carteira: 'Varejo Urbano Centro', data_vigencia: '01/10/2026',
    },
    // Sem grupo: fica disponível para ser incluída depois no cadastro do grupo.
    { _linha: 3, codigo_carteira: 'C0101-11', nome: 'Avulsa', codigo_filial: '0101', codigo_segmento: 'PF-VAR' },
    // Grupo de outro segmento: o segmento só qualifica.
    { _linha: 4, codigo_carteira: 'C0101-12', nome: 'Desvio', codigo_filial: '0101', codigo_segmento: 'PF-VAR', grupo_carteira: 'Empresas Centro' },
    { _linha: 5, codigo_carteira: 'C0101-13', nome: 'Sem agência', codigo_filial: '9999', codigo_segmento: 'PF-VAR' },
    { _linha: 6, codigo_carteira: 'C0101-14', nome: 'Data futura', codigo_filial: '0101', codigo_segmento: 'PF-VAR', data_vigencia: '01/01/2999' },
  ], { simular: false });
  assert.equal(r.incluidas, 3);
  assert.equal(r.linhas_com_erro, 2);
  const nova = await db.get("SELECT * FROM carteiras WHERE codigo_carteira = 'C0101-10'");
  // v2.0: associados e potencial saíram do cadastro da carteira (o tamanho vem da posição por produto).
  assert.ok(!('qtd_associados_ativos' in nova) && !('potencial_financeiro_estimado' in nova));
  assert.equal((await db.get('SELECT inicio FROM vinculos_carteira_grupo WHERE carteira_id = ?', nova.id)).inicio, '2026-10-01');
  assert.equal((await db.get("SELECT grupo_carteira_id FROM carteiras WHERE codigo_carteira = 'C0101-11'")).grupo_carteira_id, null);
  const empresas = await db.get("SELECT id FROM grupos_carteira WHERE nome = 'Empresas Centro'");
  assert.equal((await db.get("SELECT grupo_carteira_id FROM carteiras WHERE codigo_carteira = 'C0101-12'")).grupo_carteira_id, empresas.id);
  assert.match(r.erros.find((e) => e.linha === 5).mensagem, /não cadastrada/);
  assert.match(r.erros.find((e) => e.linha === 6).mensagem, /futura/);
});

test('restrições do banco viram mensagens de negócio iguais no SQLite e no MySQL', async () => {
  const db = await novoBanco();
  const { criar, excluir } = await import('../src/cadastros.js');
  await assert.rejects(criar(db, 'filiais', { codigo_filial: '0101', nome: 'Duplicada' }), /Já existe uma agência com o mesmo valor em Código/);
  await assert.rejects(criar(db, 'filiais', { codigo_filial: '0109', nome: 'x'.repeat(201) }), /Nome deve ter no máximo 200 caracteres/);
  const filial = await db.get("SELECT id FROM filiais WHERE codigo_filial = '0101'");
  const pf = await db.get("SELECT id FROM segmentos WHERE codigo = 'PF-VAR'");
  await assert.rejects(criar(db, 'grupos_carteira', { nome: 'varejo urbano centro', filial_id: filial.id, segmento_id: pf.id }), /mesmo valor em Nome \+ Agência|mesmo valor em Agência \+ Nome/);
  await assert.rejects(excluir(db, 'filiais', filial.id), /Use a inativação/);
  const nova = await criar(db, 'filiais', { codigo_filial: '0109', nome: 'Agência Nova', porte: 'PORTE_I' });
  assert.equal(nova.porte, 'PORTE_I');
  assert.deepEqual(await excluir(db, 'filiais', nova.id), { ok: true });
});
