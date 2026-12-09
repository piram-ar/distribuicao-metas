import crypto from 'node:crypto';
import net from 'node:net';
import { aleatorio, criarClienteEntra, ErroOidc } from './oidc.js';
import { auditar, obterUsuario, PERFIS } from './acesso.js';
import { gerarHash, verificarSenha, validarNovaSenha } from './senhas.js';
import { ErroNegocio } from './erros.js';
import { caminhoBase } from './config.js';

// Autenticação e sessões. Modos (AUTH_MODE / config.auth.modo):
//   local      – usuário e senha cadastrados na aplicação; senha temporária trocada no primeiro login (produção);
//   entra      – login pelo Microsoft Entra ID;
//   simulado   – escolha do usuário numa lista, sem senha (somente desenvolvimento local);
//   desativado – sem login: todos acessam como administrador (não recomendado).

const COOKIE_SESSAO = 'metas_sessao';
const COOKIE_LOGIN = 'metas_login';
const USUARIO_ANONIMO = Object.freeze({ id: 0, login: 'sem-autenticacao', nome: 'Acesso sem autenticação', perfil: 'ADMINISTRADOR', filiais: [] });

const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Com o mesmo nome em caminhos diferentes (ex.: um cookie antigo com Path=/ e o da subpasta /metas/), o navegador
// envia primeiro o de caminho mais específico (RFC 6265, 5.4): vale a primeira ocorrência.
export function lerCookies(req) {
  const cookies = {};
  for (const parte of String(req.headers.cookie || '').split(';')) {
    const i = parte.indexOf('=');
    const nome = parte.slice(0, i).trim();
    if (i > 0 && !Object.hasOwn(cookies, nome)) {
      try { cookies[nome] = decodeURIComponent(parte.slice(i + 1).trim()); } catch { /* valor malformado: ignorado */ }
    }
  }
  return cookies;
}

function cookie(nome, valor, { seguro, caminho = '/', maxAge = null }) {
  return [`${nome}=${encodeURIComponent(valor)}`, `Path=${caminho}`, 'HttpOnly', 'SameSite=Lax',
    ...(seguro ? ['Secure'] : []), ...(maxAge !== null ? [`Max-Age=${maxAge}`] : [])].join('; ');
}

// Formulário das páginas de login (application/x-www-form-urlencoded). Acima de 10 mil caracteres a conexão é
// encerrada e a promessa rejeitada, para não acumular memória nem deixar a requisição pendurada.
const LIMITE_FORMULARIO = 10000;
function lerFormulario(req) {
  return new Promise((resolve, reject) => {
    let texto = '';
    req.setEncoding('utf8');
    req.on('data', (p) => {
      texto += p;
      if (texto.length > LIMITE_FORMULARIO) {
        req.destroy();
        reject(new ErroNegocio(413, 'Formulário muito grande.'));
      }
    });
    req.on('end', () => resolve(Object.fromEntries(new URLSearchParams(texto))));
    req.on('error', reject);
  });
}

function paginaBase(res, status, titulo, corpo, base) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(titulo)} · Distribuição de Metas</title><link rel="icon" type="image/png" href="${base}/marca/icones/marca.png"><script src="${base}/js/tema.js"></script><link rel="stylesheet" href="${base}/styles.css"></head>
<body class="pagina-acesso">
<button type="button" class="alternar-tema alternar-tema-acesso" data-alternar-tema role="switch" aria-checked="false"><span class="alternar-trilho" aria-hidden="true"><span class="alternar-botao"></span></span><span>Modo escuro</span></button>
<main class="cartao acesso"><div class="marca"><span class="marca-icone" aria-hidden="true"><span class="icone i-marca"></span></span>
<div><strong>Metas</strong><small>Desdobramento e distribuição</small></div></div>${corpo}</main>
<p class="rodape-acesso"><span class="classificacao">Uso interno</span> · Acesso restrito a pessoas autorizadas pela cooperativa. Todos os acessos são registrados.</p></body></html>`);
}

function redirecionar(res, destino, cabecalhos = {}) {
  res.writeHead(302, { Location: destino, 'Cache-Control': 'no-store', ...cabecalhos });
  res.end();
}

export function criarAutenticacao(db, opcoes, { cliente = null, confiarProxy = false, log = console.log } = {}) {
  const { modo, urlPublica = null, sessaoHoras = 10, inatividadeMinutos = 120, senhaMinimo = 10, maxFalhas = 5, bloqueioMinutos = 15,
    ipMaxFalhas = 100, ipIsentos = [] } = opcoes;
  const seguro = Boolean(urlPublica?.startsWith('https:'));
  // Na subpasta (PUBLIC_URL https://.../metas), links, redirecionamentos e cookies levam o prefixo; os cookies ficam
  // restritos a ele e não chegam aos outros sistemas publicados no mesmo nome.
  const base = caminhoBase(urlPublica);
  const em = (caminho) => base + caminho;
  const pagina = (res, status, titulo, corpo) => paginaBase(res, status, titulo, corpo, base);
  const entra = modo === 'entra' ? (cliente ?? criarClienteEntra(opcoes)) : null;
  const tentativas = new Map(); // state → { tentativa, expira }

  // Formulários de login vindos de outro site (login CSRF): o navegador informa a origem no cabeçalho Origin.
  // Sem o cabeçalho (navegador antigo, ferramenta de linha de comando), vale o SameSite dos cookies. Vale a origem
  // do PUBLIC_URL ou a do próprio Host da requisição (que o site de terceiros não controla no navegador da vítima).
  const origemPublica = urlPublica ? new URL(urlPublica).origin : null;
  const origemConfiavel = (req) => {
    const origem = req.headers.origin;
    if (!origem) return true;
    return origem === origemPublica || [`http://${req.headers.host}`, `https://${req.headers.host}`].includes(origem);
  };

  // Atrás do Apache, o IP do cliente é o último do X-Forwarded-For (o que o proxy acrescentou); os anteriores
  // vêm do próprio navegador e podem ser forjados.
  const ipDe = (req) => (confiarProxy && req.headers['x-forwarded-for']?.split(',').pop().trim()) || req.socket.remoteAddress || null;

  async function criarSessao(usuario, req) {
    const token = aleatorio(32);
    const agora = new Date();
    await db.run('DELETE FROM sessoes WHERE expira_em < ? OR ultimo_uso < ?', agora.toISOString(), new Date(agora - inatividadeMinutos * 60000).toISOString());
    await db.run('INSERT INTO sessoes (token_hash, usuario_id, criada_em, ultimo_uso, expira_em, ip) VALUES (?, ?, ?, ?, ?, ?)', hash(token), usuario.id, agora.toISOString(), agora.toISOString(), new Date(+agora + sessaoHoras * 3600000).toISOString(), ipDe(req));
    await db.run('UPDATE usuarios SET ultimo_acesso = ? WHERE id = ?', agora.toISOString(), usuario.id);
    await auditar(db, { usuario: usuario.login, acao: 'LOGIN', detalhe: { modo, perfil: usuario.perfil }, ip: ipDe(req) });
    return cookie(COOKIE_SESSAO, token, { seguro, caminho: em('/') });
  }

  // Usuário da sessão (com perfil e filiais lidos do banco a cada requisição) ou null.
  async function usuarioDaRequisicao(req) {
    if (modo === 'desativado') return USUARIO_ANONIMO;
    const token = lerCookies(req)[COOKIE_SESSAO];
    if (!token) return null;
    const sessao = await db.get('SELECT * FROM sessoes WHERE token_hash = ?', hash(token));
    if (!sessao) return null;
    const agora = Date.now();
    if (Date.parse(sessao.expira_em) < agora || Date.parse(sessao.ultimo_uso) < agora - inatividadeMinutos * 60000) {
      await db.run('DELETE FROM sessoes WHERE token_hash = ?', sessao.token_hash);
      return null;
    }
    const usuario = await obterUsuario(db, sessao.usuario_id);
    if (!usuario || usuario.status !== 'ATIVO') return null;
    if (agora - Date.parse(sessao.ultimo_uso) > 60000) {
      await db.run('UPDATE sessoes SET ultimo_uso = ? WHERE token_hash = ?', new Date(agora).toISOString(), sessao.token_hash);
    }
    // Com senha temporária, a sessão só serve para definir a nova senha (a API recusa o resto).
    return { ...usuario, trocar_senha: modo === 'local' && usuario.senha_temporaria === 1 };
  }

  // Liga a identidade do Entra ID ao usuário cadastrado: primeiro pelo oid (imutável) e,
  // no primeiro acesso, pelo login (UPN/e-mail), gravando o oid para os acessos seguintes.
  async function localizarUsuario(declaracoes) {
    const logins = [...new Set([declaracoes.preferred_username, declaracoes.email, declaracoes.upn]
      .filter(Boolean).map((l) => String(l).toLowerCase()))];
    const identificacao = logins[0] || declaracoes.oid;
    let usuario = await db.get('SELECT * FROM usuarios WHERE entra_oid = ?', declaracoes.oid);
    if (!usuario && logins.length) {
      const candidato = await db.get(`SELECT * FROM usuarios WHERE login IN (${logins.map(() => '?').join(',')})`, ...logins);
      if (candidato?.entra_oid) {
        return { erro: 'O login cadastrado está vinculado a outra conta do Entra ID. O administrador deve revisar o cadastro.', identificacao };
      }
      if (candidato) {
        await db.run('UPDATE usuarios SET entra_oid = ? WHERE id = ?', declaracoes.oid, candidato.id);
        usuario = candidato;
      }
    }
    if (!usuario) return { erro: `O usuário ${identificacao} não está cadastrado na Distribuição de Metas.`, identificacao };
    if (usuario.status !== 'ATIVO') return { erro: `O usuário ${usuario.login} está inativo.`, identificacao };
    if (declaracoes.name && usuario.nome === usuario.login) {
      await db.run('UPDATE usuarios SET nome = ? WHERE id = ?', String(declaracoes.name).slice(0, 200), usuario.id);
    }
    return { usuario };
  }

  async function negar(req, res, mensagem, identificacao) {
    await auditar(db, { usuario: identificacao || null, acao: 'LOGIN_NEGADO', detalhe: mensagem, ip: ipDe(req) });
    pagina(res, 403, 'Acesso não autorizado', `<h1>Acesso não autorizado</h1><p>${esc(mensagem)}</p>
      <p class="sub">Solicite o cadastro ao administrador da Distribuição de Metas informando o seu login.</p>
      <p><a class="btn" href="${base}/auth/login">Tentar novamente</a></p>`);
  }

  async function iniciarLogin(res) {
    const agora = Date.now();
    for (const [state, t] of tentativas) if (t.expira < agora) tentativas.delete(state);
    if (tentativas.size > 10000) tentativas.clear();
    const { url, tentativa } = await entra.iniciar();
    tentativas.set(tentativa.state, { tentativa, expira: agora + 10 * 60000 });
    redirecionar(res, url, { 'Set-Cookie': cookie(COOKIE_LOGIN, tentativa.state, { seguro, caminho: em('/auth'), maxAge: 600 }) });
  }

  async function retorno(req, res, url) {
    const state = url.searchParams.get('state') || '';
    const limparLogin = cookie(COOKIE_LOGIN, '', { seguro, caminho: em('/auth'), maxAge: 0 });
    const pendente = tentativas.get(state);
    tentativas.delete(state);
    if (url.searchParams.get('error')) {
      const descricao = (url.searchParams.get('error_description') || url.searchParams.get('error')).split('\r\n')[0].split('\n')[0];
      return await negar(req, res, `O Microsoft Entra ID não concluiu o login: ${descricao}`);
    }
    // O state precisa existir no servidor e no cookie deste navegador (impede login forjado).
    if (!pendente || pendente.expira < Date.now() || lerCookies(req)[COOKIE_LOGIN] !== state) {
      return pagina(res, 400, 'Login expirado', `<h1>Login expirado</h1><p>A tentativa de login expirou ou foi iniciada em outra janela.</p>
        <p><a class="btn btn-primario" href="${base}/auth/login">Entrar novamente</a></p>`);
    }
    let declaracoes;
    try {
      declaracoes = await entra.concluir(url.searchParams.get('code') || '', pendente.tentativa);
    } catch (e) {
      if (!(e instanceof ErroOidc)) throw e;
      log(`Falha no login pelo Entra ID: ${e.message}`);
      return await negar(req, res, e.message);
    }
    const { usuario, erro, identificacao } = await localizarUsuario(declaracoes);
    if (erro) return await negar(req, res, erro, identificacao);
    redirecionar(res, em('/'), { 'Set-Cookie': [limparLogin, await criarSessao(usuario, req)] });
  }

  // ---------------- Login local (usuário e senha) ----------------
  // Além do bloqueio da conta após LOGIN_MAX_FAILURES erros, limita as falhas por endereço IP (LOGIN_IP_MAX_FAILURES
  // em 15 min; 0 desliga). Numa rede com NAT ou proxy corporativo todos chegam pelo mesmo endereço, por isso (v2.4.1):
  // a trava só recusa quem erra (a senha certa de um usuário ativo e não bloqueado sempre entra), as tentativas já
  // recusadas pela trava não somam, e os endereços de LOGIN_IP_ISENTOS ficam fora dela (o bloqueio da conta vale).
  const falhasPorIp = new Map(); // ip → { n, desde }
  const JANELA_IP = 15 * 60000;
  const isentos = new net.BlockList();
  for (const r of ipIsentos) isentos.addSubnet(r.endereco, r.prefixo, r.tipo);
  const ipIsento = (ip) => {
    if (!ip || !ipMaxFalhas) return true;
    const tipo = net.isIP(ip) === 6 ? 'ipv6' : 'ipv4';
    try { return isentos.check(ip, tipo); } catch { return false; }
  };
  let hashFicticio = null; // conferido quando o login não existe: o tempo de resposta não revela quem está cadastrado

  function ipBloqueado(ip) {
    if (ipIsento(ip)) return false;
    const r = falhasPorIp.get(ip);
    if (r && Date.now() - r.desde > JANELA_IP) falhasPorIp.delete(ip);
    return Boolean(falhasPorIp.get(ip)?.n >= ipMaxFalhas);
  }

  const minutosDoBloqueioIp = (ip) => Math.max(1, Math.ceil((falhasPorIp.get(ip).desde + JANELA_IP - Date.now()) / 60000));

  // Conta uma falha do endereço; ao atingir o limite, registra um único IP_BLOQUEADO na auditoria.
  async function registrarFalhaIp(ip) {
    if (ipIsento(ip)) return;
    const agora = Date.now();
    if (falhasPorIp.size > 10000) falhasPorIp.clear();
    let r = falhasPorIp.get(ip);
    if (!r || agora - r.desde > JANELA_IP) falhasPorIp.set(ip, (r = { n: 0, desde: agora }));
    r.n++;
    if (r.n === ipMaxFalhas) {
      log(`Endereço ${ip} bloqueado no login: ${r.n} falhas em 15 minutos.`);
      await auditar(db, { usuario: null, acao: 'IP_BLOQUEADO', detalhe: `${r.n} falhas de login em 15 min; só a senha certa entra até ${new Date(r.desde + JANELA_IP).toISOString()}`, ip });
    }
  }

  const aviso = (erro) => (erro ? `<p class="erro-form" role="alert">${esc(erro)}</p>` : '');

  function telaLogin(res, { status = 200, erro = '', login = '' } = {}) {
    pagina(res, status, 'Entrar', `<h1>Entrar</h1>${aviso(erro)}
      <form method="post" action="${base}/auth/entrar" class="form-acesso">
        <label class="campo">Login<input name="login" value="${esc(login)}" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="200" required${login ? '' : ' autofocus'}></label>
        <label class="campo">Senha<input name="senha" type="password" autocomplete="current-password" maxlength="200" required${login ? ' autofocus' : ''}></label>
        <button class="btn btn-primario">Entrar</button>
      </form>
      <p class="sub">Esqueceu a senha ou a conta foi bloqueada? Peça ao administrador da Distribuição de Metas uma senha temporária.</p>`);
  }

  async function entrar(req, res) {
    const ip = ipDe(req);
    const form = await lerFormulario(req);
    const login = String(form.login ?? '').trim().toLowerCase().slice(0, 200);
    const senha = String(form.senha ?? '').slice(0, 200);
    // Endereço já bloqueado: a tentativa é conferida (a senha certa entra), mas a falha não soma de novo.
    const bloqueadoIp = ipBloqueado(ip);
    const negado = async (detalhe, erro = 'Login ou senha inválidos.', status = 401) => {
      if (bloqueadoIp) {
        detalhe = `${detalhe}; endereço com muitas tentativas`;
        if (status === 401) {
          erro = `Login ou senha inválidos. Houve muitas tentativas sem sucesso a partir desta rede: confira a senha com calma (a correta entra normalmente) ou aguarde ${minutosDoBloqueioIp(ip)} minuto(s).`;
          status = 429;
        }
      } else {
        await registrarFalhaIp(ip);
      }
      await auditar(db, { usuario: login || null, acao: 'LOGIN_NEGADO', detalhe, ip });
      telaLogin(res, { status, erro, login });
    };

    const registro = login ? await db.get('SELECT * FROM usuarios WHERE login = ?', login) : null;
    const agora = Date.now();
    if (registro?.bloqueado_ate && Date.parse(registro.bloqueado_ate) > agora) {
      const minutos = Math.ceil((Date.parse(registro.bloqueado_ate) - agora) / 60000);
      return await negado('conta bloqueada', `Conta bloqueada por tentativas inválidas. Tente de novo em ${minutos} minuto(s) ou peça ao administrador uma senha temporária.`, 423);
    }
    hashFicticio ??= await gerarHash(aleatorio(16));
    const valida = (await verificarSenha(senha, registro?.senha_hash || hashFicticio)) && Boolean(registro?.senha_hash);
    if (!valida) {
      if (registro) await falhaDaConta(registro, ip);
      return await negado(!registro ? 'login não cadastrado' : registro.senha_hash ? 'senha inválida' : 'usuário sem senha definida');
    }
    if (registro.status !== 'ATIVO') return await negado('usuário inativo', `O usuário ${registro.login} está inativo.`, 403);
    await db.run('UPDATE usuarios SET falhas_login = 0, bloqueado_ate = NULL WHERE id = ?', registro.id);
    redirecionar(res, em(registro.senha_temporaria ? '/auth/trocar-senha' : '/'), { 'Set-Cookie': await criarSessao(await obterUsuario(db, registro.id), req) });
  }

  // Soma uma senha errada na conta; na LOGIN_MAX_FAILURES-ésima, bloqueia a conta. Devolve true se bloqueou.
  async function falhaDaConta(registro, ip) {
    const falhas = registro.falhas_login + 1;
    const bloquear = falhas >= maxFalhas;
    await db.run('UPDATE usuarios SET falhas_login = ?, bloqueado_ate = ? WHERE id = ?', bloquear ? 0 : falhas, bloquear ? new Date(Date.now() + bloqueioMinutos * 60000).toISOString() : null, registro.id);
    if (bloquear) await auditar(db, { usuario: registro.login, acao: 'CONTA_BLOQUEADA', detalhe: `${maxFalhas} tentativas inválidas; ${bloqueioMinutos} min`, ip });
    return bloquear;
  }

  function telaTrocaSenha(res, usuario, { status = 200, erro = '' } = {}) {
    const obrigatoria = usuario.trocar_senha;
    const titulo = obrigatoria ? 'Defina a sua senha' : 'Alterar senha';
    pagina(res, status, titulo, `<h1>${titulo}</h1>
      <p class="sub">${obrigatoria
        ? `${esc(usuario.nome)}, você entrou com uma senha temporária. Escolha agora uma senha pessoal para continuar.`
        : `${esc(usuario.nome)} · ${esc(usuario.login)}`}</p>${aviso(erro)}
      <form method="post" action="${base}/auth/trocar-senha" class="form-acesso">
        <input name="login" value="${esc(usuario.login)}" autocomplete="username" hidden>
        <label class="campo">${obrigatoria ? 'Senha temporária' : 'Senha atual'}<input name="atual" type="password" autocomplete="current-password" maxlength="200" required autofocus></label>
        <label class="campo">Nova senha<input name="nova" type="password" autocomplete="new-password" minlength="${senhaMinimo}" maxlength="128" required>
          <small class="muted">Pelo menos ${senhaMinimo} caracteres, com letras e números, sem o seu login ou nome. Frases longas são as mais seguras.</small></label>
        <label class="campo">Confirme a nova senha<input name="confirmacao" type="password" autocomplete="new-password" maxlength="128" required></label>
        <button class="btn btn-primario">Salvar a nova senha</button>
      </form>
      <form method="post" action="${base}/auth/sair" class="acoes-acesso">${obrigatoria ? '' : `<a class="btn" href="${base}/">Voltar</a>`}<button class="btn">Sair</button></form>`);
  }

  async function trocarSenha(req, res, usuario) {
    const ip = ipDe(req);
    const form = await lerFormulario(req);
    const erro = (mensagem, status = 422) => telaTrocaSenha(res, usuario, { status, erro: mensagem });
    // Aqui a pessoa já entrou, então a trava é da conta, não do endereço (v2.4.1): a senha atual errada soma nas
    // falhas da conta e, ao bloquear, encerra as sessões do usuário.
    const registro = await db.get('SELECT * FROM usuarios WHERE id = ?', usuario.id);
    const atual = String(form.atual ?? '').slice(0, 200);
    if (!(await verificarSenha(atual, registro.senha_hash))) {
      await auditar(db, { usuario: usuario.login, acao: 'SENHA_TROCA_NEGADA', detalhe: 'senha atual não confere', ip });
      if (await falhaDaConta(registro, ip)) {
        await db.run('DELETE FROM sessoes WHERE usuario_id = ?', usuario.id);
        return pagina(res, 423, 'Conta bloqueada', `<h1>Conta bloqueada</h1><p>${maxFalhas} tentativas com a senha ${usuario.trocar_senha ? 'temporária' : 'atual'} errada. A sessão foi encerrada.</p>
          <p class="sub">Tente de novo em ${bloqueioMinutos} minuto(s) ou peça ao administrador uma nova senha temporária.</p>
          <p><a class="btn" href="${base}/auth/login">Voltar ao login</a></p>`);
      }
      return erro(usuario.trocar_senha ? 'A senha temporária não confere.' : 'A senha atual não confere.', 401);
    }
    const nova = String(form.nova ?? '');
    if (nova !== String(form.confirmacao ?? '')) return erro('A confirmação é diferente da nova senha.');
    if (nova === atual) return erro('A nova senha deve ser diferente da atual.');
    try {
      validarNovaSenha(nova, { login: usuario.login, nome: usuario.nome, minimo: senhaMinimo });
    } catch (e) {
      if (e instanceof ErroNegocio) return erro(e.message);
      throw e;
    }
    const novoHash = await gerarHash(nova);
    const agora = new Date().toISOString();
    await db.run(`UPDATE usuarios SET senha_hash = ?, senha_temporaria = 0, senha_alterada_em = ?, falhas_login = 0, bloqueado_ate = NULL,
      atualizado_em = ? WHERE id = ?`, novoHash, agora, agora, usuario.id);
    // As outras sessões do usuário (outros computadores) são encerradas; a atual continua.
    await db.run('DELETE FROM sessoes WHERE usuario_id = ? AND token_hash <> ?', usuario.id, hash(lerCookies(req)[COOKIE_SESSAO] || ''));
    await auditar(db, { usuario: usuario.login, acao: 'SENHA_ALTERADA', detalhe: usuario.trocar_senha ? 'troca obrigatória (senha temporária)' : null, ip });
    redirecionar(res, em('/'));
  }

  async function telaSimulada(res) {
    const usuarios = await db.all("SELECT * FROM usuarios WHERE status = 'ATIVO' ORDER BY perfil, nome");
    pagina(res, 200, 'Entrar', `<h1>Entrar (modo de desenvolvimento)</h1>
      <p class="sub">Sem Microsoft Entra ID: escolha o usuário para testar os perfis. Este modo só funciona com o servidor escutando em localhost.</p>
      ${usuarios.length ? `<form method="post" action="${base}/auth/simular" class="lista-usuarios">${usuarios.map((u) => `
        <button class="btn" name="usuario_id" value="${u.id}"><strong>${esc(u.nome)}</strong><small>${esc(PERFIS[u.perfil].rotulo)} · ${esc(u.login)}</small></button>`).join('')}
      </form>` : '<p>Nenhum usuário ativo cadastrado.</p>'}`);
  }

  // Encerra a sessão e devolve para onde o navegador deve ir.
  async function sair(req, res) {
    const token = lerCookies(req)[COOKIE_SESSAO];
    const usuario = await usuarioDaRequisicao(req);
    if (token) (await db.run('DELETE FROM sessoes WHERE token_hash = ?', hash(token)));
    if (usuario && modo !== 'desativado') await auditar(db, { usuario: usuario.login, acao: 'LOGOUT', ip: ipDe(req) });
    res.setHeader('Set-Cookie', cookie(COOKIE_SESSAO, '', { seguro, caminho: em('/'), maxAge: 0 }));
    if (modo === 'entra') return entra.urlSaida(new URL(em('/'), urlPublica).href);
    return em(modo === 'desativado' ? '/' : '/auth/login');
  }

  return {
    modo,
    usuarioDaRequisicao,
    sair,

    // Rotas /auth/*. Devolve true quando tratou a requisição.
    async tratar(req, res, url) {
      if (!url.pathname.startsWith('/auth/')) return false;
      try {
        if (req.method === 'POST' && !origemConfiavel(req)) {
          await auditar(db, { usuario: null, acao: 'ACESSO_NEGADO', detalhe: `POST ${url.pathname} de outra origem`, ip: ipDe(req) });
          pagina(res, 403, 'Requisição recusada', '<h1>Requisição recusada</h1><p>O formulário não veio desta aplicação.</p>');
          return true;
        }
        if (req.method === 'GET' && url.pathname === '/auth/login') {
          if (modo === 'desativado' || await usuarioDaRequisicao(req)) redirecionar(res, em('/'));
          else if (modo === 'simulado') await telaSimulada(res);
          else if (modo === 'local') telaLogin(res);
          else await iniciarLogin(res);
        } else if (req.method === 'POST' && url.pathname === '/auth/entrar' && modo === 'local') {
          await entrar(req, res);
        } else if (['GET', 'POST'].includes(req.method) && url.pathname === '/auth/trocar-senha' && modo === 'local') {
          const usuario = await usuarioDaRequisicao(req);
          if (!usuario) redirecionar(res, em('/auth/login'));
          else if (req.method === 'GET') telaTrocaSenha(res, usuario);
          else await trocarSenha(req, res, usuario);
        } else if (req.method === 'POST' && url.pathname === '/auth/sair') {
          redirecionar(res, await sair(req, res));
        } else if (req.method === 'GET' && url.pathname === '/auth/retorno' && modo === 'entra') {
          await retorno(req, res, url);
        } else if (req.method === 'POST' && url.pathname === '/auth/simular' && modo === 'simulado') {
          const usuario = await obterUsuario(db, Number((await lerFormulario(req)).usuario_id));
          if (!usuario || usuario.status !== 'ATIVO') await negar(req, res, 'Usuário inválido ou inativo.');
          else redirecionar(res, em('/'), { 'Set-Cookie': await criarSessao(usuario, req) });
        } else {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Não encontrado');
        }
      } catch (e) {
        log(`Erro na autenticação: ${e.message}`);
        if (res.destroyed) return true;
        // Só as mensagens preparadas para o usuário aparecem na página; erro de banco ou de código fica no log.
        const conhecido = e instanceof ErroOidc || e instanceof ErroNegocio;
        const status = e instanceof ErroOidc ? 502 : e instanceof ErroNegocio ? e.status : 500;
        pagina(res, status, 'Erro no login', `<h1>Não foi possível entrar</h1>
          <p>${esc(conhecido ? e.message : 'Erro interno. O detalhe foi registrado no log do servidor.')}</p>
          <p><a class="btn" href="${base}/auth/login">Tentar novamente</a></p>`);
      }
      return true;
    },


    ipDe,
  };
}
