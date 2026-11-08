import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';

// Arquivos estáticos da interface (public/ e shared/), com:
//   - proteção contra travessia de pasta (../, %2e%2e, barra invertida, byte nulo);
//   - ETag e resposta 304: o navegador revalida e só baixa de novo o que mudou;
//   - compressão Brotli ou gzip dos textos e das fontes, feita uma vez por arquivo e guardada em memória
//     (com Brotli: fontes .ttf para ~40% e .otf para ~55%; a planilha SheetJS, de 1 MB para 225 KB).

const TIPOS = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff2': 'font/woff2',
};
// Formatos que já vêm comprimidos (PNG, WOFF2) não ganham nada com uma segunda compressão.
const COMPRIMIVEIS = new Set(['.html', '.js', '.mjs', '.css', '.svg', '.ico', '.txt', '.md', '.ttf', '.otf']);
const LIMITE_CACHE = 4 * 1024 * 1024; // arquivo maior que isso é servido sem guardar em memória

const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);
const COMPRESSORES = {
  br: (dados) => brotli(dados, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: dados.length } }),
  gzip: (dados) => gzip(dados, { level: 9 }),
};

// Codificação preferida que o navegador aceita (Brotli antes de gzip; "q=0" recusa).
export function escolherCodificacao(aceita = '') {
  const ofertas = new Map(String(aceita).toLowerCase().split(',').map((parte) => {
    const [nome, ...params] = parte.trim().split(';');
    const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    return [nome.trim(), q ? Number(q.slice(2)) : 1];
  }));
  return ['br', 'gzip'].find((c) => (ofertas.get(c) ?? ofertas.get('*') ?? 0) > 0) ?? null;
}

const naoEncontrado = (res) => res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Não encontrado');

/**
 * Cria o servidor de arquivos estáticos.
 * @param {Array<[string, string]>} pastas prefixo da URL → pasta no disco; a primeira que casar vale.
 * @param {{ cacheLongo?: (caminho: string) => boolean }} opcoes `cacheLongo` marca o que pode ficar uma semana
 *   no cache do navegador sem revalidar (fontes e ícones da marca). O resto é revalidado a cada uso (ETag).
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, url: URL) => Promise<void>}
 */
export function criarEstatico(pastas, { cacheLongo = () => false } = {}) {
  const cache = new Map(); // arquivo → { assinatura, etag, bruto, br?, gzip? }

  async function ler(arquivo) {
    const info = await fs.stat(arquivo);
    if (!info.isFile()) return null;
    const assinatura = `${info.size}-${Math.trunc(info.mtimeMs)}`;
    const guardado = cache.get(arquivo);
    if (guardado?.assinatura === assinatura) return guardado;
    const entrada = { assinatura, etag: `W/"${assinatura}"`, bruto: await fs.readFile(arquivo) };
    if (info.size <= LIMITE_CACHE) cache.set(arquivo, entrada);
    return entrada;
  }

  return async function servir(req, res, url) {
    const [prefixo, base] = pastas.find(([p]) => url.pathname.startsWith(p));
    let relativo;
    try { relativo = decodeURIComponent(url.pathname.slice(prefixo.length)) || 'index.html'; } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Endereço inválido');
      return;
    }
    const arquivo = path.resolve(base, relativo);
    if (relativo.includes('\0') || !arquivo.startsWith(base + path.sep)) { res.writeHead(403).end(); return; }

    let entrada;
    try { entrada = await ler(arquivo); } catch { entrada = null; }
    if (!entrada) { naoEncontrado(res); return; }

    const extensao = path.extname(arquivo).toLowerCase();
    const cabecalhos = {
      'Content-Type': TIPOS[extensao] || 'application/octet-stream',
      'Cache-Control': cacheLongo(url.pathname) ? 'public, max-age=604800' : 'no-cache',
      ETag: entrada.etag,
    };
    const comprimivel = COMPRIMIVEIS.has(extensao) && entrada.bruto.length > 1024;
    if (comprimivel) cabecalhos.Vary = 'Accept-Encoding';
    if (req.headers['if-none-match'] === entrada.etag) { res.writeHead(304, cabecalhos).end(); return; }

    let corpo = entrada.bruto;
    const codificacao = comprimivel ? escolherCodificacao(req.headers['accept-encoding']) : null;
    if (codificacao) {
      entrada[codificacao] ??= COMPRESSORES[codificacao](entrada.bruto);
      corpo = await entrada[codificacao];
      cabecalhos['Content-Encoding'] = codificacao;
    }
    cabecalhos['Content-Length'] = corpo.length;
    res.writeHead(200, cabecalhos).end(corpo);
  };
}
