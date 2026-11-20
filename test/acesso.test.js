import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { bancoVazio } from './apoio.js';
import { popularSeed, garantirUsuariosExemplo, ANO_CICLO_EXEMPLO as ANO } from '../src/seed.js';
import * as acesso from '../src/acesso.js';
import { criarApi } from '../src/api.js';
import { criarAutenticacao } from '../src/auth.js';
import { validarIdToken } from '../src/oidc.js';

async function novoBanco() {
  const db = await bancoVazio();
  await popularSeed(db);
  await garantirUsuariosExemplo(db);
  return db;
}

const idFilial = async (db, codigo) => (await db.get('SELECT id FROM filiais WHERE codigo_filial = ?', codigo)).id;
const usuario = async (db, login) => acesso.obterUsuario(db, (await db.get('SELECT id FROM usuarios WHERE login = ?', login)).id);

test('matriz de perfis: master não distribui, agência envia, GRD valida', () => {
  const p = (perfil) => ({ perfil, filiais: [] });
  assert.ok(acesso.pode(p('ADMINISTRADOR'), 'usuarios'));
  assert.ok(acesso.pode(p('PLANEJADOR_MASTER'), 'metas.editar'));
  assert.ok(acesso.pode(p('PLANEJADOR_MASTER'), 'mesa.reabrir'));
  assert.ok(acesso.pode(p('PLANEJADOR_MASTER'), 'exportacao'));
  assert.ok(!acesso.pode(p('PLANEJADOR_MASTER'), 'mesa.editar'));
  assert.ok(!acesso.pode(p('PLANEJADOR_MASTER'), 'usuarios'));
  assert.ok(acesso.pode(p('PLANEJADOR_AGENCIA'), 'mesa.enviar'));
  assert.ok(!acesso.pode(p('PLANEJADOR_AGENCIA'), 'mesa.validar'));
  for (const perm of ['metas.editar', 'parametros.editar', 'cadastros.ver', 'importacao', 'mesa.reabrir', 'usuarios', 'exportacao']) {
    assert.ok(!acesso.pode(p('PLANEJADOR_AGENCIA'), perm), perm);
    assert.ok(!acesso.pode(p('GRD'), perm), perm);
  }
  for (const perm of ['mesa.editar', 'mesa.validar', 'mesa.devolver']) assert.ok(acesso.pode(p('GRD'), perm), perm);
  assert.ok(!acesso.pode(p('GRD'), 'mesa.enviar'));
  assert.throws(() => acesso.pode(p('ADMINISTRADOR'), 'inexistente'));
});

test('cadastro de usuários: login normalizado, filial obrigatória para agência e último administrador protegido', async () => {
  const db = await novoBanco();
  const u = await acesso.criarUsuario(db, { login: ' Maria.Silva@Coop.com.br ', nome: 'Maria', perfil: 'PLANEJADOR_AGENCIA', filiais: [await idFilial(db, '0102')] });
  assert.equal(u.login, 'maria.silva@coop.com.br');
  assert.deepEqual(u.filiais, [await idFilial(db, '0102')]);
  await assert.rejects(() => acesso.criarUsuario(db, { login: 'MARIA.SILVA@coop.com.br', nome: 'Outra', perfil: 'PLANEJADOR_MASTER' }), /Já existe/);
  await assert.rejects(() => acesso.criarUsuario(db, { login: 'x@coop.com.br', nome: 'X', perfil: 'PLANEJADOR_AGENCIA', filiais: [] }), /ao menos uma agência/);
  await assert.rejects(() => acesso.criarUsuario(db, { login: 'com espaço', nome: 'X', perfil: 'PLANEJADOR_MASTER' }), /formato/);
  // Master não guarda filiais.
  assert.deepEqual((await acesso.atualizarUsuario(db, u.id, { perfil: 'PLANEJADOR_MASTER' })).filiais, []);

  const admin = await usuario(db, 'admin@exemplo.coop');
  await assert.rejects(() => acesso.alterarStatusUsuario(db, admin.id, 'INATIVO'), /administrador ativo/);
  await assert.rejects(() => acesso.atualizarUsuario(db, admin.id, { perfil: 'PLANEJADOR_MASTER' }), /administrador ativo/);
  await acesso.criarUsuario(db, { login: 'ti@coop.com.br', nome: 'TI', perfil: 'ADMINISTRADOR' });
  assert.equal((await acesso.alterarStatusUsuario(db, admin.id, 'INATIVO')).status, 'INATIVO');

  // Filiais recriadas pela recarga de exemplo: os vínculos dos usuários de exemplo são refeitos.
  await popularSeed(db);
  await garantirUsuariosExemplo(db);
  assert.deepEqual((await usuario(db, 'agencia.0101@exemplo.coop')).filiais, [await idFilial(db, '0101')]);
});

// ---------------------------------------------------------------- id_token

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const EMISSOR = 'https://login.microsoftonline.com/tenant-teste/v2.0';

function assinar(declaracoes, chave = privateKey, alg = 'RS256') {
  const parte = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const conteudo = `${parte({ alg, kid: 'k1', typ: 'JWT' })}.${parte(declaracoes)}`;
  return `${conteudo}.${crypto.sign('RSA-SHA256', Buffer.from(conteudo), chave).toString('base64url')}`;
}

function declaracoes(extra = {}) {
  const agora = Math.floor(Date.now() / 1000);
  return { iss: EMISSOR, aud: 'cliente-teste', tid: 'tenant-teste', oid: 'oid-1', nonce: 'n1', iat: agora, nbf: agora, exp: agora + 3600, preferred_username: 'maria@coop.com.br', name: 'Maria Silva', ...extra };
}

const opcoesToken = { obterChave: async () => publicKey, emissor: EMISSOR, clientId: 'cliente-teste', tenantId: 'tenant-teste', nonce: 'n1' };

test('id_token: aceita o token íntegro e recusa assinatura, audiência, locatário, nonce e validade incorretos', async () => {
  assert.equal((await validarIdToken(assinar(declaracoes()), opcoesToken)).oid, 'oid-1');
  const outraChave = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const casos = [
    [assinar(declaracoes(), outraChave), /Assinatura/],
    [assinar(declaracoes({ aud: 'outro-app' })), /não foi emitido para esta aplicação/],
    [assinar(declaracoes({ tid: 'outro-tenant' })), /outro locatário/],
    [assinar(declaracoes({ iss: 'https://login.microsoftonline.com/outro/v2.0' })), /Emissor/],
    [assinar(declaracoes({ nonce: 'n2' })), /nonce/],
    [assinar(declaracoes({ exp: Math.floor(Date.now() / 1000) - 3600 })), /expirou/],
    [assinar(declaracoes({ oid: undefined })), /oid/],
    [assinar(declaracoes(), privateKey, 'none'), /Algoritmo/],
    ['abc.def', /malformado/],
  ];
  for (const [token, erro] of casos) await assert.rejects(validarIdToken(token, opcoesToken), erro);
  // Payload adulterado mantendo a assinatura original.
  const [h, , a] = assinar(declaracoes()).split('.');
  const adulterado = `${h}.${Buffer.from(JSON.stringify(declaracoes({ preferred_username: 'admin@coop.com.br' }))).toString('base64url')}.${a}`;
  await assert.rejects(validarIdToken(adulterado, opcoesToken), /Assinatura/);
});

// ---------------------------------------------------------------- HTTP

async function subirServidor(db, opcoesAuth, cliente = null) {
  const auth = criarAutenticacao(db, opcoesAuth, { cliente, log: () => {} });
  const api = criarApi(db, { auth });
  const servidor = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (await auth.tratar(req, res, url)) return;
    if (await api(req, res, url)) return;
    res.writeHead(404).end();
  });
  await new Promise((r) => servidor.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${servidor.address().port}`;
  const chamar = async (metodo, caminho, { cookie = '', corpo, semCabecalho = false } = {}) => {
    const resposta = await fetch(base + caminho, {
      method: metodo, redirect: 'manual',
      headers: { cookie, ...(semCabecalho ? {} : { 'X-Metas-Requisicao': '1' }), ...(corpo ? { 'Content-Type': 'application/json' } : {}) },
      body: corpo ? JSON.stringify(corpo) : undefined,
    });
    const texto = await resposta.text();
    let dados = texto;
    try { dados = JSON.parse(texto); } catch { /* HTML */ }
    return { status: resposta.status, dados, cookies: resposta.headers.getSetCookie(), location: resposta.headers.get('location') };
  };
  return { chamar, base, fechar: () => new Promise((r) => servidor.close(r)) };
}

const cookieDe = (cookies, nome) => cookies.map((c) => c.split(';')[0]).find((c) => c.startsWith(`${nome}=`));

async function entrarSimulado(srv, db, login) {
  const id = (await db.get('SELECT id FROM usuarios WHERE login = ?', login)).id;
  const resposta = await fetch(`${srv.base}/auth/simular`, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `usuario_id=${id}`,
  });
  assert.equal(resposta.status, 302);
  return cookieDe(resposta.headers.getSetCookie(), 'metas_sessao');
}

test('rotas: sessão obrigatória, CSRF, escopo por agência, fluxo agência → GRD e bloqueios do master', async () => {
  const db = await novoBanco();
  const srv = await subirServidor(db, { modo: 'simulado' });
  try {
    const [f1, f2] = [await idFilial(db, '0101'), await idFilial(db, '0102')];
    assert.equal((await srv.chamar('GET', `/api/painel?ano=${ANO}`)).status, 401);
    assert.equal((await srv.chamar('GET', '/api/saude')).status, 200);

    const agencia = await entrarSimulado(srv, db, 'agencia.0101@exemplo.coop');
    const sessao = await srv.chamar('GET', '/api/sessao', { cookie: agencia });
    assert.equal(sessao.dados.usuario.perfil, 'PLANEJADOR_AGENCIA');
    assert.ok(!sessao.dados.permissoes.includes('cadastros.ver'));
    assert.deepEqual((await srv.chamar('GET', '/api/mesa/filiais', { cookie: agencia })).dados.map((f) => f.codigo_filial), ['0101']);
    assert.deepEqual((await srv.chamar('GET', `/api/painel?ano=${ANO}`, { cookie: agencia })).dados.itens.map((f) => f.filial.codigo_filial), ['0101']);
    assert.equal((await srv.chamar('GET', `/api/mesa/resumo?ano=${ANO}&filial_id=${f2}`, { cookie: agencia })).status, 403);
    assert.equal((await srv.chamar('GET', `/api/mesa/resumo?ano=${ANO}&filial_id=${f1}`, { cookie: agencia })).status, 200);
    assert.equal((await srv.chamar('GET', '/api/cad/filiais', { cookie: agencia })).status, 403);
    assert.equal((await srv.chamar('POST', '/api/ciclos', { cookie: agencia, corpo: { ano: 2030 } })).status, 403);
    assert.equal((await srv.chamar('POST', '/api/mesa/enviar', { cookie: agencia, corpo: { ano: ANO, filial_id: f2 } })).status, 403);
    // Sem o cabeçalho anti-CSRF, nenhuma alteração passa.
    assert.equal((await srv.chamar('POST', '/api/mesa/enviar', { cookie: agencia, corpo: { ano: ANO, filial_id: f1 }, semCabecalho: true })).status, 403);
    assert.equal((await srv.chamar('POST', '/api/mesa/validar', { cookie: agencia, corpo: { ano: ANO, filial_id: f1 } })).status, 403);
    const enviada = await srv.chamar('POST', '/api/mesa/enviar', { cookie: agencia, corpo: { ano: ANO, filial_id: f1 } });
    assert.equal(enviada.status, 200);
    assert.equal(enviada.dados.fluxo.enviado_por, 'agencia.0101@exemplo.coop');
    // Enviada: a agência não altera mais a distribuição.
    const parF1 = enviada.dados.pares[0];
    const distF1 = await srv.chamar('GET', `/api/mesa/distribuicao?ano=${ANO}&filial_id=${f1}&segmento_id=${parF1.segmento_id}&produto_id=${parF1.produto_id}`, { cookie: agencia });
    const itens = distF1.dados.itens.map((i) => ({ grupo_id: i.grupo_id, meses: i.meses }));
    assert.equal((await srv.chamar('PUT', `/api/mesa/distribuicao/${distF1.dados.id}`, { cookie: agencia, corpo: { itens } })).status, 409);

    // GRD: vê as duas agências que gere, ajusta e valida; não acessa cadastros.
    const grd = await entrarSimulado(srv, db, 'grd@exemplo.coop');
    assert.deepEqual((await srv.chamar('GET', '/api/mesa/filiais', { cookie: grd })).dados.map((f) => f.codigo_filial), ['0101', '0102']);
    assert.equal((await srv.chamar('GET', '/api/cad/filiais', { cookie: grd })).status, 403);
    assert.equal((await srv.chamar('PUT', `/api/mesa/distribuicao/${distF1.dados.id}`, { cookie: grd, corpo: { itens } })).status, 200);
    assert.equal((await srv.chamar('POST', '/api/mesa/devolver', { cookie: grd, corpo: { ano: ANO, filial_id: f1 } })).status, 422);
    const validada = await srv.chamar('POST', '/api/mesa/validar', { cookie: grd, corpo: { ano: ANO, filial_id: f1 } });
    assert.equal(validada.status, 200);
    assert.equal(validada.dados.fluxo.validado_por, 'grd@exemplo.coop');
    assert.equal((await srv.chamar('POST', '/api/mesa/reabrir', { cookie: agencia, corpo: { ano: ANO, filial_id: f1 } })).status, 403);
    assert.equal((await srv.chamar('POST', '/api/mesa/reabrir', { cookie: grd, corpo: { ano: ANO, filial_id: f1 } })).status, 403);

    const master = await entrarSimulado(srv, db, 'master@exemplo.coop');
    assert.equal((await srv.chamar('GET', `/api/painel?ano=${ANO}`, { cookie: master })).dados.itens.length, 2);
    const resumo2 = await srv.chamar('GET', `/api/mesa/resumo?ano=${ANO}&filial_id=${f2}`, { cookie: master });
    const par = resumo2.dados.pares[0];
    const dist = await srv.chamar('GET', `/api/mesa/distribuicao?ano=${ANO}&filial_id=${f2}&segmento_id=${par.segmento_id}&produto_id=${par.produto_id}`, { cookie: master });
    assert.equal((await srv.chamar('PUT', `/api/mesa/distribuicao/${dist.dados.id}`, { cookie: master, corpo: { itens: [] } })).status, 403);
    assert.equal((await srv.chamar('POST', '/api/mesa/reabrir', { cookie: master, corpo: { ano: ANO, filial_id: f1 } })).status, 200);
    assert.equal((await srv.chamar('GET', '/api/usuarios', { cookie: master })).status, 403);

    // Usuário inativado perde a sessão imediatamente.
    await acesso.alterarStatusUsuario(db, (await usuario(db, 'agencia.0101@exemplo.coop')).id, 'INATIVO');
    assert.equal((await srv.chamar('GET', '/api/sessao', { cookie: agencia })).status, 401);

    const acoes = (await db.all('SELECT acao FROM auditoria')).map((a) => a.acao);
    assert.ok(acoes.includes('LOGIN') && acoes.includes('ACESSO_NEGADO') && acoes.includes('POST /api/mesa/enviar') && acoes.includes('POST /api/mesa/validar'));
  } finally {
    await srv.fechar();
  }
});

test('login pelo Entra ID: vincula o oid no primeiro acesso, recusa usuário não cadastrado e state forjado', async () => {
  const db = await novoBanco();
  await acesso.criarUsuario(db, { login: 'maria@coop.com.br', nome: 'maria@coop.com.br', perfil: 'PLANEJADOR_MASTER' });
  let proximas = {};
  const cliente = {
    async iniciar() {
      const tentativa = { state: crypto.randomUUID(), nonce: 'n1', verificador: 'v' };
      return { url: `https://login.microsoftonline.com/fake?state=${tentativa.state}`, tentativa };
    },
    async concluir(codigo) { return proximas[codigo]; },
    async urlSaida(retorno) { return `https://login.microsoftonline.com/logout?post_logout_redirect_uri=${encodeURIComponent(retorno)}`; },
  };
  const srv = await subirServidor(db, { modo: 'entra', urlPublica: 'https://metas.coop.local' }, cliente);
  const login = async (codigo, { trocarState = false } = {}) => {
    const inicio = await srv.chamar('GET', '/auth/login');
    assert.equal(inicio.status, 302);
    const state = new URL(inicio.location).searchParams.get('state');
    const cookieLogin = cookieDe(inicio.cookies, 'metas_login');
    return srv.chamar('GET', `/auth/retorno?code=${codigo}&state=${trocarState ? 'forjado' : state}`, { cookie: cookieLogin });
  };
  try {
    proximas = {
      c1: { oid: 'oid-maria', preferred_username: 'Maria@Coop.com.br', name: 'Maria Silva' },
      c2: { oid: 'oid-joao', preferred_username: 'joao@coop.com.br' },
      c3: { oid: 'oid-maria', preferred_username: 'maria.nova@coop.com.br' },
    };
    const ok = await login('c1');
    assert.equal(ok.status, 302);
    const sessao = cookieDe(ok.cookies, 'metas_sessao');
    assert.ok(ok.cookies.find((c) => c.startsWith('metas_sessao=')).includes('Secure'));
    const maria = await usuario(db, 'maria@coop.com.br');
    assert.equal(maria.entra_oid, 'oid-maria');
    assert.equal(maria.nome, 'Maria Silva');
    assert.equal((await srv.chamar('GET', '/api/sessao', { cookie: sessao })).dados.usuario.perfil, 'PLANEJADOR_MASTER');

    // UPN alterado no Entra ID: o oid continua identificando a mesma pessoa.
    assert.equal((await login('c3')).status, 302);
    assert.equal((await login('c2')).status, 403);
    assert.equal((await login('c1', { trocarState: true })).status, 400);

    const saida = await srv.chamar('POST', '/api/sessao/sair', { cookie: sessao });
    assert.match(saida.dados.redirecionar, /logout\?post_logout_redirect_uri=https%3A%2F%2Fmetas\.coop\.local%2F/);
    assert.equal((await srv.chamar('GET', '/api/sessao', { cookie: sessao })).status, 401);

    // Conta recriada no Entra ID: o administrador desfaz o vínculo e o próximo acesso vincula o novo oid.
    proximas.c4 = { oid: 'oid-maria-nova', preferred_username: 'maria@coop.com.br' };
    assert.equal((await login('c4')).status, 403);
    assert.equal((await acesso.atualizarUsuario(db, maria.id, { desvincular: true })).entra_oid, null);
    assert.equal((await login('c4')).status, 302);
    assert.equal((await usuario(db, 'maria@coop.com.br')).entra_oid, 'oid-maria-nova');
    const negados = (await db.all("SELECT usuario FROM auditoria WHERE acao = 'LOGIN_NEGADO'")).map((a) => a.usuario);
    assert.ok(negados.includes('joao@coop.com.br'));
  } finally {
    await srv.fechar();
  }
});

test('parâmetros do ciclo: peso associados × saldo', async () => {
  const db = await novoBanco();
  const srv = await subirServidor(db, { modo: 'simulado' });
  try {
    const master = await entrarSimulado(srv, db, 'master@exemplo.coop');
    const salvo = await srv.chamar('PUT', `/api/ciclos/${ANO}`, { cookie: master, corpo: { peso_historico: 60, peso_associados: 70 } });
    assert.equal(salvo.status, 200);
    assert.equal(salvo.dados.peso_associados_bp, 7000);
    assert.equal(salvo.dados.peso_historico_bp, 6000);
    // Sem o campo, mantém o valor salvo; fora de 0–100%, recusa.
    assert.equal((await srv.chamar('PUT', `/api/ciclos/${ANO}`, { cookie: master, corpo: { peso_historico: 50 } })).dados.peso_associados_bp, 7000);
    assert.equal((await srv.chamar('PUT', `/api/ciclos/${ANO}`, { cookie: master, corpo: { peso_associados: 150 } })).status, 422);
    // Ciclo novo copiado de outro herda o peso.
    const novo = await srv.chamar('POST', '/api/ciclos', { cookie: master, corpo: { ano: 2031, copiar_de: ANO } });
    assert.equal(novo.dados.peso_associados_bp, 7000);
  } finally {
    await srv.fechar();
  }
});
