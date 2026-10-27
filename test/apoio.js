// Banco dos testes: SQLite em memória ou, com TEST_MYSQL_URL, um schema MySQL de teste
// (mysql://usuario:senha@host:3306/schema?ssl=true&verificar=completa|ca|nenhuma&ca=/caminho/ca.pem).
// O schema é esvaziado a cada banco novo: use um schema só para testes e rode com npm run test:mysql
// (um arquivo de teste por vez).
import fs from 'node:fs';
import { after } from 'node:test';
import { abrirBanco } from '../src/db.js';

export const MYSQL = process.env.TEST_MYSQL_URL || null;
const abertos = [];
after(async () => {
  for (const db of abertos) await db.fechar().catch(() => {});
});

function opcoesMysql() {
  const u = new URL(MYSQL);
  return {
    cliente: 'mysql', host: u.hostname, port: Number(u.port || 3306), database: u.pathname.slice(1),
    user: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
    ssl: u.searchParams.get('ssl') === 'true', sslCa: u.searchParams.get('ca'), sslVerificar: u.searchParams.get('verificar') || 'completa', conexoes: 4,
  };
}

async function esvaziarMysql(opcoes) {
  const mysql = (await import('mysql2/promise')).default;
  const con = await mysql.createConnection({ ...opcoes, ssl: opcoes.ssl ? { ca: opcoes.sslCa ? fs.readFileSync(opcoes.sslCa, 'utf8') : undefined, rejectUnauthorized: opcoes.sslVerificar !== 'nenhuma' } : undefined });
  try {
    await con.query('SET FOREIGN_KEY_CHECKS = 0');
    const [tabelas] = await con.query('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ?', [opcoes.database]);
    for (const { t } of tabelas) await con.query(`DROP TABLE \`${t}\``);
  } finally {
    await con.end();
  }
}

export async function bancoVazio() {
  let db;
  if (MYSQL) {
    const opcoes = opcoesMysql();
    await esvaziarMysql(opcoes);
    db = await abrirBanco(opcoes, { log: () => {} });
  } else {
    db = await abrirBanco(':memory:');
  }
  abertos.push(db);
  return db;
}
