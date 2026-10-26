// Metadados dos cadastros básicos. O servidor valida com eles e o cliente monta
// tabelas, formulários e importações a partir deles; a chave é também o nome da tabela.
//  - `codigo`: coluna que identifica o registro quando outro cadastro o referencia na importação.
//  - `chave`: chave natural usada pela importação para decidir entre incluir e atualizar.
//  - `coluna` (em campos ref): nome da coluna no arquivo de importação, que recebe o código do registro.

const STATUS = {
  nome: 'status', rotulo: 'Status', tipo: 'enum', padrao: 'ATIVO', exemplo: 'ATIVO',
  opcoes: { ATIVO: 'Ativo', INATIVO: 'Inativo' },
};

export const ENTIDADES = {
  filiais: {
    titulo: 'Filiais', singular: 'Filial', rotulo: ['codigo_filial', 'nome'],
    codigo: 'codigo_filial', chave: ['codigo_filial'],
    vinculos: 'gerentes, grupos de carteira, metas ou histórico',
    campos: [
      { nome: 'codigo_filial', rotulo: 'Código', tipo: 'texto', obrigatorio: true, exemplo: '0103' },
      { nome: 'nome', rotulo: 'Nome', tipo: 'texto', obrigatorio: true, exemplo: 'Agência Lago Azul' },
      { nome: 'cidade_uf', rotulo: 'Cidade/UF', tipo: 'texto', exemplo: 'Marechal Cândido Rondon/PR' },
      { nome: 'porte', rotulo: 'Porte', tipo: 'enum', exemplo: 'PEQUENO', opcoes: { PEQUENO: 'Pequeno', MEDIO: 'Médio', GRANDE: 'Grande' } },
      STATUS,
    ],
  },
  segmentos: {
    titulo: 'Segmentos', singular: 'Segmento', rotulo: ['codigo', 'nome'],
    codigo: 'codigo', chave: ['codigo'],
    vinculos: 'gerentes, carteiras, grupos ou metas',
    campos: [
      { nome: 'codigo', rotulo: 'Código', tipo: 'texto', obrigatorio: true, maiusculo: true, exemplo: 'PF-AR' },
      { nome: 'nome', rotulo: 'Nome', tipo: 'texto', obrigatorio: true, exemplo: 'PF Alta Renda' },
      { nome: 'descricao', rotulo: 'Descrição', tipo: 'textarea', exemplo: 'Pessoas físicas com renda mensal acima de R$ 15 mil.' },
      STATUS,
    ],
  },
  gerentes: {
    titulo: 'Gerentes de Negócio', singular: 'Gerente', rotulo: ['matricula', 'nome'],
    codigo: 'matricula', chave: ['matricula'],
    vinculos: 'carteiras ou distribuições de metas',
    campos: [
      { nome: 'matricula', rotulo: 'Matrícula', tipo: 'texto', obrigatorio: true, exemplo: '10612' },
      { nome: 'nome', rotulo: 'Nome', tipo: 'texto', obrigatorio: true, exemplo: 'Fernanda Lima' },
      { nome: 'email', rotulo: 'E-mail', tipo: 'email', exemplo: 'fernanda.lima@coop.exemplo' },
      { nome: 'filial_id', rotulo: 'Filial', tipo: 'ref', ref: 'filiais', obrigatorio: true, coluna: 'codigo_filial', exemplo: '0101' },
      { nome: 'segmento_principal_id', rotulo: 'Segmento principal', tipo: 'ref', ref: 'segmentos', coluna: 'codigo_segmento_principal', exemplo: 'PF-VAR' },
      STATUS,
    ],
  },
  grupos_carteira: {
    titulo: 'Grupos de Carteira', singular: 'Grupo de Carteira', rotulo: ['nome'],
    codigo: 'nome', chave: ['filial_id', 'nome'],
    vinculos: 'carteiras',
    campos: [
      { nome: 'nome', rotulo: 'Nome', tipo: 'texto', obrigatorio: true, exemplo: 'Varejo Bairros Centro' },
      { nome: 'filial_id', rotulo: 'Filial', tipo: 'ref', ref: 'filiais', obrigatorio: true, coluna: 'codigo_filial', exemplo: '0101' },
      { nome: 'segmento_id', rotulo: 'Segmento', tipo: 'ref', ref: 'segmentos', coluna: 'codigo_segmento', exemplo: 'PF-VAR' },
      STATUS,
    ],
  },
  carteiras: {
    titulo: 'Carteiras de Associados', singular: 'Carteira', rotulo: ['codigo_carteira', 'nome'],
    codigo: 'codigo_carteira', chave: ['codigo_carteira'],
    vinculos: 'histórico, posições ou distribuições de metas',
    campos: [
      { nome: 'codigo_carteira', rotulo: 'Código', tipo: 'texto', obrigatorio: true, maiusculo: true, exemplo: 'C0101-09' },
      { nome: 'nome', rotulo: 'Nome', tipo: 'texto', obrigatorio: true, exemplo: 'Varejo Centro III' },
      { nome: 'grupo_carteira_id', rotulo: 'Grupo', tipo: 'ref', ref: 'grupos_carteira', obrigatorio: true, coluna: 'grupo_carteira', exemplo: 'Varejo Urbano Centro' },
      { nome: 'gerente_id', rotulo: 'Gerente', tipo: 'ref', ref: 'gerentes', obrigatorio: true, coluna: 'matricula_gerente', exemplo: '10234' },
      { nome: 'segmento_id', rotulo: 'Segmento', tipo: 'ref', ref: 'segmentos', obrigatorio: true, coluna: 'codigo_segmento', exemplo: 'PF-VAR' },
      { nome: 'qtd_associados_ativos', rotulo: 'Associados ativos', tipo: 'inteiro', exemplo: '640' },
      { nome: 'potencial_financeiro_estimado', rotulo: 'Potencial financeiro (R$)', tipo: 'moeda', exemplo: '18.500.000,00' },
      STATUS,
    ],
  },
  produtos: {
    titulo: 'Produtos e Serviços', singular: 'Produto', rotulo: ['codigo', 'nome'],
    codigo: 'codigo', chave: ['codigo'],
    vinculos: 'metas, histórico ou distribuições',
    campos: [
      { nome: 'codigo', rotulo: 'Código', tipo: 'texto', obrigatorio: true, maiusculo: true, exemplo: 'CART-CRED' },
      { nome: 'nome', rotulo: 'Nome', tipo: 'texto', obrigatorio: true, exemplo: 'Cartão de Crédito' },
      {
        nome: 'familia_produto', rotulo: 'Família', tipo: 'enum', obrigatorio: true, exemplo: 'CARTOES',
        opcoes: { CREDITO: 'Crédito', CAPTACAO: 'Captação', SEGUROS: 'Seguros', CONSORCIOS: 'Consórcios', CARTOES: 'Cartões', OUTROS: 'Outros' },
      },
      {
        nome: 'natureza_meta', rotulo: 'Natureza da meta', tipo: 'enum', obrigatorio: true, exemplo: 'FLUXO_PRODUCAO',
        opcoes: { FLUXO_PRODUCAO: 'Fluxo / Produção', ESTOQUE_SALDO: 'Estoque / Saldo' },
      },
      {
        nome: 'unidade_medida', rotulo: 'Unidade', tipo: 'enum', obrigatorio: true, exemplo: 'QUANTIDADE',
        opcoes: { MONETARIO: 'Monetário (R$)', QUANTIDADE: 'Quantidade', PERCENTUAL: 'Percentual' },
      },
      STATUS,
    ],
  },
};

// Layout do arquivo de importação de um cadastro, no mesmo formato dos layouts de carga.
export function layoutCadastro(nome) {
  const def = ENTIDADES[nome];
  return {
    titulo: `Importar ${def.titulo.toLowerCase()}`,
    descricao: `Inclui novos registros e atualiza os existentes pela chave (${def.chave.map((k) => colunaDoCampo(def, k)).join(' + ')}). Células vazias mantêm o valor atual.`,
    colunas: def.campos.map((c) => ({
      nome: c.coluna || c.nome,
      campo: c.nome,
      rotulo: c.rotulo,
      obrigatoria: Boolean(c.obrigatorio),
      exemplo: c.exemplo ?? '',
      ...(c.opcoes ? { opcoes: Object.keys(c.opcoes) } : {}),
      ...(c.tipo === 'ref' ? { referencia: `${ENTIDADES[c.ref].codigo} de ${ENTIDADES[c.ref].titulo}` } : {}),
    })),
  };
}

function colunaDoCampo(def, nomeCampo) {
  return def.campos.find((c) => c.nome === nomeCampo).coluna || nomeCampo;
}
