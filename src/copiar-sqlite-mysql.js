// Cópia de um banco SQLite (desenvolvimento ou instalação Windows) para o MySQL de produção, preservando os ids.
// O banco de origem não é alterado: uma cópia temporária é aberta (e migrada para o esquema atual, se for antigo).
// O MySQL de destino precisa estar vazio (sem agências nem usuários). Tudo roda numa transação: falhou, nada fica.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ErroNegocio } from './erros.js';
import { abrirSqlite } from './db-sqlite.js';
import { ESQUEMA_MYSQL } from './db-mysql.js';
import { CODIGOS_REFERENCIA } from '../shared/produtos-referencia.js';

const LOTE = 500;
// Sessões abertas não são levadas: no novo servidor todos entram de novo.
const IGNORAR = new Set(['sessoes']);
// Referências circulares: a coluna é copiada vazia e preenchida depois que a tabela referenciada foi copiada.
const DEPOIS = { grupos_carteira: ['carteira_principal_id'] };

export async function copiarSqliteParaMysql(arquivoSqlite, mysql, { log = console.log } = {}) {
  if (mysql.dialeto !== 'mysql') throw new ErroNegocio(400, 'O destino da cópia deve ser o MySQL (DB_CLIENT=mysql).');
  if (!fs.existsSync(arquivoSqlite)) throw new ErroNegocio(404, `Arquivo não encontrado: ${arquivoSqlite}`);
  const ocupado = await mysql.get('SELECT (SELECT COUNT(*) FROM filiais) + (SELECT COUNT(*) FROM usuarios) AS n');
  if (ocupado.n > 0) throw new ErroNegocio(409, 'O MySQL já tem dados (agências ou usuários): a cópia só é feita para um banco vazio.');

  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'metas-copia-'));
  const copia = path.join(pasta, 'origem.db');
  fs.copyFileSync(arquivoSqlite, copia);
  const origem = abrirSqlite(copia);
  try {
    const contagem = {};
    await mysql.transacao(async () => {
      // Os produtos de referência (1, 15, 22) que a criação do esquema pôs no MySQL vazio saem: vêm da origem com os ids dela.
      await mysql.run(`DELETE FROM produtos WHERE codigo IN (${CODIGOS_REFERENCIA.map(() => '?').join(', ')})`, ...CODIGOS_REFERENCIA);
      for (const [tabela] of ESQUEMA_MYSQL.filter(([t]) => !IGNORAR.has(t))) {
        // Só as colunas comuns aos dois bancos. As colunas geradas do MySQL ficam de fora; as com padrão por expressão
        // (DEFAULT ('[]'), marcadas DEFAULT_GENERATED) entram.
        const doMysql = new Set((await mysql.all(`SELECT column_name AS c FROM information_schema.columns
          WHERE table_schema = DATABASE() AND table_name = ? AND extra NOT LIKE '%VIRTUAL GENERATED%' AND extra NOT LIKE '%STORED GENERATED%'`,
        tabela)).map((l) => l.c));
        const adiadas = DEPOIS[tabela] ?? [];
        const colunas = (await origem.all(`SELECT name FROM pragma_table_info('${tabela}')`)).map((c) => c.name)
          .filter((c) => doMysql.has(c) && !adiadas.includes(c));
        const linhas = await origem.all(`SELECT ${colunas.join(', ')} FROM ${tabela}`);
        for (let i = 0; i < linhas.length; i += LOTE) {
          const lote = linhas.slice(i, i + LOTE);
          await mysql.run(`INSERT INTO ${tabela} (${colunas.join(', ')}) VALUES ${lote.map(() => `(${colunas.map(() => '?').join(', ')})`).join(', ')}`,
            ...lote.flatMap((l) => colunas.map((c) => l[c])));
        }
        contagem[tabela] = linhas.length;
        log(`${tabela}: ${linhas.length} registro(s)`);
      }
      for (const [tabela, colunas] of Object.entries(DEPOIS)) {
        for (const coluna of colunas) {
          for (const l of await origem.all(`SELECT id, ${coluna} AS v FROM ${tabela} WHERE ${coluna} IS NOT NULL`)) {
            await mysql.run(`UPDATE ${tabela} SET ${coluna} = ? WHERE id = ?`, l.v, l.id);
          }
        }
      }
      await mysql.run("INSERT INTO auditoria (em, usuario, acao, detalhe) VALUES (?, 'metas-admin', 'COPIA_SQLITE_MYSQL', ?)",
        new Date().toISOString(), JSON.stringify({ origem: path.basename(arquivoSqlite), registros: contagem }));
    });
    return contagem;
  } finally {
    await origem.fechar();
    fs.rmSync(pasta, { recursive: true, force: true });
  }
}
