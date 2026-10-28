import crypto from 'node:crypto';
import { caminhoBase } from './config.js';

// Cliente OpenID Connect para o Microsoft Entra ID (fluxo authorization code + PKCE,
// aplicativo confidencial com segredo). Só usa fetch e crypto do Node.

const base64url = (buf) => Buffer.from(buf).toString('base64url');
export const aleatorio = (bytes = 32) => base64url(crypto.randomBytes(bytes));

export class ErroOidc extends Error {}

export function criarClienteEntra({ tenantId, clientId, clientSecret, urlPublica }, { fetch: buscar = globalThis.fetch } = {}) {
  const autoridade = `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/v2.0`;
  const redirectUri = new URL(`${caminhoBase(urlPublica)}/auth/retorno`, urlPublica).href;
  let descoberta = null;
  let chaves = null;
  let chavesBuscadasEm = 0;

  async function json(url, opcoes) {
    let resposta;
    try {
      resposta = await buscar(url, { ...opcoes, signal: AbortSignal.timeout(15000) });
    } catch (e) {
      throw new ErroOidc(`Não foi possível contatar o Microsoft Entra ID (${new URL(url).host}): ${e.cause?.code || e.message}`);
    }
    const dados = await resposta.json().catch(() => ({}));
    if (!resposta.ok) {
      const motivo = dados.error_description?.split('\r\n')[0] || dados.error || `HTTP ${resposta.status}`;
      throw new ErroOidc(`O Microsoft Entra ID recusou a solicitação: ${motivo}`);
    }
    return dados;
  }

  async function obterDescoberta() {
    if (!descoberta) descoberta = await json(`${autoridade}/.well-known/openid-configuration`);
    return descoberta;
  }

  async function obterChave(kid) {
    const d = await obterDescoberta();
    // Recarrega as chaves quando aparece um kid novo (rotação), no máximo a cada 5 minutos.
    if (!chaves || (!chaves.some((k) => k.kid === kid) && Date.now() - chavesBuscadasEm > 5 * 60 * 1000)) {
      chaves = (await json(d.jwks_uri)).keys;
      chavesBuscadasEm = Date.now();
    }
    const jwk = chaves.find((k) => k.kid === kid);
    if (!jwk) throw new ErroOidc('Chave de assinatura do token desconhecida.');
    return crypto.createPublicKey({ key: jwk, format: 'jwk' });
  }

  return {
    redirectUri,

    // Monta a URL de login e os segredos da tentativa (guardados no servidor até o retorno).
    async iniciar() {
      const d = await obterDescoberta();
      const tentativa = { state: aleatorio(), nonce: aleatorio(), verificador: aleatorio(48) };
      const desafio = base64url(crypto.createHash('sha256').update(tentativa.verificador).digest());
      const url = new URL(d.authorization_endpoint);
      url.search = new URLSearchParams({
        client_id: clientId,
        response_type: 'code',
        response_mode: 'query',
        redirect_uri: redirectUri,
        scope: 'openid profile email',
        state: tentativa.state,
        nonce: tentativa.nonce,
        code_challenge: desafio,
        code_challenge_method: 'S256',
      }).toString();
      return { url: url.href, tentativa };
    },

    // Troca o código pelo id_token e devolve as declarações já validadas.
    async concluir(codigo, tentativa) {
      const d = await obterDescoberta();
      const tokens = await json(d.token_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: 'authorization_code',
          code: codigo,
          redirect_uri: redirectUri,
          code_verifier: tentativa.verificador,
          scope: 'openid profile email',
        }),
      });
      if (!tokens.id_token) throw new ErroOidc('O Microsoft Entra ID não devolveu o id_token.');
      return validarIdToken(tokens.id_token, {
        obterChave, emissor: d.issuer, clientId, tenantId, nonce: tentativa.nonce,
      });
    },

    async urlSaida(urlRetorno) {
      const d = await obterDescoberta().catch(() => null);
      if (!d?.end_session_endpoint) return urlRetorno;
      const url = new URL(d.end_session_endpoint);
      url.searchParams.set('post_logout_redirect_uri', urlRetorno);
      return url.href;
    },
  };
}

// Valida assinatura (RS256) e declarações do id_token conforme OpenID Connect Core 3.1.3.7.
export async function validarIdToken(token, { obterChave, emissor, clientId, tenantId, nonce, agora = Date.now() }) {
  const partes = String(token).split('.');
  if (partes.length !== 3) throw new ErroOidc('id_token malformado.');
  let cabecalho, declaracoes;
  try {
    cabecalho = JSON.parse(Buffer.from(partes[0], 'base64url').toString('utf8'));
    declaracoes = JSON.parse(Buffer.from(partes[1], 'base64url').toString('utf8'));
  } catch {
    throw new ErroOidc('id_token malformado.');
  }
  if (cabecalho.alg !== 'RS256') throw new ErroOidc(`Algoritmo de assinatura não aceito: ${cabecalho.alg}.`);
  const chave = await obterChave(cabecalho.kid);
  const assinaturaOk = crypto.verify('RSA-SHA256', Buffer.from(`${partes[0]}.${partes[1]}`), chave, Buffer.from(partes[2], 'base64url'));
  if (!assinaturaOk) throw new ErroOidc('Assinatura do id_token inválida.');

  const segundos = Math.floor(agora / 1000);
  const tolerancia = 300;
  const audiencias = Array.isArray(declaracoes.aud) ? declaracoes.aud : [declaracoes.aud];
  if (declaracoes.iss !== emissor) throw new ErroOidc('Emissor do id_token inesperado.');
  if (!audiencias.includes(clientId)) throw new ErroOidc('O id_token não foi emitido para esta aplicação.');
  if (tenantId && declaracoes.tid?.toLowerCase() !== tenantId.toLowerCase()) throw new ErroOidc('O id_token pertence a outro locatário (tenant).');
  if (typeof declaracoes.exp !== 'number' || declaracoes.exp + tolerancia < segundos) throw new ErroOidc('O id_token expirou. Verifique o relógio do servidor.');
  if (typeof declaracoes.nbf === 'number' && declaracoes.nbf - tolerancia > segundos) throw new ErroOidc('O id_token ainda não é válido. Verifique o relógio do servidor.');
  if (declaracoes.nonce !== nonce) throw new ErroOidc('nonce do id_token não confere.');
  if (!declaracoes.oid) throw new ErroOidc('O id_token não traz o identificador do usuário (oid).');
  return declaracoes;
}
