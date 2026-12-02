// v2.3: indicadores do Painel seguem os filtros (todas as agências do filtro, não só a página) e a exclusão em massa
// das metas da Matriz.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bancoVazio } from './apoio.js';
import { popularSeed, ANO_CICLO_EXEMPLO as ANO } from '../src/seed.js';
import * as mesa from '../src/mesa.js';
import * as cadastros from '../src/cadastros.js';

async function novoBanco() {
  const db = await bancoVazio();
  await popularSeed(db);
  return db;
}
const idFilial = async (db, codigo) => (await db.get('SELECT id FROM filiais WHERE codigo_filial = ?', codigo)).id;

// O mesmo critério do cartão da agência: soma dos pares_fechados de cada resumoFilial.
async function fechadosPorResumo(db, ids) {
  let pares = 0;
  let fechados = 0;
  for (const id of ids) {
    const r = await mesa.resumoFilial(db, ANO, id);
    pares += r.pares.length;
    fechados += r.pares.filter((p) => !p.erro && p.delta === 0 && !p.violacoes && !p.desatualizada).length;
  }
  return { pares, fechados };
}

test('painel: combinações fechadas contam todas as agências do filtro, com o critério do cartão', async () => {
  const db = await novoBanco();
  const ids = (await db.all("SELECT id FROM filiais WHERE status = 'ATIVO'")).map((f) => f.id);
  const antes = await fechadosPorResumo(db, ids); // gera as distribuições
  let c = await mesa.contarCombinacoes(db, ANO, ids);
  assert.deepEqual([c.pares, c.pares_fechados, c.sem_distribuicao], [antes.pares, antes.fechados, 0]);

  // Saldo num par, grupo fora da trava em outro e mudança de estrutura: a contagem acompanha o resumoFilial.
  const f1 = await idFilial(db, '0101');
  const { pares } = await mesa.resumoFilial(db, ANO, f1);
  const credito = pares.find((p) => p.produto_codigo === 'CRED-PES' && p.segmento_codigo === 'PF-VAR');
  const dist = await mesa.carregarDistribuicao(db, ANO, f1, credito.segmento_id, credito.produto_id);
  const [a] = dist.itens;
  await mesa.salvarDistribuicao(db, dist.id, [{ grupo_id: a.grupo_id, meses: a.meses.map((v) => Math.round(v * 0.9)) }]);
  const carteira = await db.get("SELECT id FROM carteiras WHERE codigo_carteira = 'C0101-09'");
  const grupo = await db.get('SELECT id FROM grupos_carteira WHERE id = ?', a.grupo_id);
  await db.run('UPDATE carteiras SET grupo_carteira_id = ? WHERE id = ?', grupo.id, carteira.id); // só no teste: muda a composição
  const depois = await fechadosPorResumo(db, ids);
  assert.ok(depois.fechados < antes.fechados);
  c = await mesa.contarCombinacoes(db, ANO, ids);
  assert.equal(c.pares_fechados, depois.fechados);

  // Filtro: só a agência 0101.
  const so = await mesa.painel(db, ANO, null, { filiais: [f1] });
  const r1 = await fechadosPorResumo(db, [f1]);
  assert.deepEqual([so.resumo.agencias, so.resumo.pares, so.resumo.pares_fechados], [1, r1.pares, r1.fechados]);

  // Meta sem distribuição gerada conta à parte.
  await db.run('DELETE FROM distribuicoes WHERE id = ?', dist.id);
  c = await mesa.contarCombinacoes(db, ANO, [f1]);
  assert.equal(c.sem_distribuicao, 1);
  assert.deepEqual(await mesa.contarCombinacoes(db, ANO, []), { pares: 0, pares_fechados: 0, sem_distribuicao: 0 });
});

test('painel: indicadores de estrutura seguem os filtros de agência e GRD', async () => {
  const db = await novoBanco();
  const f1 = await idFilial(db, '0101');
  assert.equal(await mesa.filiaisDoFiltro(db, null, {}), null);
  const todos = await cadastros.pendenciasEstrutura(db);
  const so1 = await cadastros.pendenciasEstrutura(db, await mesa.filiaisDoFiltro(db, null, { filiais: [f1] }));
  assert.ok(todos.carteiras_sem_grupo.length > so1.carteiras_sem_grupo.length || todos.carteiras_sem_grupo.every((l) => l.filial_id === f1));
  assert.ok(so1.carteiras_sem_grupo.every((l) => l.filial_id === f1));
  assert.ok(so1.carteiras_sem_grupo.some((l) => l.codigo_carteira === 'C0101-09'));

  // GRD: as agências dele; 0 = agências sem GRD. O escopo do usuário continua valendo junto com o filtro.
  const { grd_id: grdId } = await db.get('SELECT grd_id FROM filiais WHERE id = ?', f1);
  const doGrd = await mesa.filiaisDoFiltro(db, null, { grds: [grdId] });
  assert.ok(doGrd.has(f1));
  const outra = await idFilial(db, '0102');
  assert.deepEqual([...await mesa.filiaisDoFiltro(db, new Set([outra]), { filiais: [f1] })], []);
});

test('metas da Matriz: exclusão em massa só nas agências em rascunho, com o motivo das que ficaram', async () => {
  const db = await novoBanco();
  const f1 = await idFilial(db, '0101');
  const f2 = await idFilial(db, '0102');
  await mesa.resumoFilial(db, ANO, f2);
  await mesa.validarFilial(db, ANO, f2, 'grd');
  const [m1, m1b] = await db.all('SELECT id, segmento_id, produto_id FROM metas_matriz WHERE ano_ciclo = ? AND filial_id = ? ORDER BY id', ANO, f1);
  const [m2] = await db.all('SELECT id FROM metas_matriz WHERE ano_ciclo = ? AND filial_id = ? ORDER BY id', ANO, f2);
  await mesa.carregarDistribuicao(db, ANO, f1, m1.segmento_id, m1.produto_id);

  const r = await mesa.excluirMetasEmLote(db, [m1.id, m1b.id, m2.id, m1.id]);
  assert.deepEqual([r.total, r.concluidos], [3, 2]);
  assert.equal(r.falhas.length, 1);
  assert.equal(r.falhas[0].id, m2.id);
  assert.match(r.falhas[0].registro, /^0102 · /);
  assert.match(r.falhas[0].mensagem, /enviada ou validada/);
  assert.ok(!(await db.get('SELECT id FROM metas_matriz WHERE id = ?', m1.id)));
  assert.ok(!(await db.get('SELECT id FROM distribuicoes WHERE ano_ciclo = ? AND filial_id = ? AND segmento_id = ? AND produto_id = ?',
    ANO, f1, m1.segmento_id, m1.produto_id)));
  assert.ok(await db.get('SELECT id FROM metas_matriz WHERE id = ?', m2.id));

  await assert.rejects(() => mesa.excluirMetasEmLote(db, []), /ao menos uma/);
  await assert.rejects(() => mesa.excluirMetasEmLote(db, ['x']), /inválida/);
  const inexistente = await mesa.excluirMetasEmLote(db, [999999]);
  assert.match(inexistente.falhas[0].mensagem, /não encontrada/);
});
