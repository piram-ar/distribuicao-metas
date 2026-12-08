// Banco SQLite (desenvolvimento, testes e instalações de um servidor só): esquema, migrações e o adaptador
// assíncrono usado pela aplicação (mesma interface do MySQL, ver src/db.js).
import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { PAPEIS } from './entidades.js';
import { CODIGOS_REFERENCIA, PRODUTOS_REFERENCIA } from '../shared/produtos-referencia.js';

// Versão do esquema gravada em PRAGMA user_version. 2 = v1.2.0 (distribuição por grupo de carteira,
// GRD, histórico de vínculos e fluxo de validação); 3 = v1.6.0 (carteira principal do grupo e histórico de
// agência, segmento e situação do gerente e da situação do GRD); 4 = v1.7.0 (assistentes e promotores de
// negócios como responsáveis do grupo, e produto que aceita números negativos); 5 = v1.8.0 (repactuação da
// distribuição a partir de um mês, com versões); 6 = v1.9.0 (agência segmentada); 7 = v2.0.0 (posição da carteira
// por produto, produto extra, peso associados × saldo; carteira sem associados e potencial); 8 = v2.1.0 (segmentos
// atendidos pela agência e segmento administrativo, no lugar da agência segmentada); 9 = v2.2.0 (trava de alçada por
// produto, no lugar do percentual único do ciclo); 10 = v2.3.0 (calendário do ciclo: janela de distribuição e janelas
// mensais de ajuste; versão de distribuição a partir de janeiro); 11 = v2.4.0 (pausa do ciclo, validação do GRD opcional
// por ciclo e origem da validação da agência).
export const VERSAO_ESQUEMA = 11;

// Histórico com vigência (início inclusivo, fim exclusivo); o índice único parcial garante um só vigente.
const historico = (tabela, dono, donoRef, alvo, alvoRef) => `CREATE TABLE IF NOT EXISTS ${tabela} (
  id             INTEGER PRIMARY KEY,
  ${dono} INTEGER NOT NULL REFERENCES ${donoRef}(id) ON DELETE RESTRICT,
  ${alvoRef ? `${alvo} INTEGER NOT NULL REFERENCES ${alvoRef}(id) ON DELETE RESTRICT` : `${alvo} TEXT NOT NULL CHECK (${alvo} IN ('ATIVO', 'INATIVO'))`},
  inicio         TEXT NOT NULL,
  fim            TEXT,
  registrado_em  TEXT NOT NULL,
  registrado_por TEXT,
  CHECK (fim IS NULL OR fim > inicio)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_${tabela}_vigente ON ${tabela}(${dono}) WHERE fim IS NULL;
${alvoRef ? `CREATE INDEX IF NOT EXISTS ix_${tabela}_alvo ON ${tabela}(${alvo});` : ''}`;

// v1.7: assistentes e promotores de negócios, com a mesma estrutura e os mesmos movimentos do gerente (cujas
// tabelas, anteriores, continuam escritas por extenso no SCHEMA).
const PESSOAS_V17 = PAPEIS.filter((p) => p.papel !== 'gerente').map(({ papel, tabela, coluna }) => `
CREATE TABLE IF NOT EXISTS ${tabela} (
  id                    INTEGER PRIMARY KEY,
  matricula             TEXT NOT NULL UNIQUE,
  nome                  TEXT NOT NULL,
  email                 TEXT,
  filial_id             INTEGER NOT NULL REFERENCES filiais(id) ON DELETE RESTRICT,
  segmento_principal_id INTEGER REFERENCES segmentos(id) ON DELETE RESTRICT,
  status                TEXT NOT NULL DEFAULT 'ATIVO' CHECK (status IN ('ATIVO', 'INATIVO'))
);
CREATE INDEX IF NOT EXISTS ix_${tabela}_filial ON ${tabela}(filial_id);
${historico(`vinculos_grupo_${papel}`, 'grupo_carteira_id', 'grupos_carteira', coluna, tabela)}
${historico(`vinculos_${papel}_filial`, coluna, tabela, 'filial_id', 'filiais')}
${historico(`vinculos_${papel}_segmento`, coluna, tabela, 'segmento_id', 'segmentos')}
${historico(`vinculos_${papel}_situacao`, coluna, tabela, 'situacao', null)}`).join('\n');

// Valores monetários e quantidades: INTEGER escalado por 100 (ver shared/numeros.js).
// Percentuais de parâmetro: INTEGER em basis points (1500 = 15,00%).
// Hierarquia: cooperativa → agências (filiais) → segmentos → grupos de carteira → carteiras → associados → produtos.
const SCHEMA = `
-- Gerentes Regionais de Desenvolvimento: cada agência tem um GRD vigente.
CREATE TABLE IF NOT EXISTS grds (
  id        INTEGER PRIMARY KEY,
  matricula TEXT NOT NULL UNIQUE,
  nome      TEXT NOT NULL,
  email     TEXT,
  status    TEXT NOT NULL DEFAULT 'ATIVO' CHECK (status IN ('ATIVO', 'INATIVO'))
);

CREATE TABLE IF NOT EXISTS filiais (
  id            INTEGER PRIMARY KEY,
  codigo_filial TEXT NOT NULL UNIQUE,
  nome          TEXT NOT NULL,
  cidade_uf     TEXT,
  porte         TEXT CHECK (porte IN ('PORTE_I', 'PORTE_II', 'PORTE_III', 'PORTE_IV', 'PORTE_V', 'PORTE_VI')),
  grd_id        INTEGER REFERENCES grds(id) ON DELETE RESTRICT,
  status        TEXT NOT NULL DEFAULT 'ATIVO' CHECK (status IN ('ATIVO', 'INATIVO'))
);
CREATE INDEX IF NOT EXISTS ix_filiais_grd ON filiais(grd_id);

CREATE TABLE IF NOT EXISTS segmentos (
  id        INTEGER PRIMARY KEY,
  codigo    TEXT NOT NULL UNIQUE,
  nome      TEXT NOT NULL,
  descricao TEXT,
  administrativo INTEGER NOT NULL DEFAULT 0 CHECK (administrativo IN (0, 1)),
  status    TEXT NOT NULL DEFAULT 'ATIVO' CHECK (status IN ('ATIVO', 'INATIVO'))
);

-- Segmentos atendidos pela agência (v2.1): cada um exige ao menos um grupo ativo com carteira ativa. Segmento
-- administrativo não entra aqui.
CREATE TABLE IF NOT EXISTS filial_segmentos (
  filial_id   INTEGER NOT NULL REFERENCES filiais(id) ON DELETE CASCADE,
  segmento_id INTEGER NOT NULL REFERENCES segmentos(id) ON DELETE RESTRICT,
  PRIMARY KEY (filial_id, segmento_id)
);
CREATE INDEX IF NOT EXISTS ix_filial_segmentos_segmento ON filial_segmentos(segmento_id);

CREATE TABLE IF NOT EXISTS gerentes (
  id                    INTEGER PRIMARY KEY,
  matricula             TEXT NOT NULL UNIQUE,
  nome                  TEXT NOT NULL,
  email                 TEXT,
  filial_id             INTEGER NOT NULL REFERENCES filiais(id) ON DELETE RESTRICT,
  segmento_principal_id INTEGER REFERENCES segmentos(id) ON DELETE RESTRICT,
  status                TEXT NOT NULL DEFAULT 'ATIVO' CHECK (status IN ('ATIVO', 'INATIVO'))
);
CREATE INDEX IF NOT EXISTS ix_gerentes_filial ON gerentes(filial_id);
CREATE INDEX IF NOT EXISTS ix_gerentes_segmento ON gerentes(segmento_principal_id);

-- O gerente de negócios atua sobre grupos de carteira: a meta é distribuída e acompanhada por grupo.
CREATE TABLE IF NOT EXISTS grupos_carteira (
  id          INTEGER PRIMARY KEY,
  nome        TEXT NOT NULL,
  filial_id   INTEGER NOT NULL REFERENCES filiais(id) ON DELETE RESTRICT,
  segmento_id INTEGER REFERENCES segmentos(id) ON DELETE RESTRICT,
  gerente_id  INTEGER REFERENCES gerentes(id) ON DELETE RESTRICT,
  status      TEXT NOT NULL DEFAULT 'ATIVO' CHECK (status IN ('ATIVO', 'INATIVO')),
  -- Uma das carteiras do grupo (no máximo uma); a aplicação garante que ela pertence ao grupo.
  carteira_principal_id INTEGER REFERENCES carteiras(id) ON DELETE RESTRICT,
  -- v1.7: os outros responsáveis do grupo, além do gerente.
  assistente_id INTEGER REFERENCES assistentes(id) ON DELETE RESTRICT,
  promotor_id   INTEGER REFERENCES promotores(id) ON DELETE RESTRICT,
  UNIQUE (filial_id, nome)
);
CREATE INDEX IF NOT EXISTS ix_grupos_segmento ON grupos_carteira(segmento_id);
CREATE INDEX IF NOT EXISTS ix_grupos_gerente ON grupos_carteira(gerente_id);

-- Carteiras são cadastradas na agência e depois vinculadas a um grupo.
CREATE TABLE IF NOT EXISTS carteiras (
  id                            INTEGER PRIMARY KEY,
  codigo_carteira               TEXT NOT NULL UNIQUE,
  nome                          TEXT NOT NULL,
  filial_id                     INTEGER NOT NULL REFERENCES filiais(id) ON DELETE RESTRICT,
  segmento_id                   INTEGER NOT NULL REFERENCES segmentos(id) ON DELETE RESTRICT,
  grupo_carteira_id             INTEGER REFERENCES grupos_carteira(id) ON DELETE RESTRICT,
  status                       TEXT NOT NULL DEFAULT 'ATIVO' CHECK (status IN ('ATIVO', 'INATIVO'))
);
CREATE INDEX IF NOT EXISTS ix_carteiras_filial ON carteiras(filial_id);
CREATE INDEX IF NOT EXISTS ix_carteiras_grupo ON carteiras(grupo_carteira_id);
CREATE INDEX IF NOT EXISTS ix_carteiras_segmento ON carteiras(segmento_id);

-- Histórico de vínculos com vigência: início inclusivo, fim exclusivo; fim NULL = vínculo vigente.
-- O vínculo vigente também fica na tabela principal (carteiras.grupo_carteira_id etc.).
CREATE TABLE IF NOT EXISTS vinculos_carteira_grupo (
  id                INTEGER PRIMARY KEY,
  carteira_id       INTEGER NOT NULL REFERENCES carteiras(id) ON DELETE RESTRICT,
  grupo_carteira_id INTEGER NOT NULL REFERENCES grupos_carteira(id) ON DELETE RESTRICT,
  inicio            TEXT NOT NULL,
  fim               TEXT,
  registrado_em     TEXT NOT NULL,
  registrado_por    TEXT,
  CHECK (fim IS NULL OR fim > inicio)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_vcg_vigente ON vinculos_carteira_grupo(carteira_id) WHERE fim IS NULL;
CREATE INDEX IF NOT EXISTS ix_vcg_grupo ON vinculos_carteira_grupo(grupo_carteira_id);

CREATE TABLE IF NOT EXISTS vinculos_grupo_gerente (
  id                INTEGER PRIMARY KEY,
  grupo_carteira_id INTEGER NOT NULL REFERENCES grupos_carteira(id) ON DELETE RESTRICT,
  gerente_id        INTEGER NOT NULL REFERENCES gerentes(id) ON DELETE RESTRICT,
  inicio            TEXT NOT NULL,
  fim               TEXT,
  registrado_em     TEXT NOT NULL,
  registrado_por    TEXT,
  CHECK (fim IS NULL OR fim > inicio)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_vgg_vigente ON vinculos_grupo_gerente(grupo_carteira_id) WHERE fim IS NULL;
CREATE INDEX IF NOT EXISTS ix_vgg_gerente ON vinculos_grupo_gerente(gerente_id);

CREATE TABLE IF NOT EXISTS vinculos_filial_grd (
  id             INTEGER PRIMARY KEY,
  filial_id      INTEGER NOT NULL REFERENCES filiais(id) ON DELETE RESTRICT,
  grd_id         INTEGER NOT NULL REFERENCES grds(id) ON DELETE RESTRICT,
  inicio         TEXT NOT NULL,
  fim            TEXT,
  registrado_em  TEXT NOT NULL,
  registrado_por TEXT,
  CHECK (fim IS NULL OR fim > inicio)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_vfg_vigente ON vinculos_filial_grd(filial_id) WHERE fim IS NULL;

-- Movimentos do gerente de negócios: agência, segmento e situação (admissão/desligamento). Do GRD: situação.
CREATE TABLE IF NOT EXISTS vinculos_gerente_filial (
  id             INTEGER PRIMARY KEY,
  gerente_id     INTEGER NOT NULL REFERENCES gerentes(id) ON DELETE RESTRICT,
  filial_id      INTEGER NOT NULL REFERENCES filiais(id) ON DELETE RESTRICT,
  inicio         TEXT NOT NULL,
  fim            TEXT,
  registrado_em  TEXT NOT NULL,
  registrado_por TEXT,
  CHECK (fim IS NULL OR fim > inicio)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_vgf_vigente ON vinculos_gerente_filial(gerente_id) WHERE fim IS NULL;
CREATE INDEX IF NOT EXISTS ix_vgf_filial ON vinculos_gerente_filial(filial_id);

CREATE TABLE IF NOT EXISTS vinculos_gerente_segmento (
  id             INTEGER PRIMARY KEY,
  gerente_id     INTEGER NOT NULL REFERENCES gerentes(id) ON DELETE RESTRICT,
  segmento_id    INTEGER NOT NULL REFERENCES segmentos(id) ON DELETE RESTRICT,
  inicio         TEXT NOT NULL,
  fim            TEXT,
  registrado_em  TEXT NOT NULL,
  registrado_por TEXT,
  CHECK (fim IS NULL OR fim > inicio)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_vgs_vigente ON vinculos_gerente_segmento(gerente_id) WHERE fim IS NULL;
CREATE INDEX IF NOT EXISTS ix_vgs_segmento ON vinculos_gerente_segmento(segmento_id);

CREATE TABLE IF NOT EXISTS vinculos_gerente_situacao (
  id             INTEGER PRIMARY KEY,
  gerente_id     INTEGER NOT NULL REFERENCES gerentes(id) ON DELETE RESTRICT,
  situacao       TEXT NOT NULL CHECK (situacao IN ('ATIVO', 'INATIVO')),
  inicio         TEXT NOT NULL,
  fim            TEXT,
  registrado_em  TEXT NOT NULL,
  registrado_por TEXT,
  CHECK (fim IS NULL OR fim > inicio)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_vgsit_vigente ON vinculos_gerente_situacao(gerente_id) WHERE fim IS NULL;

CREATE TABLE IF NOT EXISTS vinculos_grd_situacao (
  id             INTEGER PRIMARY KEY,
  grd_id         INTEGER NOT NULL REFERENCES grds(id) ON DELETE RESTRICT,
  situacao       TEXT NOT NULL CHECK (situacao IN ('ATIVO', 'INATIVO')),
  inicio         TEXT NOT NULL,
  fim            TEXT,
  registrado_em  TEXT NOT NULL,
  registrado_por TEXT,
  CHECK (fim IS NULL OR fim > inicio)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_vrsit_vigente ON vinculos_grd_situacao(grd_id) WHERE fim IS NULL;
CREATE INDEX IF NOT EXISTS ix_vfg_grd ON vinculos_filial_grd(grd_id);

CREATE TABLE IF NOT EXISTS produtos (
  id              INTEGER PRIMARY KEY,
  codigo          TEXT NOT NULL UNIQUE,
  nome            TEXT NOT NULL,
  familia_produto TEXT NOT NULL CHECK (familia_produto IN ('CREDITO', 'CAPTACAO', 'SEGUROS', 'CONSORCIOS', 'CARTOES', 'OUTROS')),
  natureza_meta   TEXT NOT NULL CHECK (natureza_meta IN ('FLUXO_PRODUCAO', 'ESTOQUE_SALDO')),
  unidade_medida  TEXT NOT NULL CHECK (unidade_medida IN ('MONETARIO', 'QUANTIDADE', 'PERCENTUAL')),
  status          TEXT NOT NULL DEFAULT 'ATIVO' CHECK (status IN ('ATIVO', 'INATIVO')),
  aceita_negativo INTEGER NOT NULL DEFAULT 0 CHECK (aceita_negativo IN (0, 1)),
  extra           INTEGER NOT NULL DEFAULT 0 CHECK (extra IN (0, 1)),
  respeita_alcada      INTEGER NOT NULL DEFAULT 1 CHECK (respeita_alcada IN (0, 1)),
  percentual_alcada_bp INTEGER NOT NULL DEFAULT 1500 CHECK (percentual_alcada_bp BETWEEN 0 AND 10000)
);

-- percentual_max_variacao_gn_bp: sem uso desde a v2.2 (a trava passou para o produto). Fica no banco para uma volta
-- à v2.1.x (metas-atualizar --voltar) funcionar no SQLite; no MySQL a v2.1.x recusa o esquema mais novo de qualquer jeito.
CREATE TABLE IF NOT EXISTS ciclos (
  id                            INTEGER PRIMARY KEY,
  ano                           INTEGER NOT NULL UNIQUE CHECK (ano BETWEEN 2000 AND 2100),
  percentual_max_variacao_gn_bp INTEGER NOT NULL DEFAULT 1500 CHECK (percentual_max_variacao_gn_bp BETWEEN 0 AND 10000),
  peso_historico_bp             INTEGER NOT NULL DEFAULT 6000 CHECK (peso_historico_bp BETWEEN 0 AND 10000),
  peso_tamanho_carteira_bp      INTEGER NOT NULL DEFAULT 4000 CHECK (peso_tamanho_carteira_bp BETWEEN 0 AND 10000),
  curva_sazonalidade            TEXT NOT NULL DEFAULT 'HISTORICA' CHECK (curva_sazonalidade IN ('HISTORICA', 'LINEAR')),
  meses_historico               INTEGER NOT NULL DEFAULT 24 CHECK (meses_historico BETWEEN 12 AND 24),
  peso_associados_bp            INTEGER NOT NULL DEFAULT 5000 CHECK (peso_associados_bp BETWEEN 0 AND 10000),
  atualizado_em                 TEXT,
  CHECK (peso_historico_bp + peso_tamanho_carteira_bp = 10000)
);

-- Calendário do ciclo (v2.3): janelas mensais de ajuste. A janela de distribuição fica em ciclos.distribuicao_inicio e
-- distribuicao_fim. Na janela do mês M, só M e os meses seguintes podem mudar. Datas AAAA-MM-DD, fim inclusivo.
CREATE TABLE IF NOT EXISTS ciclo_janelas (
  id            INTEGER PRIMARY KEY,
  ano_ciclo     INTEGER NOT NULL REFERENCES ciclos(ano) ON DELETE CASCADE,
  mes           INTEGER NOT NULL CHECK (mes BETWEEN 1 AND 12),
  inicio        TEXT NOT NULL,
  fim           TEXT NOT NULL,
  observacao    TEXT,
  atualizado_em TEXT NOT NULL,
  atualizado_por TEXT,
  UNIQUE (ano_ciclo, mes),
  CHECK (fim >= inicio)
);

-- Pausas do ciclo para manutenção (v2.4): a pausa aberta (fim nulo) trava a Mesa e o fluxo para quem não é
-- administrador, sem mexer nas datas das janelas. Uma só aberta por ciclo. inicio/fim são instantes ISO.
CREATE TABLE IF NOT EXISTS ciclo_pausas (
  id            INTEGER PRIMARY KEY,
  ano_ciclo     INTEGER NOT NULL REFERENCES ciclos(ano) ON DELETE CASCADE,
  inicio        TEXT NOT NULL,
  fim           TEXT,
  motivo        TEXT NOT NULL,
  pausado_por   TEXT,
  retomado_por  TEXT,
  CHECK (fim IS NULL OR fim >= inicio)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_ciclo_pausas_aberta ON ciclo_pausas(ano_ciclo) WHERE fim IS NULL;

CREATE TABLE IF NOT EXISTS metas_matriz (
  id               INTEGER PRIMARY KEY,
  ano_ciclo        INTEGER NOT NULL REFERENCES ciclos(ano) ON DELETE RESTRICT,
  filial_id        INTEGER NOT NULL REFERENCES filiais(id) ON DELETE RESTRICT,
  segmento_id      INTEGER NOT NULL REFERENCES segmentos(id) ON DELETE RESTRICT,
  produto_id       INTEGER NOT NULL REFERENCES produtos(id) ON DELETE RESTRICT,
  valor_meta_anual INTEGER NOT NULL,
  importado_em     TEXT,
  UNIQUE (ano_ciclo, filial_id, segmento_id, produto_id)
);
CREATE INDEX IF NOT EXISTS ix_metas_filial ON metas_matriz(filial_id, ano_ciclo);

-- Realizado por carteira: somado no grupo pelo vínculo vigente (ver vinculos_carteira_grupo).
CREATE TABLE IF NOT EXISTS historico_movimentacao (
  id                   INTEGER PRIMARY KEY,
  ano_mes              TEXT NOT NULL CHECK (ano_mes GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]'),
  filial_id            INTEGER NOT NULL REFERENCES filiais(id) ON DELETE RESTRICT,
  carteira_id          INTEGER NOT NULL REFERENCES carteiras(id) ON DELETE RESTRICT,
  produto_id           INTEGER NOT NULL REFERENCES produtos(id) ON DELETE RESTRICT,
  valor_realizado      INTEGER NOT NULL DEFAULT 0,
  quantidade_realizada INTEGER NOT NULL DEFAULT 0,
  UNIQUE (ano_mes, carteira_id, produto_id)
);
CREATE INDEX IF NOT EXISTS ix_hist_filial_produto ON historico_movimentacao(filial_id, produto_id, ano_mes);
CREATE INDEX IF NOT EXISTS ix_hist_carteira_produto ON historico_movimentacao(carteira_id, produto_id, ano_mes);
CREATE INDEX IF NOT EXISTS ix_hist_produto_mes ON historico_movimentacao(produto_id, ano_mes);

-- Posição (saldo) de cada carteira por produto (v2.0). A sugestão usa, para cada produto, a data-base mais recente.
CREATE TABLE IF NOT EXISTS posicao_carteira (
  id          INTEGER PRIMARY KEY,
  data_base   TEXT NOT NULL,
  carteira_id INTEGER NOT NULL REFERENCES carteiras(id) ON DELETE RESTRICT,
  produto_id  INTEGER NOT NULL REFERENCES produtos(id) ON DELETE RESTRICT,
  saldo       INTEGER NOT NULL,
  UNIQUE (data_base, carteira_id, produto_id)
);
CREATE INDEX IF NOT EXISTS ix_posicao_produto ON posicao_carteira(produto_id, data_base);
CREATE INDEX IF NOT EXISTS ix_posicao_carteira ON posicao_carteira(carteira_id);

CREATE TABLE IF NOT EXISTS distribuicoes (
  id                INTEGER PRIMARY KEY,
  ano_ciclo         INTEGER NOT NULL REFERENCES ciclos(ano) ON DELETE RESTRICT,
  filial_id         INTEGER NOT NULL REFERENCES filiais(id) ON DELETE RESTRICT,
  segmento_id       INTEGER NOT NULL REFERENCES segmentos(id) ON DELETE RESTRICT,
  produto_id        INTEGER NOT NULL REFERENCES produtos(id) ON DELETE RESTRICT,
  meta_anual_base   INTEGER NOT NULL,
  parametros_json   TEXT NOT NULL,
  sazonalidade_json TEXT NOT NULL,
  observacoes_json  TEXT NOT NULL DEFAULT '[]',
  gerada_em         TEXT NOT NULL,
  atualizada_em     TEXT,
  mes_inicio        INTEGER NOT NULL DEFAULT 1 CHECK (mes_inicio BETWEEN 1 AND 12),
  versao            INTEGER NOT NULL DEFAULT 1,
  UNIQUE (ano_ciclo, filial_id, segmento_id, produto_id)
);

-- Repactuações (v1.8): cada uma guarda como estava a distribuição antes (anterior_json) e a partir de qual mês
-- os valores foram refeitos. Os meses anteriores a mes_inicio ficam congelados como pactuados.
CREATE TABLE IF NOT EXISTS distribuicao_versoes (
  id              INTEGER PRIMARY KEY,
  distribuicao_id INTEGER NOT NULL REFERENCES distribuicoes(id) ON DELETE CASCADE,
  versao          INTEGER NOT NULL,
  mes_inicio      INTEGER NOT NULL CHECK (mes_inicio BETWEEN 1 AND 12),
  motivo          TEXT NOT NULL,
  anterior_json   TEXT NOT NULL,
  criada_em       TEXT NOT NULL,
  criada_por      TEXT,
  UNIQUE (distribuicao_id, versao)
);

-- Um item por grupo de carteira; carteiras_json guarda a composição usada na geração.
CREATE TABLE IF NOT EXISTS distribuicao_itens (
  id                  INTEGER PRIMARY KEY,
  distribuicao_id     INTEGER NOT NULL REFERENCES distribuicoes(id) ON DELETE CASCADE,
  grupo_carteira_id   INTEGER NOT NULL REFERENCES grupos_carteira(id) ON DELETE RESTRICT,
  gerente_id          INTEGER REFERENCES gerentes(id) ON DELETE RESTRICT,
  assistente_id       INTEGER REFERENCES assistentes(id) ON DELETE RESTRICT,
  promotor_id         INTEGER REFERENCES promotores(id) ON DELETE RESTRICT,
  carteiras_json      TEXT NOT NULL DEFAULT '[]',
  share_historico     REAL NOT NULL,
  share_tamanho       REAL NOT NULL,
  share_final         REAL NOT NULL,
  share_saldo         REAL,
  share_associados    REAL,
  inadimplencia       REAL,
  realizado_12m      INTEGER NOT NULL DEFAULT 0,
  meta_sugerida_anual INTEGER NOT NULL,
  UNIQUE (distribuicao_id, grupo_carteira_id)
);
CREATE INDEX IF NOT EXISTS ix_itens_grupo ON distribuicao_itens(grupo_carteira_id);

CREATE TABLE IF NOT EXISTS distribuicao_mensal (
  item_id        INTEGER NOT NULL REFERENCES distribuicao_itens(id) ON DELETE CASCADE,
  mes            INTEGER NOT NULL CHECK (mes BETWEEN 1 AND 12),
  valor_sugerido INTEGER NOT NULL,
  valor_ajustado INTEGER NOT NULL,
  PRIMARY KEY (item_id, mes)
);

-- Fluxo da distribuição da agência no ciclo: RASCUNHO → ENVIADA (pela agência) → VALIDADA (pelo GRD).
-- Sem linha = RASCUNHO. Cada passo fica em fluxo_eventos.
CREATE TABLE IF NOT EXISTS fluxo_filial (
  ano_ciclo     INTEGER NOT NULL REFERENCES ciclos(ano) ON DELETE RESTRICT,
  filial_id     INTEGER NOT NULL REFERENCES filiais(id) ON DELETE RESTRICT,
  status        TEXT NOT NULL CHECK (status IN ('RASCUNHO', 'ENVIADA', 'VALIDADA')),
  enviado_em    TEXT,
  enviado_por   TEXT,
  validado_em   TEXT,
  validado_por  TEXT,
  atualizado_em TEXT NOT NULL,
  PRIMARY KEY (ano_ciclo, filial_id)
);

CREATE TABLE IF NOT EXISTS fluxo_eventos (
  id         INTEGER PRIMARY KEY,
  ano_ciclo  INTEGER NOT NULL,
  filial_id  INTEGER NOT NULL REFERENCES filiais(id) ON DELETE RESTRICT,
  evento     TEXT NOT NULL CHECK (evento IN ('ENVIAR', 'VALIDAR', 'DEVOLVER', 'REABRIR')),
  em         TEXT NOT NULL,
  por        TEXT,
  observacao TEXT
);
CREATE INDEX IF NOT EXISTS ix_fluxo_eventos ON fluxo_eventos(ano_ciclo, filial_id);

CREATE TABLE IF NOT EXISTS import_logs (
  id                INTEGER PRIMARY KEY,
  tipo              TEXT NOT NULL,
  arquivo           TEXT,
  criado_em         TEXT NOT NULL,
  total_linhas      INTEGER NOT NULL,
  linhas_importadas INTEGER NOT NULL,
  linhas_com_erro   INTEGER NOT NULL,
  erros_json        TEXT NOT NULL DEFAULT '[]',
  avisos_json       TEXT NOT NULL DEFAULT '[]',
  usuario           TEXT
);

-- Acesso: a identidade vem do login local (senha) ou do Microsoft Entra ID; perfil e escopo são definidos aqui.
-- senha_hash: scrypt com sal (src/senhas.js), nunca a senha. senha_temporaria = 1 obriga a troca no próximo login.
-- Planejador agência: agências em usuario_filiais. GRD: agências cujo GRD vigente é grd_id.
CREATE TABLE IF NOT EXISTS usuarios (
  id            INTEGER PRIMARY KEY,
  login         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  nome          TEXT NOT NULL,
  perfil        TEXT NOT NULL CHECK (perfil IN ('ADMINISTRADOR', 'PLANEJADOR_MASTER', 'GRD', 'PLANEJADOR_AGENCIA')),
  grd_id        INTEGER REFERENCES grds(id) ON DELETE RESTRICT,
  status        TEXT NOT NULL DEFAULT 'ATIVO' CHECK (status IN ('ATIVO', 'INATIVO')),
  entra_oid     TEXT UNIQUE,
  senha_hash        TEXT,
  senha_temporaria  INTEGER NOT NULL DEFAULT 0,
  senha_alterada_em TEXT,
  falhas_login      INTEGER NOT NULL DEFAULT 0,
  bloqueado_ate     TEXT,
  ultimo_acesso TEXT,
  criado_em     TEXT NOT NULL,
  atualizado_em TEXT
);

CREATE TABLE IF NOT EXISTS usuario_filiais (
  usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  filial_id  INTEGER NOT NULL REFERENCES filiais(id) ON DELETE CASCADE,
  PRIMARY KEY (usuario_id, filial_id)
);
CREATE INDEX IF NOT EXISTS ix_usuario_filiais_filial ON usuario_filiais(filial_id);

-- Sessões: o cookie leva um token aleatório; o banco guarda apenas o hash SHA-256.
CREATE TABLE IF NOT EXISTS sessoes (
  token_hash TEXT PRIMARY KEY,
  usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  criada_em  TEXT NOT NULL,
  ultimo_uso TEXT NOT NULL,
  expira_em  TEXT NOT NULL,
  ip         TEXT
);
CREATE INDEX IF NOT EXISTS ix_sessoes_usuario ON sessoes(usuario_id);

CREATE TABLE IF NOT EXISTS auditoria (
  id      INTEGER PRIMARY KEY,
  em      TEXT NOT NULL,
  usuario TEXT,
  acao    TEXT NOT NULL,
  detalhe TEXT,
  ip      TEXT
);
CREATE INDEX IF NOT EXISTS ix_auditoria_em ON auditoria(em);
${PESSOAS_V17}
`;

// Colunas incluídas depois da criação das tabelas (1.1.0: usuário da carga; 1.3.0: login local com senha;
// 1.6.0: carteira principal do grupo; 1.7.0: assistente e promotor do grupo, produto que aceita negativos).
const COLUNAS_NOVAS = [
  ['grupos_carteira', 'carteira_principal_id', 'INTEGER REFERENCES carteiras(id) ON DELETE RESTRICT'],
  ['grupos_carteira', 'assistente_id', 'INTEGER REFERENCES assistentes(id) ON DELETE RESTRICT'],
  ['grupos_carteira', 'promotor_id', 'INTEGER REFERENCES promotores(id) ON DELETE RESTRICT'],
  ['distribuicao_itens', 'assistente_id', 'INTEGER REFERENCES assistentes(id) ON DELETE RESTRICT'],
  ['distribuicao_itens', 'promotor_id', 'INTEGER REFERENCES promotores(id) ON DELETE RESTRICT'],
  ['produtos', 'aceita_negativo', 'INTEGER NOT NULL DEFAULT 0 CHECK (aceita_negativo IN (0, 1))'],
  ['distribuicoes', 'mes_inicio', 'INTEGER NOT NULL DEFAULT 1 CHECK (mes_inicio BETWEEN 1 AND 12)'],
  ['distribuicoes', 'versao', 'INTEGER NOT NULL DEFAULT 1'],
  ['segmentos', 'administrativo', 'INTEGER NOT NULL DEFAULT 0 CHECK (administrativo IN (0, 1))'],
  ['produtos', 'extra', 'INTEGER NOT NULL DEFAULT 0 CHECK (extra IN (0, 1))'],
  ['produtos', 'respeita_alcada', 'INTEGER NOT NULL DEFAULT 1 CHECK (respeita_alcada IN (0, 1))'],
  ['produtos', 'percentual_alcada_bp', 'INTEGER NOT NULL DEFAULT 1500 CHECK (percentual_alcada_bp BETWEEN 0 AND 10000)'],
  ['ciclos', 'distribuicao_inicio', 'TEXT'],
  ['ciclos', 'distribuicao_fim', 'TEXT'],
  ['ciclos', 'validacao_grd_obrigatoria', 'INTEGER NOT NULL DEFAULT 0 CHECK (validacao_grd_obrigatoria IN (0, 1))'],
  ['fluxo_filial', 'validado_pela', "TEXT CHECK (validado_pela IN ('AGENCIA', 'GRD'))"],
  ['ciclos', 'peso_associados_bp', 'INTEGER NOT NULL DEFAULT 5000 CHECK (peso_associados_bp BETWEEN 0 AND 10000)'],
  ['distribuicao_itens', 'share_saldo', 'REAL'],
  ['distribuicao_itens', 'share_associados', 'REAL'],
  ['distribuicao_itens', 'inadimplencia', 'REAL'],
  ['import_logs', 'usuario', 'TEXT'],
  ['usuarios', 'senha_hash', 'TEXT'],
  ['usuarios', 'senha_temporaria', 'INTEGER NOT NULL DEFAULT 0'],
  ['usuarios', 'senha_alterada_em', 'TEXT'],
  ['usuarios', 'falhas_login', 'INTEGER NOT NULL DEFAULT 0'],
  ['usuarios', 'bloqueado_ate', 'TEXT'],
];

// Vínculos que já existiam antes do histórico (v1.1) recebem esta data de início.
export const INICIO_DESCONHECIDO = '2000-01-01';

// v1.6: histórico inicial dos gerentes (agência, segmento, situação) e dos GRDs (situação) que já existiam, desde
// INICIO_DESCONHECIDO. Só grava para quem ainda não tem histórico; o mesmo SQL roda no MySQL (src/db-mysql.js).
// Parâmetros de cada comando: início, registrado_em.
export const HISTORICO_INICIAL_V16 = [
  `INSERT INTO vinculos_gerente_filial (gerente_id, filial_id, inicio, registrado_em, registrado_por)
    SELECT g.id, g.filial_id, ?, ?, 'migração 1.6' FROM gerentes g
    WHERE NOT EXISTS (SELECT 1 FROM vinculos_gerente_filial v WHERE v.gerente_id = g.id)`,
  `INSERT INTO vinculos_gerente_segmento (gerente_id, segmento_id, inicio, registrado_em, registrado_por)
    SELECT g.id, g.segmento_principal_id, ?, ?, 'migração 1.6' FROM gerentes g
    WHERE g.segmento_principal_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM vinculos_gerente_segmento v WHERE v.gerente_id = g.id)`,
  `INSERT INTO vinculos_gerente_situacao (gerente_id, situacao, inicio, registrado_em, registrado_por)
    SELECT g.id, g.status, ?, ?, 'migração 1.6' FROM gerentes g
    WHERE NOT EXISTS (SELECT 1 FROM vinculos_gerente_situacao v WHERE v.gerente_id = g.id)`,
  `INSERT INTO vinculos_grd_situacao (grd_id, situacao, inicio, registrado_em, registrado_por)
    SELECT r.id, r.status, ?, ?, 'migração 1.6' FROM grds r
    WHERE NOT EXISTS (SELECT 1 FROM vinculos_grd_situacao v WHERE v.grd_id = r.id)`,
];

// v2.0: produtos de referência (1, 15, 22). Consulta dos que já existem (com metas/distribuições gravadas) e plano
// do que fazer: criar os que faltam e marcar 15 e 22 como extras, exceto se já tiverem meta ou distribuição
// (conflito: fica para o administrador corrigir). O mesmo plano roda no MySQL (src/db-mysql.js).
export const CONSULTA_PRODUTOS_REFERENCIA = `SELECT p.codigo, p.extra,
    (SELECT COUNT(*) FROM metas_matriz m WHERE m.produto_id = p.id) + (SELECT COUNT(*) FROM distribuicoes d WHERE d.produto_id = p.id) AS usos
  FROM produtos p WHERE p.codigo IN (${CODIGOS_REFERENCIA.map(() => '?').join(', ')})`;

export function planoProdutosReferencia(existentes) {
  const porCodigo = new Map(existentes.map((p) => [String(p.codigo), p]));
  const comandos = [];
  const criados = [];
  const conflitos = [];
  for (const p of PRODUTOS_REFERENCIA) {
    const atual = porCodigo.get(p.codigo);
    if (!atual) {
      comandos.push(['INSERT INTO produtos (codigo, nome, familia_produto, natureza_meta, unidade_medida, extra) VALUES (?, ?, ?, ?, ?, ?)',
        [p.codigo, p.nome, p.familia_produto, p.natureza_meta, p.unidade_medida, p.extra]]);
      criados.push(p.codigo);
    } else if (p.extra && Number(atual.extra) !== 1) {
      if (Number(atual.usos) > 0) conflitos.push(p.codigo);
      else comandos.push(['UPDATE produtos SET extra = 1 WHERE codigo = ?', [p.codigo]]);
    }
  }
  return { comandos, criados, conflitos };
}

export const avisoConflitoReferencia = (conflitos) => `Migração 2.0: produto(s) ${conflitos.join(', ')} já têm metas ou distribuições `
  + 'e não foram marcados como extras. Confira o cadastro: os códigos 15 e 22 são reservados para o saldo inadimplente e o saldo de crédito total.';

const existeTabela = (db, nome) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nome));
const existeColuna = (db, tabela, coluna) => Boolean(db.prepare(`SELECT 1 FROM pragma_table_info('${tabela}') WHERE name = ?`).get(coluna));

// v1.0/v1.1 → v1.2: a meta passa a ser distribuída por grupo de carteira (o gerente fica no grupo),
// as carteiras passam a pertencer à agência, o porte vira Porte I–VI e entram GRD e fluxo de validação.
// As tabelas alteradas são reconstruídas (o SQLite não altera CHECK nem remove colunas). As distribuições
// em andamento são descartadas: são regeradas pelo motor na primeira abertura de cada agência.
function migrarParaV2(db) {
  const antigas = ['filiais', 'grupos_carteira', 'carteiras', 'usuarios'].filter((t) => existeTabela(db, t));
  const ts = new Date().toISOString();
  db.exec('PRAGMA foreign_keys = OFF');
  // Mantém o nome original nas FKs das demais tabelas ao renomear (elas passam a apontar para as novas).
  db.exec('PRAGMA legacy_alter_table = ON');
  db.exec('BEGIN');
  try {
    for (const t of antigas) {
      for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").all(t)) {
        db.exec(`DROP INDEX ${name}`);
      }
      db.exec(`ALTER TABLE ${t} RENAME TO ${t}_v1`);
    }
    for (const t of ['distribuicao_mensal', 'distribuicao_itens', 'distribuicoes', 'homologacoes']) db.exec(`DROP TABLE IF EXISTS ${t}`);
    db.exec(SCHEMA);

    // O porte mudou de Pequeno/Médio/Grande para Porte I–VI: sem correspondência segura, fica em branco.
    db.exec(`INSERT INTO filiais (id, codigo_filial, nome, cidade_uf, porte, grd_id, status)
      SELECT id, codigo_filial, nome, cidade_uf, NULL, NULL, status FROM filiais_v1`);
    // Gerente do grupo = o mais frequente entre as carteiras dele; segmento vazio = o das carteiras, se único.
    db.exec(`INSERT INTO grupos_carteira (id, nome, filial_id, segmento_id, gerente_id, status)
      SELECT g.id, g.nome, g.filial_id,
        COALESCE(g.segmento_id, (SELECT CASE WHEN COUNT(DISTINCT c.segmento_id) = 1 THEN MIN(c.segmento_id) END
          FROM carteiras_v1 c WHERE c.grupo_carteira_id = g.id)),
        (SELECT c.gerente_id FROM carteiras_v1 c WHERE c.grupo_carteira_id = g.id
          GROUP BY c.gerente_id ORDER BY COUNT(*) DESC, c.gerente_id LIMIT 1),
        g.status
      FROM grupos_carteira_v1 g`);
    db.exec(`INSERT INTO carteiras (id, codigo_carteira, nome, filial_id, segmento_id, grupo_carteira_id, status)
      SELECT c.id, c.codigo_carteira, c.nome, g.filial_id, c.segmento_id, c.grupo_carteira_id, c.status
      FROM carteiras_v1 c JOIN grupos_carteira_v1 g ON g.id = c.grupo_carteira_id`);
    const divergentes = db.prepare(`SELECT COUNT(*) AS n FROM carteiras_v1 c JOIN grupos_carteira g ON g.id = c.grupo_carteira_id
      WHERE g.gerente_id IS NOT c.gerente_id`).get().n;
    if (antigas.includes('usuarios')) {
      db.exec(`INSERT INTO usuarios (id, login, nome, perfil, grd_id, status, entra_oid, ultimo_acesso, criado_em, atualizado_em)
        SELECT id, login, nome, perfil, NULL, status, entra_oid, ultimo_acesso, criado_em, atualizado_em FROM usuarios_v1`);
    }
    db.prepare(`INSERT INTO vinculos_carteira_grupo (carteira_id, grupo_carteira_id, inicio, registrado_em, registrado_por)
      SELECT id, grupo_carteira_id, ?, ?, 'migração 1.2' FROM carteiras WHERE grupo_carteira_id IS NOT NULL`).run(INICIO_DESCONHECIDO, ts);
    db.prepare(`INSERT INTO vinculos_grupo_gerente (grupo_carteira_id, gerente_id, inicio, registrado_em, registrado_por)
      SELECT id, gerente_id, ?, ?, 'migração 1.2' FROM grupos_carteira WHERE gerente_id IS NOT NULL`).run(INICIO_DESCONHECIDO, ts);
    for (const t of antigas) db.exec(`DROP TABLE ${t}_v1`);

    const falhas = db.prepare('PRAGMA foreign_key_check').all();
    if (falhas.length) throw new Error(`Migração 1.2: ${falhas.length} referência(s) inválida(s) (ex.: tabela ${falhas[0].table}).`);
    db.prepare("INSERT INTO auditoria (em, usuario, acao, detalhe) VALUES (?, 'sistema', 'MIGRACAO', ?)").run(ts, JSON.stringify({
      versao: '1.2.0',
      nota: 'Distribuições em andamento e homologações descartadas (o motor regera as sugestões por grupo). Porte das agências em branco (novo padrão Porte I–VI).',
      carteiras_com_gerente_diferente_do_grupo: divergentes,
    }));
    db.exec('PRAGMA user_version = 2');
    db.exec('COMMIT');
  } catch (erro) {
    db.exec('ROLLBACK');
    throw erro;
  } finally {
    db.exec('PRAGMA legacy_alter_table = OFF');
    db.exec('PRAGMA foreign_keys = ON');
  }
}

function migrarColunas(db) {
  for (const [tabela, coluna, tipo] of COLUNAS_NOVAS) {
    if (existeTabela(db, tabela) && !existeColuna(db, tabela, coluna)) db.exec(`ALTER TABLE ${tabela} ADD COLUMN ${coluna} ${tipo}`);
  }
}


// Trechos de SQL que mudam entre os bancos (o MySQL tem os equivalentes em src/db-mysql.js).
const SQL = {
  inserirIgnorando: 'INSERT OR IGNORE',
  // Sufixo de INSERT que atualiza `colunas` quando a chave única `chaves` já existe.
  aoConflitar: (chaves, colunas) => `ON CONFLICT (${chaves.join(', ')}) DO UPDATE SET ${colunas.map((c) => `${c} = excluded.${c}`).join(', ')}`,
  // Lista de valores separados por ", " (agregação).
  listar: (expr) => `GROUP_CONCAT(${expr}, ', ')`,
  // Último dia do mês 'AAAA-MM' como texto 'AAAA-MM-DD'.
  fimDoMes: (anoMes) => `date(${anoMes} || '-01', '+1 month', '-1 day')`,
  inteiro: (expr) => `CAST(${expr} AS INTEGER)`,
};

// Adaptador assíncrono sobre o node:sqlite (síncrono). Uma única conexão: enquanto uma transação está
// aberta, as consultas de outras requisições esperam o fim dela (o código da transação pode ter await).
class BancoSqlite {
  dialeto = 'sqlite';
  sql = SQL;
  #con;
  #instrucoes = new Map();
  #contexto = new AsyncLocalStorage();
  #ativa = null; // { fim: Promise } da transação aberta
  #savepoints = 0;

  constructor(con, arquivo) {
    this.#con = con;
    this.arquivo = arquivo;
  }

  #instrucao(sql) {
    let st = this.#instrucoes.get(sql);
    if (!st) {
      if (this.#instrucoes.size > 1000) this.#instrucoes.clear();
      st = this.#con.prepare(sql);
      this.#instrucoes.set(sql, st);
    }
    return st;
  }

  // Aguarda a transação aberta por outra requisição terminar.
  async #vez() {
    while (this.#ativa && this.#contexto.getStore() !== this.#ativa) await this.#ativa.fim;
  }

  async get(sql, ...params) { await this.#vez(); return this.#instrucao(sql).get(...params); }
  async all(sql, ...params) { await this.#vez(); return this.#instrucao(sql).all(...params); }
  async run(sql, ...params) {
    await this.#vez();
    const { changes, lastInsertRowid } = this.#instrucao(sql).run(...params);
    return { changes: Number(changes), lastInsertRowid: Number(lastInsertRowid) };
  }
  async exec(sql) { await this.#vez(); this.#con.exec(sql); }

  // Linhas e nomes das colunas (mesmo sem linhas). columns() existe a partir do Node 22.16.
  async consultar(sql, ...params) {
    await this.#vez();
    const st = this.#instrucao(sql);
    const linhas = st.all(...params);
    const colunas = typeof st.columns === 'function' ? st.columns().map((c) => c.name) : Object.keys(linhas[0] ?? {});
    return { colunas, linhas };
  }

  // Executa fn numa transação; dentro de outra, vira um savepoint. `desfazer`: desfaz tudo no fim
  // e devolve o resultado (validação simulada de cargas).
  async transacao(fn, { desfazer = false } = {}) {
    const minha = this.#contexto.getStore();
    if (minha && minha === this.#ativa) {
      const nome = `sp_${++this.#savepoints}`;
      this.#con.exec(`SAVEPOINT ${nome}`);
      try {
        const resultado = await fn();
        if (desfazer) this.#con.exec(`ROLLBACK TO ${nome}`);
        this.#con.exec(`RELEASE ${nome}`);
        return resultado;
      } catch (erro) {
        this.#con.exec(`ROLLBACK TO ${nome}`);
        this.#con.exec(`RELEASE ${nome}`);
        throw erro;
      }
    }
    while (this.#ativa) await this.#ativa.fim;
    let terminar;
    const token = { fim: new Promise((r) => { terminar = r; }) };
    this.#ativa = token;
    try {
      this.#con.exec('BEGIN');
      const resultado = await this.#contexto.run(token, fn);
      this.#con.exec(desfazer ? 'ROLLBACK' : 'COMMIT');
      return resultado;
    } catch (erro) {
      if (this.#con.isTransaction) this.#con.exec('ROLLBACK');
      throw erro;
    } finally {
      this.#ativa = null;
      terminar();
    }
  }

  // Cópia consistente do banco em `destino` (backup com a aplicação no ar).
  async copiarPara(destino) {
    await this.#vez();
    this.#con.exec(`VACUUM INTO '${destino.replace(/'/g, "''")}'`);
  }

  async fechar() { this.#con.close(); }
}

// Apaga a posicao_carteira do formato anterior à v2.0 (com volume_carteira_atual). Devolve quantas linhas havia
// (null se não havia tabela antiga).
function descartarPosicaoAntiga(con) {
  if (!existeTabela(con, 'posicao_carteira') || !existeColuna(con, 'posicao_carteira', 'volume_carteira_atual')) return null;
  const { n } = con.prepare('SELECT COUNT(*) AS n FROM posicao_carteira').get();
  con.exec('DROP TABLE posicao_carteira');
  return n;
}

// v1.9 → v2.0: a carteira deixa de ter associados e potencial (o tamanho vem da posição por produto) e entram os
// produtos de referência 1, 15 e 22. Registra na auditoria o que foi descartado, criado e o que ficou em conflito.
function migrarParaV7(con, posicoesDescartadas, bancoExistente) {
  con.exec('BEGIN');
  try {
    for (const coluna of ['qtd_associados_ativos', 'potencial_financeiro_estimado']) {
      if (existeColuna(con, 'carteiras', coluna)) con.exec(`ALTER TABLE carteiras DROP COLUMN ${coluna}`);
    }
    const plano = planoProdutosReferencia(con.prepare(CONSULTA_PRODUTOS_REFERENCIA).all(...CODIGOS_REFERENCIA));
    for (const [sql, params] of plano.comandos) con.prepare(sql).run(...params);
    if (plano.conflitos.length) console.warn(avisoConflitoReferencia(plano.conflitos));
    if (bancoExistente) {
      con.prepare("INSERT INTO auditoria (em, usuario, acao, detalhe) VALUES (?, 'sistema', 'MIGRACAO', ?)").run(new Date().toISOString(), JSON.stringify({
        versao: '2.0.0',
        nota: 'Posição da carteira passa a ser por produto: posições anteriores descartadas (importe a posição nova). Carteira sem associados e potencial.',
        posicoes_descartadas: posicoesDescartadas ?? 0,
        produtos_criados: plano.criados,
        produtos_nao_marcados_extra: plano.conflitos,
      }));
    }
    con.exec('COMMIT');
  } catch (erro) {
    con.exec('ROLLBACK');
    throw erro;
  }
}

// v2.0 → v2.1: a agência passa a declarar os segmentos que atende (filial_segmentos), no lugar da marcação
// "agência segmentada". Agência não segmentada: todos os segmentos (o que ela já precisava ter). Segmentada: os
// segmentos em que ela tem grupo ativo. Bancos anteriores à v1.9 (sem a coluna) contam como não segmentadas.
export const SEGMENTOS_DAS_AGENCIAS_V21 = {
  naoSegmentadas: (comColuna) => `INSERT INTO filial_segmentos (filial_id, segmento_id)
    SELECT f.id, s.id FROM filiais f, segmentos s ${comColuna ? 'WHERE f.segmentada = 0' : ''}`,
  segmentadas: `INSERT INTO filial_segmentos (filial_id, segmento_id)
    SELECT DISTINCT g.filial_id, g.segmento_id FROM grupos_carteira g JOIN filiais f ON f.id = g.filial_id
    WHERE f.segmentada = 1 AND g.status = 'ATIVO' AND g.segmento_id IS NOT NULL`,
};

function migrarParaV8(con, bancoExistente) {
  con.exec('BEGIN');
  try {
    const comColuna = existeColuna(con, 'filiais', 'segmentada');
    let ligacoes = 0;
    if (bancoExistente && !con.prepare('SELECT 1 FROM filial_segmentos LIMIT 1').get()) {
      ligacoes += Number(con.prepare(SEGMENTOS_DAS_AGENCIAS_V21.naoSegmentadas(comColuna)).run().changes);
      if (comColuna) ligacoes += Number(con.prepare(SEGMENTOS_DAS_AGENCIAS_V21.segmentadas).run().changes);
    }
    if (comColuna) con.exec('ALTER TABLE filiais DROP COLUMN segmentada');
    if (bancoExistente) {
      con.prepare("INSERT INTO auditoria (em, usuario, acao, detalhe) VALUES (?, 'sistema', 'MIGRACAO', ?)").run(new Date().toISOString(), JSON.stringify({
        versao: '2.1.0',
        nota: 'A agência passa a declarar os segmentos que atende (no lugar de "agência segmentada"); segmento pode ser administrativo.',
        segmentos_vinculados: ligacoes,
      }));
    }
    con.exec('COMMIT');
  } catch (erro) {
    con.exec('ROLLBACK');
    throw erro;
  }
}

// v2.2: a trava de alçada passa do ciclo para o produto. Todo produto continua com a trava (respeita_alcada = 1,
// padrão da coluna) e recebe o percentual do ciclo mais recente; nada muda até o planejamento editar o cadastro.
// Também usada pelo MySQL (src/db-mysql.js).
export const ALCADA_DOS_PRODUTOS_V22 = {
  ciclos: 'SELECT ano, percentual_max_variacao_gn_bp AS bp FROM ciclos ORDER BY ano DESC',
  copiar: 'UPDATE produtos SET respeita_alcada = 1, percentual_alcada_bp = ?',
  nota: 'A trava de alçada passa a ser por produto (cadastro do produto): todos os produtos continuam com a trava, com o percentual do ciclo mais recente.',
};

function migrarParaV9(con, bancoExistente) {
  if (!bancoExistente) return;
  con.exec('BEGIN');
  try {
    const ciclos = con.prepare(ALCADA_DOS_PRODUTOS_V22.ciclos).all();
    let produtos = 0;
    if (ciclos.length) produtos = Number(con.prepare(ALCADA_DOS_PRODUTOS_V22.copiar).run(ciclos[0].bp).changes);
    con.prepare("INSERT INTO auditoria (em, usuario, acao, detalhe) VALUES (?, 'sistema', 'MIGRACAO', ?)").run(new Date().toISOString(), JSON.stringify({
      versao: '2.2.0',
      nota: ALCADA_DOS_PRODUTOS_V22.nota,
      percentual_bp: ciclos[0]?.bp ?? 1500,
      percentual_por_ciclo: Object.fromEntries(ciclos.map((c) => [c.ano, c.bp])),
      produtos,
    }));
    con.exec('COMMIT');
  } catch (erro) {
    con.exec('ROLLBACK');
    throw erro;
  }
}

// v2.3: a versão de uma distribuição pode começar em janeiro (ajuste na janela de janeiro); a CHECK de
// distribuicao_versoes.mes_inicio era 2–12. O SQLite não altera CHECK: a tabela é recriada (nenhuma tabela a referencia).
function migrarParaV10(con) {
  const sql = con.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'distribuicao_versoes'").get()?.sql ?? '';
  if (!sql.includes('BETWEEN 2 AND 12')) return;
  con.exec('BEGIN');
  try {
    con.exec(`CREATE TABLE distribuicao_versoes_v10 (${sql.slice(sql.indexOf('(') + 1).replace('BETWEEN 2 AND 12', 'BETWEEN 1 AND 12')}`);
    con.exec('INSERT INTO distribuicao_versoes_v10 SELECT * FROM distribuicao_versoes');
    con.exec('DROP TABLE distribuicao_versoes');
    con.exec('ALTER TABLE distribuicao_versoes_v10 RENAME TO distribuicao_versoes');
    con.exec('COMMIT');
  } catch (erro) {
    con.exec('ROLLBACK');
    throw erro;
  }
}

// v2.4: a agência pode validar a própria distribuição (validado_pela = AGENCIA). As validações anteriores foram todas do
// GRD (ou do administrador no papel dele). Mesmo SQL no MySQL (src/db-mysql.js).
export const ORIGEM_VALIDACAO_V24 = "UPDATE fluxo_filial SET validado_pela = 'GRD' WHERE status = 'VALIDADA' AND validado_pela IS NULL";

export function abrirSqlite(arquivo) {
  if (arquivo !== ':memory:') fs.mkdirSync(path.dirname(arquivo), { recursive: true });
  const con = new DatabaseSync(arquivo);
  // Espera o outro processo (ex.: metas-admin com o serviço no ar) em vez de falhar com "database is locked".
  con.exec('PRAGMA busy_timeout = 5000');
  const versao = con.prepare('PRAGMA user_version').get().user_version;
  // v2.0: a posição passou a ser por produto, sem correspondência com a antiga (associados, volume e índice por
  // carteira). As posições antigas são descartadas antes de qualquer CREATE (o SCHEMA cria a tabela nova).
  const posicoesDescartadas = descartarPosicaoAntiga(con);
  const bancoExistente = existeTabela(con, 'carteiras');
  if (versao < VERSAO_ESQUEMA && existeTabela(con, 'carteiras') && existeColuna(con, 'carteiras', 'gerente_id')) {
    migrarColunas(con);
    migrarParaV2(con);
  }
  con.exec('PRAGMA foreign_keys = ON;');
  con.exec(SCHEMA);
  migrarColunas(con);
  // Índices das colunas de COLUNAS_NOVAS: só depois de elas existirem num banco antigo.
  con.exec(`CREATE INDEX IF NOT EXISTS ix_grupos_assistente ON grupos_carteira(assistente_id);
    CREATE INDEX IF NOT EXISTS ix_grupos_promotor ON grupos_carteira(promotor_id);`);
  if (con.prepare('PRAGMA user_version').get().user_version < 3) {
    const ts = new Date().toISOString();
    for (const sql of HISTORICO_INICIAL_V16) con.prepare(sql).run(INICIO_DESCONHECIDO, ts);
  }
  if (con.prepare('PRAGMA user_version').get().user_version < 7) migrarParaV7(con, posicoesDescartadas, bancoExistente);
  if (con.prepare('PRAGMA user_version').get().user_version < 8) migrarParaV8(con, bancoExistente);
  if (con.prepare('PRAGMA user_version').get().user_version < 9) migrarParaV9(con, bancoExistente);
  if (con.prepare('PRAGMA user_version').get().user_version < 10) migrarParaV10(con);
  if (con.prepare('PRAGMA user_version').get().user_version < 11) con.exec(ORIGEM_VALIDACAO_V24);
  con.exec(`PRAGMA user_version = ${VERSAO_ESQUEMA}`);
  return new BancoSqlite(con, arquivo);
}
