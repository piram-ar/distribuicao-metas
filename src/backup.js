// Cópia de segurança consistente do banco SQLite, segura com a aplicação em execução
// (VACUUM INTO gera um arquivo compacto a partir de um instantâneo da transação).
// Uso: node src/backup.js [pasta_destino] [dias_de_retencao]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { carregarConfig } from './config.js';

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = carregarConfig(raiz);
const pasta = path.resolve(raiz, process.argv[2] || 'backups');
const manterDias = Number(process.argv[3] || 30);

if (!fs.existsSync(config.dbPath)) {
  console.error(`Banco não encontrado: ${config.dbPath}`);
  process.exit(1);
}
fs.mkdirSync(pasta, { recursive: true });

const carimbo = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const destino = path.join(pasta, `metas-${carimbo}.db`);
const db = new DatabaseSync(config.dbPath);
db.exec(`VACUUM INTO '${destino.replace(/'/g, "''")}'`);
db.close();
console.log(`Backup gerado: ${destino} (${(fs.statSync(destino).size / 1024).toFixed(0)} KB)`);

if (manterDias > 0) {
  const limite = Date.now() - manterDias * 86400000;
  for (const arquivo of fs.readdirSync(pasta)) {
    const completo = path.join(pasta, arquivo);
    if (/^metas-\d{8}-\d{6}\.db$/.test(arquivo) && fs.statSync(completo).mtimeMs < limite) {
      fs.unlinkSync(completo);
      console.log(`Removido (mais de ${manterDias} dias): ${arquivo}`);
    }
  }
}
