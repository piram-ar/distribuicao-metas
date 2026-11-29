import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bancoVazio } from './apoio.js';
import { popularSeed, ANO_CICLO_EXEMPLO as ANO } from '../src/seed.js';
import * as mesa from '../src/mesa.js';
import * as cadastros from '../src/cadastros.js';
import { importar } from '../src/importacao.js';
import { soma } from '../shared/engine.js';

async function novoBanco() {
  const db = await bancoVazio();
  await popularSeed(db);
  return db;
}

const idFilial = async (db, codigo) => (await db.get('SELECT id FROM filiais WHERE codigo_filial = ?', codigo)).id;
const agencia = async (db, codigo) => ({ login: `agencia.${codigo}`, perfil: 'PLANEJADOR_AGENCIA', filiais: [await idFilial(db, codigo)] });
const grd = { login: 'grd', perfil: 'GRD', filiais: [] };

async function parPfCredito(db, filial) {
  const { pares } = await mesa.resumoFilial(db, ANO, filial);
  return pares.find((p) => p.produto_codigo === 'CRED-PES' && p.segmento_codigo === 'PF-VAR');
}

test('toda sugestão gerada fecha exatamente na meta da Matriz, distribuída por grupo de carteira', async () => {
  const db = await novoBanco();
  for (const f of await db.all('SELECT id FROM filiais')) {
    const r = await mesa.resumoFilial(db, ANO, f.id);
    assert.equal(r.pares.length, 15); // 3 segmentos × 5 produtos (4 + associados)
    for (const p of r.pares) {
      assert.equal(p.erro, null);
      assert.equal(p.delta, 0, `${p.segmento_nome} · ${p.produto_nome}`);
      assert.equal(p.violacoes, 0);
    }
    assert.equal(r.pode_enviar, true);
    assert.equal(r.fluxo.status, 'RASCUNHO');
  }
  // Agência 0101, PF Varejo: dois grupos (Ana e Bruno); a carteira sem grupo não recebe meta.
  const f1 = await idFilial(db, '0101');
  const par = await parPfCredito(db, f1);
  const dist = await mesa.carregarDistribuicao(db, ANO, f1, par.segmento_id, par.produto_id);
  assert.deepEqual(dist.itens.map((i) => i.grupo_nome).sort(), ['Varejo Universitário', 'Varejo Urbano Centro']);
  assert.deepEqual(dist.itens.find((i) => i.grupo_nome === 'Varejo Urbano Centro').carteiras.map((c) => c.codigo_carteira), ['C0101-01', 'C0101-02']);
  assert.ok(dist.observacoes.some((o) => o.includes('C0101-09')));
});

test('salvar bloqueia alçada e o envio exige soma zero', async () => {
  const db = await novoBanco();
  const filial = await idFilial(db, '0101');
  const par = await parPfCredito(db, filial);
  const dist = await mesa.carregarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id);

  const [a] = dist.itens;
  const dobrado = a.meses.map((v) => v * 2);
  await assert.rejects(async () => mesa.salvarDistribuicao(db, dist.id, [{ grupo_id: a.grupo_id, meses: dobrado }]), /alçada/);

  // Reduz 10% em um grupo: dentro da alçada, mas deixa saldo.
  const reduzido = a.meses.map((v) => Math.round(v * 0.9));
  const situacao = await mesa.salvarDistribuicao(db, dist.id, [{ grupo_id: a.grupo_id, meses: reduzido }]);
  assert.equal(situacao.delta, soma(a.meses) - soma(reduzido));
  await assert.rejects(async () => mesa.enviarFilial(db, ANO, filial, 'agencia'), /pendências/);
  await assert.rejects(async () => mesa.validarFilial(db, ANO, filial, 'grd'), /pendências/);

  await mesa.regerarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id);
  assert.equal((await mesa.enviarFilial(db, ANO, filial, 'agencia')).fluxo.status, 'ENVIADA');
});

test('trava de alçada por produto (v2.2): percentual do produto e produto sem trava', async () => {
  const db = await novoBanco();
  const filial = await idFilial(db, '0101');
  const par = await parPfCredito(db, filial);
  const dist = await mesa.carregarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id);
  const [a] = dist.itens;
  const vezes = (f) => a.meses.map((v) => Math.round(v * f));
  const lerProduto = () => db.get('SELECT * FROM produtos WHERE id = ?', par.produto_id);
  const produto = await lerProduto();
  const alterar = async (campos) => cadastros.atualizar(db, 'produtos', produto.id, { ...(await lerProduto()), ...campos });

  // Trava de 5% no produto: +10% passa a ser bloqueado, e a mensagem cita o percentual do produto.
  await alterar({ percentual_alcada_bp: '5' });
  assert.equal((await db.get('SELECT percentual_alcada_bp FROM produtos WHERE id = ?', produto.id)).percentual_alcada_bp, 500);
  await assert.rejects(async () => mesa.salvarDistribuicao(db, dist.id, [{ grupo_id: a.grupo_id, meses: vezes(1.1) }]), /±5% do produto CRED-PES/);

  // Sem trava: o dobro é salvo, e o resumo não acusa grupo fora da alçada (só o saldo).
  await alterar({ respeita_alcada: 0 });
  const situacao = await mesa.salvarDistribuicao(db, dist.id, [{ grupo_id: a.grupo_id, meses: vezes(2) }]);
  assert.equal(situacao.violacoes, 0);
  let resumo = await mesa.resumoFilial(db, ANO, filial);
  let doPar = resumo.pares.find((p) => p.produto_id === par.produto_id && p.segmento_id === par.segmento_id);
  assert.equal(doPar.alcada_bp, null);
  assert.equal(doPar.violacoes, 0);
  assert.ok(!resumo.pendencias.some((t) => /fora da alçada/.test(t)));

  // Voltar a trava não apaga o que foi salvo: o grupo passa a aparecer fora da alçada, como pendência.
  await alterar({ respeita_alcada: 1 });
  resumo = await mesa.resumoFilial(db, ANO, filial);
  doPar = resumo.pares.find((p) => p.produto_id === par.produto_id && p.segmento_id === par.segmento_id);
  assert.equal(doPar.violacoes, 1);
  assert.ok(resumo.pendencias.some((t) => t.includes('1 grupo(s) fora da alçada')));
  // A Mesa recebe a trava no produto (o navegador usa a mesma regra, limiteAlcada).
  assert.equal((await mesa.carregarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id)).produto.percentual_alcada_bp, 500);
});

test('cadastro de produtos: trava de alçada no formulário e na importação', async () => {
  const db = await novoBanco();
  const novo = { codigo: 'TESTE-ALC', nome: 'Teste de alçada', familia_produto: 'OUTROS', natureza_meta: 'FLUXO_PRODUCAO', unidade_medida: 'QUANTIDADE' };
  const criado = await cadastros.criar(db, 'produtos', novo);
  assert.equal(criado.respeita_alcada, 1); // produto novo nasce com a trava padrão de 15%
  assert.equal(criado.percentual_alcada_bp, 1500);
  await assert.rejects(async () => cadastros.atualizar(db, 'produtos', criado.id, { ...criado, percentual_alcada_bp: '150' }), /entre 0 e 100/);
  await assert.rejects(async () => cadastros.atualizar(db, 'produtos', criado.id, { ...criado, percentual_alcada_bp: 'abc' }), /entre 0 e 100/);

  const linha = (respeita, pct) => ({ ...novo, respeita_alcada: respeita, percentual_alcada: pct, status: 'ATIVO' });
  let r = await cadastros.importarCadastro(db, 'produtos', [linha('NAO', '12,5')], { simular: false });
  assert.equal(r.erros.length, 0, JSON.stringify(r.erros));
  let atual = await db.get("SELECT respeita_alcada, percentual_alcada_bp FROM produtos WHERE codigo = 'TESTE-ALC'");
  assert.deepEqual([atual.respeita_alcada, atual.percentual_alcada_bp], [0, 1250]);
  r = await cadastros.importarCadastro(db, 'produtos', [linha('SIM', '101')], { simular: false });
  assert.match(r.erros.map((e) => e.mensagem).join(' '), /percentual entre 0 e 100/);
  // A coluna aparece no layout de importação com o nome sem "_bp" (o arquivo traz o percentual, não pontos-base).
  const { layoutCadastro } = await import('../src/entidades.js');
  assert.ok(layoutCadastro('produtos').colunas.some((c) => c.nome === 'percentual_alcada' && c.campo === 'percentual_alcada_bp'));
});

test('fluxo: agência envia, GRD ajusta, devolve ou valida e o planejamento reabre', async () => {
  const db = await novoBanco();
  const filial = await idFilial(db, '0101');
  const par = await parPfCredito(db, filial);
  const dist = await mesa.carregarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id);
  const [a, b] = dist.itens;
  // Troca 1% entre dois grupos: soma zero mantida, dentro da alçada.
  const passo = Math.round(a.meses[0] * 0.01);
  const ajuste = [
    { grupo_id: a.grupo_id, meses: a.meses.map((v, m) => (m === 0 ? v - passo : v)) },
    { grupo_id: b.grupo_id, meses: b.meses.map((v, m) => (m === 0 ? v + passo : v)) },
  ];

  await mesa.enviarFilial(db, ANO, filial, 'agencia.0101');
  await assert.rejects(async () => mesa.enviarFilial(db, ANO, filial, 'agencia.0101'), /já foi enviada/);
  // Enviada: a agência não edita mais; o GRD sim.
  await assert.rejects(async () => mesa.salvarDistribuicao(db, dist.id, ajuste, { usuario: await agencia(db, '0101') }), /enviada para validação/);
  await assert.rejects(async () => mesa.regerarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id, { usuario: await agencia(db, '0101') }), /enviada/);
  assert.equal((await mesa.salvarDistribuicao(db, dist.id, ajuste, { usuario: grd })).delta, 0);

  await assert.rejects(async () => mesa.devolverFilial(db, ANO, filial, 'grd', '  '), /motivo/);
  const devolvida = await mesa.devolverFilial(db, ANO, filial, 'grd', 'Rever Varejo Universitário.');
  assert.equal(devolvida.fluxo.status, 'RASCUNHO');
  assert.equal(devolvida.eventos[0].evento, 'DEVOLVER');
  assert.equal(devolvida.eventos[0].observacao, 'Rever Varejo Universitário.');

  // Devolvida: a agência volta a editar e reenvia; o GRD valida.
  await mesa.salvarDistribuicao(db, dist.id, ajuste, { usuario: await agencia(db, '0101') });
  await mesa.enviarFilial(db, ANO, filial, 'agencia.0101');
  const validada = await mesa.validarFilial(db, ANO, filial, 'grd');
  assert.equal(validada.fluxo.status, 'VALIDADA');
  assert.equal(validada.fluxo.validado_por, 'grd');
  await assert.rejects(async () => mesa.salvarDistribuicao(db, dist.id, ajuste, { usuario: grd }), /validada/);
  const reimportacao = await importar(db, 'metas', [{ ano_ciclo: String(ANO), codigo_filial: '0101', codigo_segmento: 'PF-VAR', codigo_produto: 'CRED-PES', valor_meta_anual: '1' }], { simular: true });
  assert.equal(reimportacao.linhas_com_erro, 1);
  assert.match(reimportacao.erros[0].mensagem, /validada/);

  const reaberta = await mesa.reabrirFilial(db, ANO, filial, 'master', 'Meta revisada.');
  assert.equal(reaberta.fluxo.status, 'RASCUNHO');
  assert.deepEqual(reaberta.eventos.map((e) => e.evento), ['REABRIR', 'VALIDAR', 'ENVIAR', 'DEVOLVER', 'ENVIAR']);
});

test('GRD pode validar direto a sugestão do modelo, sem envio da agência', async () => {
  const db = await novoBanco();
  const filial = await idFilial(db, '0102');
  const r = await mesa.validarFilial(db, ANO, filial, 'grd');
  assert.equal(r.fluxo.status, 'VALIDADA');
  assert.match(r.eventos[0].observacao, /sem envio/);
  await assert.rejects(async () => mesa.validarFilial(db, ANO, filial, 'grd'), /já está validada/);
});

test('agência sem GRD não envia para validação', async () => {
  const db = await novoBanco();
  const filial = await idFilial(db, '0102');
  const f = await db.get('SELECT * FROM filiais WHERE id = ?', filial);
  await cadastros.atualizar(db, 'filiais', filial, { ...f, grd_id: null });
  const r = await mesa.resumoFilial(db, ANO, filial);
  assert.equal(r.pode_enviar, false);
  await assert.rejects(async () => mesa.enviarFilial(db, ANO, filial, 'agencia'), /não tem GRD/);
});

test('exclusão com vínculos é bloqueada', async () => {
  const db = await novoBanco();
  const filial = (await db.get('SELECT id FROM filiais LIMIT 1')).id;
  await assert.rejects(async () => cadastros.excluir(db, 'filiais', filial), /inativação/);
});

test('importação valida códigos e grava apenas linhas válidas', async () => {
  const db = await novoBanco();
  const linhas = [
    { _linha: 2, ano_ciclo: '2028', codigo_filial: '0101', codigo_segmento: 'PF-VAR', codigo_produto: 'CRED-PES', valor_meta_anual: '1.000.000,00' },
    { _linha: 3, ano_ciclo: '2028', codigo_filial: '9999', codigo_segmento: 'PF-VAR', codigo_produto: 'CRED-PES', valor_meta_anual: '10' },
    { _linha: 4, ano_ciclo: '2028', codigo_filial: '0101', codigo_segmento: 'PF-VAR', codigo_produto: 'SEG-VIDA', valor_meta_anual: '10,5' },
  ];
  const simulacao = await importar(db, 'metas', linhas, { simular: true });
  assert.equal(simulacao.validas, 1);
  assert.equal(simulacao.linhas_com_erro, 2);
  assert.equal(simulacao.importadas, 0);
  const real = await importar(db, 'metas', linhas, { simular: false, arquivo: 'teste.csv' });
  assert.equal(real.importadas, 1);
  assert.ok(await db.get('SELECT 1 FROM ciclos WHERE ano = 2028'));
});
