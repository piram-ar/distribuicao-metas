import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { abrirBanco } from './src/db.js';
import { criarApi } from './src/api.js';
import { criarAutenticacao } from './src/auth.js';
import { garantirAdministradores } from './src/acesso.js';
import { bancoVazio, popularSeed, garantirUsuariosExemplo } from './src/seed.js';
import { carregarConfig, caminhoBase } from './src/config.js';

const raiz = path.dirname(fileURLToPath(import.meta.url));
const config = carregarConfig(raiz);
const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);

let db;
try {
  db = await abrirBanco(config.banco, { log });
} catch (erro) {
  log(`Não foi possível abrir o banco de dados. ${erro.message}`);
  process.exit(1);
}
log(`Ambiente: ${config.ambiente} · banco de dados: ${config.banco.descricao}`);
if (config.carregarDadosExemplo && await bancoVazio(db)) {
  await popularSeed(db);
  log('Banco vazio: dados de exemplo carregados (ciclos 2026 e 2027).');
}

const { auth: opcoesAuth } = config;
const BASE = caminhoBase(opcoesAuth.urlPublica);
if (opcoesAuth.modo === 'simulado') await garantirUsuariosExemplo(db);
if (opcoesAuth.modo === 'entra') {
  for (const login of await garantirAdministradores(db, opcoesAuth.administradores)) log(`Administrador inicial cadastrado: ${login}`);
}
const condicaoAdmin = opcoesAuth.modo === 'local' ? ' AND senha_hash IS NOT NULL' : '';
if (opcoesAuth.modo !== 'desativado' && !await db.get(`SELECT 1 FROM usuarios WHERE perfil = 'ADMINISTRADOR' AND status = 'ATIVO'${condicaoAdmin}`)) {
  log(opcoesAuth.modo === 'local'
    ? 'Atenção: não há administrador com senha. Crie o primeiro com "metas-admin criar-admin <login> <nome>" (ou node src/usuarios-cli.js).'
    : 'Atenção: não há administrador ativo. Informe ENTRA_ADMINS (ou auth.administradores no config.json) e reinicie.');
}
const auth = criarAutenticacao(db, opcoesAuth, { confiarProxy: config.confiarProxy, log });
log({
  local: `Autenticação: usuário e senha da aplicação (endereço público ${opcoesAuth.urlPublica ?? 'não informado'}).`,
  entra: `Autenticação: Microsoft Entra ID (locatário ${opcoesAuth.tenantId}, retorno ${new URL(`${BASE}/auth/retorno`, opcoesAuth.urlPublica || 'http://localhost').href}).`,
  simulado: 'Autenticação: login simulado (desenvolvimento) — escolha o usuário em /auth/login.',
  desativado: 'Atenção: autenticação DESATIVADA — qualquer pessoa com acesso à rede entra como administrador.',
}[opcoesAuth.modo]);

const api = criarApi(db, {
  permitirRecarregarExemplo: config.permitirRecarregarExemplo,
  auth,
  aposRecarregarExemplo: opcoesAuth.modo === 'simulado' ? () => garantirUsuariosExemplo(db) : null,
});

const TIPOS = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff2': 'font/woff2',
};
// /shared é servido ao navegador para que a Mesa use o mesmo motor de cálculo do servidor.
const PASTAS = [['/shared/', path.join(raiz, 'shared')], ['/', path.join(raiz, 'public')]];

const SEGURANCA = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; "
    + "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  ...(config.https || opcoesAuth.urlPublica?.startsWith('https:') ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
};

function servirEstatico(url, res) {
  const [prefixo, base] = PASTAS.find(([p]) => url.pathname.startsWith(p));
  const relativo = decodeURIComponent(url.pathname.slice(prefixo.length)) || 'index.html';
  const arquivo = path.resolve(base, relativo);
  if (!arquivo.startsWith(base + path.sep)) { res.writeHead(403).end(); return; }
  fs.readFile(arquivo, (erro, conteudo) => {
    if (erro) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Não encontrado');
      return;
    }
    res.writeHead(200, {
      'Content-Type': TIPOS[path.extname(arquivo)] || 'application/octet-stream',
      // Fontes e ícones da marca quase nunca mudam: ficam uma semana em cache. O resto é revalidado sempre.
      'Cache-Control': url.pathname.startsWith('/marca/') ? 'public, max-age=604800' : 'no-cache',
    });
    res.end(conteudo);
  });
}

async function tratar(req, res) {
  for (const [nome, valor] of Object.entries(SEGURANCA)) res.setHeader(nome, valor);
  const url = new URL(req.url, 'http://localhost');
  // Publicada em subpasta (PUBLIC_URL https://.../metas), a aplicação só responde dentro dela; daqui em diante as
  // rotas são tratadas sem o prefixo. O Apache repassa o caminho completo (ProxyPass /metas/ ...:3000/metas/).
  if (BASE) {
    if (url.pathname === BASE) { res.writeHead(301, { Location: `${BASE}/${url.search}` }).end(); return; }
    if (!url.pathname.startsWith(`${BASE}/`)) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Não encontrado'); return; }
    url.pathname = url.pathname.slice(BASE.length);
  }
  if (await auth.tratar(req, res, url)) return;
  if (await api(req, res, url)) return;
  if (req.method !== 'GET') { res.writeHead(405).end(); return; }
  // A página principal exige sessão; sem ela o navegador vai direto para o login.
  if (url.pathname === '/' || url.pathname === '/index.html') {
    const usuario = await auth.usuarioDaRequisicao(req);
    if (!usuario || usuario.trocar_senha) {
      res.writeHead(302, { Location: `${BASE}${usuario ? '/auth/trocar-senha' : '/auth/login'}`, 'Cache-Control': 'no-store' }).end();
      return;
    }
  }
  servirEstatico(url, res);
}

// Falha inesperada (ex.: banco fora do ar) responde 500 em vez de derrubar o processo.
async function tratarComSeguranca(req, res) {
  try {
    await tratar(req, res);
  } catch (erro) {
    log(`Erro ao atender ${req.method} ${req.url}: ${erro.message}`);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Erro interno.');
  }
}

const servidor = config.https
  ? https.createServer({ pfx: fs.readFileSync(config.https.pfx), passphrase: config.https.senha }, tratarComSeguranca)
  : http.createServer(tratarComSeguranca);

servidor.on('error', (erro) => {
  log(erro.code === 'EADDRINUSE' ? `A porta ${config.porta} já está em uso por outro programa.` : `Erro do servidor: ${erro.message}`);
  process.exit(1);
});

servidor.listen(config.porta, config.host, () => {
  const protocolo = config.https ? 'https' : 'http';
  log(`Distribuição de Metas em ${protocolo}://localhost:${config.porta}${BASE}/ (escutando em ${config.host})`);
});

// Encerramento limpo: fecha o banco para não deixar transações pendentes.
for (const sinal of ['SIGINT', 'SIGTERM']) {
  process.on(sinal, async () => {
    log('Encerrando…');
    servidor.close();
    await db.fechar().catch(() => {});
    process.exit(0);
  });
}
