import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { popularSeed } from '../src/seed.js';
import * as acesso from '../src/acesso.js';
import { criarApi } from '../src/api.js';
import { criarAutenticacao } from '../src/auth.js';
import { carregarConfig } from '../src/config.js';
import { gerarHash, verificarSenha, senhaTemporaria, validarNovaSenha } from '../src/senhas.js';
import { bancoVazio } from './apoio.js';

// ---------------------------------------------------------------- Configuração por variáveis de ambiente

test('configuração: APP_ENV separa desenvolvimento e produção', () => {
  const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'metas-config-'));
  try {
    const dev = carregarConfig(raiz, {});
    assert.equal(dev.ambiente, 'development');
    assert.equal(dev.auth.modo, 'simulado');
    assert.equal(dev.host, '127.0.0.1');
    assert.ok(dev.carregarDadosExemplo && dev.permitirRecarregarExemplo);

    const base = { APP_ENV: 'production', DB_PATH: '/var/lib/distribuicao-metas/metas.db', PUBLIC_URL: 'https://metas.coop.com.br' };
    const prod = carregarConfig(raiz, { ...base, TRUST_PROXY: 'true', PORT: '3100', SESSION_HOURS: '8' });
    assert.equal(prod.auth.modo, 'local');
    assert.equal(prod.host, '127.0.0.1');
    assert.equal(prod.porta, 3100);
    assert.equal(prod.auth.sessaoHoras, 8);
    assert.equal(prod.dbPath, path.resolve('/var/lib/distribuicao-metas/metas.db'));
    assert.ok(prod.confiarProxy);
    assert.ok(!prod.carregarDadosExemplo && !prod.permitirRecarregarExemplo);

    assert.throws(() => carregarConfig(raiz, { APP_ENV: 'production', PUBLIC_URL: base.PUBLIC_URL }), /DB_PATH/);
    assert.throws(() => carregarConfig(raiz, { ...base, PUBLIC_URL: '' }), /PUBLIC_URL/);
    assert.throws(() => carregarConfig(raiz, { ...base, PUBLIC_URL: 'http://metas.coop.com.br' }), /https/);
    assert.equal(carregarConfig(raiz, { ...base, PUBLIC_URL: 'https://coop.com.br/metas' }).auth.urlPublica, 'https://coop.com.br/metas');
    assert.throws(() => carregarConfig(raiz, { ...base, PUBLIC_URL: 'https://coop.com.br/metas?x=1' }), /subpasta/);
    assert.throws(() => carregarConfig(raiz, { ...base, PUBLIC_URL: 'https://coop.com.br/me tas' }), /subpasta/);
    assert.throws(() => carregarConfig(raiz, { ...base, AUTH_MODE: 'simulado' }), /simulado/);
    assert.throws(() => carregarConfig(raiz, { ...base, TRUST_PROXY: 'talvez' }), /TRUST_PROXY/);
    assert.throws(() => carregarConfig(raiz, { ...base, APP_ENV: 'homologa' }), /APP_ENV/);
    assert.throws(() => carregarConfig(raiz, { ...base, PASSWORD_MIN_LENGTH: '6' }), /PASSWORD_MIN_LENGTH/);
    assert.throws(() => carregarConfig(raiz, { ...base, AUTH_MODE: 'entra' }), /ENTRA_TENANT_ID/);

    // Trava de login por endereço IP (v2.4.1): padrão 100 falhas, 0 desliga, endereços isentos por faixa.
    assert.equal(prod.auth.ipMaxFalhas, 100);
    assert.deepEqual(prod.auth.ipIsentos, []);
    assert.equal(carregarConfig(raiz, { ...base, LOGIN_IP_MAX_FAILURES: '0' }).auth.ipMaxFalhas, 0);
    assert.throws(() => carregarConfig(raiz, { ...base, LOGIN_IP_MAX_FAILURES: '-1' }), /LOGIN_IP_MAX_FAILURES/);
    assert.deepEqual(carregarConfig(raiz, { ...base, LOGIN_IP_ISENTOS: '10.0.0.0/8, 192.168.1.20 fd00::/8' }).auth.ipIsentos, [
      { endereco: '10.0.0.0', prefixo: 8, tipo: 'ipv4' },
      { endereco: '192.168.1.20', prefixo: 32, tipo: 'ipv4' },
      { endereco: 'fd00::', prefixo: 8, tipo: 'ipv6' },
    ]);
    for (const invalido of ['10.0.0.0/33', 'rede-interna', '10.0.0.0/', '10.0.0.0/8/1', '10.0.0.0/x']) {
      assert.throws(() => carregarConfig(raiz, { ...base, LOGIN_IP_ISENTOS: invalido }), /LOGIN_IP_ISENTOS/, invalido);
    }

    // MySQL em produção: credenciais por variáveis; DB_PATH deixa de ser exigido.
    const mysql = { APP_ENV: 'production', PUBLIC_URL: base.PUBLIC_URL, DB_CLIENT: 'mysql', DB_HOST: 'banco.coop.local', DB_NAME: 'metas', DB_USER: 'metas_app', DB_PASSWORD: 's3gr3d0' };
    const comMysql = carregarConfig(raiz, { ...mysql, DB_SSL: 'true', DB_POOL_SIZE: '5' });
    assert.deepEqual({ ...comMysql.banco, password: '***' }, {
      cliente: 'mysql', host: 'banco.coop.local', port: 3306, database: 'metas', user: 'metas_app', password: '***',
      ssl: true, sslCa: null, sslVerificar: 'completa', conexoes: 5, descricao: 'mysql://metas_app@banco.coop.local:3306/metas (TLS)',
    });
    assert.equal(comMysql.banco.password, 's3gr3d0');
    assert.ok(!comMysql.banco.descricao.includes('s3gr3d0'));
    assert.throws(() => carregarConfig(raiz, { ...mysql, DB_HOST: '', DB_PASSWORD: undefined }), /DB_HOST, DB_PASSWORD/);
    assert.throws(() => carregarConfig(raiz, { ...mysql, DB_NAME: 'metas; drop' }), /DB_NAME inválido/);
    assert.throws(() => carregarConfig(raiz, { ...mysql, DB_CLIENT: 'postgres' }), /DB_CLIENT/);
    assert.equal(carregarConfig(raiz, { ...mysql, DB_SSL: 'true', DB_SSL_VERIFY: 'ca' }).banco.sslVerificar, 'ca');
    assert.equal(carregarConfig(raiz, { ...mysql, DB_SSL: 'true', DB_SSL_VERIFY: 'false' }).banco.sslVerificar, 'nenhuma');
    const arquivoSenha = path.join(raiz, 'senha-db');
    fs.writeFileSync(arquivoSenha, 'do-arquivo\n');
    assert.equal(carregarConfig(raiz, { ...mysql, DB_PASSWORD: undefined, DB_PASSWORD_FILE: arquivoSenha }).banco.password, 'do-arquivo');
  } finally {
    fs.rmSync(raiz, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- Senhas

test('senhas: hash scrypt com sal, verificação e regras da nova senha', async () => {
  const hash = await gerarHash('Uma frase longa 2027');
  assert.match(hash, /^scrypt\$15\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
  assert.ok(!hash.includes('Uma frase'));
  assert.notEqual(hash, await gerarHash('Uma frase longa 2027'));
  assert.ok(await verificarSenha('Uma frase longa 2027', hash));
  assert.ok(!(await verificarSenha('uma frase longa 2027', hash)));
  assert.ok(!(await verificarSenha('qualquer', 'texto-que-nao-e-hash')));
  assert.ok(!(await verificarSenha('qualquer', null)));

  assert.match(senhaTemporaria(), /^[A-HJ-NP-Za-km-z2-9]{4}-[A-HJ-NP-Za-km-z2-9]{4}-[A-HJ-NP-Za-km-z2-9]{4}$/);
  const regras = { login: 'maria.silva', nome: 'Maria Silva', minimo: 10 };
  assert.throws(() => validarNovaSenha('curta1', regras), /10 caracteres/);
  assert.throws(() => validarNovaSenha('somenteletrasaqui', regras), /letras e números/);
  assert.throws(() => validarNovaSenha('maria.silva2027', regras), /login ou nome/);
  assert.throws(() => validarNovaSenha('Silva-2027-ok', regras), /login ou nome/);
  validarNovaSenha('cafe com leite 2027', regras);
});

// ---------------------------------------------------------------- Fluxo de login local

async function subirServidor(db, opcoesAuth) {
  const auth = criarAutenticacao(db, opcoesAuth, { log: () => {} });
  const api = criarApi(db, { auth });
  const servidor = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (await auth.tratar(req, res, url)) return;
    if (await api(req, res, url)) return;
    res.writeHead(404).end();
  });
  await new Promise((r) => servidor.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${servidor.address().port}`;
  const resposta = async (r) => {
    const texto = await r.text();
    let dados = texto;
    try { dados = JSON.parse(texto); } catch { /* HTML */ }
    return { status: r.status, dados, texto, cookies: r.headers.getSetCookie(), location: r.headers.get('location') };
  };
  return {
    // API (JSON, com o cabeçalho anti-CSRF).
    chamar: async (metodo, caminho, { cookie = '', corpo } = {}) => resposta(await fetch(base + caminho, {
      method: metodo, redirect: 'manual',
      headers: { cookie, 'X-Metas-Requisicao': '1', ...(corpo ? { 'Content-Type': 'application/json' } : {}) },
      body: corpo ? JSON.stringify(corpo) : undefined,
    })),
    // Formulários das páginas /auth.
    formulario: async (caminho, campos, cookie = '') => resposta(await fetch(base + caminho, {
      method: 'POST', redirect: 'manual',
      headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(campos).toString(),
    })),
    fechar: () => new Promise((r) => servidor.close(r)),
  };
}

const cookieSessao = (r) => r.cookies.map((c) => c.split(';')[0]).find((c) => c.startsWith('metas_sessao='));

test('login local: senha temporária obriga a troca, bloqueio por tentativas e redefinição pelo administrador', async () => {
  const db = await bancoVazio();
  await popularSeed(db);
  const temporaria = 'Abcd-Efgh-Jk23';
  await acesso.criarUsuario(db, { login: 'ana.admin', nome: 'Ana Admin', perfil: 'ADMINISTRADOR' }, { senhaHash: await gerarHash(temporaria) });
  const srv = await subirServidor(db, { modo: 'local', urlPublica: 'https://metas.coop.local', maxFalhas: 3, bloqueioMinutos: 15 });
  try {
    const tela = await srv.chamar('GET', '/auth/login');
    assert.equal(tela.status, 200);
    assert.match(tela.texto, /action="\/auth\/entrar"/);

    // Senha errada e login inexistente têm a mesma resposta.
    const errada = await srv.formulario('/auth/entrar', { login: 'ana.admin', senha: 'errada' });
    const inexistente = await srv.formulario('/auth/entrar', { login: 'ninguem', senha: 'errada' });
    assert.equal(errada.status, 401);
    assert.equal(inexistente.status, 401);
    assert.match(errada.texto, /Login ou senha inválidos/);
    assert.match(inexistente.texto, /Login ou senha inválidos/);
    assert.ok(!errada.cookies.length);

    // Senha temporária: entra, mas só pode trocar a senha.
    const entrada = await srv.formulario('/auth/entrar', { login: 'ANA.ADMIN ', senha: temporaria });
    assert.equal(entrada.status, 302);
    assert.equal(entrada.location, '/auth/trocar-senha');
    assert.ok(entrada.cookies.find((c) => c.startsWith('metas_sessao=')).includes('Secure'));
    const sessao = cookieSessao(entrada);
    assert.equal((await srv.chamar('GET', '/api/sessao', { cookie: sessao })).dados.trocar_senha, true);
    assert.equal((await srv.chamar('GET', '/api/usuarios', { cookie: sessao })).status, 428);
    assert.equal((await srv.chamar('GET', '/auth/trocar-senha', { cookie: sessao })).status, 200);

    const trocar = (campos) => srv.formulario('/auth/trocar-senha', campos, sessao);
    assert.equal((await trocar({ atual: 'errada', nova: 'cafe com leite 2027', confirmacao: 'cafe com leite 2027' })).status, 401);
    assert.equal((await trocar({ atual: temporaria, nova: 'cafe com leite 2027', confirmacao: 'outra coisa 2027' })).status, 422);
    assert.match((await trocar({ atual: temporaria, nova: 'curta1', confirmacao: 'curta1' })).texto, /10 caracteres/);
    assert.match((await trocar({ atual: temporaria, nova: 'ana.admin 2027', confirmacao: 'ana.admin 2027' })).texto, /login ou nome/);
    const trocada = await trocar({ atual: temporaria, nova: 'cafe com leite 2027', confirmacao: 'cafe com leite 2027' });
    assert.equal(trocada.status, 302);
    assert.equal(trocada.location, '/');
    assert.equal((await srv.chamar('GET', '/api/sessao', { cookie: sessao })).dados.trocar_senha, false);
    assert.equal((await srv.chamar('GET', '/api/usuarios', { cookie: sessao })).status, 200);
    // A senha temporária deixa de valer.
    assert.equal((await srv.formulario('/auth/entrar', { login: 'ana.admin', senha: temporaria })).status, 401);

    // Usuário criado pelo administrador recebe a senha temporária uma única vez; o hash nunca sai do servidor.
    const criado = await srv.chamar('POST', '/api/usuarios', { cookie: sessao, corpo: { login: 'bruno.master', nome: 'Bruno Lima', perfil: 'PLANEJADOR_MASTER' } });
    assert.equal(criado.status, 200);
    const senhaBruno = criado.dados.senha_temporaria_gerada;
    assert.match(senhaBruno, /^\S{4}-\S{4}-\S{4}$/);
    const lista = await srv.chamar('GET', '/api/usuarios', { cookie: sessao });
    assert.ok(!lista.texto.includes('scrypt$') && !lista.texto.includes('senha_hash') && !lista.texto.includes(senhaBruno));
    assert.ok(!JSON.stringify(await acesso.listarAuditoria(db)).includes(senhaBruno));

    // Bloqueio após 3 tentativas: nem a senha certa entra.
    for (let i = 0; i < 3; i++) await srv.formulario('/auth/entrar', { login: 'bruno.master', senha: `errada${i}` });
    const bloqueado = await srv.formulario('/auth/entrar', { login: 'bruno.master', senha: senhaBruno });
    assert.equal(bloqueado.status, 423);
    assert.match(bloqueado.texto, /bloqueada/);
    assert.ok((await acesso.listarAuditoria(db, { acao: 'CONTA_BLOQUEADA' })).length);

    // O administrador gera nova senha temporária: desbloqueia e a anterior deixa de valer.
    const bruno = (await db.get("SELECT id FROM usuarios WHERE login = 'bruno.master'")).id;
    const nova = await srv.chamar('POST', `/api/usuarios/${bruno}/senha`, { cookie: sessao });
    assert.equal(nova.status, 200);
    assert.notEqual(nova.dados.senha_temporaria_gerada, senhaBruno);
    assert.equal((await srv.formulario('/auth/entrar', { login: 'bruno.master', senha: senhaBruno })).status, 401);
    const entradaBruno = await srv.formulario('/auth/entrar', { login: 'bruno.master', senha: nova.dados.senha_temporaria_gerada });
    assert.equal(entradaBruno.location, '/auth/trocar-senha');

    // Usuário inativo não entra, mesmo com a senha certa.
    await acesso.alterarStatusUsuario(db, bruno, 'INATIVO');
    assert.equal((await srv.formulario('/auth/entrar', { login: 'bruno.master', senha: nova.dados.senha_temporaria_gerada })).status, 403);

    // Sair encerra a sessão e volta para o login.
    const saida = await srv.formulario('/auth/sair', {}, sessao);
    assert.equal(saida.location, '/auth/login');
    assert.equal((await srv.chamar('GET', '/api/sessao', { cookie: sessao })).status, 401);
  } finally {
    await srv.fechar();
  }
});

// Evento com todos na mesma rede (v2.4.1): o servidor vê um único endereço (NAT, proxy ou o Apache sem TRUST_PROXY).
test('login local: a trava por endereço IP não impede a senha certa e respeita os endereços isentos', async () => {
  const db = await bancoVazio();
  await popularSeed(db);
  const senha = 'cafe com leite 2027';
  await acesso.criarUsuario(db, { login: 'carla.master', nome: 'Carla Souza', perfil: 'PLANEJADOR_MASTER' }, { senhaHash: await gerarHash(senha) });
  await db.run("UPDATE usuarios SET senha_temporaria = 0 WHERE login = 'carla.master'");

  const srv = await subirServidor(db, { modo: 'local', urlPublica: 'https://metas.coop.local', maxFalhas: 5, bloqueioMinutos: 15, ipMaxFalhas: 3 });
  try {
    // Três pessoas diferentes erram: o endereço atinge o limite e a auditoria registra um único IP_BLOQUEADO.
    for (const login of ['joao', 'maria', 'pedro']) assert.equal((await srv.formulario('/auth/entrar', { login, senha: 'errada' })).status, 401);
    const recusada = await srv.formulario('/auth/entrar', { login: 'carla.master', senha: 'errada' });
    assert.equal(recusada.status, 429);
    assert.match(recusada.texto, /a correta entra normalmente/);
    for (let i = 0; i < 3; i++) await srv.formulario('/auth/entrar', { login: `outro${i}`, senha: 'errada' });
    assert.equal((await acesso.listarAuditoria(db, { acao: 'IP_BLOQUEADO' })).length, 1);
    // A senha errada da Carla ainda conta na conta dela (1 de 5), mas não bloqueou a conta.
    assert.equal((await db.get("SELECT falhas_login FROM usuarios WHERE login = 'carla.master'")).falhas_login, 1);

    // Com o endereço bloqueado, a senha certa entra.
    const entrada = await srv.formulario('/auth/entrar', { login: 'carla.master', senha });
    assert.equal(entrada.status, 302);
    assert.equal(entrada.location, '/');
    assert.equal((await srv.chamar('GET', '/api/sessao', { cookie: cookieSessao(entrada) })).status, 200);
  } finally {
    await srv.fechar();
  }

  // Endereço isento e trava desligada: nenhuma tentativa recebe 429 (o bloqueio da conta continua valendo).
  for (const opcoes of [{ ipIsentos: [{ endereco: '127.0.0.0', prefixo: 8, tipo: 'ipv4' }] }, { ipMaxFalhas: 0 }]) {
    const outro = await subirServidor(db, { modo: 'local', urlPublica: 'https://metas.coop.local', maxFalhas: 5, bloqueioMinutos: 15, ipMaxFalhas: 3, ...opcoes });
    try {
      for (let i = 0; i < 6; i++) assert.equal((await outro.formulario('/auth/entrar', { login: `ninguem${i}`, senha: 'errada' })).status, 401);
    } finally {
      await outro.fechar();
    }
  }
  assert.equal((await acesso.listarAuditoria(db, { acao: 'IP_BLOQUEADO' })).length, 1);
});

test('login local: a troca de senha usa a trava da conta, não a do endereço', async () => {
  const db = await bancoVazio();
  await popularSeed(db);
  const temporaria = 'Wxyz-Mnpq-Rs45';
  await acesso.criarUsuario(db, { login: 'davi.master', nome: 'Davi Rocha', perfil: 'PLANEJADOR_MASTER' }, { senhaHash: await gerarHash(temporaria) });
  const srv = await subirServidor(db, { modo: 'local', urlPublica: 'https://metas.coop.local', maxFalhas: 3, bloqueioMinutos: 15, ipMaxFalhas: 1 });
  try {
    // O endereço já está bloqueado (uma falha de outra pessoa), mas quem acerta a senha temporária entra e troca a senha.
    await srv.formulario('/auth/entrar', { login: 'ninguem', senha: 'errada' });
    const entrada = await srv.formulario('/auth/entrar', { login: 'davi.master', senha: temporaria });
    assert.equal(entrada.location, '/auth/trocar-senha');
    const sessao = cookieSessao(entrada);
    const trocar = (atual) => srv.formulario('/auth/trocar-senha', { atual, nova: 'cafe com leite 2027', confirmacao: 'cafe com leite 2027' }, sessao);
    assert.equal((await trocar('errada1')).status, 401);
    assert.equal((await trocar('errada2')).status, 401);
    // Na terceira senha errada a conta é bloqueada e a sessão, encerrada.
    const bloqueada = await trocar('errada3');
    assert.equal(bloqueada.status, 423);
    assert.match(bloqueada.texto, /sessão foi encerrada/);
    assert.equal((await srv.chamar('GET', '/api/sessao', { cookie: sessao })).status, 401);
    assert.equal((await srv.formulario('/auth/entrar', { login: 'davi.master', senha: temporaria })).status, 423);
    assert.ok((await acesso.listarAuditoria(db, { acao: 'CONTA_BLOQUEADA' })).some((a) => a.usuario === 'davi.master'));
  } finally {
    await srv.fechar();
  }
});
