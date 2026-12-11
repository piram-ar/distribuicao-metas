import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ESQUEMA_MYSQL } from '../src/db-mysql.js';

// Regras do MySQL 8 que o SQLite não tem e que só apareceriam ao subir num MySQL (v2.4.2: a v2.4.0/2.4.1 não subia com
// "Cannot add foreign key constraint" por causa da ciclo_pausas). Conferidas no texto do esquema, sem servidor MySQL.
const tabelas = ESQUEMA_MYSQL.map(([nome, sql]) => [nome, String(sql)]);
const identificadores = (texto) => new Set(texto.match(/[a-z_][a-z0-9_]*/gi) ?? []);
const chavesComAcao = (sql) => [...sql.matchAll(/FOREIGN KEY \(([^)]+)\) REFERENCES [^\n,]*?ON (DELETE|UPDATE) (CASCADE|SET NULL|SET DEFAULT)/gi)]
  .flatMap((m) => m[1].split(',').map((c) => c.trim()));

test('esquema MySQL: coluna base de coluna gerada STORED não tem chave estrangeira com CASCADE/SET NULL', () => {
  assert.ok(tabelas.length > 20);
  for (const [nome, sql] of tabelas) {
    const comAcao = chavesComAcao(sql);
    for (const [, expressao] of sql.matchAll(/GENERATED ALWAYS AS \((.*)\) STORED/gi)) {
      const base = [...identificadores(expressao)].filter((c) => comAcao.includes(c));
      assert.deepEqual(base, [], `${nome}: ${base.join(', ')} é base de coluna gerada e tem ação referencial`);
    }
  }
});

test('esquema MySQL: coluna com chave estrangeira com ação referencial não aparece em CHECK', () => {
  for (const [nome, sql] of tabelas) {
    const comAcao = chavesComAcao(sql);
    for (const [, expressao] of sql.matchAll(/CHECK \((.*)\)/gi)) {
      const usadas = [...identificadores(expressao)].filter((c) => comAcao.includes(c));
      assert.deepEqual(usadas, [], `${nome}: ${usadas.join(', ')} está em CHECK e em chave estrangeira com ação referencial`);
    }
  }
});
