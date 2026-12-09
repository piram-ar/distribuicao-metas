import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';

const LOOPBACK = ['127.0.0.1', '::1', 'localhost'];
export const MODOS_AUTH = ['local', 'entra', 'simulado', 'desativado'];

// Configuração da aplicação. A fonte principal são as variáveis de ambiente (referência completa em
// docs/VARIAVEIS-AMBIENTE.md); o config.json na raiz, criado pelo instalador do Windows, continua aceito e
// as variáveis de ambiente têm precedência sobre ele.
//
// APP_ENV separa os ambientes:
//   development – banco em data/, dados de exemplo, recarga permitida e login simulado (padrão sem config.json);
//   production  – banco vazio, sem recarga de exemplo, login com usuário e senha; exige DB_PATH e PUBLIC_URL
//                 (padrão quando existe config.json, para manter as instalações Windows anteriores).
export function carregarConfig(raiz, env = process.env) {
  const arquivo = path.join(raiz, 'config.json');
  let doArquivo = {};
  if (fs.existsSync(arquivo)) {
    try {
      doArquivo = JSON.parse(fs.readFileSync(arquivo, 'utf8').replace(/^﻿/, ''));
    } catch (e) {
      throw new Error(`config.json inválido: ${e.message}`);
    }
  }
  const instalado = Object.keys(doArquivo).length > 0;
  const texto = (nome) => (env[nome] ?? '').trim() || null;
  const ambiente = (texto('APP_ENV') || texto('NODE_ENV') || (instalado ? 'production' : 'development')).toLowerCase();
  if (!['development', 'production'].includes(ambiente)) throw new Error(`APP_ENV inválido: ${ambiente} (use development ou production).`);
  const producao = ambiente === 'production';
  // Instalações Windows anteriores à autenticação (config.json sem a seção "auth") continuam sem login.
  const modoPadrao = !producao ? 'simulado' : instalado ? 'desativado' : 'local';

  const cliente = (texto('DB_CLIENT') || 'sqlite').toLowerCase();
  if (!['sqlite', 'mysql'].includes(cliente)) throw new Error(`DB_CLIENT inválido: ${cliente} (use sqlite ou mysql).`);
  if (producao && cliente === 'sqlite' && !instalado && !texto('DB_PATH')) {
    throw new Error('Em produção informe DB_CLIENT=mysql (com DB_HOST, DB_NAME, DB_USER e DB_PASSWORD) ou DB_PATH com o caminho do banco SQLite fora da pasta da aplicação.');
  }
  const dbPath = path.resolve(raiz, texto('DB_PATH') || doArquivo.dbPath || path.join('data', 'metas.db'));

  const config = {
    ambiente,
    producao,
    porta: Number(texto('PORT') || doArquivo.porta || 3000),
    host: texto('HOST') || doArquivo.host || (instalado ? '0.0.0.0' : '127.0.0.1'),
    dbPath,
    banco: cliente === 'mysql' ? lerMysql(env, texto) : { cliente, arquivo: dbPath, descricao: dbPath },
    carregarDadosExemplo: booleano(env, 'SEED_EXAMPLE_DATA', doArquivo.carregarDadosExemplo ?? !producao),
    permitirRecarregarExemplo: booleano(env, 'ALLOW_EXAMPLE_RELOAD', doArquivo.permitirRecarregarExemplo ?? !producao),
    confiarProxy: booleano(env, 'TRUST_PROXY', Boolean(doArquivo.confiarProxy)),
    https: doArquivo.https?.pfx ? { pfx: path.resolve(raiz, doArquivo.https.pfx), senha: doArquivo.https.senha ?? '' } : null,
    auth: {
      modo: (texto('AUTH_MODE') || texto('AUTH_MODO') || doArquivo.auth?.modo || modoPadrao).toLowerCase(),
      urlPublica: texto('PUBLIC_URL') || doArquivo.auth?.urlPublica || null,
      sessaoHoras: numero(env, 'SESSION_HOURS', doArquivo.auth?.sessaoHoras ?? 10),
      inatividadeMinutos: numero(env, 'SESSION_IDLE_MINUTES', doArquivo.auth?.inatividadeMinutos ?? 120),
      // Login local (usuário e senha cadastrados na aplicação).
      senhaMinimo: numero(env, 'PASSWORD_MIN_LENGTH', 10),
      maxFalhas: numero(env, 'LOGIN_MAX_FAILURES', 5),
      bloqueioMinutos: numero(env, 'LOGIN_LOCK_MINUTES', 15),
      // Trava por endereço IP (v2.4.1): falhas de login vindas do mesmo endereço em 15 min; 0 desliga. Os endereços
      // de LOGIN_IP_ISENTOS (rede interna, saída do NAT ou do proxy corporativo) não entram na trava.
      ipMaxFalhas: inteiroOuZero(env, 'LOGIN_IP_MAX_FAILURES', 100),
      ipIsentos: redes(env, 'LOGIN_IP_ISENTOS'),
      // Microsoft Entra ID.
      tenantId: texto('ENTRA_TENANT_ID') || doArquivo.auth?.tenantId || null,
      clientId: texto('ENTRA_CLIENT_ID') || doArquivo.auth?.clientId || null,
      clientSecret: texto('ENTRA_CLIENT_SECRET') || doArquivo.auth?.clientSecret || null,
      administradores: texto('ENTRA_ADMINS')?.split(',').map((s) => s.trim()).filter(Boolean) ?? doArquivo.auth?.administradores ?? [],
    },
  };
  if (!Number.isInteger(config.porta) || config.porta < 1 || config.porta > 65535) throw new Error(`Porta inválida: ${config.porta}`);
  validarAuth(config);
  return config;
}

// Conexão com o MySQL (produção). A senha pode vir de um arquivo (DB_PASSWORD_FILE), como as credenciais do systemd.
function lerMysql(env, texto) {
  let senha = env.DB_PASSWORD ?? null;
  if (texto('DB_PASSWORD_FILE')) {
    try {
      senha = fs.readFileSync(texto('DB_PASSWORD_FILE'), 'utf8').replace(/\r?\n$/, '');
    } catch (e) {
      throw new Error(`Não foi possível ler DB_PASSWORD_FILE: ${e.message}`);
    }
  }
  const banco = {
    cliente: 'mysql',
    host: texto('DB_HOST'),
    port: numero(env, 'DB_PORT', 3306),
    database: texto('DB_NAME'),
    user: texto('DB_USER'),
    password: senha,
    ssl: booleano(env, 'DB_SSL', false),
    sslCa: texto('DB_SSL_CA'),
    sslVerificar: verificacaoTls(env),
    conexoes: numero(env, 'DB_POOL_SIZE', 10),
  };
  const faltando = [['host', 'DB_HOST'], ['database', 'DB_NAME'], ['user', 'DB_USER']].filter(([k]) => !banco[k]).map(([, v]) => v);
  if (banco.password === null) faltando.push('DB_PASSWORD (ou DB_PASSWORD_FILE)');
  if (faltando.length) throw new Error(`DB_CLIENT=mysql: informe ${faltando.join(', ')}.`);
  if (!/^[A-Za-z0-9_$]+$/.test(banco.database)) throw new Error(`DB_NAME inválido: ${banco.database}`);
  if (banco.sslCa && !banco.ssl) throw new Error('DB_SSL_CA informado sem DB_SSL=true.');
  if (banco.sslCa && !fs.existsSync(banco.sslCa)) throw new Error(`DB_SSL_CA não encontrado: ${banco.sslCa}`);
  banco.descricao = `mysql://${banco.user}@${banco.host}:${banco.port}/${banco.database}${banco.ssl ? ` (TLS${banco.sslVerificar === 'completa' ? '' : banco.sslVerificar === 'ca' ? ', confere só a CA' : ', sem conferir o certificado'})` : ''}`;
  return banco;
}

// DB_SSL_VERIFY: true = confere a cadeia e o nome do servidor; ca = só a cadeia (certificado gerado pelo próprio
// MySQL, com CA exclusiva do servidor e sem o nome DNS); false = só cifra, sem conferir a identidade.
function verificacaoTls(env) {
  const v = (env.DB_SSL_VERIFY ?? '').trim().toLowerCase();
  if (v === 'ca') return 'ca';
  return booleano(env, 'DB_SSL_VERIFY', true) ? 'completa' : 'nenhuma';
}

function booleano(env, nome, padrao) {
  const v = (env[nome] ?? '').trim().toLowerCase();
  if (!v) return Boolean(padrao);
  if (['1', 'true', 'sim', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'nao', 'não', 'no', 'off'].includes(v)) return false;
  throw new Error(`${nome} inválido: ${env[nome]} (use true ou false).`);
}

function inteiroOuZero(env, nome, padrao) {
  const v = (env[nome] ?? '').trim();
  const n = Number(v || padrao);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${nome} deve ser um número inteiro, 0 ou maior (recebido: ${v}).`);
  return n;
}

// Lista de endereços e faixas separados por vírgula ou espaço: 10.0.0.0/8, 192.168.1.20, fd00::/8.
export function redes(env, nome) {
  const v = (env[nome] ?? '').trim();
  if (!v) return [];
  return v.split(/[\s,;]+/).filter(Boolean).map((item) => {
    const [endereco, prefixoTexto, ...resto] = item.split('/');
    const versao = net.isIP(endereco);
    const maximo = versao === 6 ? 128 : 32;
    const prefixo = prefixoTexto === undefined ? maximo : Number(prefixoTexto);
    if (!versao || resto.length || !/^\d*$/.test(prefixoTexto ?? '') || prefixoTexto === '' || prefixo > maximo) {
      throw new Error(`${nome} inválido: ${item} (use endereços ou faixas como 10.0.0.0/8, separados por vírgula).`);
    }
    return { endereco, prefixo, tipo: versao === 6 ? 'ipv6' : 'ipv4' };
  });
}

function numero(env, nome, padrao) {
  const v = (env[nome] ?? '').trim();
  const n = Number(v || padrao);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${nome} deve ser um número positivo (recebido: ${v || padrao}).`);
  return n;
}

// Subpasta em que a aplicação é publicada, tirada do PUBLIC_URL: '' na raiz do site, '/metas' em
// https://apps.cooperativa.com.br/metas. O Apache repassa o caminho inteiro e o servidor remove o prefixo.
export function caminhoBase(urlPublica) {
  return urlPublica ? new URL(urlPublica).pathname.replace(/\/+$/, '') : '';
}

function validarAuth({ auth, host, https, producao }) {
  if (!MODOS_AUTH.includes(auth.modo)) throw new Error(`AUTH_MODE inválido: ${auth.modo} (use ${MODOS_AUTH.join(', ')}).`);
  if (auth.modo === 'simulado' && (producao || !LOOPBACK.includes(host))) {
    throw new Error('O login simulado é só para desenvolvimento (APP_ENV=development e HOST=127.0.0.1). Em produção use AUTH_MODE=local ou entra.');
  }
  if (auth.senhaMinimo < 8) throw new Error('PASSWORD_MIN_LENGTH deve ser de pelo menos 8 caracteres.');
  if (auth.urlPublica) {
    let url;
    try { url = new URL(auth.urlPublica); } catch { throw new Error(`PUBLIC_URL inválida: ${auth.urlPublica}`); }
    if (url.protocol !== 'https:' && !LOOPBACK.includes(url.hostname)) {
      throw new Error('PUBLIC_URL deve usar https:// (o cookie de sessão só é protegido com HTTPS).');
    }
    if (url.search || url.hash || !/^(\/[A-Za-z0-9._~-]+)*\/?$/.test(url.pathname)) {
      throw new Error(`PUBLIC_URL deve ser a raiz do site ou uma subpasta simples, sem parâmetros (ex.: https://apps.cooperativa.com.br/metas): ${auth.urlPublica}`);
    }
  } else if (producao && ['local', 'entra'].includes(auth.modo)) {
    throw new Error('Em produção informe PUBLIC_URL com o endereço HTTPS publicado no Apache (ex.: https://metas.cooperativa.com.br).');
  }
  if (auth.modo !== 'entra') return;
  const faltando = [['tenantId', 'ENTRA_TENANT_ID'], ['clientId', 'ENTRA_CLIENT_ID'], ['clientSecret', 'ENTRA_CLIENT_SECRET'], ['urlPublica', 'PUBLIC_URL']]
    .filter(([k]) => !auth[k]).map(([, v]) => v);
  if (faltando.length) throw new Error(`Configuração do Entra ID incompleta: ${faltando.join(', ')}.`);
  if (auth.urlPublica.startsWith('https:') && !https && !LOOPBACK.includes(host)) {
    // Sem certificado no Node, o HTTPS precisa ser feito por um proxy (Apache/IIS) na frente.
    console.warn('Aviso: PUBLIC_URL é https, mas o Node está sem certificado e escutando na rede. Use um proxy HTTPS com HOST=127.0.0.1.');
  }
}
