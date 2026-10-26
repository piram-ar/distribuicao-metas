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
import { carregarConfig } from './src/config.js';

const raiz = path.dirname(fileURLToPath(import.meta.url));
const config = carregarConfig(raiz);
const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);

const db = abrirBanco(config.dbPath);
log(`Banco de dados: ${config.dbPath}`);
if (config.carregarDadosExemplo && bancoVazio(db)) {
  popularSeed(db);
  log('Banco vazio: dados de exemplo carregados (ciclo 2027).');
}

const { auth: opcoesAuth } = config;
if (opcoesAuth.modo === 'simulado') garantirUsuariosExemplo(db);
for (const login of garantirAdministradores(db, opcoesAuth.administradores)) log(`Administrador inicial cadastrado: ${login}`);
if (opcoesAuth.modo !== 'desativado' && !db.prepare("SELECT 1 FROM usuarios WHERE perfil = 'ADMINISTRADOR' AND status = 'ATIVO'").get()) {
  log('Atenção: não há administrador ativo. Informe auth.administradores no config.json e reinicie.');
}
const auth = criarAutenticacao(db, opcoesAuth, { confiarProxy: config.confiarProxy, log });
log({
  entra: `Autenticação: Microsoft Entra ID (locatário ${opcoesAuth.tenantId}, retorno ${new URL('/auth/retorno', opcoesAuth.urlPublica || 'http://localhost').href}).`,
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
      'Cache-Control': 'no-cache',
    });
    res.end(conteudo);
  });
}

async function tratar(req, res) {
  for (const [nome, valor] of Object.entries(SEGURANCA)) res.setHeader(nome, valor);
  const url = new URL(req.url, 'http://localhost');
  if (await auth.tratar(req, res, url)) return;
  if (await api(req, res, url)) return;
  if (req.method !== 'GET') { res.writeHead(405).end(); return; }
  // A página principal exige sessão; sem ela o navegador vai direto para o login.
  if ((url.pathname === '/' || url.pathname === '/index.html') && !auth.usuarioDaRequisicao(req)) {
    res.writeHead(302, { Location: '/auth/login', 'Cache-Control': 'no-store' }).end();
    return;
  }
  servirEstatico(url, res);
}

const servidor = config.https
  ? https.createServer({ pfx: fs.readFileSync(config.https.pfx), passphrase: config.https.senha }, tratar)
  : http.createServer(tratar);

servidor.on('error', (erro) => {
  log(erro.code === 'EADDRINUSE' ? `A porta ${config.porta} já está em uso por outro programa.` : `Erro do servidor: ${erro.message}`);
  process.exit(1);
});

servidor.listen(config.porta, config.host, () => {
  const protocolo = config.https ? 'https' : 'http';
  log(`Distribuição de Metas em ${protocolo}://localhost:${config.porta} (escutando em ${config.host})`);
});

// Encerramento limpo: fecha o banco para não deixar transações pendentes.
for (const sinal of ['SIGINT', 'SIGTERM']) {
  process.on(sinal, () => {
    log('Encerrando…');
    servidor.close();
    db.close();
    process.exit(0);
  });
}
