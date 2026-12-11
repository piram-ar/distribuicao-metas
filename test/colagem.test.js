import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lerColagem, colagemMultipla, encaixarColagem } from '../public/js/colagem.js';
import { parseCentavos } from '../shared/numeros.js';

const MESES = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
// Como o lerEntrada da Mesa: vazio = zero; produto em unidades inteiras (passo 100) e sem negativos.
const ler = (t) => {
  if (t.trim() === '') return 0;
  const v = parseCentavos(t);
  return v === null || v % 100 !== 0 || v < 0 ? null : v;
};
const grupos = (n, editavel = () => true) => Array.from({ length: n }, (_, i) => ({ rotulo: `G${i + 1}`, editavel: editavel(i) }));

test('colagem: lê o formato do Excel (tabulação, quebra de linha final, CRLF)', () => {
  assert.deepEqual(lerColagem('1.000\t2.000\t3.000\r\n'), [['1.000', '2.000', '3.000']]);
  assert.deepEqual(lerColagem('1\t2\r\n3\t4\r\n'), [['1', '2'], ['3', '4']]);
  assert.deepEqual(lerColagem('10\n20\n'), [['10'], ['20']]);
  assert.equal(colagemMultipla(lerColagem('1.234,56\r\n')), false);
  assert.equal(colagemMultipla(lerColagem('1\t2')), true);
  assert.equal(colagemMultipla(lerColagem('1\n2')), true);
});

test('colagem: 12 meses de um grupo, a partir de janeiro', () => {
  const texto = `${MESES.map((_, i) => `R$ ${(i + 1) * 1000}`).join('\t')}\r\n`.replace('R$ 1000', '1.000');
  const r = encaixarColagem(lerColagem(texto), { linhas: grupos(3), colunas: MESES, ler });
  assert.equal(r.erro, undefined);
  assert.deepEqual(r.destinos, [{ linha: 0, valores: MESES.map((_, i) => (i + 1) * 100000) }]);
});

test('colagem: bloco de grupos × meses e célula vazia como zero', () => {
  const r = encaixarColagem(lerColagem('1\t\t3\r\n4\t5\t6\r\n'), { linhas: grupos(2), colunas: MESES.slice(9), ler });
  assert.deepEqual(r.destinos, [{ linha: 0, valores: [100, 0, 300] }, { linha: 1, valores: [400, 500, 600] }]);
});

test('colagem: tudo ou nada, com o motivo', () => {
  const dozeMeses = MESES.map(() => '1').join('\t');
  assert.match(encaixarColagem(lerColagem(dozeMeses), { linhas: grupos(1), colunas: MESES.slice(2), ler }).erro,
    /12 colunas, mas de Mar a Dez cabem 10 meses/);
  assert.match(encaixarColagem(lerColagem('1\n2\n3'), { linhas: grupos(2), colunas: MESES, ler }).erro,
    /3 linhas, mas a partir deste grupo a grade mostra só 2/);
  assert.match(encaixarColagem(lerColagem('1\t2\n3\tabc'), { linhas: grupos(2), colunas: MESES, ler }).erro,
    /linha 2, coluna 2 do trecho copiado \(“abc”, que iria para Fev\)/);
  assert.match(encaixarColagem(lerColagem('1\t2,5'), { linhas: grupos(1), colunas: MESES, ler }).erro,
    /coluna 2 do trecho copiado \(“2,5”/);
  assert.match(encaixarColagem(lerColagem('1\n2'), { linhas: grupos(2, (i) => i === 0), colunas: MESES, ler }).erro,
    /O grupo G2 não pode ser alterado e receberia a linha 2/);
});
