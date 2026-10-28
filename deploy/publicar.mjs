// Deploy em um comando: testes, pacote Linux, envio ao servidor e instalação com o metas-atualizar.
//
//   npm run deploy                              (lê DEPLOY_SSH e as demais do .env da raiz, fora do Git)
//   npm run deploy -- --backup-confirmado       (MySQL: o DBA já confirmou o backup; não pergunta no servidor)
//   npm run deploy -- --node C:\Downloads\node-v24.11.1-linux-x64.tar.xz   (embute o Node.js no pacote)
//
// Variáveis (modelo em .env.exemplo):
//   DEPLOY_SSH         usuario@servidor de produção (obrigatória). Usuário root ou com sudo.
//   DEPLOY_SSH_PORTA   porta do SSH (padrão 22)
//   DEPLOY_PASTA       pasta temporária no servidor para o pacote (padrão /var/tmp)
//
// Usa o ssh e o scp do sistema (OpenSSH, que já vem no Windows 10+); a senha do sudo, se houver, é pedida pelo
// próprio servidor no terminal. Guia: docs/DEPLOY-LINUX.md, seção 8.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const backupConfirmado = args.includes('--backup-confirmado');
const argsPacote = args.filter((a) => a !== '--backup-confirmado');

const passo = (texto) => console.log(`\n==> ${texto}`);
function falhar(texto) {
  console.error(`\nERRO: ${texto}`);
  process.exit(1);
}
function executar(comando, argumentos) {
  const r = spawnSync(comando, argumentos, { cwd: raiz, stdio: 'inherit' });
  if (r.error) falhar(`Não foi possível executar ${comando}: ${r.error.message}`);
  return r.status;
}

const destino = (process.env.DEPLOY_SSH ?? '').trim();
const porta = (process.env.DEPLOY_SSH_PORTA ?? '').trim() || '22';
const pasta = ((process.env.DEPLOY_PASTA ?? '').trim() || '/var/tmp').replace(/\/+$/, '');
if (!/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$/.test(destino)) {
  falhar('Informe o servidor no .env da raiz: DEPLOY_SSH=usuario@servidor (modelo em .env.exemplo).');
}
if (!/^\d+$/.test(porta)) falhar(`DEPLOY_SSH_PORTA inválida: ${porta}`);
if (!/^\/[A-Za-z0-9._/-]*$/.test(pasta)) falhar(`DEPLOY_PASTA inválida: ${pasta} (caminho absoluto, sem espaços).`);

const versao = JSON.parse(fs.readFileSync(path.join(raiz, 'package.json'), 'utf8')).version;
const arquivo = `distribuicao-metas-${versao}-linux.tar.gz`;
const local = path.join(raiz, 'dist', arquivo);

passo(`Gerando o pacote ${versao} (testes incluídos)`);
if (executar(process.execPath, [path.join('deploy', 'empacotar-linux.mjs'), ...argsPacote]) !== 0) falhar('Pacote não gerado.');

// O metas-atualizar vai junto com o pacote: a primeira atualização funciona mesmo antes de ele estar instalado no
// servidor, e o script usado é sempre o da mesma versão.
const script = `metas-atualizar-${versao}`;
passo(`Enviando para ${destino}:${pasta}`);
const enviados = [local, `${local}.sha256`];
const copia = path.join(raiz, 'dist', script);
// Fim de linha LF: um checkout no Windows com CRLF quebraria o bash.
fs.writeFileSync(copia, fs.readFileSync(path.join(raiz, 'deploy', 'linux', 'metas-atualizar'), 'utf8').replace(/\r\n/g, '\n'));
const statusScp = executar('scp', ['-P', porta, ...enviados, copia, `${destino}:${pasta}/`]);
fs.rmSync(copia, { force: true });
if (statusScp !== 0) falhar('Falha ao copiar para o servidor (confira DEPLOY_SSH, a porta e a chave/senha do SSH).');

passo('Instalando no servidor (metas-atualizar)');
const sudo = destino.startsWith('root@') ? '' : 'sudo ';
const remotos = [`${pasta}/${arquivo}`, `${pasta}/${arquivo}.sha256`, `${pasta}/${script}`].join(' ');
// Os arquivos enviados saem do servidor depois de uma atualização bem-sucedida; numa falha ficam para repetir.
const comando = `${sudo}bash ${pasta}/${script}${backupConfirmado ? ' --backup-confirmado' : ''} ${pasta}/${arquivo} && rm -f ${remotos}`;
// -t: terminal interativo para a senha do sudo e a confirmação do backup do MySQL.
if (executar('ssh', ['-t', '-p', porta, destino, comando]) !== 0) {
  falhar(`A atualização não foi concluída (mensagens acima). O pacote ficou em ${destino}:${pasta} para repetir:\n  ssh -t ${destino} "${sudo}bash ${pasta}/${script} ${pasta}/${arquivo}"`);
}
passo(`Versão ${versao} publicada em ${destino}.`);
