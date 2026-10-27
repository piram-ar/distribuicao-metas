// Acesso ao banco. DB_CLIENT escolhe o banco: sqlite (desenvolvimento, testes) ou mysql (produção).
// Os dois adaptadores têm a mesma interface assíncrona:
//   get(sql, ...params) → primeira linha | all → linhas | run → { changes, lastInsertRowid } | exec(sql)
//   consultar(sql, ...params) → { colunas, linhas } | transacao(fn, { desfazer }) | fechar()
//   sql.*: trechos de SQL que mudam entre os bancos (inserirIgnorando, aoConflitar, listar, fimDoMes, inteiro)
// Parâmetros sempre com "?". Datas e instantes são texto ISO nos dois bancos.
import { abrirSqlite } from './db-sqlite.js';

export { INICIO_DESCONHECIDO, VERSAO_ESQUEMA } from './db-sqlite.js';

// `destino`: caminho do arquivo SQLite (ou ':memory:') ou a seção `banco` da configuração.
export async function abrirBanco(destino, opcoes = {}) {
  if (typeof destino === 'string') return abrirSqlite(destino);
  if (destino.cliente === 'mysql') {
    const { abrirMysql } = await import('./db-mysql.js');
    return abrirMysql(destino, opcoes);
  }
  return abrirSqlite(destino.arquivo);
}

// Transação (savepoint quando já existe uma aberta no mesmo fluxo da requisição).
export const transacao = (db, fn, opcoes) => db.transacao(fn, opcoes);

// Erros de restrição dos dois bancos num formato comum:
//   { tipo: 'unico', colunas: [...] } | { tipo: 'referencia' } | { tipo: 'regra' } | { tipo: 'tamanho' } | null
export function classificarErroSql(erro) {
  const msg = String(erro?.message ?? '');
  if (msg.includes('UNIQUE constraint failed')) {
    return { tipo: 'unico', colunas: msg.split(':')[1].split(',').map((s) => s.trim().split('.')[1]) };
  }
  if (erro?.code === 'ER_DUP_ENTRY') {
    // "Duplicate entry 'x' for key 'tabela.indice'": os índices únicos têm o nome das colunas, separadas por "__".
    const indice = msg.match(/for key '(?:[^'.]+\.)?([^']+)'/)?.[1] ?? '';
    return { tipo: 'unico', colunas: indice.split('__') };
  }
  // MySQL: a variante sem "_2" aparece quando o usuário não enxerga os detalhes da tabela relacionada.
  if (msg.includes('FOREIGN KEY constraint failed')
    || ['ER_ROW_IS_REFERENCED', 'ER_ROW_IS_REFERENCED_2', 'ER_NO_REFERENCED_ROW', 'ER_NO_REFERENCED_ROW_2'].includes(erro?.code)) {
    return { tipo: 'referencia' };
  }
  if (msg.includes('CHECK constraint failed') || erro?.code === 'ER_CHECK_CONSTRAINT_VIOLATED') return { tipo: 'regra' };
  if (erro?.code === 'ER_DATA_TOO_LONG') return { tipo: 'tamanho', coluna: msg.match(/column '([^']+)'/)?.[1] };
  return null;
}
