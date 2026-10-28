import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { caminhoBase } from '../src/config.js';

// Publicação em subpasta (PUBLIC_URL https://apps.cooperativa.com.br/metas): o servidor real (server.js) com SQLite,
// do jeito que o Apache repassa (ProxyPass /metas/ http://127.0.0.1:3000/metas/).

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('subpasta: caminho base tirado do PUBLIC_URL', () => {
  assert.equal(caminhoBase(null), '');
  assert.equal(caminhoBase('https://metas.coop.com.br'), '');
  assert.equal(caminhoBase('https://metas.coop.com.br/'), '');
  assert.equal(caminhoBase('https://apps.coop.com.br/metas'), '/metas');
  assert.equal(caminhoBase('https://apps.coop.com.br/sistemas/metas/'), '/sistemas/metas');
});

const portaLivre = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

async function subirServidor(publicUrl, porta, pasta) {
  const env = { ...process.env, APP_ENV: 'development', AUTH_MODE: 'simulado', HOST: '127.0.0.1', PORT: String(porta),
    PUBLIC_URL: publicUrl, DB_CLIENT: 'sqlite', DB_PATH: path.join(pasta, 'metas.db') };
  const filho = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], { cwd: raiz, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  await new Promise((resolve, reject) => {
    const limite = setTimeout(() => reject(new Error(`O servidor não subiu:\n${log}`)), 20000);
    const ler = (p) => { log += p; if (log.includes('Distribuição de Metas em')) { clearTimeout(limite); resolve(); } };
    filho.stdout.on('data', ler);
    filho.stderr.on('data', ler);
    filho.on('exit', (codigo) => { clearTimeout(limite); reject(new Error(`O servidor saiu (código ${codigo}):\n${log}`)); });
  });
  return filho;
}

test('subpasta: o servidor responde só dentro dela, com links, redirecionamentos e cookie no prefixo', async () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'metas-subpasta-'));
  const porta = await portaLivre();
  const base = `http://localhost:${porta}`;
  const filho = await subirServidor(`${base}/metas`, porta, pasta);
  const chamar = (caminho, opcoes = {}) => fetch(base + caminho, { redirect: 'manual', ...opcoes });
  try {
    // Fora da subpasta: nada (o resto do nome é de outros sistemas).
    assert.equal((await chamar('/')).status, 404);
    assert.equal((await chamar('/api/saude')).status, 404);
    assert.equal((await chamar('/metas-outro/')).status, 404);

    const semBarra = await chamar('/metas?x=1');
    assert.equal(semBarra.status, 301);
    assert.equal(semBarra.headers.get('location'), '/metas/?x=1');
    assert.equal((await chamar('/metas/api/saude')).status, 200);

    // Sem sessão, a página principal vai para o login da subpasta.
    const inicio = await chamar('/metas/');
    assert.equal(inicio.status, 302);
    assert.equal(inicio.headers.get('location'), '/metas/auth/login');

    const login = await (await chamar('/metas/auth/login')).text();
    assert.match(login, /href="\/metas\/styles\.css"/);
    assert.match(login, /src="\/metas\/js\/tema\.js"/);
    assert.match(login, /action="\/metas\/auth\/simular"/);
    const usuarioId = login.match(/name="usuario_id" value="(\d+)"/)[1];

    const entrada = await chamar('/metas/auth/simular', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `usuario_id=${usuarioId}`,
    });
    assert.equal(entrada.status, 302);
    assert.equal(entrada.headers.get('location'), '/metas/');
    const cookie = entrada.headers.getSetCookie().find((c) => c.startsWith('metas_sessao='));
    assert.match(cookie, /Path=\/metas\//);
    const sessao = cookie.split(';')[0];

    const pagina = await chamar('/metas/', { headers: { cookie: sessao } });
    assert.equal(pagina.status, 200);
    const html = await pagina.text();
    assert.match(html, /src="js\/main\.js"/);
    assert.ok(!/(?:href|src)="\//.test(html), 'a página principal só usa endereços relativos');
    assert.equal((await chamar('/metas/api/sessao', { headers: { cookie: sessao } })).status, 200);
    // Um cookie de mesmo nome com Path=/ (outra instalação na raiz do nome) vem depois e não derruba a sessão.
    assert.equal((await chamar('/metas/api/sessao', { headers: { cookie: `${sessao}; metas_sessao=antigo` } })).status, 200);

    // Estilos, módulos e o motor compartilhado são encontrados a partir da subpasta.
    const css = await (await chamar('/metas/styles.css')).text();
    assert.ok(!css.includes('url("/'), 'o CSS só usa endereços relativos');
    for (const arquivo of ['/metas/js/main.js', '/metas/shared/engine.js', '/metas/shared/numeros.js', '/metas/vendor/xlsx.mjs', '/metas/marca/icones/marca.png']) {
      assert.equal((await chamar(arquivo)).status, 200, arquivo);
    }

    // Sair volta para o login da subpasta e apaga o cookie no mesmo caminho.
    const saida = await chamar('/metas/auth/sair', { method: 'POST', headers: { cookie: sessao } });
    assert.equal(saida.headers.get('location'), '/metas/auth/login');
    assert.match(saida.headers.getSetCookie().find((c) => c.startsWith('metas_sessao=')), /Path=\/metas\/.*Max-Age=0/);
  } finally {
    filho.kill();
    await new Promise((r) => (filho.exitCode !== null ? r() : filho.once('exit', r)));
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('subpasta: os módulos do navegador não usam caminhos absolutos', () => {
  // Endereços começando por "/" ignorariam a subpasta; as chamadas à API passam por endereco() em api.js.
  const pasta = path.join(raiz, 'public', 'js');
  for (const nome of fs.readdirSync(pasta)) {
    const texto = fs.readFileSync(path.join(pasta, nome), 'utf8');
    assert.ok(!/from\s+['"]\//.test(texto) && !/import\(\s*['"]\//.test(texto), `${nome}: import absoluto`);
    assert.ok(!/location\.href\s*=\s*['"`]\//.test(texto), `${nome}: redirecionamento absoluto`);
    assert.ok(!/(?:href|src|action)="\//.test(texto), `${nome}: link absoluto`);
  }
});
