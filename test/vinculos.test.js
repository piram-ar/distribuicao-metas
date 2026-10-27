import { test } from 'node:test';
import assert from 'node:assert/strict';
import { abrirBanco } from '../src/db.js';
import { popularSeed, garantirUsuariosExemplo, ANO_CICLO_EXEMPLO as ANO } from '../src/seed.js';
import * as cadastros from '../src/cadastros.js';
import * as mesa from '../src/mesa.js';
import * as acesso from '../src/acesso.js';
import { historicoVinculos, definirAgenciasDoGrd, registrarVinculo, hoje } from '../src/vinculos.js';
import { exportar } from '../src/exportacao.js';
import { bancoVazio, MYSQL } from './apoio.js';

async function novoBanco() {
  const db = await bancoVazio();
  await popularSeed(db);
  await garantirUsuariosExemplo(db);
  return db;
}

const um = (db, sql, ...p) => db.get(sql, ...p);
const grupo = (db, nome) => um(db, 'SELECT * FROM grupos_carteira WHERE nome = ?', nome);
const carteira = (db, codigo) => um(db, 'SELECT * FROM carteiras WHERE codigo_carteira = ?', codigo);
const vigentes = (db, tabela, coluna, id) => db.all(`SELECT * FROM ${tabela} WHERE ${coluna} = ? ORDER BY inicio`, id);

test('grupo de carteira: a seleção de carteiras gera o vínculo com datas e a sugestão fica desatualizada', async () => {
  const db = await novoBanco();
  const centro = await grupo(db, 'Varejo Urbano Centro');
  const universitario = await grupo(db, 'Varejo Universitário');
  const ids = async (codigos) => {
    const lista = [];
    for (const c of codigos) lista.push((await carteira(db, c)).id);
    return lista;
  };

  // Abre a mesa antes da mudança para gerar a sugestão.
  const par = (await mesa.resumoFilial(db, ANO, centro.filial_id)).pares.find((p) => p.segmento_codigo === 'PF-VAR' && p.produto_codigo === 'CRED-PES');
  // A carteira nova entra no grupo e a C0101-03 é transferida do grupo universitário.
  const r = await cadastros.atualizar(db, 'grupos_carteira', centro.id,
    { ...centro, carteiras: await ids(['C0101-01', 'C0101-02', 'C0101-03', 'C0101-09']), vigencia: '01/10/2026' }, { usuario: 'master' });
  assert.equal(r.nome, 'Varejo Urbano Centro');
  assert.equal((await carteira(db, 'C0101-03')).grupo_carteira_id, centro.id);
  const historico03 = await vigentes(db, 'vinculos_carteira_grupo', 'carteira_id', (await carteira(db, 'C0101-03')).id);
  assert.deepEqual(historico03.map((v) => [v.grupo_carteira_id, v.inicio, v.fim]), [
    [universitario.id, '2024-10-01', '2026-10-01'],
    [centro.id, '2026-10-01', null],
  ]);
  assert.equal(historico03[1].registrado_por, 'master');

  // O grupo universitário ficou sem carteiras: sai da distribuição; a sugestão aponta a mudança.
  const resumo = await mesa.resumoFilial(db, ANO, centro.filial_id);
  assert.ok(resumo.pares.find((p) => p.segmento_id === par.segmento_id && p.produto_id === par.produto_id).desatualizada);
  assert.ok(resumo.pendencias.some((p) => /estrutura de grupos/.test(p)));
  const regerada = await mesa.regerarDistribuicao(db, ANO, centro.filial_id, par.segmento_id, par.produto_id);
  assert.deepEqual(regerada.itens.map((i) => i.grupo_nome), ['Varejo Urbano Centro']);
  assert.equal(regerada.itens[0].carteiras.length, 4);

  // Carteira de outro segmento não entra; vigência anterior ao vínculo atual é recusada.
  const outroSegmento = await ids(['C0101-04']);
  await assert.rejects(cadastros.atualizar(db, 'grupos_carteira', centro.id, { ...centro, carteiras: outroSegmento }), /outro segmento/);
  await assert.rejects(cadastros.atualizar(db, 'grupos_carteira', centro.id, { ...centro, carteiras: [], vigencia: '2026-09-01' }), /anterior/);
  await assert.rejects(cadastros.atualizar(db, 'grupos_carteira', centro.id, { ...centro, vigencia: '2999-01-01' }), /futura/);
  // Grupo com carteiras não pode ser inativado.
  await assert.rejects(cadastros.alterarStatus(db, 'grupos_carteira', centro.id, 'INATIVO'), /contém/);
});

test('troca de gerente do grupo fica no histórico e a correção no mesmo dia substitui o vínculo', async () => {
  const db = await novoBanco();
  const g = await grupo(db, 'Agro Centro');
  const carla = await um(db, "SELECT * FROM gerentes WHERE matricula = '10589'");
  const ana = await um(db, "SELECT * FROM gerentes WHERE matricula = '10234'");
  const bruno = await um(db, "SELECT * FROM gerentes WHERE matricula = '10457'");
  await cadastros.atualizar(db, 'grupos_carteira', g.id, { ...g, gerente_id: ana.id });
  await cadastros.atualizar(db, 'grupos_carteira', g.id, { ...g, gerente_id: bruno.id }); // corrigido no mesmo dia
  const h = await vigentes(db, 'vinculos_grupo_gerente', 'grupo_carteira_id', g.id);
  assert.deepEqual(h.map((v) => [v.gerente_id, v.fim]), [[carla.id, hoje()], [bruno.id, null]]);
  assert.equal((await grupo(db, 'Agro Centro')).gerente_id, bruno.id);
  // Gerente de outra agência não assume o grupo; gerente com grupos não é inativado.
  const diego = await um(db, "SELECT * FROM gerentes WHERE matricula = '20113'");
  await assert.rejects(cadastros.atualizar(db, 'grupos_carteira', g.id, { ...g, gerente_id: diego.id }), /outra agência/);
  await assert.rejects(cadastros.alterarStatus(db, 'gerentes', bruno.id, 'INATIVO'), /conduz/);
  // O histórico aparece nos dois lados: no grupo e na gerente que saiu.
  assert.ok((await historicoVinculos(db, 'grupos_carteira', g.id)).some((l) => l.tipo === 'grupo_gerente' && /Carla/.test(l.relacionado)));
  assert.ok((await historicoVinculos(db, 'gerentes', carla.id)).some((l) => l.relacionado === 'Agro Centro' && l.fim === hoje()));
});

test('GRD: transferência de agências muda o escopo do usuário e preserva o histórico', async () => {
  const db = await novoBanco();
  const oeste = await um(db, "SELECT * FROM grds WHERE matricula = '30101'");
  const norte = await um(db, "SELECT * FROM grds WHERE matricula = '30102'");
  const f2 = await um(db, "SELECT * FROM filiais WHERE codigo_filial = '0102'");
  const f1 = await um(db, "SELECT id FROM filiais WHERE codigo_filial = '0101'");
  const usuarioGrd = async () => acesso.obterUsuario(db, (await um(db, "SELECT id FROM usuarios WHERE login = 'grd@exemplo.coop'")).id);
  assert.equal((await usuarioGrd()).filiais.length, 2);

  await assert.rejects(cadastros.alterarStatus(db, 'grds', oeste.id, 'INATIVO'), /Transfira as agências/);
  const r = await definirAgenciasDoGrd(db, norte.id, [f2.id], { inicio: '2026-10-15', usuario: 'master' });
  assert.deepEqual(r, { incluidas: 1, removidas: 0 });
  assert.deepEqual((await usuarioGrd()).filiais, [f1.id]);
  assert.ok(!acesso.filiaisPermitidas(await usuarioGrd()).has(f2.id));
  assert.deepEqual((await vigentes(db, 'vinculos_filial_grd', 'filial_id', f2.id)).map((v) => [v.grd_id, v.inicio, v.fim]), [
    [oeste.id, '2024-10-01', '2026-10-15'],
    [norte.id, '2026-10-15', null],
  ]);
  // Usuário GRD precisa apontar para um cadastro de GRD.
  await assert.rejects(acesso.criarUsuario(db, { login: 'novo.grd@coop.com.br', nome: 'Novo', perfil: 'GRD' }), /cadastro de GRD/);
  const novo = await acesso.criarUsuario(db, { login: 'luciana@coop.com.br', nome: 'Luciana', perfil: 'GRD', grd_id: norte.id });
  assert.deepEqual(novo.filiais, [f2.id]);
});

test('exportação atribui o realizado ao grupo e ao gerente vigentes em cada mês', async () => {
  const db = await novoBanco();
  const c03 = await carteira(db, 'C0101-03');
  const centro = await grupo(db, 'Varejo Urbano Centro');
  // A carteira C0101-03 passa ao grupo Centro a partir de 01/09/2025.
  await registrarVinculo(db, 'carteira_grupo', c03.id, centro.id, { inicio: '2025-09-01' });
  const { colunas, linhas } = await exportar(db, 'realizado_grupo_mes');
  const col = (nome) => colunas.indexOf(nome);
  const de = (anoMes, nomeGrupo) => linhas.find((l) => l[col('ano_mes')] === anoMes && l[col('grupo')] === nomeGrupo && l[col('codigo_produto')] === 'CRED-PES');
  assert.equal(de('2025-08', 'Varejo Universitário')[col('carteiras')], 1);
  assert.equal(de('2025-09', 'Varejo Universitário'), undefined);
  assert.equal(de('2025-09', 'Varejo Urbano Centro')[col('carteiras')], 3);
  assert.equal(de('2025-09', 'Varejo Urbano Centro')[col('gerente')], 'Ana Ribeiro');
  assert.equal(typeof de('2025-09', 'Varejo Urbano Centro')[col('valor_realizado')], 'number');

  const metas = await exportar(db, 'metas_grupo_mes', { ano: ANO });
  assert.equal(metas.linhas.length, 0); // nenhuma mesa aberta ainda
  assert.ok(metas.colunas.includes('meta_ajustada'));
  await mesa.resumoFilial(db, ANO, centro.filial_id);
  assert.ok((await exportar(db, 'metas_grupo_mes', { ano: ANO })).linhas.length > 0);
  for (const tipo of ['vinculos_carteira_grupo', 'vinculos_grupo_gerente', 'vinculos_agencia_grd']) assert.ok((await exportar(db, tipo)).linhas.length > 0, tipo);
});

// Esquema da v1.1 (só as tabelas que mudaram): a migração reconstrói e preserva os dados.
const ESQUEMA_V11 = `
CREATE TABLE filiais (id INTEGER PRIMARY KEY, codigo_filial TEXT NOT NULL UNIQUE, nome TEXT NOT NULL, cidade_uf TEXT,
  porte TEXT CHECK (porte IN ('PEQUENO', 'MEDIO', 'GRANDE')), status TEXT NOT NULL DEFAULT 'ATIVO');
CREATE TABLE segmentos (id INTEGER PRIMARY KEY, codigo TEXT NOT NULL UNIQUE, nome TEXT NOT NULL, descricao TEXT, status TEXT NOT NULL DEFAULT 'ATIVO');
CREATE TABLE gerentes (id INTEGER PRIMARY KEY, matricula TEXT NOT NULL UNIQUE, nome TEXT NOT NULL, email TEXT,
  filial_id INTEGER NOT NULL REFERENCES filiais(id), segmento_principal_id INTEGER REFERENCES segmentos(id), status TEXT NOT NULL DEFAULT 'ATIVO');
CREATE TABLE grupos_carteira (id INTEGER PRIMARY KEY, nome TEXT NOT NULL, filial_id INTEGER NOT NULL REFERENCES filiais(id),
  segmento_id INTEGER REFERENCES segmentos(id), status TEXT NOT NULL DEFAULT 'ATIVO', UNIQUE (filial_id, nome));
CREATE INDEX ix_grupos_segmento ON grupos_carteira(segmento_id);
CREATE TABLE carteiras (id INTEGER PRIMARY KEY, codigo_carteira TEXT NOT NULL UNIQUE, nome TEXT NOT NULL,
  grupo_carteira_id INTEGER NOT NULL REFERENCES grupos_carteira(id), gerente_id INTEGER NOT NULL REFERENCES gerentes(id),
  segmento_id INTEGER NOT NULL REFERENCES segmentos(id), qtd_associados_ativos INTEGER NOT NULL DEFAULT 0,
  potencial_financeiro_estimado INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'ATIVO');
CREATE INDEX ix_carteiras_grupo ON carteiras(grupo_carteira_id);
CREATE TABLE historico_movimentacao (id INTEGER PRIMARY KEY, ano_mes TEXT NOT NULL, filial_id INTEGER NOT NULL REFERENCES filiais(id),
  carteira_id INTEGER NOT NULL REFERENCES carteiras(id), produto_id INTEGER NOT NULL, valor_realizado INTEGER NOT NULL DEFAULT 0,
  quantidade_realizada INTEGER NOT NULL DEFAULT 0, UNIQUE (ano_mes, carteira_id, produto_id));
CREATE TABLE usuarios (id INTEGER PRIMARY KEY, login TEXT NOT NULL UNIQUE COLLATE NOCASE, nome TEXT NOT NULL,
  perfil TEXT NOT NULL CHECK (perfil IN ('ADMINISTRADOR', 'PLANEJADOR_MASTER', 'PLANEJADOR_AGENCIA')),
  status TEXT NOT NULL DEFAULT 'ATIVO', entra_oid TEXT UNIQUE, ultimo_acesso TEXT, criado_em TEXT NOT NULL, atualizado_em TEXT);
CREATE TABLE usuario_filiais (usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  filial_id INTEGER NOT NULL REFERENCES filiais(id) ON DELETE CASCADE, PRIMARY KEY (usuario_id, filial_id));
CREATE TABLE homologacoes (id INTEGER PRIMARY KEY, ano_ciclo INTEGER NOT NULL, filial_id INTEGER NOT NULL, homologado_em TEXT NOT NULL, homologado_por TEXT);
CREATE TABLE import_logs (id INTEGER PRIMARY KEY, tipo TEXT NOT NULL, arquivo TEXT, criado_em TEXT NOT NULL, total_linhas INTEGER NOT NULL,
  linhas_importadas INTEGER NOT NULL, linhas_com_erro INTEGER NOT NULL, erros_json TEXT NOT NULL DEFAULT '[]', avisos_json TEXT NOT NULL DEFAULT '[]');
INSERT INTO filiais VALUES (1, '0101', 'Centro', 'Cascavel/PR', 'GRANDE', 'ATIVO');
INSERT INTO segmentos VALUES (1, 'PF', 'PF Varejo', NULL, 'ATIVO');
INSERT INTO gerentes VALUES (1, '10', 'Ana', NULL, 1, 1, 'ATIVO'), (2, '11', 'Bruno', NULL, 1, 1, 'ATIVO');
INSERT INTO grupos_carteira VALUES (1, 'Varejo', 1, NULL, 'ATIVO');
INSERT INTO carteiras VALUES (1, 'C1', 'Um', 1, 1, 1, 10, 0, 'ATIVO'), (2, 'C2', 'Dois', 1, 1, 1, 10, 0, 'ATIVO'), (3, 'C3', 'Três', 1, 2, 1, 10, 0, 'ATIVO');
INSERT INTO historico_movimentacao VALUES (1, '2026-01', 1, 3, 1, 500, 0);
INSERT INTO usuarios VALUES (1, 'admin@coop.com.br', 'Admin', 'ADMINISTRADOR', 'ATIVO', 'oid-1', NULL, '2026-01-01', NULL);
INSERT INTO usuario_filiais VALUES (1, 1);
INSERT INTO homologacoes VALUES (1, 2027, 1, '2026-10-01', 'agencia');
`;

test('migração de um banco SQLite da v1.1 para o modelo por grupo de carteira', { skip: MYSQL ? 'migração só existe no SQLite' : false }, async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const arquivo = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'metas-')), 'v11.db');
  const antigo = new DatabaseSync(arquivo);
  antigo.exec(ESQUEMA_V11);
  antigo.close();

  const db = await abrirBanco(arquivo);
  assert.equal((await um(db, 'PRAGMA user_version')).user_version, 2);
  const g = await um(db, 'SELECT * FROM grupos_carteira WHERE id = 1');
  assert.equal(g.gerente_id, 1); // o gerente mais frequente nas carteiras do grupo
  assert.equal(g.segmento_id, 1); // preenchido pelo segmento único das carteiras
  assert.equal((await um(db, 'SELECT filial_id FROM carteiras WHERE id = 3')).filial_id, 1);
  assert.equal((await um(db, 'SELECT porte FROM filiais WHERE id = 1')).porte, null);
  assert.equal((await um(db, 'SELECT COUNT(*) AS n FROM vinculos_carteira_grupo')).n, 3);
  assert.equal((await um(db, 'SELECT entra_oid FROM usuarios WHERE id = 1')).entra_oid, 'oid-1');
  assert.equal((await um(db, 'SELECT COUNT(*) AS n FROM usuario_filiais')).n, 1);
  assert.equal((await um(db, 'SELECT COUNT(*) AS n FROM historico_movimentacao')).n, 1);
  assert.ok(!(await um(db, "SELECT 1 AS x FROM sqlite_master WHERE name IN ('homologacoes', 'carteiras_v1')")));
  assert.ok(await um(db, "SELECT 1 AS x FROM sqlite_master WHERE type = 'index' AND name = 'ix_carteiras_grupo' AND tbl_name = 'carteiras'"));
  const nota = JSON.parse((await um(db, "SELECT detalhe FROM auditoria WHERE acao = 'MIGRACAO'")).detalhe);
  assert.equal(nota.carteiras_com_gerente_diferente_do_grupo, 1);
  // Reabrir não migra de novo e as FKs continuam íntegras.
  await db.fechar();
  const deNovo = await abrirBanco(arquivo);
  assert.equal((await deNovo.all('PRAGMA foreign_key_check')).length, 0);
  assert.equal((await um(deNovo, "SELECT COUNT(*) AS n FROM auditoria WHERE acao = 'MIGRACAO'")).n, 1);
  await deNovo.fechar();
});
