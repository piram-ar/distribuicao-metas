import crypto from 'node:crypto';
import { aleatorio, criarClienteEntra, ErroOidc } from './oidc.js';
import { auditar, obterUsuario, PERFIS } from './acesso.js';

// Autenticação e sessões. Modos (config.auth.modo):
//   entra      – login pelo Microsoft Entra ID (produção);
//   simulado   – escolha do usuário numa lista, sem senha (somente desenvolvimento local);
//   desativado – sem login: todos acessam como administrador (não recomendado).

const COOKIE_SESSAO = 'metas_sessao';
const COOKIE_LOGIN = 'metas_login';
const USUARIO_ANONIMO = Object.freeze({ id: 0, login: 'sem-autenticacao', nome: 'Acesso sem autenticação', perfil: 'ADMINISTRADOR', filiais: [] });

const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function lerCookies(req) {
  const cookies = {};
  for (const parte of String(req.headers.cookie || '').split(';')) {
    const i = parte.indexOf('=');
    if (i > 0) cookies[parte.slice(0, i).trim()] = decodeURIComponent(parte.slice(i + 1).trim());
  }
  return cookies;
}

function cookie(nome, valor, { seguro, caminho = '/', maxAge = null }) {
  return [`${nome}=${encodeURIComponent(valor)}`, `Path=${caminho}`, 'HttpOnly', 'SameSite=Lax',
    ...(seguro ? ['Secure'] : []), ...(maxAge !== null ? [`Max-Age=${maxAge}`] : [])].join('; ');
}

function lerFormulario(req) {
  return new Promise((resolve, reject) => {
    let texto = '';
    req.setEncoding('utf8');
    req.on('data', (p) => { texto += p; if (texto.length > 10000) req.destroy(); });
    req.on('end', () => resolve(Object.fromEntries(new URLSearchParams(texto))));
    req.on('error', reject);
  });
}

function pagina(res, status, titulo, corpo) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(titulo)} · Distribuição de Metas</title><script src="/js/tema.js"></script><link rel="stylesheet" href="/styles.css"></head>
<body class="pagina-acesso"><main class="cartao acesso"><div class="marca"><span class="marca-icone" aria-hidden="true">▤</span>
<div><strong>Metas</strong><small>Desdobramento e distribuição</small></div></div>${corpo}</main></body></html>`);
}

function redirecionar(res, destino, cabecalhos = {}) {
  res.writeHead(302, { Location: destino, 'Cache-Control': 'no-store', ...cabecalhos });
  res.end();
}

export function criarAutenticacao(db, opcoes, { cliente = null, confiarProxy = false, log = console.log } = {}) {
  const { modo, urlPublica = null, sessaoHoras = 10, inatividadeMinutos = 120 } = opcoes;
  const seguro = Boolean(urlPublica?.startsWith('https:'));
  const entra = modo === 'entra' ? (cliente ?? criarClienteEntra(opcoes)) : null;
  const tentativas = new Map(); // state → { tentativa, expira }

  const ipDe = (req) => (confiarProxy && req.headers['x-forwarded-for']?.split(',')[0].trim()) || req.socket.remoteAddress || null;

  function criarSessao(usuario, req) {
    const token = aleatorio(32);
    const agora = new Date();
    db.prepare('DELETE FROM sessoes WHERE expira_em < ? OR ultimo_uso < ?')
      .run(agora.toISOString(), new Date(agora - inatividadeMinutos * 60000).toISOString());
    db.prepare('INSERT INTO sessoes (token_hash, usuario_id, criada_em, ultimo_uso, expira_em, ip) VALUES (?, ?, ?, ?, ?, ?)')
      .run(hash(token), usuario.id, agora.toISOString(), agora.toISOString(), new Date(+agora + sessaoHoras * 3600000).toISOString(), ipDe(req));
    db.prepare('UPDATE usuarios SET ultimo_acesso = ? WHERE id = ?').run(agora.toISOString(), usuario.id);
    auditar(db, { usuario: usuario.login, acao: 'LOGIN', detalhe: { modo, perfil: usuario.perfil }, ip: ipDe(req) });
    return cookie(COOKIE_SESSAO, token, { seguro });
  }

  // Usuário da sessão (com perfil e filiais lidos do banco a cada requisição) ou null.
  function usuarioDaRequisicao(req) {
    if (modo === 'desativado') return USUARIO_ANONIMO;
    const token = lerCookies(req)[COOKIE_SESSAO];
    if (!token) return null;
    const sessao = db.prepare('SELECT * FROM sessoes WHERE token_hash = ?').get(hash(token));
    if (!sessao) return null;
    const agora = Date.now();
    if (Date.parse(sessao.expira_em) < agora || Date.parse(sessao.ultimo_uso) < agora - inatividadeMinutos * 60000) {
      db.prepare('DELETE FROM sessoes WHERE token_hash = ?').run(sessao.token_hash);
      return null;
    }
    const usuario = obterUsuario(db, sessao.usuario_id);
    if (!usuario || usuario.status !== 'ATIVO') return null;
    if (agora - Date.parse(sessao.ultimo_uso) > 60000) {
      db.prepare('UPDATE sessoes SET ultimo_uso = ? WHERE token_hash = ?').run(new Date(agora).toISOString(), sessao.token_hash);
    }
    return usuario;
  }

  // Liga a identidade do Entra ID ao usuário cadastrado: primeiro pelo oid (imutável) e,
  // no primeiro acesso, pelo login (UPN/e-mail), gravando o oid para os acessos seguintes.
  function localizarUsuario(declaracoes) {
    const logins = [...new Set([declaracoes.preferred_username, declaracoes.email, declaracoes.upn]
      .filter(Boolean).map((l) => String(l).toLowerCase()))];
    const identificacao = logins[0] || declaracoes.oid;
    let usuario = db.prepare('SELECT * FROM usuarios WHERE entra_oid = ?').get(declaracoes.oid);
    if (!usuario && logins.length) {
      const candidato = db.prepare(`SELECT * FROM usuarios WHERE login IN (${logins.map(() => '?').join(',')})`).get(...logins);
      if (candidato?.entra_oid) {
        return { erro: 'O login cadastrado está vinculado a outra conta do Entra ID. O administrador deve revisar o cadastro.', identificacao };
      }
      if (candidato) {
        db.prepare('UPDATE usuarios SET entra_oid = ? WHERE id = ?').run(declaracoes.oid, candidato.id);
        usuario = candidato;
      }
    }
    if (!usuario) return { erro: `O usuário ${identificacao} não está cadastrado na Distribuição de Metas.`, identificacao };
    if (usuario.status !== 'ATIVO') return { erro: `O usuário ${usuario.login} está inativo.`, identificacao };
    if (declaracoes.name && usuario.nome === usuario.login) {
      db.prepare('UPDATE usuarios SET nome = ? WHERE id = ?').run(String(declaracoes.name).slice(0, 200), usuario.id);
    }
    return { usuario };
  }

  function negar(req, res, mensagem, identificacao) {
    auditar(db, { usuario: identificacao || null, acao: 'LOGIN_NEGADO', detalhe: mensagem, ip: ipDe(req) });
    pagina(res, 403, 'Acesso não autorizado', `<h1>Acesso não autorizado</h1><p>${esc(mensagem)}</p>
      <p class="sub">Solicite o cadastro ao administrador da Distribuição de Metas informando o seu login.</p>
      <p><a class="btn" href="/auth/login">Tentar novamente</a></p>`);
  }

  async function iniciarLogin(res) {
    const agora = Date.now();
    for (const [state, t] of tentativas) if (t.expira < agora) tentativas.delete(state);
    if (tentativas.size > 10000) tentativas.clear();
    const { url, tentativa } = await entra.iniciar();
    tentativas.set(tentativa.state, { tentativa, expira: agora + 10 * 60000 });
    redirecionar(res, url, { 'Set-Cookie': cookie(COOKIE_LOGIN, tentativa.state, { seguro, caminho: '/auth', maxAge: 600 }) });
  }

  async function retorno(req, res, url) {
    const state = url.searchParams.get('state') || '';
    const limparLogin = cookie(COOKIE_LOGIN, '', { seguro, caminho: '/auth', maxAge: 0 });
    const pendente = tentativas.get(state);
    tentativas.delete(state);
    if (url.searchParams.get('error')) {
      const descricao = (url.searchParams.get('error_description') || url.searchParams.get('error')).split('\r\n')[0].split('\n')[0];
      return negar(req, res, `O Microsoft Entra ID não concluiu o login: ${descricao}`);
    }
    // O state precisa existir no servidor e no cookie deste navegador (impede login forjado).
    if (!pendente || pendente.expira < Date.now() || lerCookies(req)[COOKIE_LOGIN] !== state) {
      return pagina(res, 400, 'Login expirado', `<h1>Login expirado</h1><p>A tentativa de login expirou ou foi iniciada em outra janela.</p>
        <p><a class="btn btn-primario" href="/auth/login">Entrar novamente</a></p>`);
    }
    let declaracoes;
    try {
      declaracoes = await entra.concluir(url.searchParams.get('code') || '', pendente.tentativa);
    } catch (e) {
      if (!(e instanceof ErroOidc)) throw e;
      log(`Falha no login pelo Entra ID: ${e.message}`);
      return negar(req, res, e.message);
    }
    const { usuario, erro, identificacao } = localizarUsuario(declaracoes);
    if (erro) return negar(req, res, erro, identificacao);
    redirecionar(res, '/', { 'Set-Cookie': [limparLogin, criarSessao(usuario, req)] });
  }

  function telaSimulada(res) {
    const usuarios = db.prepare("SELECT * FROM usuarios WHERE status = 'ATIVO' ORDER BY perfil, nome").all();
    pagina(res, 200, 'Entrar', `<h1>Entrar (modo de desenvolvimento)</h1>
      <p class="sub">Sem Microsoft Entra ID: escolha o usuário para testar os perfis. Este modo só funciona com o servidor escutando em localhost.</p>
      ${usuarios.length ? `<form method="post" action="/auth/simular" class="lista-usuarios">${usuarios.map((u) => `
        <button class="btn" name="usuario_id" value="${u.id}"><strong>${esc(u.nome)}</strong><small>${esc(PERFIS[u.perfil].rotulo)} · ${esc(u.login)}</small></button>`).join('')}
      </form>` : '<p>Nenhum usuário ativo cadastrado.</p>'}`);
  }

  return {
    modo,
    usuarioDaRequisicao,

    // Rotas /auth/*. Devolve true quando tratou a requisição.
    async tratar(req, res, url) {
      if (!url.pathname.startsWith('/auth/')) return false;
      try {
        if (req.method === 'GET' && url.pathname === '/auth/login') {
          if (modo === 'desativado' || usuarioDaRequisicao(req)) redirecionar(res, '/');
          else if (modo === 'simulado') telaSimulada(res);
          else await iniciarLogin(res);
        } else if (req.method === 'GET' && url.pathname === '/auth/retorno' && modo === 'entra') {
          await retorno(req, res, url);
        } else if (req.method === 'POST' && url.pathname === '/auth/simular' && modo === 'simulado') {
          const usuario = obterUsuario(db, Number((await lerFormulario(req)).usuario_id));
          if (!usuario || usuario.status !== 'ATIVO') negar(req, res, 'Usuário inválido ou inativo.');
          else redirecionar(res, '/', { 'Set-Cookie': criarSessao(usuario, req) });
        } else {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Não encontrado');
        }
      } catch (e) {
        log(`Erro na autenticação: ${e.message}`);
        pagina(res, e instanceof ErroOidc ? 502 : 500, 'Erro no login', `<h1>Não foi possível entrar</h1><p>${esc(e.message)}</p>
          <p><a class="btn" href="/auth/login">Tentar novamente</a></p>`);
      }
      return true;
    },

    // Encerra a sessão e devolve para onde o navegador deve ir.
    async sair(req, res) {
      const token = lerCookies(req)[COOKIE_SESSAO];
      const usuario = usuarioDaRequisicao(req);
      if (token) db.prepare('DELETE FROM sessoes WHERE token_hash = ?').run(hash(token));
      if (usuario && modo !== 'desativado') auditar(db, { usuario: usuario.login, acao: 'LOGOUT', ip: ipDe(req) });
      res.setHeader('Set-Cookie', cookie(COOKIE_SESSAO, '', { seguro, maxAge: 0 }));
      if (modo === 'entra') return entra.urlSaida(new URL('/', urlPublica).href);
      return modo === 'simulado' ? '/auth/login' : '/';
    },

    ipDe,
  };
}
