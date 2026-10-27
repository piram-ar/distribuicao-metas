import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { abrirBanco } from '../src/db.js';
import { popularSeed, garantirUsuariosExemplo, ANO_CICLO_EXEMPLO as ANO } from '../src/seed.js';
import * as mesa from '../src/mesa.js';
import { copiarSqliteParaMysql } from '../src/copiar-sqlite-mysql.js';
import { bancoVazio, MYSQL } from './apoio.js';

test('cópia de um banco SQLite para o MySQL vazio preserva ids, JSON e o estado das distribuições', { skip: MYSQL ? false : 'requer TEST_MYSQL_URL' }, async () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'metas-copia-teste-'));
  const arquivo = path.join(pasta, 'origem.db');
  const origem = await abrirBanco(arquivo);
  await popularSeed(origem);
  await garantirUsuariosExemplo(origem);
  const f1 = (await origem.get("SELECT id FROM filiais WHERE codigo_filial = '0101'")).id;
  const antes = await mesa.resumoFilial(origem, ANO, f1);
  const contar = async (db, t) => (await db.get(`SELECT COUNT(*) AS n FROM ${t}`)).n;
  const esperado = {};
  for (const t of ['historico_movimentacao', 'distribuicao_itens', 'distribuicao_mensal', 'vinculos_carteira_grupo', 'usuarios']) esperado[t] = await contar(origem, t);
  const item = await origem.get('SELECT id, carteiras_json FROM distribuicao_itens ORDER BY id LIMIT 1');
  await origem.fechar();

  const destino = await bancoVazio();
  const contagem = await copiarSqliteParaMysql(arquivo, destino, { log: () => {} });
  for (const [t, n] of Object.entries(esperado)) {
    assert.equal(contagem[t], n, t);
    assert.equal(await contar(destino, t), n, t);
  }
  assert.equal((await destino.get('SELECT carteiras_json FROM distribuicao_itens WHERE id = ?', item.id)).carteiras_json, item.carteiras_json);
  const depois = await mesa.resumoFilial(destino, ANO, f1);
  assert.deepEqual(depois.pares.map((p) => [p.distribuido, p.desatualizada]), antes.pares.map((p) => [p.distribuido, p.desatualizada]));
  assert.equal(depois.pendencias.length, 0);
  // Novos registros continuam a numeração depois dos ids copiados; a cópia não roda num banco com dados.
  const { lastInsertRowid } = await destino.run("INSERT INTO segmentos (codigo, nome) VALUES ('NOVO', 'Novo')");
  assert.ok(lastInsertRowid > 3);
  await assert.rejects(copiarSqliteParaMysql(arquivo, destino, { log: () => {} }), /banco vazio/);
  fs.rmSync(pasta, { recursive: true, force: true });
});
