import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Sobe o servidor real (server.js) num processo filho, com SQLite numa pasta temporária e login simulado.
// Usado pelos testes que precisam do caminho HTTP completo (subpasta, cabeçalhos, arquivos estáticos).

export const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const portaLivre = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

/**
 * @param {{ publicUrl?: (porta: number) => string, env?: Record<string, string> }} opcoes
 * @returns {Promise<{ base: string, chamar: (caminho: string, opcoes?: RequestInit) => Promise<Response>, encerrar: () => Promise<void> }>}
 */
export async function subirServidor({ publicUrl = (porta) => `http://localhost:${porta}`, env = {} } = {}) {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'metas-servidor-'));
  const porta = await portaLivre();
  const base = `http://localhost:${porta}`;
  const filho = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: raiz,
    env: { ...process.env, APP_ENV: 'development', AUTH_MODE: 'simulado', HOST: '127.0.0.1', PORT: String(porta),
      PUBLIC_URL: publicUrl(porta), DB_CLIENT: 'sqlite', DB_PATH: path.join(pasta, 'metas.db'), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  await new Promise((resolve, reject) => {
    const limite = setTimeout(() => reject(new Error(`O servidor não subiu:\n${log}`)), 20000);
    const ler = (p) => { log += p; if (log.includes('Distribuição de Metas em')) { clearTimeout(limite); resolve(); } };
    filho.stdout.on('data', ler);
    filho.stderr.on('data', ler);
    filho.on('exit', (codigo) => { clearTimeout(limite); reject(new Error(`O servidor saiu (código ${codigo}):\n${log}`)); });
  });
  return {
    base,
    chamar: (caminho, opcoes = {}) => fetch(base + caminho, { redirect: 'manual', ...opcoes }),
    async encerrar() {
      filho.kill();
      await new Promise((r) => (filho.exitCode !== null ? r() : filho.once('exit', r)));
      fs.rmSync(pasta, { recursive: true, force: true });
    },
  };
}

// Entra pelo login simulado com o primeiro usuário da lista e devolve o cookie de sessão ("metas_sessao=...").
export async function entrarSimulado(chamar, prefixo = '') {
  const login = await (await chamar(`${prefixo}/auth/login`)).text();
  const usuarioId = login.match(/name="usuario_id" value="(\d+)"/)[1];
  const entrada = await chamar(`${prefixo}/auth/simular`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `usuario_id=${usuarioId}`,
  });
  return { entrada, sessao: entrada.headers.getSetCookie().find((c) => c.startsWith('metas_sessao=')).split(';')[0] };
}
