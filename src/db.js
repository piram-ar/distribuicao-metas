import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

// Valores monetários e quantidades: INTEGER escalado por 100 (ver shared/numeros.js).
// Percentuais de parâmetro: INTEGER em basis points (1500 = 15,00%).
const SCHEMA = `
CREATE TABLE IF NOT EXISTS filiais (
  id            INTEGER PRIMARY KEY,
  codigo_filial TEXT NOT NULL UNIQUE,
  nome          TEXT NOT NULL,
  cidade_uf     TEXT,
  porte         TEXT CHECK (porte IN ('PEQUENO', 'MEDIO', 'GRANDE')),
  status        TEXT NOT NULL DEFAULT 'ATIVO' CHECK (status IN ('ATIVO', 'INATIVO'))
);

CREATE TABLE IF NOT EXISTS segmentos (
  id        INTEGER PRIMARY KEY,
  codigo    TEXT NOT NULL UNIQUE,
  nome      TEXT NOT NULL,
  descricao TEXT,
  status    TEXT NOT NULL DEFAULT 'ATIVO' CHECK (status IN ('ATIVO', 'INATIVO'))
);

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

CREATE TABLE IF NOT EXISTS grupos_carteira (
  id          INTEGER PRIMARY KEY,
  nome        TEXT NOT NULL,
  filial_id   INTEGER NOT NULL REFERENCES filiais(id) ON DELETE RESTRICT,
  segmento_id INTEGER REFERENCES segmentos(id) ON DELETE RESTRICT,
  status      TEXT NOT NULL DEFAULT 'ATIVO' CHECK (status IN ('ATIVO', 'INATIVO')),
  UNIQUE (filial_id, nome)
);
CREATE INDEX IF NOT EXISTS ix_grupos_segmento ON grupos_carteira(segmento_id);

CREATE TABLE IF NOT EXISTS carteiras (
  id                            INTEGER PRIMARY KEY,
  codigo_carteira               TEXT NOT NULL UNIQUE,
  nome                          TEXT NOT NULL,
  grupo_carteira_id             INTEGER NOT NULL REFERENCES grupos_carteira(id) ON DELETE RESTRICT,
  gerente_id                    INTEGER NOT NULL REFERENCES gerentes(id) ON DELETE RESTRICT,
  segmento_id                   INTEGER NOT NULL REFERENCES segmentos(id) ON DELETE RESTRICT,
  qtd_associados_ativos         INTEGER NOT NULL DEFAULT 0 CHECK (qtd_associados_ativos >= 0),
  potencial_financeiro_estimado INTEGER NOT NULL DEFAULT 0,
  status                        TEXT NOT NULL DEFAULT 'ATIVO' CHECK (status IN ('ATIVO', 'INATIVO'))
);
CREATE INDEX IF NOT EXISTS ix_carteiras_grupo ON carteiras(grupo_carteira_id);
CREATE INDEX IF NOT EXISTS ix_carteiras_gerente ON carteiras(gerente_id);
CREATE INDEX IF NOT EXISTS ix_carteiras_segmento ON carteiras(segmento_id);

CREATE TABLE IF NOT EXISTS produtos (
  id              INTEGER PRIMARY KEY,
  codigo          TEXT NOT NULL UNIQUE,
  nome            TEXT NOT NULL,
  familia_produto TEXT NOT NULL CHECK (familia_produto IN ('CREDITO', 'CAPTACAO', 'SEGUROS', 'CONSORCIOS', 'CARTOES', 'OUTROS')),
  natureza_meta   TEXT NOT NULL CHECK (natureza_meta IN ('FLUXO_PRODUCAO', 'ESTOQUE_SALDO')),
  unidade_medida  TEXT NOT NULL CHECK (unidade_medida IN ('MONETARIO', 'QUANTIDADE', 'PERCENTUAL')),
  status          TEXT NOT NULL DEFAULT 'ATIVO' CHECK (status IN ('ATIVO', 'INATIVO'))
);

CREATE TABLE IF NOT EXISTS ciclos (
  id                            INTEGER PRIMARY KEY,
  ano                           INTEGER NOT NULL UNIQUE CHECK (ano BETWEEN 2000 AND 2100),
  percentual_max_variacao_gn_bp INTEGER NOT NULL DEFAULT 1500 CHECK (percentual_max_variacao_gn_bp BETWEEN 0 AND 10000),
  peso_historico_bp             INTEGER NOT NULL DEFAULT 6000 CHECK (peso_historico_bp BETWEEN 0 AND 10000),
  peso_tamanho_carteira_bp      INTEGER NOT NULL DEFAULT 4000 CHECK (peso_tamanho_carteira_bp BETWEEN 0 AND 10000),
  curva_sazonalidade            TEXT NOT NULL DEFAULT 'HISTORICA' CHECK (curva_sazonalidade IN ('HISTORICA', 'LINEAR')),
  meses_historico               INTEGER NOT NULL DEFAULT 24 CHECK (meses_historico BETWEEN 12 AND 24),
  atualizado_em                 TEXT,
  CHECK (peso_historico_bp + peso_tamanho_carteira_bp = 10000)
);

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

CREATE TABLE IF NOT EXISTS posicao_carteira (
  id                    INTEGER PRIMARY KEY,
  data_base             TEXT NOT NULL,
  carteira_id           INTEGER NOT NULL REFERENCES carteiras(id) ON DELETE RESTRICT,
  segmento_id           INTEGER NOT NULL REFERENCES segmentos(id) ON DELETE RESTRICT,
  qtd_associados        INTEGER NOT NULL CHECK (qtd_associados >= 0),
  volume_carteira_atual INTEGER NOT NULL,
  indice_inadimplencia  REAL CHECK (indice_inadimplencia IS NULL OR indice_inadimplencia BETWEEN 0 AND 1),
  UNIQUE (data_base, carteira_id)
);
CREATE INDEX IF NOT EXISTS ix_posicao_carteira ON posicao_carteira(carteira_id, data_base);

CREATE TABLE IF NOT EXISTS distribuicoes (
  id                INTEGER PRIMARY KEY,
  ano_ciclo         INTEGER NOT NULL REFERENCES ciclos(ano) ON DELETE RESTRICT,
  filial_id         INTEGER NOT NULL REFERENCES filiais(id) ON DELETE RESTRICT,
  segmento_id       INTEGER NOT NULL REFERENCES segmentos(id) ON DELETE RESTRICT,
  produto_id        INTEGER NOT NULL REFERENCES produtos(id) ON DELETE RESTRICT,
  status            TEXT NOT NULL DEFAULT 'RASCUNHO' CHECK (status IN ('RASCUNHO', 'HOMOLOGADA')),
  meta_anual_base   INTEGER NOT NULL,
  parametros_json   TEXT NOT NULL,
  sazonalidade_json TEXT NOT NULL,
  observacoes_json  TEXT NOT NULL DEFAULT '[]',
  gerada_em         TEXT NOT NULL,
  atualizada_em     TEXT,
  UNIQUE (ano_ciclo, filial_id, segmento_id, produto_id)
);

CREATE TABLE IF NOT EXISTS distribuicao_itens (
  id                  INTEGER PRIMARY KEY,
  distribuicao_id     INTEGER NOT NULL REFERENCES distribuicoes(id) ON DELETE CASCADE,
  carteira_id         INTEGER NOT NULL REFERENCES carteiras(id) ON DELETE RESTRICT,
  gerente_id          INTEGER NOT NULL REFERENCES gerentes(id) ON DELETE RESTRICT,
  share_historico     REAL NOT NULL,
  share_tamanho       REAL NOT NULL,
  share_final         REAL NOT NULL,
  realizado_12m       INTEGER NOT NULL DEFAULT 0,
  meta_sugerida_anual INTEGER NOT NULL,
  UNIQUE (distribuicao_id, carteira_id)
);
CREATE INDEX IF NOT EXISTS ix_itens_carteira ON distribuicao_itens(carteira_id);

CREATE TABLE IF NOT EXISTS distribuicao_mensal (
  item_id        INTEGER NOT NULL REFERENCES distribuicao_itens(id) ON DELETE CASCADE,
  mes            INTEGER NOT NULL CHECK (mes BETWEEN 1 AND 12),
  valor_sugerido INTEGER NOT NULL,
  valor_ajustado INTEGER NOT NULL,
  PRIMARY KEY (item_id, mes)
);

CREATE TABLE IF NOT EXISTS homologacoes (
  id             INTEGER PRIMARY KEY,
  ano_ciclo      INTEGER NOT NULL REFERENCES ciclos(ano) ON DELETE RESTRICT,
  filial_id      INTEGER NOT NULL REFERENCES filiais(id) ON DELETE RESTRICT,
  homologado_em  TEXT NOT NULL,
  homologado_por TEXT,
  UNIQUE (ano_ciclo, filial_id)
);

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

-- Acesso: a identidade vem do Microsoft Entra ID; perfil e filiais são definidos aqui.
CREATE TABLE IF NOT EXISTS usuarios (
  id            INTEGER PRIMARY KEY,
  login         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  nome          TEXT NOT NULL,
  perfil        TEXT NOT NULL CHECK (perfil IN ('ADMINISTRADOR', 'PLANEJADOR_MASTER', 'PLANEJADOR_AGENCIA')),
  status        TEXT NOT NULL DEFAULT 'ATIVO' CHECK (status IN ('ATIVO', 'INATIVO')),
  entra_oid     TEXT UNIQUE,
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
`;

// Colunas incluídas após a versão 1.0.0: bancos existentes recebem ALTER TABLE.
const COLUNAS_NOVAS = [
  ['homologacoes', 'homologado_por', 'TEXT'],
  ['import_logs', 'usuario', 'TEXT'],
];

function migrar(db) {
  for (const [tabela, coluna, tipo] of COLUNAS_NOVAS) {
    const existe = db.prepare(`SELECT 1 FROM pragma_table_info('${tabela}') WHERE name = ?`).get(coluna);
    if (!existe) db.exec(`ALTER TABLE ${tabela} ADD COLUMN ${coluna} ${tipo}`);
  }
}

export function abrirBanco(arquivo) {
  fs.mkdirSync(path.dirname(arquivo), { recursive: true });
  const db = new DatabaseSync(arquivo);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  migrar(db);
  return db;
}

export function transacao(db, fn) {
  db.exec('BEGIN');
  try {
    const resultado = fn();
    db.exec('COMMIT');
    return resultado;
  } catch (erro) {
    db.exec('ROLLBACK');
    throw erro;
  }
}
