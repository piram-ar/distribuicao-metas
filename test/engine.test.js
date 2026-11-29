import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  largestRemainder, calcularShares, calcularSazonalidade, sugerirDistribuicao, indiceInadimplencia,
  limitesAlcada, violaLimite, redistribuir, ajustarMeses, soma, limiteAlcada,
} from '../shared/engine.js';
import { parseCentavos, formatarCentavos } from '../shared/numeros.js';

test('largestRemainder fecha exatamente o total', () => {
  for (const total of [100, 1, 0, 999_999_999_99, -12345, 7]) {
    const partes = largestRemainder(total, [1, 1, 1]);
    assert.equal(soma(partes), total);
  }
  assert.deepEqual(largestRemainder(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(largestRemainder(10, [0, 0]), [5, 5]);
});

test('largestRemainder respeita o passo de quantidade inteira', () => {
  const partes = largestRemainder(1700, [3, 2, 2], 100);
  assert.equal(soma(partes), 1700);
  assert.ok(partes.every((p) => p % 100 === 0));
});

test('shares ponderados somam 1 e caem para o tamanho sem histórico', () => {
  const carteiras = [
    { historico: 300, associados: 10, saldo: 100 },
    { historico: 100, associados: 30, saldo: 300 },
  ];
  const { shares } = calcularShares(carteiras, 0.6, 0.4);
  assert.ok(Math.abs(soma(shares.map((s) => s.S)) - 1) < 1e-12);
  assert.ok(Math.abs(shares[0].S - (0.75 * 0.6 + 0.25 * 0.4)) < 1e-12);

  const semHist = calcularShares(carteiras.map((c) => ({ ...c, historico: 0 })), 0.6, 0.4);
  assert.equal(semHist.semHistorico, true);
  assert.ok(Math.abs(semHist.shares[1].S - 0.75) < 1e-12);
});

test('tamanho por produto: peso associados × saldo, inadimplência e negativos como zero', () => {
  const perto = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `${a} ≠ ${b}`);
  const grupos = [
    { historico: 0, saldo: 300, associados: 10, inadimplencia: 0 },
    { historico: 0, saldo: 100, associados: 30, inadimplencia: 0 },
  ];
  // Só tamanho (sem histórico): 100% associados, 100% saldo e 50/50.
  perto(calcularShares(grupos, 0.6, 0.4, 1).shares[0].S, 0.25);
  perto(calcularShares(grupos, 0.6, 0.4, 0).shares[0].S, 0.75);
  const meio = calcularShares(grupos, 0.6, 0.4, 0.5);
  perto(meio.shares[0].S, 0.5);
  perto(meio.shares[0].PS, 0.75);
  perto(meio.shares[0].PA, 0.25);

  // Inadimplência desconta o tamanho antes de normalizar.
  const inad = calcularShares([{ ...grupos[0], inadimplencia: 0.5 }, grupos[1]], 0, 1, 0);
  perto(inad.shares[0].S, (0.75 * 0.5) / (0.75 * 0.5 + 0.25));

  // Sem saldo (produto de fluxo): só associados, qualquer que seja o peso.
  const fluxo = calcularShares(grupos.map((g) => ({ ...g, saldo: 0 })), 0, 1, 0.2);
  assert.equal(fluxo.semSaldo, true);
  perto(fluxo.shares[1].S, 0.75);
  perto(fluxo.pesosEfetivos.associados, 1);

  // Negativos contam como zero.
  const neg = calcularShares([{ ...grupos[0], saldo: -500 }, grupos[1]], 0, 1, 0);
  perto(neg.shares[0].S, 0);
  perto(neg.shares[1].S, 1);

  // Sem histórico nem tamanho: divisão igual.
  const nada = calcularShares([{ historico: 0, saldo: 0, associados: 0 }, { historico: 0, saldo: 0, associados: 0 }], 0.6, 0.4, 0.5);
  assert.equal(nada.semPosicao, true);
  perto(nada.shares[0].S, 0.5);
});

test('índice de inadimplência = inadimplente ÷ crédito, limitado a [0, 1]', () => {
  assert.equal(indiceInadimplencia(50, 1000), 0.05);
  assert.equal(indiceInadimplencia(50, 0), 0);
  assert.equal(indiceInadimplencia(50, -10), 0);
  assert.equal(indiceInadimplencia(-5, 100), 0);
  assert.equal(indiceInadimplencia(300, 100), 1);
});

test('sugestão fecha anual e mensal em centavos', () => {
  const W = calcularSazonalidade([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], 'HISTORICA').pesos;
  const sug = sugerirDistribuicao(1_234_567_89, [0.5, 0.3, 0.2], W);
  assert.equal(soma(sug.map((s) => s.anual)), 1_234_567_89);
  for (const s of sug) assert.equal(soma(s.meses), s.anual);
});

test('alçada em aritmética inteira', () => {
  assert.equal(violaLimite(115_00, 100_00, 1500), false);
  assert.equal(violaLimite(115_01, 100_00, 1500), true);
  assert.equal(violaLimite(85_00, 100_00, 1500), false);
  assert.equal(violaLimite(1, 0, 1500), true);
  assert.deepEqual(limitesAlcada(100_00, 1500), { min: 85_00, max: 115_00 });
});

test('redistribuir fecha a diferença respeitando a alçada e as travas', () => {
  const itens = [
    { sugerido: 1000_00, ajustado: 900_00, travado: true },
    { sugerido: 1000_00, ajustado: 1000_00, travado: false },
    { sugerido: 2000_00, ajustado: 2000_00, travado: false },
  ];
  const { ajustados, residuo } = redistribuir(itens, 4000_00, 1500);
  assert.equal(residuo, 0);
  assert.equal(soma(ajustados), 4000_00);
  assert.equal(ajustados[0], 900_00);
  ajustados.forEach((v, i) => assert.equal(violaLimite(v, itens[i].sugerido, 1500), false));
});

test('redistribuir devolve resíduo quando a alçada não comporta', () => {
  const itens = [
    { sugerido: 1000_00, ajustado: 500_00, travado: true },
    { sugerido: 1000_00, ajustado: 1000_00, travado: false },
  ];
  const { ajustados, residuo } = redistribuir(itens, 2000_00, 1500);
  assert.equal(ajustados[1], 1150_00);
  assert.equal(residuo, 350_00);
});

test('trava de alçada por produto (v2.2): produto sem trava tem ajuste livre', () => {
  assert.equal(limiteAlcada({ respeita_alcada: 1, percentual_alcada_bp: 1000 }), 1000);
  assert.equal(limiteAlcada({ respeita_alcada: 0, percentual_alcada_bp: 1000 }), null);
  assert.equal(limiteAlcada({ respeita_alcada: 1, percentual_alcada_bp: 0 }), 0); // trava de 0%: só a sugestão
  assert.equal(violaLimite(999_999_00, 100_00, null), false);
  assert.equal(violaLimite(1, 0, null), false);
  assert.deepEqual(limitesAlcada(100_00, null), { min: -Infinity, max: Infinity });
  // Sem trava, o redistribuir fecha tudo de uma vez, proporcional à sugestão.
  const itens = [
    { sugerido: 1000_00, ajustado: 500_00, travado: true },
    { sugerido: 1000_00, ajustado: 1000_00, travado: false },
    { sugerido: 3000_00, ajustado: 3000_00, travado: false },
  ];
  const { ajustados, residuo } = redistribuir(itens, 6000_00, null);
  assert.equal(residuo, 0);
  assert.deepEqual(ajustados, [500_00, 1375_00, 4125_00]);
  // Sem trava e produto que não aceita negativos: o excedente de um grupo travado só tira dos livres até zero; o
  // resto volta como resíduo (antes ia para −9 milhões num grupo, visto no navegador).
  const excedente = [
    { sugerido: 1000_00, ajustado: 2500_00, travado: true },
    { sugerido: 500_00, ajustado: 500_00, travado: false },
  ];
  const semNegativo = redistribuir(excedente, 1500_00, null, 1, { negativos: false });
  assert.deepEqual(semNegativo.ajustados, [2500_00, 0]);
  assert.equal(semNegativo.residuo, -1000_00);
  assert.deepEqual(redistribuir(excedente, 1500_00, null).ajustados, [2500_00, -1000_00]); // produto que aceita negativos
});

test('ajustarMeses mantém o desenho mensal', () => {
  const meses = [100, 200, 300, 400, 0, 0, 0, 0, 0, 0, 0, 0];
  const novos = ajustarMeses(meses, 2000, new Array(12).fill(1 / 12));
  assert.equal(soma(novos), 2000);
  assert.deepEqual(novos.slice(0, 4), [200, 400, 600, 800]);
});

test('números em formato brasileiro', () => {
  assert.equal(parseCentavos('1.234.567,89'), 123456789);
  assert.equal(parseCentavos('R$ 1.234,5'), 123450);
  assert.equal(parseCentavos('1234.56'), 123456);
  assert.equal(parseCentavos('1.500'), 150000);
  assert.equal(parseCentavos('(10,00)'), -1000);
  assert.equal(parseCentavos('abc'), null);
  assert.equal(formatarCentavos(123456789), '1.234.567,89');
  assert.equal(formatarCentavos(-5), '-0,05');
});
