// Banco MySQL 8.0 (produção): o DBA cria o schema vazio e o usuário; a aplicação cria e atualiza as tabelas
// na subida (migrações versionadas em metas_esquema) e acessa o banco por um pool de conexões.
// O driver mysql2 só é carregado quando DB_CLIENT=mysql (desenvolvimento e testes usam SQLite).
import fs from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  HISTORICO_INICIAL_V16, INICIO_DESCONHECIDO, CONSULTA_PRODUTOS_REFERENCIA, planoProdutosReferencia, avisoConflitoReferencia,
  SEGMENTOS_DAS_AGENCIAS_V21, ALCADA_DOS_PRODUTOS_V22, ORIGEM_VALIDACAO_V24,
} from './db-sqlite.js';
import { CODIGOS_REFERENCIA } from '../shared/produtos-referencia.js';
import { PAPEIS } from './entidades.js';

// Versão do esquema MySQL (independente do user_version do SQLite). 1 = esquema da v1.4.0;
// 2 = v1.6.0 (carteira principal do grupo; histórico de agência, segmento e situação do gerente e situação do GRD);
// 3 = v1.7.0 (assistentes e promotores de negócios como responsáveis do grupo; produto que aceita negativos);
// 4 = v1.8.0 (repactuação da distribuição a partir de um mês, com versões); 5 = v1.9.0 (agência segmentada);
// 6 = v2.0.0 (posição da carteira por produto, produto extra, peso associados × saldo; carteira sem associados e
// potencial); 7 = v2.1.0 (segmentos atendidos pela agência e segmento administrativo, no lugar da agência segmentada);
// 8 = v2.2.0 (trava de alçada por produto, no lugar do percentual único do ciclo); 9 = v2.3.0 (calendário do ciclo:
// janela de distribuição e janelas mensais de ajuste; versão de distribuição a partir de janeiro); 10 = v2.4.0 (pausa
// do ciclo, validação do GRD opcional por ciclo e origem da validação da agência).
export const VERSAO_ESQUEMA_MYSQL = 10;
const VERSAO_MINIMA = [8, 0, 16]; // CHECK constraints passam a valer no 8.0.16

// Modo SQL da sessão: estrito e com || como concatenação (como no SQLite).
const SQL_MODE = 'STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION,PIPES_AS_CONCAT';

// Tipos: ids INT; valores (×100) BIGINT; datas e instantes como texto ISO (AAAA-MM-DD / ISO 8601), igual ao
// SQLite, para o código comparar e ordenar do mesmo jeito. Colação sem diferença de maiúsculas, com acentos.
// Índice único "só do vínculo vigente" (fim IS NULL), que o MySQL não tem: coluna gerada + índice único.
const TABELA = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_ci';
const STATUS = "status VARCHAR(10) NOT NULL DEFAULT 'ATIVO' CHECK (status IN ('ATIVO', 'INATIVO'))";
const ACEITA_NEGATIVO = 'aceita_negativo TINYINT NOT NULL DEFAULT 0 CHECK (aceita_negativo IN (0, 1))';
const ADMINISTRATIVO = 'administrativo TINYINT NOT NULL DEFAULT 0 CHECK (administrativo IN (0, 1))';
// Trava de alçada do produto (v2.2): no CREATE e no passo 8 de prepararEsquema.
const ALCADA_V22 = [
  'respeita_alcada TINYINT NOT NULL DEFAULT 1 CHECK (respeita_alcada IN (0, 1))',
  'percentual_alcada_bp INT NOT NULL DEFAULT 1500 CHECK (percentual_alcada_bp BETWEEN 0 AND 10000)',
];
// Colunas da repactuação (v1.8) em distribuicoes: no CREATE e no passo 4 de prepararEsquema.
const REPACTUACAO_V18 = ['mes_inicio INT NOT NULL DEFAULT 1 CHECK (mes_inicio BETWEEN 1 AND 12)', 'versao INT NOT NULL DEFAULT 1'];
// Colunas da v2.0: no CREATE e no passo 6 de prepararEsquema ([tabela, definição]).
const COLUNAS_V20 = [
  ['produtos', 'extra TINYINT NOT NULL DEFAULT 0 CHECK (extra IN (0, 1))'],
  ['ciclos', 'peso_associados_bp INT NOT NULL DEFAULT 5000 CHECK (peso_associados_bp BETWEEN 0 AND 10000)'],
  ['distribuicao_itens', 'share_saldo DOUBLE'],
  ['distribuicao_itens', 'share_associados DOUBLE'],
  ['distribuicao_itens', 'inadimplencia DOUBLE'],
];
// Janela de distribuição do ciclo (v2.3): no CREATE e no passo 9 de prepararEsquema.
const CALENDARIO_V23 = ['distribuicao_inicio VARCHAR(10)', 'distribuicao_fim VARCHAR(10)'];
// v2.4: validação do GRD opcional por ciclo e origem da validação da agência.
const VALIDACAO_V24 = [
  ['ciclos', 'validacao_grd_obrigatoria INT NOT NULL DEFAULT 0 CHECK (validacao_grd_obrigatoria IN (0, 1))'],
  ['fluxo_filial', "validado_pela VARCHAR(7) CHECK (validado_pela IN ('AGENCIA', 'GRD'))"],
];
const colunasV24 = (tabela) => VALIDACAO_V24.filter(([t]) => t === tabela).map(([, d]) => `${d},`).join(' ');
const colunasV20 = (tabela) => COLUNAS_V20.filter(([t]) => t === tabela).map(([, d]) => `${d},`).join('\n  ');

const vinculo = (tabela, dono, donoRef, alvo, alvoRef) => `CREATE TABLE IF NOT EXISTS ${tabela} (
  id INT AUTO_INCREMENT PRIMARY KEY,
  ${dono} INT NOT NULL,
  ${alvo} INT NOT NULL,
  inicio VARCHAR(10) NOT NULL,
  fim VARCHAR(10),
  registrado_em VARCHAR(30) NOT NULL,
  registrado_por VARCHAR(254),
  vigente_${dono} INT GENERATED ALWAYS AS (CASE WHEN fim IS NULL THEN ${dono} END) STORED,
  CHECK (fim IS NULL OR fim > inicio),
  UNIQUE KEY ux_vigente (vigente_${dono}),
  KEY ix_dono (${dono}),
  KEY ix_alvo (${alvo}),
  FOREIGN KEY (${dono}) REFERENCES ${donoRef}(id),
  FOREIGN KEY (${alvo}) REFERENCES ${alvoRef}(id)
) ${TABELA}`;

// Histórico de situação (admissão/desligamento): o alvo é o próprio status, sem chave estrangeira.
const situacao = (tabela, dono, donoRef) => `CREATE TABLE IF NOT EXISTS ${tabela} (
  id INT AUTO_INCREMENT PRIMARY KEY,
  ${dono} INT NOT NULL,
  situacao VARCHAR(10) NOT NULL CHECK (situacao IN ('ATIVO', 'INATIVO')),
  inicio VARCHAR(10) NOT NULL,
  fim VARCHAR(10),
  registrado_em VARCHAR(30) NOT NULL,
  registrado_por VARCHAR(254),
  vigente_${dono} INT GENERATED ALWAYS AS (CASE WHEN fim IS NULL THEN ${dono} END) STORED,
  CHECK (fim IS NULL OR fim > inicio),
  UNIQUE KEY ux_vigente (vigente_${dono}),
  KEY ix_dono (${dono}),
  FOREIGN KEY (${dono}) REFERENCES ${donoRef}(id)
) ${TABELA}`;

// v1.7: assistentes e promotores de negócios, com a mesma estrutura do gerente.
const OUTROS_PAPEIS = PAPEIS.filter((p) => p.papel !== 'gerente');
const pessoa = (tabela) => `CREATE TABLE IF NOT EXISTS ${tabela} (
  id INT AUTO_INCREMENT PRIMARY KEY,
  matricula VARCHAR(50) NOT NULL,
  nome VARCHAR(200) NOT NULL,
  email VARCHAR(254),
  filial_id INT NOT NULL,
  segmento_principal_id INT,
  ${STATUS},
  UNIQUE KEY matricula (matricula),
  KEY ix_filial (filial_id),
  KEY ix_segmento (segmento_principal_id),
  FOREIGN KEY (filial_id) REFERENCES filiais(id),
  FOREIGN KEY (segmento_principal_id) REFERENCES segmentos(id)
) ${TABELA}`;

// Colunas de responsáveis incluídas na v1.7 (nas tabelas novas já vêm no CREATE; nas existentes, o passo 3 de
// prepararEsquema as acrescenta). As chaves estrangeiras têm nome, para o passo saber se já existem.
const RESPONSAVEIS_V17 = OUTROS_PAPEIS.flatMap(({ papel, tabela, coluna }) => [
  { tabela: 'grupos_carteira', coluna, ref: tabela, fk: `fk_grupos_${papel}` },
  { tabela: 'distribuicao_itens', coluna, ref: tabela, fk: `fk_itens_${papel}` },
]);
const colunasResponsaveis = (tabela) => RESPONSAVEIS_V17.filter((r) => r.tabela === tabela)
  .map((r) => `${r.coluna} INT,\n  KEY ix_${r.coluna} (${r.coluna}),\n  CONSTRAINT ${r.fk} FOREIGN KEY (${r.coluna}) REFERENCES ${r.ref}(id),`).join('\n  ');

// Ordem de criação respeita as chaves estrangeiras (e é a ordem da cópia SQLite → MySQL).
// Índices únicos compostos têm o nome das colunas separadas por "__" (usado na mensagem de duplicidade).
export const ESQUEMA_MYSQL = [
  ['grds', `CREATE TABLE IF NOT EXISTS grds (
  id INT AUTO_INCREMENT PRIMARY KEY,
  matricula VARCHAR(50) NOT NULL,
  nome VARCHAR(200) NOT NULL,
  email VARCHAR(254),
  ${STATUS},
  UNIQUE KEY matricula (matricula)
) ${TABELA}`],
  ['filiais', `CREATE TABLE IF NOT EXISTS filiais (
  id INT AUTO_INCREMENT PRIMARY KEY,
  codigo_filial VARCHAR(50) NOT NULL,
  nome VARCHAR(200) NOT NULL,
  cidade_uf VARCHAR(200),
  porte VARCHAR(10) CHECK (porte IN ('PORTE_I', 'PORTE_II', 'PORTE_III', 'PORTE_IV', 'PORTE_V', 'PORTE_VI')),
  grd_id INT,
  ${STATUS},
  UNIQUE KEY codigo_filial (codigo_filial),
  KEY ix_filiais_grd (grd_id),
  FOREIGN KEY (grd_id) REFERENCES grds(id)
) ${TABELA}`],
  ['segmentos', `CREATE TABLE IF NOT EXISTS segmentos (
  id INT AUTO_INCREMENT PRIMARY KEY,
  codigo VARCHAR(50) NOT NULL,
  nome VARCHAR(200) NOT NULL,
  descricao TEXT,
  ${ADMINISTRATIVO},
  ${STATUS},
  UNIQUE KEY codigo (codigo)
) ${TABELA}`],
  ['filial_segmentos', `CREATE TABLE IF NOT EXISTS filial_segmentos (
  filial_id INT NOT NULL,
  segmento_id INT NOT NULL,
  PRIMARY KEY (filial_id, segmento_id),
  KEY ix_filial_segmentos_segmento (segmento_id),
  FOREIGN KEY (filial_id) REFERENCES filiais(id) ON DELETE CASCADE,
  FOREIGN KEY (segmento_id) REFERENCES segmentos(id)
) ${TABELA}`],
  ['gerentes', `CREATE TABLE IF NOT EXISTS gerentes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  matricula VARCHAR(50) NOT NULL,
  nome VARCHAR(200) NOT NULL,
  email VARCHAR(254),
  filial_id INT NOT NULL,
  segmento_principal_id INT,
  ${STATUS},
  UNIQUE KEY matricula (matricula),
  KEY ix_gerentes_filial (filial_id),
  KEY ix_gerentes_segmento (segmento_principal_id),
  FOREIGN KEY (filial_id) REFERENCES filiais(id),
  FOREIGN KEY (segmento_principal_id) REFERENCES segmentos(id)
) ${TABELA}`],
  ...OUTROS_PAPEIS.map((p) => [p.tabela, pessoa(p.tabela)]),
  ['grupos_carteira', `CREATE TABLE IF NOT EXISTS grupos_carteira (
  id INT AUTO_INCREMENT PRIMARY KEY,
  nome VARCHAR(200) NOT NULL,
  filial_id INT NOT NULL,
  segmento_id INT,
  gerente_id INT,
  ${STATUS},
  carteira_principal_id INT,
  ${colunasResponsaveis('grupos_carteira')}
  UNIQUE KEY filial_id__nome (filial_id, nome),
  KEY ix_grupos_segmento (segmento_id),
  KEY ix_grupos_gerente (gerente_id),
  KEY ix_grupos_principal (carteira_principal_id),
  FOREIGN KEY (filial_id) REFERENCES filiais(id),
  FOREIGN KEY (segmento_id) REFERENCES segmentos(id),
  FOREIGN KEY (gerente_id) REFERENCES gerentes(id)
) ${TABELA}`],
  ['carteiras', `CREATE TABLE IF NOT EXISTS carteiras (
  id INT AUTO_INCREMENT PRIMARY KEY,
  codigo_carteira VARCHAR(50) NOT NULL,
  nome VARCHAR(200) NOT NULL,
  filial_id INT NOT NULL,
  segmento_id INT NOT NULL,
  grupo_carteira_id INT,
  ${STATUS},
  UNIQUE KEY codigo_carteira (codigo_carteira),
  KEY ix_carteiras_filial (filial_id),
  KEY ix_carteiras_grupo (grupo_carteira_id),
  KEY ix_carteiras_segmento (segmento_id),
  FOREIGN KEY (filial_id) REFERENCES filiais(id),
  FOREIGN KEY (segmento_id) REFERENCES segmentos(id),
  FOREIGN KEY (grupo_carteira_id) REFERENCES grupos_carteira(id)
) ${TABELA}`],
  ['vinculos_carteira_grupo', vinculo('vinculos_carteira_grupo', 'carteira_id', 'carteiras', 'grupo_carteira_id', 'grupos_carteira')],
  ['vinculos_grupo_gerente', vinculo('vinculos_grupo_gerente', 'grupo_carteira_id', 'grupos_carteira', 'gerente_id', 'gerentes')],
  ['vinculos_filial_grd', vinculo('vinculos_filial_grd', 'filial_id', 'filiais', 'grd_id', 'grds')],
  ['vinculos_gerente_filial', vinculo('vinculos_gerente_filial', 'gerente_id', 'gerentes', 'filial_id', 'filiais')],
  ['vinculos_gerente_segmento', vinculo('vinculos_gerente_segmento', 'gerente_id', 'gerentes', 'segmento_id', 'segmentos')],
  ['vinculos_gerente_situacao', situacao('vinculos_gerente_situacao', 'gerente_id', 'gerentes')],
  ...OUTROS_PAPEIS.flatMap(({ papel, tabela, coluna }) => [
    [`vinculos_grupo_${papel}`, vinculo(`vinculos_grupo_${papel}`, 'grupo_carteira_id', 'grupos_carteira', coluna, tabela)],
    [`vinculos_${papel}_filial`, vinculo(`vinculos_${papel}_filial`, coluna, tabela, 'filial_id', 'filiais')],
    [`vinculos_${papel}_segmento`, vinculo(`vinculos_${papel}_segmento`, coluna, tabela, 'segmento_id', 'segmentos')],
    [`vinculos_${papel}_situacao`, situacao(`vinculos_${papel}_situacao`, coluna, tabela)],
  ]),
  ['vinculos_grd_situacao', situacao('vinculos_grd_situacao', 'grd_id', 'grds')],
  ['produtos', `CREATE TABLE IF NOT EXISTS produtos (
  id INT AUTO_INCREMENT PRIMARY KEY,
  codigo VARCHAR(50) NOT NULL,
  nome VARCHAR(200) NOT NULL,
  familia_produto VARCHAR(20) NOT NULL CHECK (familia_produto IN ('CREDITO', 'CAPTACAO', 'SEGUROS', 'CONSORCIOS', 'CARTOES', 'OUTROS')),
  natureza_meta VARCHAR(20) NOT NULL CHECK (natureza_meta IN ('FLUXO_PRODUCAO', 'ESTOQUE_SALDO')),
  unidade_medida VARCHAR(20) NOT NULL CHECK (unidade_medida IN ('MONETARIO', 'QUANTIDADE', 'PERCENTUAL')),
  ${STATUS},
  ${ACEITA_NEGATIVO},
  ${colunasV20('produtos')}
  ${ALCADA_V22.map((d) => `${d},`).join(' ')}
  UNIQUE KEY codigo (codigo)
) ${TABELA}`],
  // percentual_max_variacao_gn_bp: sem uso desde a v2.2 (a trava passou para o produto).
  ['ciclos', `CREATE TABLE IF NOT EXISTS ciclos (
  id INT AUTO_INCREMENT PRIMARY KEY,
  ano INT NOT NULL CHECK (ano BETWEEN 2000 AND 2100),
  percentual_max_variacao_gn_bp INT NOT NULL DEFAULT 1500 CHECK (percentual_max_variacao_gn_bp BETWEEN 0 AND 10000),
  peso_historico_bp INT NOT NULL DEFAULT 6000 CHECK (peso_historico_bp BETWEEN 0 AND 10000),
  peso_tamanho_carteira_bp INT NOT NULL DEFAULT 4000 CHECK (peso_tamanho_carteira_bp BETWEEN 0 AND 10000),
  curva_sazonalidade VARCHAR(10) NOT NULL DEFAULT 'HISTORICA' CHECK (curva_sazonalidade IN ('HISTORICA', 'LINEAR')),
  meses_historico INT NOT NULL DEFAULT 24 CHECK (meses_historico BETWEEN 12 AND 24),
  ${colunasV20('ciclos')}
  ${CALENDARIO_V23.map((d) => `${d},`).join(' ')}
  ${colunasV24('ciclos')}
  atualizado_em VARCHAR(30),
  CHECK (peso_historico_bp + peso_tamanho_carteira_bp = 10000),
  UNIQUE KEY ano (ano)
) ${TABELA}`],
  // Janelas mensais de ajuste do calendário do ciclo (v2.3).
  ['ciclo_janelas', `CREATE TABLE IF NOT EXISTS ciclo_janelas (
  id INT AUTO_INCREMENT PRIMARY KEY,
  ano_ciclo INT NOT NULL,
  mes INT NOT NULL CHECK (mes BETWEEN 1 AND 12),
  inicio VARCHAR(10) NOT NULL,
  fim VARCHAR(10) NOT NULL,
  observacao VARCHAR(500),
  atualizado_em VARCHAR(30) NOT NULL,
  atualizado_por VARCHAR(254),
  UNIQUE KEY ano_ciclo__mes (ano_ciclo, mes),
  CHECK (fim >= inicio),
  FOREIGN KEY (ano_ciclo) REFERENCES ciclos(ano) ON DELETE CASCADE
) ${TABELA}`],
  // Pausas do ciclo para manutenção (v2.4); uma só aberta (fim nulo) por ciclo. A chave estrangeira não tem ON DELETE
  // CASCADE: o MySQL recusa ação referencial na coluna base de uma coluna gerada STORED ("Cannot add foreign key
  // constraint", v2.4.2), como nas tabelas de vínculo. A aplicação não exclui ciclos.
  ['ciclo_pausas', `CREATE TABLE IF NOT EXISTS ciclo_pausas (
  id INT AUTO_INCREMENT PRIMARY KEY,
  ano_ciclo INT NOT NULL,
  inicio VARCHAR(30) NOT NULL,
  fim VARCHAR(30),
  motivo VARCHAR(500) NOT NULL,
  pausado_por VARCHAR(254),
  retomado_por VARCHAR(254),
  aberta_ano INT GENERATED ALWAYS AS (CASE WHEN fim IS NULL THEN ano_ciclo END) STORED,
  UNIQUE KEY ux_pausa_aberta (aberta_ano),
  CHECK (fim IS NULL OR fim >= inicio),
  FOREIGN KEY (ano_ciclo) REFERENCES ciclos(ano)
) ${TABELA}`],
  ['metas_matriz', `CREATE TABLE IF NOT EXISTS metas_matriz (
  id INT AUTO_INCREMENT PRIMARY KEY,
  ano_ciclo INT NOT NULL,
  filial_id INT NOT NULL,
  segmento_id INT NOT NULL,
  produto_id INT NOT NULL,
  valor_meta_anual BIGINT NOT NULL,
  importado_em VARCHAR(30),
  UNIQUE KEY ano_ciclo__filial_id__segmento_id__produto_id (ano_ciclo, filial_id, segmento_id, produto_id),
  KEY ix_metas_filial (filial_id, ano_ciclo),
  FOREIGN KEY (ano_ciclo) REFERENCES ciclos(ano),
  FOREIGN KEY (filial_id) REFERENCES filiais(id),
  FOREIGN KEY (segmento_id) REFERENCES segmentos(id),
  FOREIGN KEY (produto_id) REFERENCES produtos(id)
) ${TABELA}`],
  ['historico_movimentacao', `CREATE TABLE IF NOT EXISTS historico_movimentacao (
  id INT AUTO_INCREMENT PRIMARY KEY,
  ano_mes CHAR(7) NOT NULL CHECK (REGEXP_LIKE(ano_mes, '^[0-9]{4}-[01][0-9]$')),
  filial_id INT NOT NULL,
  carteira_id INT NOT NULL,
  produto_id INT NOT NULL,
  valor_realizado BIGINT NOT NULL DEFAULT 0,
  quantidade_realizada BIGINT NOT NULL DEFAULT 0,
  UNIQUE KEY ano_mes__carteira_id__produto_id (ano_mes, carteira_id, produto_id),
  KEY ix_hist_filial_produto (filial_id, produto_id, ano_mes),
  KEY ix_hist_carteira_produto (carteira_id, produto_id, ano_mes),
  KEY ix_hist_produto_mes (produto_id, ano_mes),
  FOREIGN KEY (filial_id) REFERENCES filiais(id),
  FOREIGN KEY (carteira_id) REFERENCES carteiras(id),
  FOREIGN KEY (produto_id) REFERENCES produtos(id)
) ${TABELA}`],
  ['posicao_carteira', `CREATE TABLE IF NOT EXISTS posicao_carteira (
  id INT AUTO_INCREMENT PRIMARY KEY,
  data_base VARCHAR(10) NOT NULL,
  carteira_id INT NOT NULL,
  produto_id INT NOT NULL,
  saldo BIGINT NOT NULL,
  UNIQUE KEY data_base__carteira_id__produto_id (data_base, carteira_id, produto_id),
  KEY ix_posicao_produto (produto_id, data_base),
  KEY ix_posicao_carteira (carteira_id),
  FOREIGN KEY (carteira_id) REFERENCES carteiras(id),
  FOREIGN KEY (produto_id) REFERENCES produtos(id)
) ${TABELA}`],
  ['distribuicoes', `CREATE TABLE IF NOT EXISTS distribuicoes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  ano_ciclo INT NOT NULL,
  filial_id INT NOT NULL,
  segmento_id INT NOT NULL,
  produto_id INT NOT NULL,
  meta_anual_base BIGINT NOT NULL,
  parametros_json TEXT NOT NULL,
  sazonalidade_json TEXT NOT NULL,
  observacoes_json TEXT NOT NULL DEFAULT ('[]'),
  gerada_em VARCHAR(30) NOT NULL,
  atualizada_em VARCHAR(30),
  ${REPACTUACAO_V18.join(',\n  ')},
  UNIQUE KEY ano_ciclo__filial_id__segmento_id__produto_id (ano_ciclo, filial_id, segmento_id, produto_id),
  FOREIGN KEY (ano_ciclo) REFERENCES ciclos(ano),
  FOREIGN KEY (filial_id) REFERENCES filiais(id),
  FOREIGN KEY (segmento_id) REFERENCES segmentos(id),
  FOREIGN KEY (produto_id) REFERENCES produtos(id)
) ${TABELA}`],
  ['distribuicao_itens', `CREATE TABLE IF NOT EXISTS distribuicao_itens (
  id INT AUTO_INCREMENT PRIMARY KEY,
  distribuicao_id INT NOT NULL,
  grupo_carteira_id INT NOT NULL,
  gerente_id INT,
  ${colunasResponsaveis('distribuicao_itens')}
  carteiras_json TEXT NOT NULL DEFAULT ('[]'),
  share_historico DOUBLE NOT NULL,
  share_tamanho DOUBLE NOT NULL,
  share_final DOUBLE NOT NULL,
  ${colunasV20('distribuicao_itens')}
  realizado_12m BIGINT NOT NULL DEFAULT 0,
  meta_sugerida_anual BIGINT NOT NULL,
  UNIQUE KEY distribuicao_id__grupo_carteira_id (distribuicao_id, grupo_carteira_id),
  KEY ix_itens_grupo (grupo_carteira_id),
  FOREIGN KEY (distribuicao_id) REFERENCES distribuicoes(id) ON DELETE CASCADE,
  FOREIGN KEY (grupo_carteira_id) REFERENCES grupos_carteira(id),
  FOREIGN KEY (gerente_id) REFERENCES gerentes(id)
) ${TABELA}`],
  ['distribuicao_mensal', `CREATE TABLE IF NOT EXISTS distribuicao_mensal (
  item_id INT NOT NULL,
  mes INT NOT NULL CHECK (mes BETWEEN 1 AND 12),
  valor_sugerido BIGINT NOT NULL,
  valor_ajustado BIGINT NOT NULL,
  PRIMARY KEY (item_id, mes),
  FOREIGN KEY (item_id) REFERENCES distribuicao_itens(id) ON DELETE CASCADE
) ${TABELA}`],
  ['distribuicao_versoes', `CREATE TABLE IF NOT EXISTS distribuicao_versoes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  distribuicao_id INT NOT NULL,
  versao INT NOT NULL,
  mes_inicio INT NOT NULL CHECK (mes_inicio BETWEEN 1 AND 12),
  motivo VARCHAR(1000) NOT NULL,
  anterior_json MEDIUMTEXT NOT NULL,
  criada_em VARCHAR(30) NOT NULL,
  criada_por VARCHAR(254),
  UNIQUE KEY distribuicao_id__versao (distribuicao_id, versao),
  FOREIGN KEY (distribuicao_id) REFERENCES distribuicoes(id) ON DELETE CASCADE
) ${TABELA}`],
  ['fluxo_filial', `CREATE TABLE IF NOT EXISTS fluxo_filial (
  ano_ciclo INT NOT NULL,
  filial_id INT NOT NULL,
  status VARCHAR(10) NOT NULL CHECK (status IN ('RASCUNHO', 'ENVIADA', 'VALIDADA')),
  enviado_em VARCHAR(30),
  enviado_por VARCHAR(254),
  validado_em VARCHAR(30),
  validado_por VARCHAR(254),
  ${colunasV24('fluxo_filial')}
  atualizado_em VARCHAR(30) NOT NULL,
  PRIMARY KEY (ano_ciclo, filial_id),
  FOREIGN KEY (ano_ciclo) REFERENCES ciclos(ano),
  FOREIGN KEY (filial_id) REFERENCES filiais(id)
) ${TABELA}`],
  ['fluxo_eventos', `CREATE TABLE IF NOT EXISTS fluxo_eventos (
  id INT AUTO_INCREMENT PRIMARY KEY,
  ano_ciclo INT NOT NULL,
  filial_id INT NOT NULL,
  evento VARCHAR(10) NOT NULL CHECK (evento IN ('ENVIAR', 'VALIDAR', 'DEVOLVER', 'REABRIR')),
  em VARCHAR(30) NOT NULL,
  por VARCHAR(254),
  observacao TEXT,
  KEY ix_fluxo_eventos (ano_ciclo, filial_id),
  FOREIGN KEY (filial_id) REFERENCES filiais(id)
) ${TABELA}`],
  ['import_logs', `CREATE TABLE IF NOT EXISTS import_logs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  tipo VARCHAR(50) NOT NULL,
  arquivo VARCHAR(500),
  criado_em VARCHAR(30) NOT NULL,
  total_linhas INT NOT NULL,
  linhas_importadas INT NOT NULL,
  linhas_com_erro INT NOT NULL,
  erros_json MEDIUMTEXT NOT NULL DEFAULT ('[]'),
  avisos_json MEDIUMTEXT NOT NULL DEFAULT ('[]'),
  usuario VARCHAR(254)
) ${TABELA}`],
  ['usuarios', `CREATE TABLE IF NOT EXISTS usuarios (
  id INT AUTO_INCREMENT PRIMARY KEY,
  login VARCHAR(254) NOT NULL,
  nome VARCHAR(200) NOT NULL,
  perfil VARCHAR(20) NOT NULL CHECK (perfil IN ('ADMINISTRADOR', 'PLANEJADOR_MASTER', 'GRD', 'PLANEJADOR_AGENCIA')),
  grd_id INT,
  ${STATUS},
  entra_oid VARCHAR(64),
  senha_hash VARCHAR(255),
  senha_temporaria TINYINT NOT NULL DEFAULT 0,
  senha_alterada_em VARCHAR(30),
  falhas_login INT NOT NULL DEFAULT 0,
  bloqueado_ate VARCHAR(30),
  ultimo_acesso VARCHAR(30),
  criado_em VARCHAR(30) NOT NULL,
  atualizado_em VARCHAR(30),
  UNIQUE KEY login (login),
  UNIQUE KEY entra_oid (entra_oid),
  FOREIGN KEY (grd_id) REFERENCES grds(id)
) ${TABELA}`],
  ['usuario_filiais', `CREATE TABLE IF NOT EXISTS usuario_filiais (
  usuario_id INT NOT NULL,
  filial_id INT NOT NULL,
  PRIMARY KEY (usuario_id, filial_id),
  KEY ix_usuario_filiais_filial (filial_id),
  FOREIGN KEY (usuario_id) REFERENCES usuarios(id) ON DELETE CASCADE,
  FOREIGN KEY (filial_id) REFERENCES filiais(id) ON DELETE CASCADE
) ${TABELA}`],
  ['sessoes', `CREATE TABLE IF NOT EXISTS sessoes (
  token_hash CHAR(64) NOT NULL PRIMARY KEY,
  usuario_id INT NOT NULL,
  criada_em VARCHAR(30) NOT NULL,
  ultimo_uso VARCHAR(30) NOT NULL,
  expira_em VARCHAR(30) NOT NULL,
  ip VARCHAR(64),
  KEY ix_sessoes_usuario (usuario_id),
  FOREIGN KEY (usuario_id) REFERENCES usuarios(id) ON DELETE CASCADE
) ${TABELA}`],
  ['auditoria', `CREATE TABLE IF NOT EXISTS auditoria (
  id INT AUTO_INCREMENT PRIMARY KEY,
  em VARCHAR(30) NOT NULL,
  usuario VARCHAR(254),
  acao VARCHAR(200) NOT NULL,
  detalhe MEDIUMTEXT,
  ip VARCHAR(64),
  KEY ix_auditoria_em (em)
) ${TABELA}`],
];

const SQL = {
  inserirIgnorando: 'INSERT IGNORE',
  aoConflitar: (_chaves, colunas) => `ON DUPLICATE KEY UPDATE ${colunas.map((c) => `${c} = VALUES(${c})`).join(', ')}`,
  listar: (expr) => `GROUP_CONCAT(${expr} SEPARATOR ', ')`,
  fimDoMes: (anoMes) => `DATE_FORMAT(LAST_DAY(CONCAT(${anoMes}, '-01')), '%Y-%m-%d')`,
  inteiro: (expr) => `CAST(${expr} AS SIGNED)`,
};

class BancoMysql {
  dialeto = 'mysql';
  sql = SQL;
  #pool;
  #contexto = new AsyncLocalStorage(); // { con, savepoints } da transação em andamento

  constructor(pool, descricao) {
    this.#pool = pool;
    this.descricao = descricao;
  }

  // Dentro de uma transação, usa a conexão dela; fora, qualquer conexão do pool.
  #alvo() { return this.#contexto.getStore()?.con ?? this.#pool; }

  async get(sql, ...params) { const [linhas] = await this.#alvo().query(sql, params); return linhas[0]; }
  async all(sql, ...params) { const [linhas] = await this.#alvo().query(sql, params); return linhas; }
  async run(sql, ...params) {
    const [r] = await this.#alvo().query(sql, params);
    return { changes: r.affectedRows, lastInsertRowid: r.insertId };
  }
  async exec(sql) { await this.#alvo().query(sql); }
  async consultar(sql, ...params) {
    const [linhas, campos] = await this.#alvo().query(sql, params);
    return { colunas: campos.map((c) => c.name), linhas };
  }

  async transacao(fn, { desfazer = false } = {}) {
    const atual = this.#contexto.getStore();
    if (atual) {
      const nome = `sp_${++atual.savepoints}`;
      await atual.con.query(`SAVEPOINT ${nome}`);
      try {
        const resultado = await fn();
        await atual.con.query(desfazer ? `ROLLBACK TO SAVEPOINT ${nome}` : `RELEASE SAVEPOINT ${nome}`);
        return resultado;
      } catch (erro) {
        await atual.con.query(`ROLLBACK TO SAVEPOINT ${nome}`);
        throw erro;
      }
    }
    const con = await this.#pool.getConnection();
    try {
      await con.query('START TRANSACTION');
      const resultado = await this.#contexto.run({ con, savepoints: 0 }, fn);
      await con.query(desfazer ? 'ROLLBACK' : 'COMMIT');
      return resultado;
    } catch (erro) {
      await con.query('ROLLBACK').catch(() => {});
      throw erro;
    } finally {
      con.release();
    }
  }

  async copiarPara() {
    throw new Error('Com MySQL, o backup é feito no servidor de banco (mysqldump ou a rotina do DBA).');
  }

  async fechar() { await this.#pool.end(); }
}

// Mensagens claras para os erros de conexão e de permissão mais comuns na instalação.
function explicarErro(erro, { host, port, database, user }) {
  const onde = `${user}@${host}:${port}/${database}`;
  const motivos = {
    ECONNREFUSED: `conexão recusada em ${host}:${port}. Confira DB_HOST/DB_PORT e se o firewall do servidor MySQL libera este servidor.`,
    ETIMEDOUT: `tempo esgotado ao conectar em ${host}:${port}. Confira a rota e o firewall até o servidor MySQL.`,
    ENOTFOUND: `servidor ${host} não encontrado (DNS). Confira DB_HOST.`,
    ER_ACCESS_DENIED_ERROR: `acesso negado para ${user}. Confira DB_USER/DB_PASSWORD, se o usuário pode conectar a partir deste servidor (user@'host') e, se ele foi criado com REQUIRE SSL, use DB_SSL=true.`,
    ER_BAD_DB_ERROR: `o schema "${database}" não existe. O DBA deve criá-lo vazio (CREATE DATABASE ${database} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci).`,
    ER_DBACCESS_DENIED_ERROR: `o schema "${database}" não existe ou o usuário ${user} não tem acesso a ele (CREATE DATABASE e GRANT: docs/MYSQL.md, seção 2).`,
    ER_TABLEACCESS_DENIED_ERROR: `o usuário ${user} não tem permissão para criar ou alterar tabelas em "${database}". O DBA deve conceder: GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES, DROP ON ${database}.* TO ...`,
    HANDSHAKE_NO_SSL_SUPPORT: 'o servidor MySQL não aceita TLS; ajuste DB_SSL.',
  };
  // Falhas de TLS chegam todas como HANDSHAKE_SSL_ERROR: o motivo está na mensagem original.
  if (erro.code === 'HANDSHAKE_SSL_ERROR') {
    motivos.HANDSHAKE_SSL_ERROR = /does not match certificate/i.test(erro.message)
      ? `o nome "${host}" não consta no certificado do MySQL. Use em DB_HOST o nome do certificado ou, com o certificado gerado pelo próprio MySQL, DB_SSL_VERIFY=ca.`
      : /self.signed|unable to (verify|get)/i.test(erro.message)
        ? 'o certificado do MySQL não é de uma autoridade conhecida. Informe em DB_SSL_CA o certificado da CA que o assinou (docs/MYSQL.md, seção 3).'
        : `falha no TLS com o MySQL: ${erro.message}`;
  }
  return new Error(`MySQL (${onde}): ${motivos[erro.code] ?? erro.message}`);
}

function lerVersao(texto) {
  const [maior, menor, correcao] = String(texto).split(/[.-]/).map(Number);
  return [maior, menor, correcao];
}
const menorQue = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

const existe = async (con, visao, condicao) => {
  const [linhas] = await con.query(`SELECT 1 FROM information_schema.${visao} WHERE table_schema = DATABASE() AND ${condicao}`);
  return linhas.length > 0;
};

// Cria as tabelas que faltam e registra a versão do esquema. Um bloqueio nomeado evita que duas instâncias
// façam isso ao mesmo tempo. Comandos DDL no MySQL encerram a transação: por isso não há transação aqui.
async function prepararEsquema(pool, log) {
  const con = await pool.getConnection();
  try {
    const [[{ v }]] = await con.query('SELECT VERSION() AS v');
    if (/mariadb/i.test(v)) log(`Aviso: servidor ${v} (MariaDB) — a aplicação foi feita e testada para MySQL 8.0.`);
    else if (menorQue(lerVersao(v), VERSAO_MINIMA) < 0) throw new Error(`MySQL ${v} não suportado: use 8.0.16 ou superior.`);
    const [[{ ok }]] = await con.query("SELECT GET_LOCK('distribuicao_metas_esquema', 60) AS ok");
    if (ok !== 1) throw new Error('Outra instância está preparando o banco; tente de novo em instantes.');
    try {
      await con.query(`CREATE TABLE IF NOT EXISTS metas_esquema (
        id TINYINT NOT NULL PRIMARY KEY, versao INT NOT NULL, aplicacao VARCHAR(20), atualizado_em VARCHAR(30) NOT NULL) ${TABELA}`);
      const [[registro]] = await con.query('SELECT versao FROM metas_esquema WHERE id = 1');
      if (registro && registro.versao > VERSAO_ESQUEMA_MYSQL) {
        throw new Error(`O banco está na versão de esquema ${registro.versao}, mais nova que a desta aplicação (${VERSAO_ESQUEMA_MYSQL}). Atualize a aplicação.`);
      }
      if (!registro || registro.versao < VERSAO_ESQUEMA_MYSQL) {
        // Versão 6 (v2.0), antes de tudo: a posição passou a ser por produto, sem correspondência com a antiga
        // (associados, volume e índice por carteira). A tabela antiga é descartada e recriada no formato novo abaixo.
        let posicoesDescartadas = null;
        if (await existe(con, 'columns', "table_name = 'posicao_carteira' AND column_name = 'volume_carteira_atual'")) {
          [[{ n: posicoesDescartadas }]] = await con.query('SELECT COUNT(*) AS n FROM posicao_carteira');
          await con.query('DROP TABLE posicao_carteira');
        }
        // Versão 1: criação inicial (CREATE TABLE IF NOT EXISTS: num banco existente não muda nada).
        for (const [, ddl] of ESQUEMA_MYSQL) await con.query(ddl);
        // Versão 2 (v1.6): tabelas de histórico do gerente e do GRD (criadas acima), com o histórico inicial de
        // quem já existia, e a carteira principal do grupo. A chave estrangeira da principal vem depois porque
        // grupos_carteira é criada antes de carteiras (referência circular). Passos idempotentes.
        const agora = new Date().toISOString();
        for (const sql of HISTORICO_INICIAL_V16) await con.query(sql, [INICIO_DESCONHECIDO, agora]);
        if (!(await existe(con, 'columns', "table_name = 'grupos_carteira' AND column_name = 'carteira_principal_id'"))) {
          await con.query('ALTER TABLE grupos_carteira ADD COLUMN carteira_principal_id INT, ADD KEY ix_grupos_principal (carteira_principal_id)');
        }
        if (!(await existe(con, 'table_constraints', "table_name = 'grupos_carteira' AND constraint_name = 'fk_grupos_principal'"))) {
          await con.query('ALTER TABLE grupos_carteira ADD CONSTRAINT fk_grupos_principal FOREIGN KEY (carteira_principal_id) REFERENCES carteiras(id)');
        }
        // Versão 3 (v1.7): tabelas de assistentes e promotores (criadas acima), as colunas deles no grupo e no item
        // da distribuição, e o produto que aceita números negativos. Passos idempotentes.
        for (const r of RESPONSAVEIS_V17) {
          if (!(await existe(con, 'columns', `table_name = '${r.tabela}' AND column_name = '${r.coluna}'`))) {
            await con.query(`ALTER TABLE ${r.tabela} ADD COLUMN ${r.coluna} INT, ADD KEY ix_${r.coluna} (${r.coluna})`);
          }
          if (!(await existe(con, 'table_constraints', `table_name = '${r.tabela}' AND constraint_name = '${r.fk}'`))) {
            await con.query(`ALTER TABLE ${r.tabela} ADD CONSTRAINT ${r.fk} FOREIGN KEY (${r.coluna}) REFERENCES ${r.ref}(id)`);
          }
        }
        if (!(await existe(con, 'columns', "table_name = 'produtos' AND column_name = 'aceita_negativo'"))) {
          await con.query(`ALTER TABLE produtos ADD COLUMN ${ACEITA_NEGATIVO}`);
        }
        // Versão 4 (v1.8): repactuação (tabela distribuicao_versoes criada acima e colunas em distribuicoes).
        for (const coluna of REPACTUACAO_V18) {
          const nome = coluna.split(' ')[0];
          if (!(await existe(con, 'columns', `table_name = 'distribuicoes' AND column_name = '${nome}'`))) {
            await con.query(`ALTER TABLE distribuicoes ADD COLUMN ${coluna}`);
          }
        }
        // Versão 5 (v1.9): agência segmentada — substituída na versão 7 pelos segmentos da agência (passo abaixo).
        // Versão 6 (v2.0): carteira sem associados e potencial (o tamanho vem da posição por produto), colunas
        // novas e os produtos de referência 1, 15 e 22. Passos idempotentes.
        for (const coluna of ['qtd_associados_ativos', 'potencial_financeiro_estimado']) {
          if (await existe(con, 'columns', `table_name = 'carteiras' AND column_name = '${coluna}'`)) {
            // A CHECK da coluna sai antes (por garantia: conforme a versão, o MySQL recusa remover coluna com CHECK).
            const [checks] = await con.query(`SELECT cc.constraint_name AS nome FROM information_schema.check_constraints cc
              JOIN information_schema.table_constraints tc ON tc.constraint_schema = cc.constraint_schema AND tc.constraint_name = cc.constraint_name
              WHERE tc.table_schema = DATABASE() AND tc.table_name = 'carteiras' AND cc.check_clause LIKE ?`, [`%${coluna}%`]);
            for (const { nome } of checks) await con.query(`ALTER TABLE carteiras DROP CHECK \`${nome}\``);
            await con.query(`ALTER TABLE carteiras DROP COLUMN ${coluna}`);
          }
        }
        for (const [tabela, definicao] of COLUNAS_V20) {
          const nome = definicao.split(' ')[0];
          if (!(await existe(con, 'columns', `table_name = '${tabela}' AND column_name = '${nome}'`))) {
            await con.query(`ALTER TABLE ${tabela} ADD COLUMN ${definicao}`);
          }
        }
        const [existentes] = await con.query(CONSULTA_PRODUTOS_REFERENCIA, CODIGOS_REFERENCIA);
        const plano = planoProdutosReferencia(existentes);
        for (const [sql, params] of plano.comandos) await con.query(sql, params);
        if (plano.conflitos.length) log(avisoConflitoReferencia(plano.conflitos));
        if (registro && registro.versao < 6) {
          await con.query("INSERT INTO auditoria (em, usuario, acao, detalhe) VALUES (?, 'sistema', 'MIGRACAO', ?)", [agora, JSON.stringify({
            versao: '2.0.0',
            nota: 'Posição da carteira passa a ser por produto: posições anteriores descartadas (importe a posição nova). Carteira sem associados e potencial.',
            posicoes_descartadas: posicoesDescartadas ?? 0,
            produtos_criados: plano.criados,
            produtos_nao_marcados_extra: plano.conflitos,
          })]);
        }
        // Versão 7 (v2.1): segmento administrativo e segmentos atendidos pela agência (tabela criada acima), no lugar
        // de "agência segmentada": a não segmentada recebe todos os segmentos; a segmentada, os que já têm grupo ativo.
        if (!(await existe(con, 'columns', "table_name = 'segmentos' AND column_name = 'administrativo'"))) {
          await con.query(`ALTER TABLE segmentos ADD COLUMN ${ADMINISTRATIVO}`);
        }
        const comSegmentada = await existe(con, 'columns', "table_name = 'filiais' AND column_name = 'segmentada'");
        let ligacoes = 0;
        if (registro) {
          const [[vazia]] = await con.query('SELECT COUNT(*) AS n FROM filial_segmentos');
          if (!vazia.n) {
            ligacoes += (await con.query(SEGMENTOS_DAS_AGENCIAS_V21.naoSegmentadas(comSegmentada)))[0].affectedRows;
            if (comSegmentada) ligacoes += (await con.query(SEGMENTOS_DAS_AGENCIAS_V21.segmentadas))[0].affectedRows;
          }
        }
        if (comSegmentada) {
          const [checks] = await con.query(`SELECT cc.constraint_name AS nome FROM information_schema.check_constraints cc
            JOIN information_schema.table_constraints tc ON tc.constraint_schema = cc.constraint_schema AND tc.constraint_name = cc.constraint_name
            WHERE tc.table_schema = DATABASE() AND tc.table_name = 'filiais' AND cc.check_clause LIKE '%segmentada%'`);
          for (const { nome } of checks) await con.query(`ALTER TABLE filiais DROP CHECK \`${nome}\``);
          await con.query('ALTER TABLE filiais DROP COLUMN segmentada');
        }
        if (registro && registro.versao < 7) {
          await con.query("INSERT INTO auditoria (em, usuario, acao, detalhe) VALUES (?, 'sistema', 'MIGRACAO', ?)", [agora, JSON.stringify({
            versao: '2.1.0',
            nota: 'A agência passa a declarar os segmentos que atende (no lugar de "agência segmentada"); segmento pode ser administrativo.',
            segmentos_vinculados: ligacoes,
          })]);
        }
        // Versão 8 (v2.2): trava de alçada por produto. Todo produto continua com a trava e recebe o percentual do
        // ciclo mais recente (mesma regra do SQLite, ALCADA_DOS_PRODUTOS_V22).
        for (const definicao of ALCADA_V22) {
          const nome = definicao.split(' ')[0];
          if (!(await existe(con, 'columns', `table_name = 'produtos' AND column_name = '${nome}'`))) {
            await con.query(`ALTER TABLE produtos ADD COLUMN ${definicao}`);
          }
        }
        if (registro && registro.versao < 8) {
          const [ciclos] = await con.query(ALCADA_DOS_PRODUTOS_V22.ciclos);
          let produtos = 0;
          if (ciclos.length) produtos = (await con.query(ALCADA_DOS_PRODUTOS_V22.copiar, [ciclos[0].bp]))[0].affectedRows;
          await con.query("INSERT INTO auditoria (em, usuario, acao, detalhe) VALUES (?, 'sistema', 'MIGRACAO', ?)", [agora, JSON.stringify({
            versao: '2.2.0',
            nota: ALCADA_DOS_PRODUTOS_V22.nota,
            percentual_bp: ciclos[0]?.bp ?? 1500,
            percentual_por_ciclo: Object.fromEntries(ciclos.map((c) => [c.ano, c.bp])),
            produtos,
          })]);
        }
        // Versão 9 (v2.3): calendário do ciclo (tabela ciclo_janelas criada acima e as datas da distribuição no ciclo) e
        // versão de distribuição a partir de janeiro (a CHECK de distribuicao_versoes.mes_inicio era 2–12).
        for (const definicao of CALENDARIO_V23) {
          const nome = definicao.split(' ')[0];
          if (!(await existe(con, 'columns', `table_name = 'ciclos' AND column_name = '${nome}'`))) {
            await con.query(`ALTER TABLE ciclos ADD COLUMN ${definicao}`);
          }
        }
        const [checksVersao] = await con.query(`SELECT cc.constraint_name AS nome FROM information_schema.check_constraints cc
          JOIN information_schema.table_constraints tc ON tc.constraint_schema = cc.constraint_schema AND tc.constraint_name = cc.constraint_name
          WHERE tc.table_schema = DATABASE() AND tc.table_name = 'distribuicao_versoes' AND cc.check_clause LIKE '%mes_inicio%'
            AND cc.check_clause LIKE '%2 and 12%'`);
        for (const { nome } of checksVersao) {
          await con.query(`ALTER TABLE distribuicao_versoes DROP CHECK \`${nome}\``);
          await con.query('ALTER TABLE distribuicao_versoes ADD CHECK (mes_inicio BETWEEN 1 AND 12)');
        }
        // Versão 10 (v2.4): pausa do ciclo (tabela ciclo_pausas criada acima), validação do GRD opcional por ciclo e
        // origem da validação; as validações anteriores foram do GRD.
        for (const [tabela, definicao] of VALIDACAO_V24) {
          const nome = definicao.split(' ')[0];
          if (!(await existe(con, 'columns', `table_name = '${tabela}' AND column_name = '${nome}'`))) {
            await con.query(`ALTER TABLE ${tabela} ADD COLUMN ${definicao}`);
          }
        }
        if (registro && registro.versao < 10) await con.query(ORIGEM_VALIDACAO_V24);
        await con.query(`INSERT INTO metas_esquema (id, versao, aplicacao, atualizado_em) VALUES (1, ?, ?, ?)
          ON DUPLICATE KEY UPDATE versao = VALUES(versao), aplicacao = VALUES(aplicacao), atualizado_em = VALUES(atualizado_em)`,
        [VERSAO_ESQUEMA_MYSQL, process.env.npm_package_version ?? null, new Date().toISOString()]);
        log(registro ? `Esquema MySQL atualizado para a versão ${VERSAO_ESQUEMA_MYSQL}.` : `Tabelas criadas no MySQL (esquema versão ${VERSAO_ESQUEMA_MYSQL}).`);
      }
    } finally {
      await con.query("SELECT RELEASE_LOCK('distribuicao_metas_esquema')");
    }
  } finally {
    con.release();
  }
}

export async function abrirMysql(opcoes, { log = console.log, prepararTabelas = true } = {}) {
  let mysql;
  try {
    mysql = (await import('mysql2/promise')).default;
  } catch {
    throw new Error('Driver mysql2 não encontrado: o pacote de instalação deve conter node_modules (gere com npm run build).');
  }
  const { host, port, database, user, password, ssl, sslCa, sslVerificar, conexoes } = opcoes;
  const pool = mysql.createPool({
    host, port, database, user, password,
    ssl: ssl ? {
      ca: sslCa ? fs.readFileSync(sslCa, 'utf8') : undefined,
      rejectUnauthorized: sslVerificar !== 'nenhuma',
      verifyIdentity: sslVerificar === 'completa',
    } : undefined,
    connectionLimit: conexoes,
    waitForConnections: true,
    connectTimeout: 10000,
    // Números como Number (SUM/AVG chegam como DECIMAL); datas como texto; UPDATE informa as linhas encontradas.
    decimalNumbers: true,
    supportBigNumbers: true,
    bigNumberStrings: false,
    dateStrings: true,
    flags: ['FOUND_ROWS'],
  });
  // Cada conexão nova: mesma colação das tabelas, modo SQL e fuso UTC (os comandos são enfileirados antes de
  // qualquer consulta da aplicação nesta conexão).
  pool.on('connection', (con) => {
    con.query(`SET NAMES utf8mb4 COLLATE utf8mb4_0900_as_ci, SESSION sql_mode = '${SQL_MODE}', SESSION time_zone = '+00:00'`, (erro) => {
      if (erro) log(`Erro ao configurar a conexão MySQL: ${erro.message}`);
    });
  });
  try {
    if (prepararTabelas) await prepararEsquema(pool, log);
    else await pool.query('SELECT 1');
  } catch (erro) {
    await pool.end().catch(() => {});
    throw erro.code ? explicarErro(erro, opcoes) : erro;
  }
  return new BancoMysql(pool, `mysql://${user}@${host}:${port}/${database}`);
}
