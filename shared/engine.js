// Motor de sugestão e regras de consistência da distribuição de metas.
// Compartilhado entre servidor (Node) e navegador, sem dependências: a Mesa de
// Distribuição valida em tempo real com exatamente a mesma regra que o servidor.
// Valores são inteiros escalados por 100 (ver numeros.js); pesos são floats e só
// decidem proporções — as somas fecham sempre por Largest Remainder em inteiros.

export const MESES = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];

// Granularidade mínima de distribuição: quantidade só aceita unidades inteiras.
export function passoDaUnidade(unidade) {
  return unidade === 'QUANTIDADE' ? 100 : 1;
}

// Valores negativos (meta anual e meses): Estoque/Saldo sempre aceita; Fluxo/Produção só com a opção
// "Aceita números negativos" no cadastro do produto (ex.: captação líquida).
export function aceitaNegativo(produto) {
  return produto.natureza_meta === 'ESTOQUE_SALDO' || Number(produto.aceita_negativo) === 1;
}

export const soma = (valores) => valores.reduce((a, b) => a + b, 0);
const positivo = (x) => (Number.isFinite(x) && x > 0 ? x : 0);

function normalizar(valores) {
  const pos = valores.map(positivo);
  const total = soma(pos);
  return total > 0 ? pos.map((v) => v / total) : null;
}

export function somarAnoMes(anoMes, deltaMeses) {
  const [ano, mes] = anoMes.split('-').map(Number);
  const t = ano * 12 + (mes - 1) + deltaMeses;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
}

// Reparte `total` proporcionalmente a `pesos` em múltiplos de `passo`, garantindo
// que a soma seja exatamente `total` (Largest Remainder / método de Hamilton).
// Pesos negativos ou inválidos contam como zero; todos zero → partes iguais.
// Se `total` não for múltiplo de `passo`, a sobra vai para o item de maior peso.
export function largestRemainder(total, pesos, passo = 1) {
  const n = pesos.length;
  if (n === 0) return [];
  const sinal = total < 0 ? -1 : 1;
  const abs = Math.abs(total);
  const blocos = Math.floor(abs / passo);
  const sobra = abs - blocos * passo;

  let w = pesos.map(positivo);
  let somaPesos = soma(w);
  if (somaPesos === 0) { w = w.map(() => 1); somaPesos = n; }

  const cotas = w.map((x) => (blocos * x) / somaPesos);
  const partes = cotas.map(Math.floor);
  const ordem = cotas
    .map((c, i) => ({ i, fracao: c - Math.floor(c), peso: w[i] }))
    .sort((a, b) => b.fracao - a.fracao || b.peso - a.peso || a.i - b.i);

  let falta = blocos - soma(partes);
  for (let k = 0; falta > 0; k++, falta--) partes[ordem[k % n].i] += 1;
  for (let k = n - 1; falta < 0; k--) {
    const i = ordem[((k % n) + n) % n].i;
    if (partes[i] > 0) { partes[i] -= 1; falta++; }
  }

  const resultado = partes.map((b) => (b ? sinal * b * passo : 0)); // sem -0 nas partes zeradas de um total negativo
  if (sobra) resultado[ordem.reduce((m, o) => (o.peso > w[m] ? o.i : m), ordem[0].i)] += sinal * sobra;
  return resultado;
}

// Inadimplência de um grupo: saldo inadimplente ÷ saldo de crédito total, limitada a [0, 1]. Negativos contam
// como zero; sem saldo de crédito, 0.
export function indiceInadimplencia(inadimplente, credito) {
  const c = positivo(credito);
  return c > 0 ? Math.min(positivo(inadimplente) / c, 1) : 0;
}

// Índice ponderado de cada grupo: S_i = H_i·peso_historico + P_i·peso_tamanho, normalizado para somar 1.
// H = participação no histórico do produto. P = tamanho na posição atual:
//   (participação no saldo do produto × peso_saldo + participação em associados × peso_associados)
//   × (1 − inadimplência), normalizado; peso_saldo = 1 − peso_associados.
// Negativos contam como zero. Sem saldo (ou sem associados), o peso daquela parte passa para a outra; sem
// histórico (ou sem tamanho), o peso daquele componente passa para o outro; sem nenhum, divisão igual.
export function calcularShares(grupos, pesoHistorico, pesoTamanho, pesoAssociados = 0.5) {
  const n = grupos.length;
  const vazios = { historico: 0, tamanho: 0, saldo: 0, associados: 0 };
  if (n === 0) return { shares: [], semHistorico: true, semPosicao: true, semSaldo: true, semAssociados: true, pesosEfetivos: vazios };

  const H = normalizar(grupos.map((g) => g.historico));
  const PS = normalizar(grupos.map((g) => g.saldo));
  const PA = normalizar(grupos.map((g) => g.associados));
  const wa = PA ? Math.min(positivo(pesoAssociados), 1) : 0;
  const ws = PS ? 1 - Math.min(positivo(pesoAssociados), 1) : 0;
  const somaPartes = wa + ws;
  const base = somaPartes > 0
    ? grupos.map((g, i) => ((PS ? PS[i] * ws : 0) + (PA ? PA[i] * wa : 0)) / somaPartes * (1 - Math.min(positivo(g.inadimplencia), 1)))
    : null;
  const P = base ? normalizar(base) : null;

  const wh = H ? positivo(pesoHistorico) : 0;
  const wp = P ? positivo(pesoTamanho) : 0;
  let S = wh + wp > 0 ? normalizar(grupos.map((_, i) => (H ? H[i] * wh : 0) + (P ? P[i] * wp : 0))) : null;
  if (!S) S = grupos.map(() => 1 / n);

  return {
    shares: grupos.map((_, i) => ({
      H: H ? H[i] : 0, PS: PS ? PS[i] : null, PA: PA ? PA[i] : null, P: P ? P[i] : 0, S: S[i],
    })),
    semHistorico: !H,
    semPosicao: !P,
    semSaldo: !PS,
    semAssociados: !PA,
    pesosEfetivos: {
      historico: wh + wp > 0 ? wh / (wh + wp) : 0,
      tamanho: wh + wp > 0 ? wp / (wh + wp) : 0,
      saldo: somaPartes > 0 ? ws / somaPartes : 0,
      associados: somaPartes > 0 ? wa / somaPartes : 0,
    },
  };
}

// Pesos sazonais W_m (somam 1) a partir da média histórica de cada mês do ano.
export function calcularSazonalidade(mediasMensais, curva) {
  const linear = new Array(12).fill(1 / 12);
  if (curva === 'LINEAR') return { pesos: linear, origem: 'LINEAR' };
  const pesos = normalizar(mediasMensais);
  return pesos ? { pesos, origem: 'HISTORICA' } : { pesos: linear, origem: 'LINEAR_SEM_HISTORICO' };
}

// M_i,anual = M_anual·S_i e M_i,m = M_i,anual·W_m, ambos fechados por Largest Remainder.
export function sugerirDistribuicao(metaAnual, shares, pesosMes, passo = 1) {
  const anuais = largestRemainder(metaAnual, shares, passo);
  return anuais.map((anual) => ({ anual, meses: largestRemainder(anual, pesosMes, passo) }));
}

// Trava de alçada do produto (v2.2): o percentual dele em pontos-base, ou null quando o produto não respeita a trava
// (ajuste livre). Desde a v2.2 é do cadastro do produto, não mais do ciclo.
export function limiteAlcada(produto) {
  return Number(produto?.respeita_alcada) === 1 ? Number(produto.percentual_alcada_bp) : null;
}

// Faixa permitida pela alçada: sugerido ± floor(|sugerido|·limite), em múltiplos do passo. Sem trava (limite null),
// a faixa é ilimitada.
export function limitesAlcada(sugerido, limiteBp, passo = 1) {
  if (limiteBp === null || limiteBp === undefined) return { min: -Infinity, max: Infinity };
  const margem = Number((BigInt(Math.abs(sugerido)) * BigInt(limiteBp)) / 10000n);
  return {
    min: Math.ceil((sugerido - margem) / passo) * passo,
    max: Math.floor((sugerido + margem) / passo) * passo,
  };
}

// |ajustado − sugerido| / |sugerido| > limite, em aritmética inteira exata. Sem trava (limite null), nunca viola.
export function violaLimite(ajustado, sugerido, limiteBp) {
  if (limiteBp === null || limiteBp === undefined) return false;
  if (sugerido === 0) return ajustado !== 0;
  return BigInt(Math.abs(ajustado - sugerido)) * 10000n > BigInt(Math.abs(sugerido)) * BigInt(limiteBp);
}

export function variacaoPercentual(ajustado, sugerido) {
  if (sugerido === 0) return ajustado === 0 ? 0 : Infinity;
  return ((ajustado - sugerido) / Math.abs(sugerido)) * 100;
}

// Reparte a diferença (meta − total ajustado) entre as carteiras não travadas,
// proporcionalmente à meta sugerida, sem ultrapassar a alçada de nenhuma delas.
// Carteiras livres que já estão fora da alçada são trazidas de volta à faixa. Sem trava (limite null), reparte
// tudo, proporcional à sugestão. `negativos: false` (produto que não aceita números negativos): nenhum grupo fica
// abaixo de zero; antes da v2.2 a alçada (até ±100%) já garantia isso, mas o produto sem trava não tem esse limite.
// Retorna os novos anuais e o resíduo que não coube (0 quando fechou).
export function redistribuir(itens, meta, limiteBp, passo = 1, { negativos = true } = {}) {
  const novos = itens.map((it) => it.ajustado);
  const lim = itens.map((it) => {
    const faixa = limitesAlcada(it.sugerido, limiteBp, passo);
    return negativos ? faixa : { min: Math.max(faixa.min, 0), max: Math.max(faixa.max, 0) };
  });
  const livres = itens.map((_, i) => i).filter((i) => !itens[i].travado);
  for (const i of livres) novos[i] = Math.min(Math.max(novos[i], lim[i].min), lim[i].max);

  let delta = meta - soma(novos);
  let ativos = livres;
  for (let rodada = 0; rodada <= itens.length && delta !== 0; rodada++) {
    const direcao = Math.sign(delta);
    const folga = (i) => (direcao > 0 ? lim[i].max - novos[i] : novos[i] - lim[i].min);
    ativos = ativos.filter((i) => folga(i) > 0);
    if (!ativos.length) break;
    const parcelas = largestRemainder(delta, ativos.map((i) => Math.max(Math.abs(itens[i].sugerido), passo)), passo);
    let naoAlocado = 0;
    ativos.forEach((i, k) => {
      const aplicado = direcao * Math.min(Math.abs(parcelas[k]), folga(i));
      novos[i] += aplicado;
      naoAlocado += parcelas[k] - aplicado;
    });
    delta = naoAlocado;
  }
  return { ajustados: novos, residuo: delta };
}

// Novo total anual de uma carteira → meses, mantendo o desenho mensal atual
// (ou a curva sazonal, se os meses estiverem zerados ou com sinais mistos). Total negativo: o desenho vale pelo
// tamanho de cada mês, todos com o mesmo sinal do total.
export function ajustarMeses(mesesAtuais, novoAnual, pesosMes, passo = 1) {
  const atual = soma(mesesAtuais);
  if (atual === novoAnual) return [...mesesAtuais];
  const sinal = Math.sign(atual);
  const base = sinal !== 0 && mesesAtuais.every((v) => v * sinal >= 0) ? mesesAtuais.map(Math.abs) : pesosMes;
  return largestRemainder(novoAnual, base, passo);
}

// Como ajustarMeses, numa distribuição repactuada a partir do mês `inicio` (1 = jan): os meses anteriores estão
// pactuados e não mudam; a diferença vai só para os meses de `inicio` a dezembro.
export function ajustarMesesDesde(mesesAtuais, novoAnual, pesosMes, inicio = 1, passo = 1) {
  if (inicio <= 1) return ajustarMeses(mesesAtuais, novoAnual, pesosMes, passo);
  const pactuados = mesesAtuais.slice(0, inicio - 1);
  return [...pactuados, ...ajustarMeses(mesesAtuais.slice(inicio - 1), novoAnual - soma(pactuados), pesosMes.slice(inicio - 1), passo)];
}
