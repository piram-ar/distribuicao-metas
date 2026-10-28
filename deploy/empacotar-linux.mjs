// Gera o pacote de produção para Linux: dist/distribuicao-metas-<versão>-linux.tar.gz (+ .sha256).
// Roda os testes antes. Funciona no Windows e no Linux: o tar é montado aqui mesmo, com dono root e
// permissões 644/755 (o tar.exe do Windows gravaria tudo como 666/777, gravável por qualquer usuário no servidor).
//
//   npm run build
//   npm run build -- --sem-testes
//   npm run build -- --node C:\Downloads\node-v24.11.1-linux-x64.tar.xz   (inclui o Node.js, para servidor sem internet)
//
// Conteúdo do pacote:
//   app/      aplicação (server.js, src, shared, public, package.json, node_modules de produção) — sem testes nem dados
//   deploy/   instalar.sh, serviço e timer do systemd, metas-admin, metas-atualizar, metas.env.exemplo, apache/
//   docs/     guias de deploy, Apache e variáveis de ambiente
//   runtime/  Node.js para Linux x64 (só com --node)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Executáveis no pacote (755); os demais arquivos ficam 644 e as pastas 755.
const EXECUTAVEIS = /(\.sh|\/metas-admin|\/metas-atualizar)$/;

// Arquivo tar (formato ustar) com o conteúdo da pasta `origem`, sob o nome `base`.
function montarTar(origem, base) {
  const partes = [];
  const mtime = Math.floor(Date.now() / 1000);
  const cabecalho = (nome, { tipo, modo, tamanho = 0 }) => {
    const h = Buffer.alloc(512);
    let prefixo = '';
    if (Buffer.byteLength(nome) > 100) {
      const corte = nome.lastIndexOf('/', 155);
      [prefixo, nome] = [nome.slice(0, corte), nome.slice(corte + 1)];
      if (corte < 0 || Buffer.byteLength(nome) > 100) throw new Error(`Caminho longo demais para o tar: ${prefixo}/${nome}`);
    }
    const octal = (n, tam) => n.toString(8).padStart(tam - 1, '0') + '\0';
    h.write(nome, 0, 100);
    h.write(octal(modo, 8), 100);
    h.write(octal(0, 8), 108);
    h.write(octal(0, 8), 116);
    h.write(octal(tamanho, 12), 124);
    h.write(octal(mtime, 12), 136);
    h.write('        ', 148);
    h.write(tipo, 156);
    h.write('ustar\u000000', 257);
    h.write('root', 265);
    h.write('root', 297);
    h.write(prefixo, 345, 155);
    h.write(octal(h.reduce((soma, b) => soma + b, 0), 7) + ' ', 148);
    return h;
  };
  const percorrer = (pasta, nome) => {
    partes.push(cabecalho(`${nome}/`, { tipo: '5', modo: 0o755 }));
    for (const item of fs.readdirSync(pasta).sort()) {
      const completo = path.join(pasta, item);
      if (fs.statSync(completo).isDirectory()) { percorrer(completo, `${nome}/${item}`); continue; }
      const conteudo = fs.readFileSync(completo);
      partes.push(cabecalho(`${nome}/${item}`, { tipo: '0', modo: EXECUTAVEIS.test(`${nome}/${item}`) ? 0o755 : 0o644, tamanho: conteudo.length }));
      partes.push(conteudo, Buffer.alloc((512 - (conteudo.length % 512)) % 512));
    }
  };
  percorrer(origem, base);
  partes.push(Buffer.alloc(1024));
  return Buffer.concat(partes);
}

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const semTestes = args.includes('--sem-testes');
const iNode = args.indexOf('--node');
const runtime = iNode >= 0 ? path.resolve(args[iNode + 1] ?? '') : null;

const versao = JSON.parse(fs.readFileSync(path.join(raiz, 'package.json'), 'utf8')).version;
const nome = `distribuicao-metas-${versao}`;
const dist = path.join(raiz, 'dist');
const staging = path.join(dist, nome);
const arquivo = `${nome}-linux.tar.gz`;

const passo = (texto) => console.log(`\n==> ${texto}`);
function falhar(texto) {
  console.error(`\nERRO: ${texto}`);
  process.exit(1);
}

if (runtime) {
  if (!fs.existsSync(runtime)) falhar(`Arquivo do Node.js não encontrado: ${runtime}`);
  if (!/^node-v\d+\.\d+\.\d+-linux-x64\.tar\.xz$/.test(path.basename(runtime))) {
    falhar('Use o pacote oficial node-vXX.Y.Z-linux-x64.tar.xz de https://nodejs.org/dist/ (versão 22.13 ou superior).');
  }
}

if (!semTestes) {
  passo('Executando os testes');
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--test'], { cwd: raiz, stdio: 'inherit' });
  if (r.status !== 0) falhar('Testes falharam: pacote não gerado.');
}

passo(`Montando ${nome}`);
fs.rmSync(staging, { recursive: true, force: true });
fs.rmSync(path.join(dist, arquivo), { force: true });
fs.mkdirSync(staging, { recursive: true });

// Arquivos de texto vão com fim de linha LF (o checkout no Windows pode ter CRLF, que quebra scripts bash e o systemd).
const TEXTO = new Set(['.js', '.mjs', '.json', '.css', '.html', '.md', '.sh', '.service', '.timer', '.conf', '.inc', '.exemplo', '.txt', '.svg', '']);
function copiar(origem, destino) {
  if (fs.statSync(origem).isDirectory()) {
    fs.mkdirSync(destino, { recursive: true });
    for (const item of fs.readdirSync(origem)) copiar(path.join(origem, item), path.join(destino, item));
    return;
  }
  fs.mkdirSync(path.dirname(destino), { recursive: true });
  const partes = origem.split(path.sep);
  const vendor = partes.includes('vendor') || partes.includes('node_modules'); // bibliotecas de terceiros vão byte a byte
  if (TEXTO.has(path.extname(origem)) && !vendor) fs.writeFileSync(destino, fs.readFileSync(origem, 'utf8').replace(/\r\n/g, '\n'));
  else fs.copyFileSync(origem, destino);
}

for (const item of ['server.js', 'package.json', 'package-lock.json', 'src', 'shared', 'public']) copiar(path.join(raiz, item), path.join(staging, 'app', item));
// Dependências de produção (driver mysql2) vão prontas no pacote: o servidor não precisa de npm nem de internet.
const lock = JSON.parse(fs.readFileSync(path.join(raiz, 'package-lock.json'), 'utf8'));
for (const [chave, pacote] of Object.entries(lock.packages)) {
  if (!chave.startsWith('node_modules/') || chave.indexOf('node_modules/', 1) > 0 || pacote.dev) continue;
  const origem = path.join(raiz, ...chave.split('/'));
  if (!fs.existsSync(origem)) falhar(`Dependência ausente: ${chave}. Rode npm ci antes do build.`);
  copiar(origem, path.join(staging, 'app', ...chave.split('/')));
}
copiar(path.join(raiz, 'deploy', 'linux'), path.join(staging, 'deploy'));
for (const doc of ['DEPLOY-LINUX.md', 'APACHE.md', 'MYSQL.md', 'VARIAVEIS-AMBIENTE.md']) copiar(path.join(raiz, 'docs', doc), path.join(staging, 'docs', doc));
if (runtime) copiar(runtime, path.join(staging, 'runtime', path.basename(runtime)));

fs.writeFileSync(path.join(staging, 'LEIA-ME.txt'), `Distribuição de Metas ${versao} — pacote de produção para Linux (Rocky Linux 9 / RHEL 9)

Instalação (como root, nesta pasta):
  sudo bash deploy/instalar.sh --url https://metas.cooperativa.com.br

Atualização (as variáveis em /etc/distribuicao-metas/metas.env são mantidas):
  sudo bash deploy/instalar.sh

Requisitos: Node.js 22.13 ou superior${runtime ? ` (incluído em runtime/: ${path.basename(runtime)})` : ' (docs/DEPLOY-LINUX.md, passo 2)'} e Apache httpd com mod_ssl.
O Python do sistema não é usado.

Guias: docs/DEPLOY-LINUX.md (passo a passo), docs/MYSQL.md (banco), docs/APACHE.md, docs/VARIAVEIS-AMBIENTE.md
`);

passo(`Compactando ${arquivo}`);
fs.writeFileSync(path.join(dist, arquivo), zlib.gzipSync(montarTar(staging, nome), { level: 9 }));
fs.rmSync(staging, { recursive: true, force: true });

const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(dist, arquivo))).digest('hex');
fs.writeFileSync(path.join(dist, `${arquivo}.sha256`), `${hash}  ${arquivo}\n`);
console.log(`\nPacote: ${path.join(dist, arquivo)} (${Math.round(fs.statSync(path.join(dist, arquivo)).size / 1024)} KB)`);
console.log(`SHA-256: ${hash}`);
