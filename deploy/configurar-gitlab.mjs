// Faz o "git push" desta máquina enviar ao GitHub e ao GitLab interno de uma vez (inclusive as tags).
// Grava só na configuração git local (.git/config): o endereço interno não vai para o repositório.
//
//   npm run gitlab -- https://gitlab.interno/grupo/distribuicao-metas.git    (ou git@gitlab.interno:grupo/...)
//   npm run gitlab -- --remover https://gitlab.interno/grupo/distribuicao-metas.git
//   npm run gitlab                                                            (mostra a configuração atual)
import { spawnSync } from 'node:child_process';

const git = (...args) => {
  const r = spawnSync('git', args, { encoding: 'utf8' });
  if (r.error) throw new Error(`git não encontrado: ${r.error.message}`);
  return { ok: r.status === 0, saida: (r.stdout || '').trim(), erro: (r.stderr || '').trim() };
};
function falhar(texto) {
  console.error(`ERRO: ${texto}`);
  process.exit(1);
}

const args = process.argv.slice(2);
const remover = args.includes('--remover');
const url = args.find((a) => a !== '--remover');

const leitura = git('remote', 'get-url', 'origin');
if (!leitura.ok) falhar('Remoto "origin" não encontrado neste repositório.');
const envios = () => git('remote', 'get-url', '--push', '--all', 'origin').saida.split('\n').filter(Boolean);

if (url) {
  if (!/^(https:\/\/\S+|[\w.-]+@[\w.-]+:\S+)$/.test(url)) falhar(`Endereço inválido: ${url} (use https://... ou git@servidor:grupo/projeto.git).`);
  if (remover) {
    if (!envios().includes(url)) falhar(`${url} não está entre os destinos do push.`);
    git('remote', 'set-url', '--delete', '--push', 'origin', url);
  } else if (envios().includes(url)) {
    console.log(`${url} já está entre os destinos do push.`);
  } else {
    // Sem pushurl explícito, o git envia para o endereço de leitura; ao acrescentar o primeiro, o GitHub precisa
    // entrar também, senão o push deixaria de ir para ele.
    if (!git('config', '--get-all', 'remote.origin.pushurl').saida) git('remote', 'set-url', '--add', '--push', 'origin', leitura.saida);
    const r = git('remote', 'set-url', '--add', '--push', 'origin', url);
    if (!r.ok) falhar(r.erro);
    // Confere o acesso sem enviar nada (pede a credencial do GitLab, se for a primeira vez).
    const acesso = spawnSync('git', ['ls-remote', '--heads', url], { stdio: ['inherit', 'ignore', 'inherit'] });
    if (acesso.status !== 0) console.warn(`AVISO: não consegui ler ${url}. Confira o endereço e a credencial antes do próximo push.`);
  }
}

console.log(`\nLeitura (pull/fetch): ${leitura.saida}`);
console.log('Envio (push):');
for (const destino of envios()) console.log(`  ${destino}`);
console.log('\nUm "git push" (e "git push origin <tag>") envia para todos os endereços acima.');
