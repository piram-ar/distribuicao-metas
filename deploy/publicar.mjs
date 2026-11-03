// Deploy em um comando: testes, pacote Linux, envio ao servidor e instalação com o metas-atualizar. Usado na máquina
// de desenvolvimento (npm run deploy) e na pipeline do GitLab (.gitlab-ci.yml, com --sem-pacote).
//
//   npm run deploy                              (lê DEPLOY_SSH e as demais do .env da raiz, fora do Git)
//   npm run deploy -- --backup-confirmado       (MySQL: o DBA já confirmou o backup; não pergunta no servidor)
//   npm run deploy -- --node C:\Downloads\node-v24.11.1-linux-x64.tar.xz   (embute o Node.js no pacote)
//   node deploy/publicar.mjs --sem-pacote       (envia o pacote que já está em dist/, gerado num passo anterior)
//
// Variáveis (modelo em .env.exemplo; na pipeline, variáveis de CI/CD do GitLab):
//   DEPLOY_SSH               usuario@servidor de produção (obrigatória). Usuário root ou com sudo.
//   DEPLOY_SSH_PORTA         porta do SSH (padrão 22)
//   DEPLOY_PASTA             pasta temporária no servidor para o pacote (padrão /var/tmp)
//   DEPLOY_SSH_CHAVE         arquivo da chave privada (padrão: a do ~/.ssh); na pipeline, variável do tipo File
//   DEPLOY_SSH_KNOWN_HOSTS   arquivo com a chave do servidor (linha do ssh-keyscan); obrigatória fora de um terminal
//   DEPLOY_MODO              completo (padrão: roda o instalar.sh) ou aplicacao (só troca a aplicação e reinicia)
//   DEPLOY_PREFIXO, DEPLOY_SERVICO, DEPLOY_ENV_ARQUIVO, DEPLOY_URL_SAUDE
//                            servidor fora do padrão: --prefixo, --servico, --env e --saude do metas-atualizar
//   DEPLOY_BACKUP_CONFIRMADO sim = o mesmo que --backup-confirmado
//
// Usa o ssh e o scp do sistema (OpenSSH, que já vem no Windows 10+). Num terminal, a senha do sudo, se houver, é
// pedida pelo próprio servidor; fora dele (pipeline), o sudo precisa funcionar sem senha. Guia: docs/DEPLOY-LINUX.md,
// seção 8 (8.4: pipeline do GitLab).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const env = (nome) => (process.env[nome] ?? '').trim();
const backupConfirmado = args.includes('--backup-confirmado') || /^(sim|s|true|1)$/i.test(env('DEPLOY_BACKUP_CONFIRMADO'));
const semPacote = args.includes('--sem-pacote');
const argsPacote = args.filter((a) => a !== '--backup-confirmado' && a !== '--sem-pacote');
const interativo = Boolean(process.stdin.isTTY);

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

// Os valores vão para a linha de comando do servidor: só caracteres que não precisam de aspas.
const CAMINHO = /^\/[A-Za-z0-9._/-]*$/;
const destino = env('DEPLOY_SSH');
const porta = env('DEPLOY_SSH_PORTA') || '22';
const pasta = (env('DEPLOY_PASTA') || '/var/tmp').replace(/\/+$/, '');
const modo = env('DEPLOY_MODO') || 'completo';
if (!/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$/.test(destino)) {
  falhar('Informe o servidor: DEPLOY_SSH=usuario@servidor (no .env da raiz ou nas variáveis de CI/CD; modelo em .env.exemplo).');
}
if (!/^\d+$/.test(porta)) falhar(`DEPLOY_SSH_PORTA inválida: ${porta}`);
if (!CAMINHO.test(pasta)) falhar(`DEPLOY_PASTA inválida: ${pasta} (caminho absoluto, sem espaços).`);
if (!['completo', 'aplicacao'].includes(modo)) falhar(`DEPLOY_MODO inválido: ${modo} (completo ou aplicacao).`);

const opcoesServidor = modo === 'aplicacao' ? ['--so-aplicacao'] : [];
for (const [variavel, opcao, formato] of [
  ['DEPLOY_PREFIXO', '--prefixo', CAMINHO],
  ['DEPLOY_SERVICO', '--servico', /^[A-Za-z0-9@._-]+$/],
  ['DEPLOY_ENV_ARQUIVO', '--env', CAMINHO],
  ['DEPLOY_URL_SAUDE', '--saude', /^https?:\/\/[A-Za-z0-9.:[\]-]+(\/[A-Za-z0-9._~/-]*)?$/],
]) {
  const valor = env(variavel);
  if (!valor) continue;
  if (!formato.test(valor)) falhar(`${variavel} inválida: ${valor}`);
  opcoesServidor.push(opcao, valor);
}
if (backupConfirmado) opcoesServidor.push('--backup-confirmado');

// Opções comuns ao ssh e ao scp. Fora de um terminal não há como perguntar nada: chave conhecida obrigatória
// (StrictHostKeyChecking) e nenhuma senha (BatchMode).
const opcoesSsh = [];
const knownHosts = env('DEPLOY_SSH_KNOWN_HOSTS');
if (knownHosts) {
  if (!fs.existsSync(knownHosts)) falhar(`DEPLOY_SSH_KNOWN_HOSTS não encontrado: ${knownHosts}`);
  opcoesSsh.push('-o', `UserKnownHostsFile=${knownHosts}`, '-o', 'StrictHostKeyChecking=yes');
} else if (!interativo) {
  falhar('Fora de um terminal, informe DEPLOY_SSH_KNOWN_HOSTS com a chave do servidor (ssh-keyscan -p <porta> <servidor>).');
}
if (!interativo) opcoesSsh.push('-o', 'BatchMode=yes');

let chaveTemporaria = '';
const chave = env('DEPLOY_SSH_CHAVE');
if (chave) {
  if (!fs.existsSync(chave)) falhar(`DEPLOY_SSH_CHAVE não encontrado: ${chave}`);
  // O OpenSSH recusa chave que outros usuários podem ler. A variável File do GitLab herda as permissões da pasta do
  // job (no Windows, ACL), então vai uma cópia restrita ao usuário atual, com fim de linha LF.
  chaveTemporaria = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'metas-deploy-')), 'chave');
  fs.writeFileSync(chaveTemporaria, `${fs.readFileSync(chave, 'utf8').replace(/\r\n/g, '\n').trimEnd()}\n`, { mode: 0o600 });
  if (process.platform === 'win32') {
    const eu = spawnSync('whoami', { encoding: 'utf8' }).stdout.trim();
    const r = spawnSync('icacls', [chaveTemporaria, '/inheritance:r', '/grant:r', `${eu}:F`], { encoding: 'utf8' });
    if (r.status !== 0) falhar(`Não foi possível restringir a permissão da chave SSH: ${r.stderr || r.stdout}`);
  }
  opcoesSsh.push('-i', chaveTemporaria, '-o', 'IdentitiesOnly=yes');
}
process.on('exit', () => {
  if (chaveTemporaria) fs.rmSync(path.dirname(chaveTemporaria), { recursive: true, force: true });
});

const versao = JSON.parse(fs.readFileSync(path.join(raiz, 'package.json'), 'utf8')).version;
const arquivo = `distribuicao-metas-${versao}-linux.tar.gz`;
const local = path.join(raiz, 'dist', arquivo);

if (semPacote) {
  if (!fs.existsSync(local) || !fs.existsSync(`${local}.sha256`)) falhar(`Pacote não encontrado: ${local} (e o .sha256). Gere com npm run build.`);
  passo(`Usando o pacote ${arquivo} já gerado`);
} else {
  passo(`Gerando o pacote ${versao} (testes incluídos)`);
  if (executar(process.execPath, [path.join('deploy', 'empacotar-linux.mjs'), ...argsPacote]) !== 0) falhar('Pacote não gerado.');
}

// O metas-atualizar vai junto com o pacote: a primeira atualização funciona mesmo antes de ele estar instalado no
// servidor, e o script usado é sempre o da mesma versão.
const script = `metas-atualizar-${versao}`;
passo(`Enviando para ${destino}:${pasta}`);
const enviados = [local, `${local}.sha256`];
const copia = path.join(raiz, 'dist', script);
// Fim de linha LF: um checkout no Windows com CRLF quebraria o bash.
fs.writeFileSync(copia, fs.readFileSync(path.join(raiz, 'deploy', 'linux', 'metas-atualizar'), 'utf8').replace(/\r\n/g, '\n'));
const statusScp = executar('scp', ['-P', porta, ...opcoesSsh, ...enviados, copia, `${destino}:${pasta}/`]);
fs.rmSync(copia, { force: true });
if (statusScp !== 0) falhar('Falha ao copiar para o servidor (confira DEPLOY_SSH, a porta, a chave e o known_hosts).');

passo(`Instalando no servidor (metas-atualizar${modo === 'aplicacao' ? ', só a aplicação' : ''})`);
// Fora de um terminal, sudo -n: falha na hora em vez de esperar uma senha que ninguém vai digitar.
const sudo = destino.startsWith('root@') ? '' : interativo ? 'sudo ' : 'sudo -n ';
const remotos = [`${pasta}/${arquivo}`, `${pasta}/${arquivo}.sha256`, `${pasta}/${script}`].join(' ');
const atualizar = `${sudo}bash ${pasta}/${script} ${opcoesServidor.join(' ')} ${pasta}/${arquivo}`.replace(/ +/g, ' ');
// Os arquivos enviados saem do servidor depois de uma atualização bem-sucedida; numa falha ficam para repetir.
const comando = `${atualizar} && rm -f ${remotos}`;
// -t (terminal interativo) para a senha do sudo e a confirmação do backup do MySQL, quando há terminal.
if (executar('ssh', [...(interativo ? ['-t'] : []), '-p', porta, ...opcoesSsh, destino, comando]) !== 0) {
  falhar(`A atualização não foi concluída (mensagens acima). O pacote ficou em ${destino}:${pasta} para repetir:\n  ssh -t ${destino} "${atualizar.replace('sudo -n ', 'sudo ')}"`);
}
passo(`Versão ${versao} publicada em ${destino}.`);
