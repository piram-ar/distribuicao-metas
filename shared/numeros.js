// Conversão de números entre texto (padrão brasileiro) e inteiros escalados.
// Todo valor do sistema é um inteiro escalado por 100: centavos (R$), centésimos
// de unidade (quantidade) ou centésimos de ponto percentual. Nada de float em somas.

export const ESCALA = 100;

// Decompõe um texto numérico em sinal, parte inteira e fração, aceitando
// "1.234.567,89", "1234567.89", "R$ 1.234,5", "(1.234,00)", "-12", "15%".
// Ponto único seguido de exatamente 3 dígitos ("1.234") é tratado como milhar.
function decompor(entrada) {
  let s = String(entrada).trim().replace(/R\$|%|\s| /g, '');
  if (s === '') return null;
  let negativo = false;
  if (/^\(.*\)$/.test(s)) { negativo = true; s = s.slice(1, -1); }
  if (s.startsWith('-')) { negativo = !negativo; s = s.slice(1); }
  else if (s.startsWith('+')) s = s.slice(1);

  const virgula = s.lastIndexOf(',');
  const ponto = s.lastIndexOf('.');
  let partes;
  if (virgula >= 0 && ponto >= 0) {
    const decimal = virgula > ponto ? ',' : '.';
    const milhar = decimal === ',' ? '.' : ',';
    partes = s.split(milhar).join('').split(decimal);
  } else if (virgula >= 0) {
    partes = /^\d{1,3}(,\d{3}){2,}$/.test(s) ? [s.replace(/,/g, '')] : s.split(',');
  } else if (ponto >= 0) {
    partes = /^\d{1,3}(\.\d{3})+$/.test(s) ? [s.replace(/\./g, '')] : s.split('.');
  } else {
    partes = [s];
  }
  if (partes.length > 2) return null;
  const inteiro = partes[0] === '' && partes.length === 2 ? '0' : partes[0];
  const fracao = partes[1] ?? '';
  if (!/^\d+$/.test(inteiro) || !/^\d*$/.test(fracao)) return null;
  return { negativo, inteiro, fracao };
}

// Texto ou número → inteiro escalado por 100 (arredondamento meio-para-cima), ou null.
export function parseCentavos(entrada) {
  if (entrada === null || entrada === undefined) return null;
  if (typeof entrada === 'number') return Number.isFinite(entrada) ? Math.round(entrada * ESCALA) : null;
  const d = decompor(entrada);
  if (!d) return null;
  const fr = (d.fracao + '000').slice(0, 3);
  let centavos = BigInt(d.inteiro) * 100n + BigInt(fr.slice(0, 2));
  if (Number(fr[2]) >= 5) centavos += 1n;
  if (centavos > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  const n = Number(centavos);
  return d.negativo && n !== 0 ? -n : n;
}

// Texto ou número → número decimal comum (para índices, pesos e percentuais).
export function parseDecimal(entrada) {
  if (entrada === null || entrada === undefined) return null;
  if (typeof entrada === 'number') return Number.isFinite(entrada) ? entrada : null;
  const d = decompor(entrada);
  if (!d) return null;
  const n = Number(`${d.inteiro}.${d.fracao || '0'}`);
  return d.negativo ? -n : n;
}

// Inteiro escalado → texto "1.234.567,89" (ou sem casas decimais).
export function formatarCentavos(valor, casas = 2) {
  if (valor === null || valor === undefined || Number.isNaN(valor)) return '';
  let abs = Math.abs(Math.round(valor));
  let inteiro = Math.floor(abs / 100);
  const centavos = abs % 100;
  if (casas === 0 && centavos >= 50) inteiro += 1;
  const texto = String(inteiro).replace(/\B(?=(\d{3})+(?!\d))/g, '.') +
    (casas ? ',' + String(centavos).padStart(2, '0') : '');
  return valor < 0 && (inteiro > 0 || (casas && centavos > 0)) ? '-' + texto : texto;
}

export function formatarValor(valor, unidade) {
  return formatarCentavos(valor, unidade === 'QUANTIDADE' ? 0 : 2);
}

export function formatarComUnidade(valor, unidade) {
  const texto = formatarValor(valor, unidade);
  if (unidade === 'MONETARIO') return texto.startsWith('-') ? `-R$ ${texto.slice(1)}` : `R$ ${texto}`;
  if (unidade === 'QUANTIDADE') return `${texto} un.`;
  if (unidade === 'PERCENTUAL') return `${texto} p.p.`;
  return texto;
}
