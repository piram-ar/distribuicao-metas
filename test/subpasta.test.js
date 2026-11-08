import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { caminhoBase } from '../src/config.js';
import { raiz, subirServidor, entrarSimulado } from './servidor-apoio.js';

// Publicação em subpasta (PUBLIC_URL https://apps.cooperativa.com.br/metas): o servidor real (server.js) com SQLite,
// do jeito que o Apache repassa (ProxyPass /metas/ http://127.0.0.1:3000/metas/).

test('subpasta: caminho base tirado do PUBLIC_URL', () => {
  assert.equal(caminhoBase(null), '');
  assert.equal(caminhoBase('https://metas.coop.com.br'), '');
  assert.equal(caminhoBase('https://metas.coop.com.br/'), '');
  assert.equal(caminhoBase('https://apps.coop.com.br/metas'), '/metas');
  assert.equal(caminhoBase('https://apps.coop.com.br/sistemas/metas/'), '/sistemas/metas');
});

test('subpasta: o servidor responde só dentro dela, com links, redirecionamentos e cookie no prefixo', async () => {
  const { chamar, encerrar } = await subirServidor({ publicUrl: (porta) => `http://localhost:${porta}/metas` });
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

    const { entrada, sessao } = await entrarSimulado(chamar, '/metas');
    assert.equal(entrada.status, 302);
    assert.equal(entrada.headers.get('location'), '/metas/');
    assert.match(entrada.headers.getSetCookie().find((c) => c.startsWith('metas_sessao=')), /Path=\/metas\//);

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
    await encerrar();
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
