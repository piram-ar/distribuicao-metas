// Calendário do ciclo (v2.3): a janela de distribuição (abertura e fechamento do ciclo) e as janelas mensais de ajuste,
// com datas escolhidas pelo planejamento (não há cadastro de feriados nem de dias úteis). Roda no navegador (faixa da
// Mesa, Painel e Parâmetros) e no servidor (src/mesa.js confere a edição). Datas no formato AAAA-MM-DD; o primeiro e o
// último dia da janela entram.
//
// Situação (situacaoCalendario):
//  - LIVRE: o ciclo não tem calendário (nem janela de distribuição nem janela de ajuste): edição como antes da v2.3.
//  - DISTRIBUICAO: hoje está na janela de distribuição: todos os meses podem mudar.
//  - AJUSTE: hoje está na janela de ajuste do mês M: só M e os meses seguintes podem mudar.
//  - FECHADO: há calendário e hoje não está em nenhuma janela: só consulta (o administrador continua editando).

export const MESES_CALENDARIO = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
const MESES_EXTENSO = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

export const mesPorExtenso = (mes) => MESES_EXTENSO[mes - 1];
export const dataBr = (iso) => (iso ? iso.split('-').reverse().join('/') : '');
const dataCurta = (iso) => dataBr(iso).slice(0, 5);

// Data ISO válida (rejeita 2026-02-30).
export function ehDataIso(valor) {
  if (typeof valor !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(valor)) return false;
  const [a, m, d] = valor.split('-').map(Number);
  const data = new Date(Date.UTC(a, m - 1, d));
  return data.getUTCFullYear() === a && data.getUTCMonth() === m - 1 && data.getUTCDate() === d;
}

// Lista única e ordenada das janelas do ciclo: a de distribuição (se as duas datas existirem) e as de ajuste.
export function janelasDoCiclo(ciclo, ajustes = []) {
  const lista = ajustes.map((j) => ({ tipo: 'AJUSTE', id: j.id, mes: j.mes, inicio: j.inicio, fim: j.fim, observacao: j.observacao ?? null }));
  if (ciclo?.distribuicao_inicio && ciclo?.distribuicao_fim) {
    lista.push({ tipo: 'DISTRIBUICAO', id: null, mes: 1, inicio: ciclo.distribuicao_inicio, fim: ciclo.distribuicao_fim, observacao: null });
  }
  return lista.sort((a, b) => a.inicio.localeCompare(b.inicio)
    || (a.tipo === b.tipo ? a.mes - b.mes : a.tipo === 'DISTRIBUICAO' ? -1 : 1));
}

// `hoje`: AAAA-MM-DD. Devolve { modo, atual, proxima, mes_minimo, hoje }; mes_minimo = primeiro mês que pode mudar
// (1 na distribuição e sem calendário; M no ajuste; null fechado).
export function situacaoCalendario(ciclo, ajustes, hoje) {
  const todas = janelasDoCiclo(ciclo, ajustes);
  if (!todas.length) return { modo: 'LIVRE', atual: null, proxima: null, mes_minimo: 1, hoje };
  const abertas = todas.filter((j) => j.inicio <= hoje && hoje <= j.fim);
  // A distribuição prevalece sobre um ajuste no mesmo dia; entre ajustes (não se sobrepõem), o de menor mês.
  const atual = abertas.find((j) => j.tipo === 'DISTRIBUICAO') ?? abertas.sort((a, b) => a.mes - b.mes)[0] ?? null;
  const proxima = todas.find((j) => j.inicio > hoje) ?? null;
  if (!atual) return { modo: 'FECHADO', atual: null, proxima, mes_minimo: null, hoje };
  return { modo: atual.tipo, atual, proxima, mes_minimo: atual.tipo === 'AJUSTE' ? atual.mes : 1, hoje };
}

export function nomeJanela(j) {
  return j.tipo === 'DISTRIBUICAO' ? 'Distribuição do ciclo' : `Ajuste de ${mesPorExtenso(j.mes)}`;
}

// Frase curta para a faixa da Mesa e o Painel.
export function textoSituacao(s) {
  const proxima = s.proxima ? ` Próxima: ${nomeJanela(s.proxima).toLowerCase()}, de ${dataCurta(s.proxima.inicio)} a ${dataBr(s.proxima.fim)}.` : '';
  if (s.modo === 'LIVRE') return 'Ciclo sem calendário: a distribuição pode ser ajustada a qualquer momento.';
  if (s.modo === 'DISTRIBUICAO') return `Distribuição do ciclo aberta até ${dataBr(s.atual.fim)}: todos os meses podem ser ajustados.`;
  if (s.modo === 'AJUSTE') {
    const mes = mesPorExtenso(s.atual.mes);
    return `Janela de ajuste de ${mes} aberta até ${dataBr(s.atual.fim)}: ${s.atual.mes === 12 ? 'só dezembro pode' : `${mes} e os meses seguintes podem`} ser ajustados.`;
  }
  return `Fora das janelas do calendário: a distribuição está disponível só para consulta.${proxima || ' Não há janela futura marcada.'}`;
}

// Gerador das janelas mensais (Parâmetros): abre no dia `diaAbertura` e fecha no n-ésimo dia de segunda a sexta antes
// do fim do mês (n = 1: último; 2: penúltimo). Feriados não são considerados: o planejamento ajusta as datas depois.
export function diaUtilDoFim(ano, mes, n) {
  let dia = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
  let contados = 0;
  for (; dia >= 1; dia--) {
    const semana = new Date(Date.UTC(ano, mes - 1, dia)).getUTCDay();
    if (semana !== 0 && semana !== 6 && ++contados === n) break;
  }
  return `${ano}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
}

export function janelaPelaRegra(ano, mes, diaAbertura, nDiaUtil) {
  const fim = diaUtilDoFim(ano, mes, nDiaUtil);
  const inicio = `${ano}-${String(mes).padStart(2, '0')}-${String(diaAbertura).padStart(2, '0')}`;
  return { mes, inicio: inicio <= fim ? inicio : fim, fim };
}
