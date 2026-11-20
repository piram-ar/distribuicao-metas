// v2.1: importação de cadastros (célula vazia apaga, linha sem mudança não é gravada, desempenho), ações em lote e
// Painel paginado com filtros de agência e GRD.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { popularSeed, garantirUsuariosExemplo, ANO_CICLO_EXEMPLO as ANO } from '../src/seed.js';
import * as cadastros from '../src/cadastros.js';
import * as mesa from '../src/mesa.js';
import { bancoVazio } from './apoio.js';

async function novoBanco() {
  const db = await bancoVazio();
  await popularSeed(db);
  await garantirUsuariosExemplo(db);
  return db;
}
const um = (db, sql, ...p) => db.get(sql, ...p);

test('importação de cadastro: célula vazia apaga o valor; coluna fora do arquivo mantém; obrigatório e status ficam', async () => {
  const db = await novoBanco();
  const gerente = await um(db, "SELECT * FROM gerentes WHERE email IS NOT NULL ORDER BY id LIMIT 1");
  const agencia = await um(db, "SELECT * FROM filiais WHERE codigo_filial = '0101'");
  assert.ok(agencia.cidade_uf && agencia.porte && agencia.grd_id);

  // Coluna presente e vazia: apaga (texto, enum, referência com histórico). Coluna ausente: mantém (porte).
  let r = await cadastros.importarCadastro(db, 'filiais', [{ _linha: 2, codigo_filial: '0101', cidade_uf: '', matricula_grd: '' }], { simular: false });
  assert.equal(r.atualizadas, 1, JSON.stringify(r.erros));
  let depois = await um(db, 'SELECT * FROM filiais WHERE id = ?', agencia.id);
  assert.equal(depois.cidade_uf, null);
  assert.equal(depois.grd_id, null);
  assert.equal(depois.porte, agencia.porte);
  assert.ok(await um(db, 'SELECT 1 AS x FROM vinculos_filial_grd WHERE filial_id = ? AND fim IS NOT NULL', agencia.id), 'a saída do GRD entra no histórico');

  // Obrigatório (nome) e status vazios ficam como estão, com aviso; e-mail vazio apaga.
  r = await cadastros.importarCadastro(db, 'gerentes', [{ _linha: 2, matricula: gerente.matricula, nome: '', email: '', status: '' }], { simular: false });
  assert.equal(r.atualizadas, 1, JSON.stringify(r.erros));
  assert.match(r.avisos[0].mensagem, /nome, status/);
  depois = await um(db, 'SELECT * FROM gerentes WHERE id = ?', gerente.id);
  assert.equal(depois.nome, gerente.nome);
  assert.equal(depois.status, gerente.status);
  assert.equal(depois.email, null);

  // Caixa de seleção vazia volta ao padrão (não).
  await db.run("UPDATE produtos SET aceita_negativo = 1 WHERE codigo = 'CRED-PES'");
  r = await cadastros.importarCadastro(db, 'produtos', [{ _linha: 2, codigo: 'CRED-PES', aceita_negativo: '' }], { simular: false });
  assert.equal(r.atualizadas, 1, JSON.stringify(r.erros));
  assert.equal((await um(db, "SELECT aceita_negativo FROM produtos WHERE codigo = 'CRED-PES'")).aceita_negativo, 0);

  // Inclusão: vazio continua sendo "sem valor" e obrigatório vazio é erro.
  r = await cadastros.importarCadastro(db, 'segmentos', [{ _linha: 2, codigo: 'NOVO', nome: '' }], { simular: true });
  assert.equal(r.linhas_com_erro, 1);
});

test('importação de cadastro: linha igual ao registro atual não é gravada; carga grande em tempo razoável', async () => {
  const db = await novoBanco();
  const atuais = await cadastros.listar(db, 'carteiras');
  const codigoFilial = new Map((await db.all('SELECT id, codigo_filial FROM filiais')).map((f) => [f.id, f.codigo_filial]));
  const codigoSegmento = new Map((await db.all('SELECT id, codigo FROM segmentos')).map((s) => [s.id, s.codigo]));
  const linhas = atuais.map((c, i) => ({
    _linha: i + 2, codigo_carteira: c.codigo_carteira, nome: c.nome, codigo_filial: codigoFilial.get(c.filial_id),
    codigo_segmento: codigoSegmento.get(c.segmento_id), status: c.status,
  }));
  const r = await cadastros.importarCadastro(db, 'carteiras', linhas, { simular: false });
  assert.equal(r.sem_alteracao, atuais.length, JSON.stringify(r.erros));
  assert.equal(r.atualizadas, 0);
  assert.equal(r.validas, atuais.length);

  // 3.000 carteiras novas, validadas (simulação) e gravadas: as referências são lidas uma vez por carga.
  const novas = Array.from({ length: 3000 }, (_, i) => ({
    _linha: i + 2, codigo_carteira: `X${String(i).padStart(5, '0')}`, nome: `Carteira ${i}`, codigo_filial: '0101', codigo_segmento: 'PF-VAR',
  }));
  const inicio = Date.now();
  const simulacao = await cadastros.importarCadastro(db, 'carteiras', novas, { simular: true });
  assert.equal(simulacao.incluidas, 3000, JSON.stringify(simulacao.erros.slice(0, 3)));
  assert.equal((await um(db, "SELECT COUNT(*) AS n FROM carteiras WHERE codigo_carteira LIKE 'X%'")).n, 0, 'a simulação não grava');
  const carga = await cadastros.importarCadastro(db, 'carteiras', novas, { simular: false });
  assert.equal(carga.incluidas, 3000);
  const segundos = (Date.now() - inicio) / 1000;
  assert.ok(segundos < 60, `carga de 3.000 linhas (simulação + gravação) levou ${segundos.toFixed(1)} s`);
  // Reimportar o mesmo arquivo não grava nada.
  const de_novo = await cadastros.importarCadastro(db, 'carteiras', novas, { simular: true });
  assert.equal(de_novo.sem_alteracao, 3000);
});

test('ações em lote: inativar, ativar e excluir vários registros; quem tem vínculo fica de fora com o motivo', async () => {
  const db = await novoBanco();
  const novos = [];
  for (const codigo of ['L1', 'L2', 'L3']) novos.push((await cadastros.criar(db, 'segmentos', { codigo, nome: `Lote ${codigo}` })).id);
  const pf = (await um(db, "SELECT id FROM segmentos WHERE codigo = 'PF-VAR'")).id;

  let r = await cadastros.acaoEmLote(db, 'segmentos', 'inativar', [...novos, pf], { usuario: 'teste' });
  assert.equal(r.concluidos, 4);
  assert.equal((await um(db, `SELECT COUNT(*) AS n FROM segmentos WHERE status = 'INATIVO' AND id IN (${[...novos, pf].join(',')})`)).n, 4);
  r = await cadastros.acaoEmLote(db, 'segmentos', 'ativar', [pf], { usuario: 'teste' });
  assert.equal((await um(db, 'SELECT status FROM segmentos WHERE id = ?', pf)).status, 'ATIVO');

  // Excluir: os sem vínculo saem; o PF-VAR (com carteiras, grupos e metas) fica, com o motivo.
  r = await cadastros.acaoEmLote(db, 'segmentos', 'excluir', [...novos, pf], { usuario: 'teste' });
  assert.equal(r.concluidos, 3);
  assert.equal(r.falhas.length, 1);
  assert.equal(r.falhas[0].id, pf);
  assert.match(r.falhas[0].mensagem, /Não é possível excluir/);
  assert.equal((await um(db, `SELECT COUNT(*) AS n FROM segmentos WHERE id IN (${novos.join(',')})`)).n, 0);
  assert.ok(await um(db, 'SELECT 1 AS x FROM segmentos WHERE id = ?', pf));

  // Desligamento em lote (status com histórico) usa a data informada; produto de referência não inativa.
  const gerente = await um(db, "SELECT g.id FROM gerentes g WHERE NOT EXISTS (SELECT 1 FROM grupos_carteira x WHERE x.gerente_id = g.id AND x.status = 'ATIVO') LIMIT 1");
  if (gerente) {
    r = await cadastros.acaoEmLote(db, 'gerentes', 'inativar', [gerente.id], { vigencia: '2026-10-15', usuario: 'teste' });
    assert.equal(r.concluidos, 1, JSON.stringify(r.falhas));
    assert.ok(await um(db, "SELECT 1 AS x FROM vinculos_gerente_situacao WHERE gerente_id = ? AND situacao = 'INATIVO' AND inicio = '2026-10-15'", gerente.id));
  }
  const p1 = (await um(db, "SELECT id FROM produtos WHERE codigo = '1'")).id;
  r = await cadastros.acaoEmLote(db, 'produtos', 'inativar', [p1]);
  assert.equal(r.concluidos, 0);
  assert.match(r.falhas[0].mensagem, /cálculo da sugestão depende/);

  await assert.rejects(cadastros.acaoEmLote(db, 'segmentos', 'apagar', [pf]), /inválida/);
  await assert.rejects(cadastros.acaoEmLote(db, 'segmentos', 'excluir', []), /ao menos um/);
});

test('painel paginado: só as agências da página são calculadas; filtros por agência e GRD; totais do filtro', async () => {
  const db = await novoBanco();
  const [f1, f2] = await db.all('SELECT * FROM filiais ORDER BY codigo_filial');
  const grd = await um(db, 'SELECT * FROM grds WHERE id = ?', f1.grd_id);

  let p = await mesa.painel(db, ANO, null, { porPagina: 10 });
  assert.equal(p.total, 2);
  assert.equal(p.paginas, 1);
  assert.deepEqual(p.itens.map((i) => i.filial.codigo_filial), ['0101', '0102']);
  assert.equal(p.resumo.agencias, 2);
  assert.deepEqual(p.opcoes.grds.map((g) => g.id), [grd.id]);
  assert.equal(p.opcoes.sem_grd, false);

  // Página fora do intervalo vai para a última; tamanho fora da lista volta ao padrão.
  p = await mesa.painel(db, ANO, null, { pagina: 9, porPagina: 7 });
  assert.equal(p.por_pagina, 10);
  assert.equal(p.pagina, 1);

  // Filtros: agência (multisseleção) e GRD (0 = sem GRD).
  p = await mesa.painel(db, ANO, null, { filiais: [f2.id] });
  assert.deepEqual(p.itens.map((i) => i.filial.codigo_filial), ['0102']);
  await cadastros.atualizar(db, 'filiais', f2.id, { ...f2, grd_id: null });
  p = await mesa.painel(db, ANO, null, { grds: [0] });
  assert.deepEqual(p.itens.map((i) => i.filial.codigo_filial), ['0102']);
  assert.equal(p.opcoes.sem_grd, true);
  p = await mesa.painel(db, ANO, null, { grds: [grd.id, 0], filiais: [f1.id] });
  assert.deepEqual(p.itens.map((i) => i.filial.codigo_filial), ['0101']);

  // Escopo do usuário vale antes dos filtros.
  p = await mesa.painel(db, ANO, new Set([f1.id]), { filiais: [f2.id] });
  assert.equal(p.total, 0);
  assert.deepEqual(p.opcoes.filiais.map((f) => f.id), [f1.id]);
});
