import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { raiz, subirServidor, entrarSimulado } from './servidor-apoio.js';
import { escolherCodificacao } from '../src/estatico.js';

// Testes de segurança do caminho HTTP completo (server.js com SQLite e login simulado): cabeçalhos, arquivos
// estáticos, sessão, CSRF e mensagens de erro. As regras de perfil e escopo ficam em acesso.test.js, e as de
// senha e bloqueio em login-local.test.js.

let servidor;
let sessao;
before(async () => {
  servidor = await subirServidor();
  ({ sessao } = await entrarSimulado(servidor.chamar));
});
after(() => servidor?.encerrar());

const chamar = (caminho, opcoes) => servidor.chamar(caminho, opcoes);
const comSessao = (caminho, opcoes = {}) => chamar(caminho, { ...opcoes, headers: { cookie: sessao, ...opcoes.headers } });

test('segurança: cabeçalhos em páginas, arquivos, API e login', async () => {
  for (const caminho of ['/', '/styles.css', '/js/main.js', '/api/saude', '/auth/login', '/nao-existe']) {
    const r = await comSessao(caminho);
    const csp = r.headers.get('content-security-policy');
    assert.ok(csp, `${caminho}: sem CSP`);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|\*/, `${caminho}: CSP permissiva`);
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /object-src 'none'/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff', caminho);
    assert.equal(r.headers.get('x-frame-options'), 'DENY', caminho);
    assert.equal(r.headers.get('referrer-policy'), 'same-origin', caminho);
    assert.equal(r.headers.get('cross-origin-opener-policy'), 'same-origin', caminho);
    assert.match(r.headers.get('permissions-policy'), /camera=\(\)/, caminho);
    assert.equal(r.headers.get('x-powered-by'), null, caminho);
  }
  // Respostas com dados pessoais ou de sessão não ficam em cache.
  assert.equal((await comSessao('/api/sessao')).headers.get('cache-control'), 'no-store');
  assert.equal((await chamar('/auth/login')).headers.get('cache-control'), 'no-store');
});

test('segurança: a interface não usa script nem estilo inline (exigência da CSP)', () => {
  const html = fs.readFileSync(path.join(raiz, 'public', 'index.html'), 'utf8');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, 'script inline no index.html');
  assert.doesNotMatch(html, /\son\w+=/i, 'manipulador de evento inline no index.html');
  for (const pasta of ['public/js', 'src']) {
    for (const nome of fs.readdirSync(path.join(raiz, pasta)).filter((n) => n.endsWith('.js'))) {
      const texto = fs.readFileSync(path.join(raiz, pasta, nome), 'utf8');
      assert.doesNotMatch(texto, /\sstyle="/, `${pasta}/${nome}: atributo style inline`);
      assert.doesNotMatch(texto, /<style[\s>]/, `${pasta}/${nome}: bloco <style>`);
      assert.doesNotMatch(texto, /\son(?:click|load|error|change|submit|input)=/i, `${pasta}/${nome}: evento inline`);
      assert.doesNotMatch(texto, /\beval\(|new Function\(/, `${pasta}/${nome}: eval`);
    }
  }
});

test('segurança: arquivos estáticos não saem das pastas públicas', async () => {
  const proibidos = ['/..%2fpackage.json', '/%2e%2e/server.js', '/%2e%2e%2fsrc%2fapi.js', '/js/..%2f..%2fserver.js',
    '/shared/..%2fsrc%2fconfig.js', '/js/..%5c..%5cserver.js', '/%2e%2e%5c.env', '/marca/%2e%2e/%2e%2e/%2e%2e/package.json'];
  for (const caminho of proibidos) {
    const r = await chamar(caminho);
    assert.ok([403, 404].includes(r.status), `${caminho}: status ${r.status}`);
    const texto = await r.text();
    assert.doesNotMatch(texto, /"name": "distribuicao-metas"|import |DB_PASSWORD/, `${caminho}: conteúdo vazou`);
  }
  assert.equal((await chamar('/js/%00main.js')).status, 403);
  assert.equal((await chamar('/%E0%A4%A')).status, 400, 'endereço malformado não derruba nem vira 500');
  assert.equal((await chamar('/js')).status, 404, 'pasta não é listada');
  // Métodos que não existem na interface.
  for (const metodo of ['PUT', 'DELETE']) assert.equal((await chamar('/styles.css', { method: metodo })).status, 405, metodo);
});

test('segurança: API exige sessão, cabeçalho anti-CSRF e entrada válida', async () => {
  assert.equal((await chamar('/api/sessao')).status, 401);
  assert.equal((await chamar('/api/cad/filiais')).status, 401);
  assert.equal((await chamar('/api/sessao', { headers: { cookie: 'metas_sessao=token-inventado' } })).status, 401);
  // Sessão válida, mas sem o cabeçalho X-Metas-Requisicao: um formulário de outro site é recusado.
  const semCabecalho = await comSessao('/api/sessao/sair', { method: 'POST' });
  assert.equal(semCabecalho.status, 403);
  assert.equal((await comSessao('/api/sessao')).status, 200, 'a sessão continua válida depois da recusa');

  const json = { 'X-Metas-Requisicao': '1', 'Content-Type': 'application/json' };
  const invalido = await comSessao('/api/ciclos', { method: 'POST', headers: json, body: '{"ano": 20' });
  assert.equal(invalido.status, 400);
  assert.equal((await invalido.json()).erro, 'JSON inválido.');
  assert.equal((await comSessao('/api/usuarios/%E0%A4%A', { method: 'PUT', headers: json, body: '{}' })).status, 400);
  assert.equal((await comSessao('/api/usuarios/abc', { method: 'PUT', headers: json, body: '{}' })).status, 400);
  assert.equal((await comSessao('/api/rota-inexistente')).status, 404);
});

test('segurança: login vindo de outro site é recusado e o cookie de sessão é protegido', async () => {
  const login = await (await chamar('/auth/login')).text();
  const usuarioId = login.match(/name="usuario_id" value="(\d+)"/)[1];
  const forjado = await chamar('/auth/simular', {
    method: 'POST', body: `usuario_id=${usuarioId}`,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://site-malicioso.example' },
  });
  assert.equal(forjado.status, 403);
  assert.equal(forjado.headers.getSetCookie().length, 0, 'nenhuma sessão criada');

  const { entrada } = await entrarSimulado(chamar);
  const cookie = entrada.headers.getSetCookie().find((c) => c.startsWith('metas_sessao='));
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie.split(';')[0], /^metas_sessao=[A-Za-z0-9_-]{40,}$/, 'token longo e aleatório');

  // Formulário gigante: a conexão é encerrada sem travar o servidor.
  await chamar('/auth/simular', { method: 'POST', body: 'x'.repeat(50000), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })
    .catch(() => null);
  assert.equal((await chamar('/api/saude')).status, 200);

  // Sem sessão, a página principal vai para o login.
  const inicio = await chamar('/');
  assert.equal(inicio.status, 302);
  assert.equal(inicio.headers.get('location'), '/auth/login');
});

test('leveza: arquivos estáticos com ETag, 304 e compressão', async () => {
  const original = fs.readFileSync(path.join(raiz, 'public', 'styles.css'));
  const primeira = await comSessao('/styles.css', { headers: { 'Accept-Encoding': 'identity' } });
  const etag = primeira.headers.get('etag');
  assert.ok(etag, 'sem ETag');
  assert.equal(primeira.headers.get('cache-control'), 'no-cache');
  assert.ok(Buffer.from(await primeira.arrayBuffer()).equals(original));

  const revalidada = await chamar('/styles.css', { headers: { 'If-None-Match': etag } });
  assert.equal(revalidada.status, 304);
  assert.equal((await revalidada.arrayBuffer()).byteLength, 0);

  // O fetch do Node descomprime sozinho; o tamanho transferido é conferido pelo Content-Length.
  for (const [aceita, codificacao, abrir] of [['br', 'br', zlib.brotliDecompressSync], ['gzip', 'gzip', zlib.gunzipSync]]) {
    const r = await new Promise((resolve, reject) => {
      import('node:http').then(({ get }) => get(`${servidor.base}/styles.css`, { headers: { 'Accept-Encoding': aceita } }, (res) => {
        const partes = [];
        res.on('data', (p) => partes.push(p));
        res.on('end', () => resolve({ cabecalhos: res.headers, corpo: Buffer.concat(partes) }));
      }).on('error', reject));
    });
    assert.equal(r.cabecalhos['content-encoding'], codificacao);
    assert.equal(r.cabecalhos.vary, 'Accept-Encoding');
    assert.ok(r.corpo.length < original.length / 3, `${codificacao}: ${r.corpo.length} bytes`);
    assert.ok(abrir(r.corpo).equals(original), `${codificacao}: conteúdo diferente`);
  }

  const marca = await chamar('/marca/icones/marca.png', { headers: { 'Accept-Encoding': 'br' } });
  assert.equal(marca.headers.get('cache-control'), 'public, max-age=604800');
  assert.equal(marca.headers.get('content-encoding'), null, 'PNG já é comprimido');

  assert.equal(escolherCodificacao('gzip, deflate, br'), 'br');
  assert.equal(escolherCodificacao('gzip;q=1, br;q=0'), 'gzip');
  assert.equal(escolherCodificacao('identity'), null);
  assert.equal(escolherCodificacao(''), null);
  assert.equal(escolherCodificacao('*'), 'br');
});
