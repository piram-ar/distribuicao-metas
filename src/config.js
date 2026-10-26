import fs from 'node:fs';
import path from 'node:path';

const LOOPBACK = ['127.0.0.1', '::1', 'localhost'];

// Configuração: config.json na raiz da aplicação (criado pelo instalador), com
// sobreposição por variáveis de ambiente. Sem config.json vale o modo de
// desenvolvimento: banco em data/, dados de exemplo, recarga permitida e login simulado.
export function carregarConfig(raiz) {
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
  const config = {
    porta: Number(process.env.PORT || doArquivo.porta || 3000),
    host: process.env.HOST || doArquivo.host || (instalado ? '0.0.0.0' : '127.0.0.1'),
    dbPath: path.resolve(raiz, process.env.DB_PATH || doArquivo.dbPath || path.join('data', 'metas.db')),
    carregarDadosExemplo: doArquivo.carregarDadosExemplo ?? !instalado,
    permitirRecarregarExemplo: doArquivo.permitirRecarregarExemplo ?? !instalado,
    confiarProxy: Boolean(doArquivo.confiarProxy),
    https: doArquivo.https?.pfx ? { pfx: path.resolve(raiz, doArquivo.https.pfx), senha: doArquivo.https.senha ?? '' } : null,
    auth: {
      // Instalações anteriores à autenticação (sem a seção "auth") continuam sem login.
      modo: process.env.AUTH_MODO || doArquivo.auth?.modo || (instalado ? 'desativado' : 'simulado'),
      tenantId: doArquivo.auth?.tenantId ?? null,
      clientId: doArquivo.auth?.clientId ?? null,
      clientSecret: process.env.ENTRA_CLIENT_SECRET || doArquivo.auth?.clientSecret || null,
      urlPublica: doArquivo.auth?.urlPublica ?? null,
      administradores: doArquivo.auth?.administradores ?? [],
      sessaoHoras: Number(doArquivo.auth?.sessaoHoras ?? 10),
      inatividadeMinutos: Number(doArquivo.auth?.inatividadeMinutos ?? 120),
    },
  };
  if (!Number.isInteger(config.porta) || config.porta < 1 || config.porta > 65535) throw new Error(`Porta inválida: ${config.porta}`);
  validarAuth(config);
  return config;
}

function validarAuth({ auth, host, https }) {
  if (!['entra', 'simulado', 'desativado'].includes(auth.modo)) throw new Error(`auth.modo inválido: ${auth.modo} (use entra, simulado ou desativado).`);
  if (!(auth.sessaoHoras > 0) || !(auth.inatividadeMinutos > 0)) throw new Error('auth.sessaoHoras e auth.inatividadeMinutos devem ser positivos.');
  if (auth.modo === 'simulado' && !LOOPBACK.includes(host)) {
    throw new Error('O login simulado é só para desenvolvimento: use host 127.0.0.1 ou configure auth.modo = "entra".');
  }
  if (auth.modo !== 'entra') return;
  const faltando = ['tenantId', 'clientId', 'clientSecret', 'urlPublica'].filter((k) => !auth[k]);
  if (faltando.length) throw new Error(`Configuração do Entra ID incompleta em config.json: ${faltando.map((k) => `auth.${k}`).join(', ')}.`);
  let url;
  try { url = new URL(auth.urlPublica); } catch { throw new Error(`auth.urlPublica inválida: ${auth.urlPublica}`); }
  if (url.protocol !== 'https:' && !LOOPBACK.includes(url.hostname)) {
    throw new Error('auth.urlPublica deve usar https:// (o Entra ID só aceita http para localhost).');
  }
  if (url.protocol === 'https:' && !https && !LOOPBACK.includes(host)) {
    // Sem certificado no Node, o HTTPS precisa ser feito por um proxy (IIS) na frente.
    console.warn('Aviso: auth.urlPublica é https, mas o Node está sem certificado e escutando na rede. Use https.pfx ou um proxy HTTPS com host 127.0.0.1.');
  }
}
