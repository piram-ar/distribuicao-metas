// Metadados dos cadastros básicos. O servidor valida com eles e o cliente monta
// tabelas, formulários e importações a partir deles; a chave é também o nome da tabela.
//  - `codigo`: coluna que identifica o registro quando outro cadastro o referencia na importação.
//  - `chave`: chave natural usada pela importação para decidir entre incluir e atualizar.
//  - `coluna` (em campos ref): nome da coluna no arquivo de importação, que recebe o código do registro.
//  - `vinculo` (em campos ref): a troca é registrada no histórico de vínculos (src/vinculos.js), com a
//    data informada no campo virtual `vigencia`.
//  - `calculadas`: colunas só de leitura devolvidas pela listagem.
//  - `formulario: false`: o formulário não desenha o campo; ele tem controle próprio (ex.: a carteira
//    principal é marcada na lista de carteiras do grupo).

const STATUS = {
  nome: 'status', rotulo: 'Status', tipo: 'enum', padrao: 'ATIVO', exemplo: 'ATIVO',
  opcoes: { ATIVO: 'Ativo', INATIVO: 'Inativo' },
};

// Campo virtual (não é coluna): data de início dos vínculos alterados no formulário ou na linha importada.
const VIGENCIA = {
  nome: 'vigencia', rotulo: 'Data do movimento (vigência)', tipo: 'data', virtual: true, coluna: 'data_vigencia',
  exemplo: '01/10/2026', ajuda: 'Data a partir da qual vale a mudança (troca de vínculo, admissão ou desligamento). Vazio = hoje.',
};
// Status com histórico: a inativação é o desligamento e a reativação, a readmissão, na data do movimento.
const SITUACAO = (vinculo) => ({ ...STATUS, rotulo: 'Situação', opcoes: { ATIVO: 'Ativo', INATIVO: 'Desligado' }, vinculo });

export const PORTES = {
  PORTE_I: 'Porte I', PORTE_II: 'Porte II', PORTE_III: 'Porte III',
  PORTE_IV: 'Porte IV', PORTE_V: 'Porte V', PORTE_VI: 'Porte VI',
};

export const ENTIDADES = {
  filiais: {
    titulo: 'Agências', singular: 'Agência', genero: 'a', rotulo: ['codigo_filial', 'nome'],
    codigo: 'codigo_filial', chave: ['codigo_filial'],
    vinculos: 'gerentes, grupos, carteiras, metas ou histórico',
    campos: [
      { nome: 'codigo_filial', rotulo: 'Código', tipo: 'texto', obrigatorio: true, exemplo: '0103' },
      { nome: 'nome', rotulo: 'Nome', tipo: 'texto', obrigatorio: true, exemplo: 'Agência Lago Azul' },
      { nome: 'cidade_uf', rotulo: 'Cidade/UF', tipo: 'texto', exemplo: 'Marechal Cândido Rondon/PR' },
      { nome: 'porte', rotulo: 'Porte', tipo: 'enum', exemplo: 'Porte III', opcoes: PORTES },
      { nome: 'grd_id', rotulo: 'GRD', tipo: 'ref', ref: 'grds', coluna: 'matricula_grd', exemplo: '30101', vinculo: 'filial_grd' },
      STATUS,
      VIGENCIA,
    ],
  },
  grds: {
    titulo: 'Gerentes Regionais (GRD)', singular: 'GRD', genero: 'o', rotulo: ['matricula', 'nome'],
    codigo: 'matricula', chave: ['matricula'],
    vinculos: 'agências ou usuários',
    calculadas: [{ nome: 'agencias', rotulo: 'Agências sob gestão' }],
    campos: [
      { nome: 'matricula', rotulo: 'Matrícula', tipo: 'texto', obrigatorio: true, exemplo: '30101' },
      { nome: 'nome', rotulo: 'Nome', tipo: 'texto', obrigatorio: true, exemplo: 'Marcos Regional' },
      { nome: 'email', rotulo: 'E-mail', tipo: 'email', exemplo: 'marcos.regional@coop.exemplo' },
      SITUACAO('grd_situacao'),
      VIGENCIA,
    ],
  },
  segmentos: {
    titulo: 'Segmentos', singular: 'Segmento', genero: 'o', rotulo: ['codigo', 'nome'],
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
    titulo: 'Gerentes de Negócio', singular: 'Gerente', genero: 'o', rotulo: ['matricula', 'nome'],
    codigo: 'matricula', chave: ['matricula'],
    vinculos: 'grupos de carteira ou distribuições de metas',
    calculadas: [{ nome: 'grupos', rotulo: 'Grupos atuais' }],
    campos: [
      { nome: 'matricula', rotulo: 'Matrícula', tipo: 'texto', obrigatorio: true, exemplo: '10612' },
      { nome: 'nome', rotulo: 'Nome', tipo: 'texto', obrigatorio: true, exemplo: 'Fernanda Lima' },
      { nome: 'email', rotulo: 'E-mail', tipo: 'email', exemplo: 'fernanda.lima@coop.exemplo' },
      { nome: 'filial_id', rotulo: 'Agência', tipo: 'ref', ref: 'filiais', obrigatorio: true, coluna: 'codigo_filial', exemplo: '0101', vinculo: 'gerente_filial' },
      {
        nome: 'segmento_principal_id', rotulo: 'Segmento principal', tipo: 'ref', ref: 'segmentos', coluna: 'codigo_segmento_principal',
        exemplo: 'PF-VAR', vinculo: 'gerente_segmento',
      },
      SITUACAO('gerente_situacao'),
      VIGENCIA,
    ],
  },
  carteiras: {
    titulo: 'Carteiras de Associados', singular: 'Carteira', genero: 'a', rotulo: ['codigo_carteira', 'nome'],
    codigo: 'codigo_carteira', chave: ['codigo_carteira'],
    vinculos: 'histórico, posições ou vínculos com grupos',
    campos: [
      { nome: 'codigo_carteira', rotulo: 'Código', tipo: 'texto', obrigatorio: true, maiusculo: true, exemplo: 'C0101-09' },
      { nome: 'nome', rotulo: 'Nome', tipo: 'texto', obrigatorio: true, exemplo: 'Varejo Centro III' },
      { nome: 'filial_id', rotulo: 'Agência', tipo: 'ref', ref: 'filiais', obrigatorio: true, coluna: 'codigo_filial', exemplo: '0101' },
      { nome: 'segmento_id', rotulo: 'Segmento', tipo: 'ref', ref: 'segmentos', obrigatorio: true, coluna: 'codigo_segmento', exemplo: 'PF-VAR' },
      {
        nome: 'grupo_carteira_id', rotulo: 'Grupo de carteira', tipo: 'ref', ref: 'grupos_carteira', coluna: 'grupo_carteira',
        exemplo: 'Varejo Urbano Centro', vinculo: 'carteira_grupo',
      },
      { nome: 'qtd_associados_ativos', rotulo: 'Associados ativos', tipo: 'inteiro', exemplo: '640' },
      { nome: 'potencial_financeiro_estimado', rotulo: 'Potencial financeiro (R$)', tipo: 'moeda', exemplo: '18.500.000,00' },
      STATUS,
      VIGENCIA,
    ],
  },
  grupos_carteira: {
    titulo: 'Grupos de Carteira', singular: 'Grupo de Carteira', genero: 'o', rotulo: ['nome'],
    codigo: 'nome', chave: ['filial_id', 'nome'],
    vinculos: 'carteiras, vínculos ou distribuições de metas',
    calculadas: [{ nome: 'qtd_carteiras', rotulo: 'Carteiras', tipo: 'inteiro' }],
    campos: [
      { nome: 'nome', rotulo: 'Nome', tipo: 'texto', obrigatorio: true, exemplo: 'Varejo Bairros Centro' },
      { nome: 'filial_id', rotulo: 'Agência', tipo: 'ref', ref: 'filiais', obrigatorio: true, coluna: 'codigo_filial', exemplo: '0101' },
      { nome: 'segmento_id', rotulo: 'Segmento', tipo: 'ref', ref: 'segmentos', obrigatorio: true, coluna: 'codigo_segmento', exemplo: 'PF-VAR' },
      { nome: 'gerente_id', rotulo: 'Gerente de negócios', tipo: 'ref', ref: 'gerentes', coluna: 'matricula_gerente', exemplo: '10234', vinculo: 'grupo_gerente' },
      {
        nome: 'carteira_principal_id', rotulo: 'Carteira principal', tipo: 'ref', ref: 'carteiras', coluna: 'codigo_carteira_principal',
        exemplo: 'C0101-01', formulario: false, ajuda: 'Obrigatória quando o grupo tem carteiras.',
      },
      STATUS,
      VIGENCIA,
    ],
  },
  produtos: {
    titulo: 'Produtos e Serviços', singular: 'Produto', genero: 'o', rotulo: ['codigo', 'nome'],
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
    descricao: `Inclui novos registros e atualiza os existentes pela chave (${def.chave.map((k) => colunaDoCampo(def, k)).join(' + ')}). Células vazias mantêm o valor atual.`
      + (def.campos.some((c) => c.vinculo) ? ' Trocas de vínculo entram no histórico com a data de data_vigencia (vazia = hoje).' : ''),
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
