// Colagem de várias células (do Excel ou de outra planilha) na grade da Mesa (v2.5). Funções puras, sem DOM, para
// rodarem também nos testes do Node. A tela (mesa.js) cuida do evento, da confirmação e de aplicar os valores.

// Texto da área de transferência → matriz de textos (linhas × colunas), no formato em que as planilhas copiam:
// colunas separadas por tabulação e linhas por quebra de linha. A quebra de linha final (o Excel sempre manda) sai.
export function lerColagem(texto) {
  const linhas = String(texto ?? '').replace(/\r\n?/g, '\n').split('\n');
  if (linhas.length > 1 && linhas.at(-1) === '') linhas.pop();
  return linhas.map((l) => l.split('\t'));
}

// Mais de uma célula? Uma só segue o caminho normal da digitação.
export const colagemMultipla = (matriz) => matriz.length > 1 || matriz[0].length > 1;

// Encaixa a matriz na grade a partir da célula focada, como no Excel: a primeira célula copiada vai para ela, as
// colunas seguem para a direita (meses seguintes) e as linhas para baixo (grupos seguintes, na ordem da tela).
// - linhas: [{ rotulo, editavel }] a partir da linha focada (só as visíveis);
// - colunas: nomes das colunas a partir da focada (ex.: ['Mar', …, 'Dez']);
// - ler(texto): valor aceito ou null.
// Tudo ou nada: devolve { destinos: [{ linha, valores }] } ou { erro } com o motivo em português.
export function encaixarColagem(matriz, { linhas, colunas, ler }) {
  const largura = Math.max(...matriz.map((l) => l.length));
  if (matriz.length > linhas.length) {
    return { erro: `O trecho copiado tem ${matriz.length} linhas, mas a partir deste grupo a grade mostra só ${linhas.length}.` };
  }
  if (largura > colunas.length) {
    return {
      erro: `O trecho copiado tem ${largura} colunas, mas de ${colunas[0]} a ${colunas.at(-1)} ${colunas.length === 1 ? 'cabe 1 mês' : `cabem ${colunas.length} meses`}.`,
    };
  }
  const destinos = [];
  for (let i = 0; i < matriz.length; i++) {
    const linha = linhas[i];
    if (!linha.editavel) return { erro: `O grupo ${linha.rotulo} não pode ser alterado e receberia a linha ${i + 1} do trecho copiado.` };
    const valores = [];
    for (let j = 0; j < matriz[i].length; j++) {
      const valor = ler(matriz[i][j]);
      if (valor === null) {
        const onde = matriz.length > 1 ? `linha ${i + 1}, coluna ${j + 1}` : `coluna ${j + 1}`;
        return { erro: `Valor não aceito na ${onde} do trecho copiado (“${matriz[i][j].trim()}”, que iria para ${colunas[j]}).` };
      }
      valores.push(valor);
    }
    destinos.push({ linha: i, valores });
  }
  return { destinos };
}
