// Produtos de referência do cálculo da sugestão (v2.0), identificados pelo código do cadastro. Únicos lugares em
// que os códigos aparecem: o servidor e o navegador importam daqui.
//   1  Associados: o saldo dele na posição é a base de associados da carteira; também recebe meta.
//   15 Saldo Inadimplência e 22 Saldo Crédito Total: produtos extras (não recebem meta); a inadimplência do grupo
//      é 15 ÷ 22.
export const CODIGO_ASSOCIADOS = '1';
export const CODIGO_INADIMPLENCIA = '15';
export const CODIGO_SALDO_CREDITO = '22';

export const CODIGOS_REFERENCIA = [CODIGO_ASSOCIADOS, CODIGO_INADIMPLENCIA, CODIGO_SALDO_CREDITO];

// Cadastro criado pela migração (e pelo seed) quando o código ainda não existe.
export const PRODUTOS_REFERENCIA = [
  { codigo: CODIGO_ASSOCIADOS, nome: 'Associados', familia_produto: 'OUTROS', natureza_meta: 'ESTOQUE_SALDO', unidade_medida: 'QUANTIDADE', extra: 0 },
  { codigo: CODIGO_INADIMPLENCIA, nome: 'Saldo Inadimplência', familia_produto: 'CREDITO', natureza_meta: 'ESTOQUE_SALDO', unidade_medida: 'MONETARIO', extra: 1 },
  { codigo: CODIGO_SALDO_CREDITO, nome: 'Saldo Crédito Total', familia_produto: 'CREDITO', natureza_meta: 'ESTOQUE_SALDO', unidade_medida: 'MONETARIO', extra: 1 },
];

export const ehProdutoReferencia = (codigo) => CODIGOS_REFERENCIA.includes(String(codigo ?? '').trim().toUpperCase());
