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

  // Vigência anterior ao vínculo atual é recusada.
  await assert.rejects(cadastros.atualizar(db, 'grupos_carteira', centro.id, { ...centro, carteiras: [], carteira_principal_id: null, vigencia: '2026-09-01' }), /anterior/);
  await assert.rejects(cadastros.atualizar(db, 'grupos_carteira', centro.id, { ...centro, vigencia: '2999-01-01' }), /futura/);
  // Grupo com carteiras não pode ser inativado.
  await assert.rejects(cadastros.alterarStatus(db, 'grupos_carteira', centro.id, 'INATIVO'), /contém/);
});

test('o segmento só qualifica: carteiras e responsáveis de outro segmento entram no grupo, e a meta segue o segmento do grupo', async () => {
  const db = await novoBanco();
  const varejo = await grupo(db, 'Varejo Urbano Centro'); // PF
  const universitario = await grupo(db, 'Varejo Universitário'); // PF
  const pj = await um(db, "SELECT id FROM segmentos WHERE codigo = 'PJ-MIC'");
  const agro = await um(db, "SELECT id FROM segmentos WHERE codigo = 'AGRO'");
  const par = (await mesa.resumoFilial(db, ANO, varejo.filial_id)).pares.find((p) => p.segmento_codigo === 'PF-VAR' && p.produto_codigo === 'CRED-PES');
  const [c1, c2, servicos, comercio] = await Promise.all(['C0101-01', 'C0101-02', 'C0101-05', 'C0101-04'].map((c) => carteira(db, c)));

  // Carteira PJ entra num grupo PF pela seleção do grupo e pelo cadastro da carteira.
  await cadastros.atualizar(db, 'grupos_carteira', varejo.id, { ...varejo, carteiras: [c1.id, c2.id, servicos.id] });
  await cadastros.atualizar(db, 'carteiras', comercio.id, { ...comercio, grupo_carteira_id: varejo.id });
  assert.equal((await carteira(db, 'C0101-05')).grupo_carteira_id, varejo.id);
  assert.equal((await carteira(db, 'C0101-04')).grupo_carteira_id, varejo.id);
  assert.equal((await carteira(db, 'C0101-04')).segmento_id, pj.id); // a carteira mantém o próprio segmento

  // Grupo PF com gerente de agro; a carteira e o grupo mudam de segmento sem amarrar um ao outro.
  const carla = await um(db, "SELECT id FROM gerentes WHERE matricula = '10589'");
  await cadastros.atualizar(db, 'grupos_carteira', varejo.id, { ...await grupo(db, 'Varejo Urbano Centro'), gerente_id: carla.id });
  assert.equal((await grupo(db, 'Varejo Urbano Centro')).gerente_id, carla.id);
  await cadastros.atualizar(db, 'carteiras', c1.id, { ...c1, segmento_id: agro.id });
  await cadastros.atualizar(db, 'grupos_carteira', universitario.id, { ...universitario, segmento_id: pj.id });

  // A meta PF vai para os grupos PF, com todas as carteiras que eles têm hoje, de qualquer segmento.
  const dist = await mesa.regerarDistribuicao(db, ANO, varejo.filial_id, par.segmento_id, par.produto_id);
  assert.deepEqual(dist.itens.map((i) => i.grupo_nome), ['Varejo Urbano Centro']);
  assert.equal(dist.itens[0].carteiras.length, 4);
});

test('agência atende segmentos: cada um exige grupo ativo com carteira ativa; administrativo nunca; a pendência impede enviar e validar', async () => {
  const db = await novoBanco();
  const f1 = await um(db, "SELECT * FROM filiais WHERE codigo_filial = '0101'");
  const f2 = await um(db, "SELECT * FROM filiais WHERE codigo_filial = '0102'");
  const lista = async (id) => (await cadastros.listar(db, 'filiais')).find((f) => f.id === id).segmentos;
  assert.deepEqual((await cadastros.pendenciasEstrutura(db)).segmentos_sem_grupo, []);

  // Segmento novo não é exigido até a agência passar a atendê-lo.
  const novo = await cadastros.criar(db, 'segmentos', { codigo: 'PF-AR', nome: 'PF Alta Renda' });
  assert.deepEqual((await cadastros.pendenciasEstrutura(db)).segmentos_sem_grupo, []);
  await cadastros.atualizar(db, 'filiais', f1.id, { ...f1, segmentos: [...(await lista(f1.id)), novo.id] });
  await cadastros.atualizar(db, 'filiais', f2.id, { ...f2, segmentos: [...(await lista(f2.id)), novo.id] });
  const faltam = (await cadastros.pendenciasEstrutura(db)).segmentos_sem_grupo;
  assert.deepEqual(faltam.map((l) => [l.codigo_filial, l.segmento_nome]), [['0101', 'PF Alta Renda'], ['0102', 'PF Alta Renda']]);
  assert.equal((await cadastros.pendenciasEstrutura(db, new Set([f1.id]))).segmentos_sem_grupo.length, 1);

  const bloqueada = await mesa.resumoFilial(db, ANO, f1.id);
  assert.ok(bloqueada.pendencias.some((p) => /PF Alta Renda: a agência não tem grupo/.test(p)));
  assert.equal(bloqueada.pode_enviar, false);
  assert.equal(bloqueada.pode_validar, false);
  await assert.rejects(mesa.validarFilial(db, ANO, f1.id), /pendências/);

  // Retirar o segmento da agência tira a exigência.
  await cadastros.atualizar(db, 'filiais', f1.id, { ...f1, segmentos: (await lista(f1.id)).filter((s) => s !== novo.id) });
  assert.deepEqual((await cadastros.pendenciasEstrutura(db)).segmentos_sem_grupo.map((l) => l.codigo_filial), ['0102']);
  assert.ok(!(await mesa.resumoFilial(db, ANO, f1.id)).pendencias.some((p) => /não tem grupo ativo com carteira ativa/.test(p)));

  // O grupo só nasce em segmento atendido pela agência (ou administrativo).
  await assert.rejects(cadastros.criar(db, 'grupos_carteira', { nome: 'Alta Renda Centro', filial_id: f1.id, segmento_id: novo.id }), /não atende o segmento PF-AR/);
  const adm = await um(db, "SELECT id FROM segmentos WHERE codigo = 'ADM'");
  await cadastros.criar(db, 'grupos_carteira', { nome: 'Cobrança Centro', filial_id: f1.id, segmento_id: adm.id });
  // Segmento administrativo não entra na lista da agência.
  await assert.rejects(cadastros.atualizar(db, 'filiais', f1.id, { ...f1, segmentos: [...(await lista(f1.id)), adm.id] }), /administrativo/);

  // Só conta grupo ativo com carteira ativa.
  const grupoNovo = await cadastros.criar(db, 'grupos_carteira', { nome: 'Alta Renda Vale', filial_id: f2.id, segmento_id: novo.id });
  assert.equal((await cadastros.pendenciasEstrutura(db)).segmentos_sem_grupo.length, 1);
  const pf = await um(db, "SELECT id FROM segmentos WHERE codigo = 'PF-VAR'");
  const nova = await cadastros.criar(db, 'carteiras', { codigo_carteira: 'C0102-09', nome: 'Alta Renda I', filial_id: f2.id, segmento_id: pf.id, grupo_carteira_id: grupoNovo.id });
  assert.deepEqual((await cadastros.pendenciasEstrutura(db)).segmentos_sem_grupo, []);
  await cadastros.alterarStatus(db, 'carteiras', nova.id, 'INATIVO');
  assert.equal((await cadastros.pendenciasEstrutura(db)).segmentos_sem_grupo.length, 1);

  // Segmento com grupo ativo na agência não sai da lista dela.
  await assert.rejects(cadastros.atualizar(db, 'filiais', f2.id, { ...f2, segmentos: (await lista(f2.id)).filter((s) => s !== novo.id) }), /grupo\(s\) de carteira ativo/);

  // Marcar o segmento como administrativo o tira das agências (e da exigência); desmarcar devolve às que têm grupo nele.
  const seg = await um(db, 'SELECT * FROM segmentos WHERE id = ?', novo.id);
  await cadastros.atualizar(db, 'segmentos', novo.id, { ...seg, administrativo: 1 });
  assert.ok(!(await lista(f2.id)).includes(novo.id));
  assert.deepEqual((await cadastros.pendenciasEstrutura(db)).segmentos_sem_grupo, []);
  await cadastros.atualizar(db, 'segmentos', novo.id, { ...seg, administrativo: 0 });
  assert.ok((await lista(f2.id)).includes(novo.id));
  assert.ok(!(await lista(f1.id)).includes(novo.id));

  // Na importação: códigos separados por vírgula (ou ponto e vírgula).
  let r = await cadastros.importarCadastro(db, 'filiais', [{ _linha: 2, codigo_filial: '0101', codigos_segmentos: 'PF-VAR, AGRO' }], { simular: false });
  assert.equal(r.linhas_com_erro, 1, 'a 0101 tem grupo ativo PJ-MIC');
  assert.match(r.erros[0].mensagem, /PJ-MIC/);
  r = await cadastros.importarCadastro(db, 'filiais', [{ _linha: 2, codigo_filial: '0101', codigos_segmentos: 'PF-VAR,PJ-MIC;AGRO,PF-AR' }], { simular: false });
  assert.equal(r.atualizadas, 1, JSON.stringify(r.erros));
  assert.ok((await lista(f1.id)).includes(novo.id));
});

test('grupo de carteira: a carteira principal é opcional, única e sempre do grupo', async () => {
  const db = await novoBanco();
  const centro = await grupo(db, 'Varejo Urbano Centro');
  const [c01, c02, c03, c09] = [await carteira(db, 'C0101-01'), await carteira(db, 'C0101-02'), await carteira(db, 'C0101-03'), await carteira(db, 'C0101-09')];
  // Nos dados de exemplo a primeira carteira de cada grupo virou a principal.
  assert.equal(centro.carteira_principal_id, c01.id);

  // Trocar a principal mantém só uma; o grupo pode ficar sem principal.
  await cadastros.atualizar(db, 'grupos_carteira', centro.id, { ...centro, carteiras: [c01.id, c02.id], carteira_principal_id: c02.id });
  assert.equal((await grupo(db, 'Varejo Urbano Centro')).carteira_principal_id, c02.id);
  await cadastros.atualizar(db, 'grupos_carteira', centro.id, { ...centro, carteiras: [c01.id, c02.id], carteira_principal_id: '' });
  assert.equal((await grupo(db, 'Varejo Urbano Centro')).carteira_principal_id, null);

  // Carteira de outro grupo (ou fora da seleção) não pode ser a principal; a recusa não grava nada.
  await assert.rejects(cadastros.atualizar(db, 'grupos_carteira', centro.id, { ...centro, carteira_principal_id: c03.id }), /precisa estar entre/);
  await assert.rejects(cadastros.atualizar(db, 'grupos_carteira', centro.id, { ...centro, carteiras: [c01.id], carteira_principal_id: c02.id }), /precisa estar entre/);
  assert.equal((await carteira(db, 'C0101-02')).grupo_carteira_id, centro.id);

  // A principal que sai do grupo deixa de ser a principal (sem bloquear a troca).
  await cadastros.atualizar(db, 'grupos_carteira', centro.id, { ...(await grupo(db, 'Varejo Urbano Centro')), carteira_principal_id: c02.id });
  await cadastros.atualizar(db, 'carteiras', c02.id, { ...(await carteira(db, 'C0101-02')), grupo_carteira_id: null });
  assert.equal((await grupo(db, 'Varejo Urbano Centro')).carteira_principal_id, null);

  // Grupo novo; a primeira carteira de um grupo vazio vira a principal.
  const novo = await cadastros.criar(db, 'grupos_carteira', {
    nome: 'Varejo Centro Novo', filial_id: centro.filial_id, segmento_id: centro.segmento_id, carteiras: [c01.id], carteira_principal_id: c01.id, vigencia: '2026-10-01',
  });
  assert.equal(novo.carteira_principal_id, c01.id);
  const vazio = await cadastros.criar(db, 'grupos_carteira', { nome: 'Varejo Vazio', filial_id: centro.filial_id, segmento_id: centro.segmento_id });
  await cadastros.atualizar(db, 'carteiras', c09.id, { ...c09, grupo_carteira_id: vazio.id });
  assert.equal((await grupo(db, 'Varejo Vazio')).carteira_principal_id, c09.id);

  // Na importação, o código da principal; célula vazia retira a principal.
  await cadastros.atualizar(db, 'carteiras', c02.id, { ...(await carteira(db, 'C0101-02')), grupo_carteira_id: novo.id });
  let r = await cadastros.importarCadastro(db, 'grupos_carteira', [{ nome: 'Varejo Centro Novo', codigo_filial: '0101', codigo_carteira_principal: 'C0101-02' }], { simular: false });
  assert.equal(r.atualizadas, 1, JSON.stringify(r.erros));
  assert.equal((await grupo(db, 'Varejo Centro Novo')).carteira_principal_id, c02.id);
  r = await cadastros.importarCadastro(db, 'grupos_carteira', [{ nome: 'Varejo Centro Novo', codigo_filial: '0101', codigo_carteira_principal: '' }], { simular: false });
  assert.equal(r.atualizadas, 1, JSON.stringify(r.erros));
  assert.equal((await grupo(db, 'Varejo Centro Novo')).carteira_principal_id, null);
});

test('painel: carteiras sem grupo e grupos sem gerente, no escopo do usuário', async () => {
  const db = await novoBanco();
  const f1 = await um(db, "SELECT id FROM filiais WHERE codigo_filial = '0101'");
  const f2 = await um(db, "SELECT id FROM filiais WHERE codigo_filial = '0102'");
  const seg = await um(db, "SELECT id FROM segmentos WHERE codigo = 'PF-VAR'");
  let p = await cadastros.pendenciasEstrutura(db);
  assert.deepEqual(p.carteiras_sem_grupo.map((c) => c.codigo_carteira), ['C0101-09']);
  assert.equal(p.grupos_sem_gerente.length, 0);
  assert.equal(p.grupos_sem_principal, undefined); // carteira principal opcional desde a v2.1

  await cadastros.criar(db, 'grupos_carteira', { nome: 'Varejo Vale Novo', filial_id: f2.id, segmento_id: seg.id });
  p = await cadastros.pendenciasEstrutura(db);
  assert.deepEqual(p.grupos_sem_gerente.map((g) => g.nome), ['Varejo Vale Novo']);
  // Planejador da agência 0101 só vê a própria agência.
  p = await cadastros.pendenciasEstrutura(db, new Set([f1.id]));
  assert.equal(p.grupos_sem_gerente.length, 0);
  assert.equal(p.carteiras_sem_grupo.length, 1);
});

test('gerente de negócios: admissão, troca de agência e segmento e desligamento ficam no histórico com a data', async () => {
  const db = await novoBanco();
  const f1 = await um(db, "SELECT id FROM filiais WHERE codigo_filial = '0101'");
  const f2 = await um(db, "SELECT id FROM filiais WHERE codigo_filial = '0102'");
  const agro = await um(db, "SELECT id FROM segmentos WHERE codigo = 'AGRO'");
  const pf = await um(db, "SELECT id FROM segmentos WHERE codigo = 'PF-VAR'");
  const carla = await um(db, "SELECT * FROM gerentes WHERE matricula = '10589'");
  const hist = async (tabela, id, alvo) => (await vigentes(db, tabela, 'gerente_id', id)).map((v) => [v[alvo], v.inicio, v.fim]);

  // Contratação: o novo gerente assume o grupo da Carla, que é transferida para a outra agência.
  const novo = await cadastros.criar(db, 'gerentes', { matricula: '10999', nome: 'Rafael Novo', filial_id: f1.id, segmento_principal_id: agro.id, vigencia: '01/02/2026' });
  assert.deepEqual(await hist('vinculos_gerente_situacao', novo.id, 'situacao'), [['ATIVO', '2026-02-01', null]]);
  assert.deepEqual(await hist('vinculos_gerente_filial', novo.id, 'filial_id'), [[f1.id, '2026-02-01', null]]);
  await assert.rejects(cadastros.atualizar(db, 'gerentes', carla.id, { ...carla, filial_id: f2.id, vigencia: '2026-03-01' }), /Indique outro responsável nesses grupos/);
  const agroCentro = await grupo(db, 'Agro Centro');
  await cadastros.atualizar(db, 'grupos_carteira', agroCentro.id, { ...agroCentro, gerente_id: novo.id, vigencia: '2026-03-01' });
  await cadastros.atualizar(db, 'gerentes', carla.id, { ...carla, filial_id: f2.id, vigencia: '2026-03-01' });
  await cadastros.atualizar(db, 'gerentes', carla.id, { ...carla, filial_id: f2.id, segmento_principal_id: pf.id, vigencia: '2026-04-01' });
  assert.deepEqual(await hist('vinculos_gerente_filial', carla.id, 'filial_id'), [[f1.id, '2024-10-01', '2026-03-01'], [f2.id, '2026-03-01', null]]);
  assert.deepEqual(await hist('vinculos_gerente_segmento', carla.id, 'segmento_id'), [[agro.id, '2024-10-01', '2026-04-01'], [pf.id, '2026-04-01', null]]);

  // Desligamento e readmissão pelo botão de status, com a data do movimento.
  await cadastros.alterarStatus(db, 'gerentes', carla.id, 'INATIVO', { vigencia: '2026-06-15', usuario: 'master' });
  await cadastros.alterarStatus(db, 'gerentes', carla.id, 'ATIVO', { vigencia: '2026-09-01' });
  assert.deepEqual(await hist('vinculos_gerente_situacao', carla.id, 'situacao'),
    [['ATIVO', '2024-10-01', '2026-06-15'], ['INATIVO', '2026-06-15', '2026-09-01'], ['ATIVO', '2026-09-01', null]]);
  assert.equal((await um(db, 'SELECT status FROM gerentes WHERE id = ?', carla.id)).status, 'ATIVO');
  const linhas = await historicoVinculos(db, 'gerentes', carla.id);
  assert.ok(linhas.some((l) => l.tipo === 'gerente_situacao' && l.relacionado === 'Desligado' && l.inicio === '2026-06-15'));
  assert.ok(linhas.some((l) => l.tipo === 'gerente_segmento' && /PF Varejo/.test(l.relacionado)));
  for (const tipo of ['vinculos_gerente_agencia', 'vinculos_gerente_segmento', 'situacao_gerentes']) assert.ok((await exportar(db, tipo)).linhas.length > 0, tipo);

  // Cadastro feito por engano (sem grupos) pode ser excluído: o histórico só dele sai junto.
  const engano = await cadastros.criar(db, 'gerentes', { matricula: '10998', nome: 'Engano', filial_id: f1.id });
  await cadastros.excluir(db, 'gerentes', engano.id);
  assert.equal((await um(db, 'SELECT COUNT(*) AS n FROM vinculos_gerente_situacao WHERE gerente_id = ?', engano.id)).n, 0);
  // Quem conduziu grupos fica no histórico e não pode ser excluído.
  await assert.rejects(cadastros.excluir(db, 'gerentes', carla.id), /Use a inativação/);
});

test('GRD: admissão e desligamento ficam no histórico com a data', async () => {
  const db = await novoBanco();
  const norte = await um(db, "SELECT * FROM grds WHERE matricula = '30102'");
  const novo = await cadastros.criar(db, 'grds', { matricula: '30199', nome: 'Paula Regional', vigencia: '2026-05-01' });
  await cadastros.alterarStatus(db, 'grds', norte.id, 'INATIVO', { vigencia: '2026-07-01' });
  const hist = async (id) => (await vigentes(db, 'vinculos_grd_situacao', 'grd_id', id)).map((v) => [v.situacao, v.inicio, v.fim]);
  assert.deepEqual(await hist(novo.id), [['ATIVO', '2026-05-01', null]]);
  assert.deepEqual(await hist(norte.id), [['ATIVO', '2024-10-01', '2026-07-01'], ['INATIVO', '2026-07-01', null]]);
  assert.ok((await exportar(db, 'situacao_grds')).linhas.length >= 3);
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
  await assert.rejects(cadastros.alterarStatus(db, 'gerentes', bruno.id, 'INATIVO'), /responde por 3 grupo/);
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
  assert.equal((await um(db, 'PRAGMA user_version')).user_version, 10);
  const g = await um(db, 'SELECT * FROM grupos_carteira WHERE id = 1');
  assert.equal(g.gerente_id, 1); // o gerente mais frequente nas carteiras do grupo
  assert.equal(g.segmento_id, 1); // preenchido pelo segmento único das carteiras
  assert.equal(g.carteira_principal_id, null); // coluna da v1.6, vazia nos grupos que já existiam
  assert.ok((await db.all("SELECT * FROM pragma_foreign_key_list('grupos_carteira')")).some((f) => f.from === 'carteira_principal_id' && f.table === 'carteiras'));
  // v1.7: assistente e promotor do grupo (vazios nos grupos que já existiam) e produto que aceita negativos (não, por padrão).
  assert.equal(g.assistente_id, null);
  assert.equal(g.promotor_id, null);
  assert.ok((await db.all("SELECT * FROM pragma_foreign_key_list('grupos_carteira')")).some((f) => f.from === 'promotor_id' && f.table === 'promotores'));
  assert.equal((await um(db, "SELECT dflt_value FROM pragma_table_info('produtos') WHERE name = 'aceita_negativo'")).dflt_value, '0');
  // v1.8: repactuação (distribuições existentes ficam como versão 1, desde janeiro).
  assert.equal((await um(db, "SELECT dflt_value FROM pragma_table_info('distribuicoes') WHERE name = 'mes_inicio'")).dflt_value, '1');
  assert.ok(await um(db, "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'distribuicao_versoes'"));
  // v2.1: agências existentes (anteriores à "agência segmentada") passam a atender todos os segmentos; sem a coluna antiga.
  assert.equal((await um(db, 'SELECT COUNT(*) AS n FROM filial_segmentos WHERE filial_id = 1')).n, (await um(db, 'SELECT COUNT(*) AS n FROM segmentos')).n);
  assert.ok(!(await um(db, "SELECT 1 AS x FROM pragma_table_info('filiais') WHERE name = 'segmentada'")));
  assert.equal((await um(db, "SELECT dflt_value FROM pragma_table_info('segmentos') WHERE name = 'administrativo'")).dflt_value, '0');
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
  // v2.0: carteira sem associados e potencial; produtos de referência criados; posição por produto.
  assert.ok(!(await um(db, "SELECT 1 AS x FROM pragma_table_info('carteiras') WHERE name IN ('qtd_associados_ativos', 'potencial_financeiro_estimado')")));
  assert.deepEqual((await db.all("SELECT codigo, extra FROM produtos WHERE codigo IN ('1', '15', '22') ORDER BY id")).map((p) => [p.codigo, p.extra]),
    [['1', 0], ['15', 1], ['22', 1]]);
  assert.ok(await um(db, "SELECT 1 AS x FROM pragma_table_info('posicao_carteira') WHERE name = 'produto_id'"));
  // v2.2: produtos com a trava de alçada do ciclo mais recente.
  assert.deepEqual((await db.all('SELECT DISTINCT respeita_alcada, percentual_alcada_bp FROM produtos')).map((p) => [p.respeita_alcada, p.percentual_alcada_bp]),
    [[1, (await um(db, 'SELECT percentual_max_variacao_gn_bp AS bp FROM ciclos ORDER BY ano DESC LIMIT 1'))?.bp ?? 1500]]);
  // Reabrir não migra de novo e as FKs continuam íntegras.
  await db.fechar();
  const deNovo = await abrirBanco(arquivo);
  assert.equal((await deNovo.all('PRAGMA foreign_key_check')).length, 0);
  assert.equal((await um(deNovo, "SELECT COUNT(*) AS n FROM auditoria WHERE acao = 'MIGRACAO'")).n, 4); // 1.2, 2.0, 2.1 e 2.2
  await deNovo.fechar();
});
