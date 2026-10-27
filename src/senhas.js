import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { ErroNegocio } from './erros.js';

// Senhas do login local. O banco guarda só o hash scrypt (função de derivação lenta e com uso de memória,
// resistente a força bruta com GPU), com sal aleatório por senha e os parâmetros no próprio valor:
//   scrypt$<log2 N>$<r>$<p>$<sal base64>$<hash base64>
// Assim os parâmetros podem ser endurecidos no futuro sem invalidar as senhas já gravadas.

const scrypt = promisify(crypto.scrypt);
const PARAMETROS = { logN: 15, r: 8, p: 1 };
const TAMANHO_HASH = 64;
const MAXIMO = 128;

const memoria = (logN, r) => 256 * r * 2 ** logN; // folga sobre os 128·r·N bytes exigidos pelo scrypt

export async function gerarHash(senha) {
  const { logN, r, p } = PARAMETROS;
  const sal = crypto.randomBytes(16);
  const hash = await scrypt(String(senha).normalize('NFC'), sal, TAMANHO_HASH, { N: 2 ** logN, r, p, maxmem: memoria(logN, r) });
  return ['scrypt', logN, r, p, sal.toString('base64'), hash.toString('base64')].join('$');
}

export async function verificarSenha(senha, armazenado) {
  const partes = String(armazenado ?? '').split('$');
  if (partes.length !== 6 || partes[0] !== 'scrypt') return false;
  const [logN, r, p] = partes.slice(1, 4).map(Number);
  if (![logN, r, p].every(Number.isInteger) || logN < 10 || logN > 20 || r < 1 || r > 32 || p < 1 || p > 16) return false;
  const esperado = Buffer.from(partes[5], 'base64');
  const obtido = await scrypt(String(senha).normalize('NFC'), Buffer.from(partes[4], 'base64'), esperado.length,
    { N: 2 ** logN, r, p, maxmem: memoria(logN, r) });
  return obtido.length === esperado.length && crypto.timingSafeEqual(obtido, esperado);
}

// Senha temporária entregue pelo administrador: 12 caracteres sem os ambíguos (0/O, 1/l/I), em blocos de 4.
const ALFABETO = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
export function senhaTemporaria() {
  const blocos = [];
  for (let b = 0; b < 3; b++) {
    let bloco = '';
    for (let i = 0; i < 4; i++) bloco += ALFABETO[crypto.randomInt(ALFABETO.length)];
    blocos.push(bloco);
  }
  return blocos.join('-');
}

// Regras da senha escolhida pelo usuário (comprimento acima de complexidade, como recomenda o NIST SP 800-63B).
export function validarNovaSenha(senha, { login = '', nome = '', minimo = 10 } = {}) {
  const texto = String(senha ?? '');
  const problemas = [];
  if (texto.length < minimo) problemas.push(`ter pelo menos ${minimo} caracteres`);
  if (texto.length > MAXIMO) problemas.push(`ter no máximo ${MAXIMO} caracteres`);
  if (!/\p{L}/u.test(texto) || !/\d/.test(texto)) problemas.push('misturar letras e números');
  if (/^(.)\1+$/.test(texto)) problemas.push('não repetir um único caractere');
  const minusculo = texto.toLowerCase();
  const pessoais = [String(login).split('@')[0], ...String(nome).split(/\s+/)].map((t) => t.toLowerCase()).filter((t) => t.length >= 4);
  if (pessoais.some((t) => minusculo.includes(t))) problemas.push('não conter o seu login ou nome');
  if (problemas.length) throw new ErroNegocio(422, `A senha deve ${problemas.join(', ')}.`);
}
