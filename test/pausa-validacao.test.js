// v2.4: pausa do ciclo para manutenção (sem mexer nas datas) e validação do GRD opcional (a agência valida o próprio
// rascunho, se o ciclo não exige o GRD).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { bancoVazio } from './apoio.js';
import { popularSeed, garantirUsuariosExemplo, ANO_CICLO_EXEMPLO as ANO } from '../src/seed.js';
import * as mesa from '../src/mesa.js';
import * as calendario from '../src/calendario.js';
import { criarApi } from '../src/api.js';
import { criarAutenticacao } from '../src/auth.js';
import { pode } from '../src/acesso.js';
import { situacaoCalendario, textoSituacao } from '../shared/calendario.js';
import { exportar } from '../src/exportacao.js';

async function novoBanco() {
  const db = await bancoVazio();
  await popularSeed(db);
  await garantirUsuariosExemplo(db);
  return db;
}
const idFilial = async (db, codigo) => (await db.get('SELECT id FROM filiais WHERE codigo_filial = ?', codigo)).id;
const admin = { login: 'admin', perfil: 'ADMINISTRADOR', filiais: [] };
const grd = { login: 'grd', perfil: 'GRD', filiais: [] };

// Uma troca de valor entre dois grupos no mês de junho (soma e alçada continuam fechando).
async function trocaDoPar(db, filial) {
  const { pares } = await mesa.resumoFilial(db, ANO, filial);
  const par = pares.find((p) => p.produto_codigo === 'CRED-PES' && p.segmento_codigo === 'PF-VAR');
  const dist = await mesa.carregarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id);
  const [a, b] = dist.itens;
  const passo = Math.round(a.meses[5] * 0.01);
  return {
    par, dist, troca: [
      { grupo_id: a.grupo_id, meses: a.meses.map((v, m) => (m === 5 ? v - passo : v)) },
      { grupo_id: b.grupo_id, meses: b.meses.map((v, m) => (m === 5 ? v + passo : v)) },
    ],
  };
}

test('pausa: situação PAUSADO vale mais que as janelas e guarda a janela que valeria', () => {
  const ciclo = { distribuicao_inicio: '2026-12-01', distribuicao_fim: '2026-12-20' };
  const pausa = { inicio: '2026-12-08T13:00:00.000Z', motivo: 'Ajuste das carteiras', pausado_por: 'master' };
  const s = situacaoCalendario(ciclo, [], '2026-12-08', pausa);
  assert.deepEqual([s.modo, s.janela, s.mes_minimo, s.atual.tipo], ['PAUSADO', 'DISTRIBUICAO', null, 'DISTRIBUICAO']);
  assert.match(textoSituacao(s), /Ciclo pausado para manutenção desde \d{2}\/12\/2026 por master: Ajuste das carteiras\./);
  assert.match(textoSituacao(s), /distribuição do ciclo continua correndo e fecha em 20\/12\/2026/);
  // Também sem calendário.
  const livre = situacaoCalendario({}, [], '2026-12-08', pausa);
  assert.deepEqual([livre.modo, livre.janela], ['PAUSADO', 'LIVRE']);
  assert.equal(situacaoCalendario({}, [], '2026-12-08', null).modo, 'LIVRE');
});

test('pausa: motivo obrigatório, uma pausa aberta por vez e histórico ao retomar', async () => {
  const db = await novoBanco();
  await assert.rejects(() => calendario.pausarCiclo(db, ANO, { motivo: '  ' }), /motivo da pausa/);
  await assert.rejects(() => calendario.retomarCiclo(db, ANO), /não está pausado/);
  let cal = await calendario.pausarCiclo(db, ANO, { motivo: 'Carga das metas revisadas' }, { usuario: 'master' });
  assert.equal(cal.situacao.modo, 'PAUSADO');
  assert.deepEqual([cal.pausa.motivo, cal.pausa.pausado_por, cal.pausa.fim], ['Carga das metas revisadas', 'master', null]);
  await assert.rejects(() => calendario.pausarCiclo(db, ANO, { motivo: 'outra' }), /já está pausado/);
  // As datas não mudam com a pausa.
  const antes = await db.get('SELECT distribuicao_inicio, distribuicao_fim FROM ciclos WHERE ano = ?', ANO);
  cal = await calendario.retomarCiclo(db, ANO, { usuario: 'admin' });
  assert.equal(cal.situacao.modo, 'LIVRE');
  assert.equal(cal.pausa, null);
  assert.equal(cal.pausas.length, 1);
  assert.equal(cal.pausas[0].retomado_por, 'admin');
  assert.ok(cal.pausas[0].fim >= cal.pausas[0].inicio);
  assert.deepEqual(await db.get('SELECT distribuicao_inicio, distribuicao_fim FROM ciclos WHERE ano = ?', ANO), antes);
  // Pode pausar de novo depois de retomar; a pausa de um ciclo não afeta o outro.
  await calendario.pausarCiclo(db, ANO, { motivo: 'Segunda pausa' });
  assert.equal((await calendario.obterCalendario(db, ANO)).pausas.length, 2);
  assert.notEqual((await calendario.situacaoDoCiclo(db, ANO - 1)).modo, 'PAUSADO');
  const base = await exportar(db, 'pausas_ciclo', { ano: ANO });
  assert.equal(base.linhas.length, 2);
});

test('pausa: Mesa só para consulta e fluxo parado, salvo para o administrador; retomar devolve a edição', async () => {
  const db = await novoBanco();
  const filial = await idFilial(db, '0101');
  const agencia = { login: 'agencia.0101', perfil: 'PLANEJADOR_AGENCIA', filiais: [filial] };
  const { par, dist, troca } = await trocaDoPar(db, filial);
  await calendario.pausarCiclo(db, ANO, { motivo: 'Troca de gerentes' }, { usuario: 'master' });

  assert.equal((await mesa.carregarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id)).calendario.modo, 'PAUSADO');
  await assert.rejects(() => mesa.salvarDistribuicao(db, dist.id, troca, { usuario: agencia }), /Ciclo pausado para manutenção.*Troca de gerentes/);
  await assert.rejects(() => mesa.regerarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id, { usuario: grd }), /Ciclo pausado/);
  for (const u of [agencia, grd, { login: 'master', perfil: 'PLANEJADOR_MASTER' }]) {
    await assert.rejects(() => mesa.exigirCicloSemPausa(db, ANO, u), /Ciclo pausado/);
  }
  // O administrador continua editando e movimentando o fluxo.
  await mesa.exigirCicloSemPausa(db, ANO, admin);
  assert.equal((await mesa.salvarDistribuicao(db, dist.id, troca, { usuario: admin })).delta, 0);

  await calendario.retomarCiclo(db, ANO);
  await mesa.exigirCicloSemPausa(db, ANO, agencia);
  const volta = troca.map((t, i) => ({ ...t, meses: dist.itens[i].meses }));
  assert.equal((await mesa.salvarDistribuicao(db, dist.id, volta, { usuario: agencia })).delta, 0);
});

test('validação na agência: opcional por ciclo, só no rascunho, sem precisar de GRD; origem gravada', async () => {
  const db = await novoBanco();
  const [f1, f2] = [await idFilial(db, '0101'), await idFilial(db, '0102')];
  assert.ok(pode({ perfil: 'PLANEJADOR_AGENCIA' }, 'mesa.validar_agencia'));
  assert.ok(!pode({ perfil: 'GRD' }, 'mesa.validar_agencia'));
  assert.ok(!pode({ perfil: 'PLANEJADOR_MASTER' }, 'mesa.validar_agencia'));
  assert.ok(!pode({ perfil: 'PLANEJADOR_AGENCIA' }, 'mesa.validar'));

  let r = await mesa.resumoFilial(db, ANO, f1);
  assert.equal(r.validacao_grd_obrigatoria, false); // padrão do ciclo: não obrigatória
  assert.equal(r.pode_validar_agencia, true);

  // Sem GRD vinculado, a agência não envia, mas valida na própria agência.
  await db.run('UPDATE filiais SET grd_id = NULL WHERE id = ?', f1);
  r = await mesa.resumoFilial(db, ANO, f1);
  assert.deepEqual([r.pode_enviar, r.pode_validar_agencia], [false, true]);
  r = await mesa.validarNaAgencia(db, ANO, f1, 'agencia.0101');
  assert.deepEqual([r.fluxo.status, r.fluxo.validado_por, r.fluxo.validado_pela], ['VALIDADA', 'agencia.0101', 'AGENCIA']);
  assert.match(r.eventos[0].observacao, /Validada pela agência, sem validação do GRD/);
  await assert.rejects(() => mesa.validarNaAgencia(db, ANO, f1, 'agencia.0101'), /já está validada/);
  // Reabrir limpa a origem.
  r = await mesa.reabrirFilial(db, ANO, f1, 'master', 'Revisão');
  assert.deepEqual([r.fluxo.status, r.fluxo.validado_pela], ['RASCUNHO', null]);

  // Enviada ao GRD: a agência não valida por conta própria; o GRD valida (origem GRD).
  await mesa.enviarFilial(db, ANO, f2, 'agencia.0102');
  await assert.rejects(() => mesa.validarNaAgencia(db, ANO, f2, 'agencia.0102'), /enviada para o GRD/);
  r = await mesa.validarFilial(db, ANO, f2, 'grd');
  assert.equal(r.fluxo.validado_pela, 'GRD');

  // Ciclo que exige o GRD: a agência só envia.
  let cal = await calendario.definirValidacaoGrd(db, ANO, { obrigatoria: true });
  assert.equal(cal.validacao_grd_obrigatoria, true);
  r = await mesa.resumoFilial(db, ANO, f1);
  assert.equal(r.pode_validar_agencia, false);
  await assert.rejects(() => mesa.validarNaAgencia(db, ANO, f1, 'agencia.0101'), /validação do GRD é obrigatória/);
  await assert.rejects(() => calendario.definirValidacaoGrd(db, ANO, { obrigatoria: 'sim' }), /obrigatória/);
  cal = await calendario.definirValidacaoGrd(db, ANO, { obrigatoria: false });
  assert.equal(cal.validacao_grd_obrigatoria, false);

  const base = await exportar(db, 'metas_grupo_mes', { ano: ANO });
  assert.ok(base.colunas.includes('validado_pela'));
});

// ---------------------------------------------------------------- HTTP

async function subirServidor(db) {
  const auth = criarAutenticacao(db, { modo: 'simulado' }, { log: () => {} });
  const api = criarApi(db, { auth });
  const servidor = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (await auth.tratar(req, res, url)) return;
    if (await api(req, res, url)) return;
    res.writeHead(404).end();
  });
  await new Promise((r) => servidor.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${servidor.address().port}`;
  const chamar = async (metodo, caminho, { cookie = '', corpo } = {}) => {
    const resposta = await fetch(base + caminho, {
      method: metodo, redirect: 'manual',
      headers: { cookie, 'X-Metas-Requisicao': '1', ...(corpo ? { 'Content-Type': 'application/json' } : {}) },
      body: corpo ? JSON.stringify(corpo) : undefined,
    });
    const texto = await resposta.text();
    let dados = texto;
    try { dados = JSON.parse(texto); } catch { /* HTML */ }
    return { status: resposta.status, dados };
  };
  const entrar = async (login) => {
    const id = (await db.get('SELECT id FROM usuarios WHERE login = ?', login)).id;
    const resposta = await fetch(`${base}/auth/simular`, {
      method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `usuario_id=${id}`,
    });
    return resposta.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith('metas_sessao='));
  };
  return { chamar, entrar, fechar: () => new Promise((r) => servidor.close(r)) };
}

test('rotas: pausar e retomar só pelo planejamento; fluxo parado na pausa; validar na agência pelo próprio planejador', async () => {
  const db = await novoBanco();
  const srv = await subirServidor(db);
  try {
    const [f1, f2] = [await idFilial(db, '0101'), await idFilial(db, '0102')];
    const agencia = await srv.entrar('agencia.0101@exemplo.coop');
    const grdC = await srv.entrar('grd@exemplo.coop');
    const master = await srv.entrar('master@exemplo.coop');
    const adminC = await srv.entrar('admin@exemplo.coop');

    assert.equal((await srv.chamar('POST', `/api/ciclos/${ANO}/pausar`, { cookie: agencia, corpo: { motivo: 'x' } })).status, 403);
    assert.equal((await srv.chamar('POST', `/api/ciclos/${ANO}/pausar`, { cookie: grdC, corpo: { motivo: 'x' } })).status, 403);
    assert.equal((await srv.chamar('PUT', `/api/ciclos/${ANO}/validacao`, { cookie: agencia, corpo: { obrigatoria: true } })).status, 403);
    const pausado = await srv.chamar('POST', `/api/ciclos/${ANO}/pausar`, { cookie: master, corpo: { motivo: 'Manutenção dos cadastros' } });
    assert.equal(pausado.status, 200);
    assert.equal(pausado.dados.pausa.pausado_por, 'master@exemplo.coop');

    // Na pausa: a agência não envia nem valida; o GRD não valida; o master não reabre; o administrador segue.
    const corpo1 = { ano: ANO, filial_id: f1 };
    const negado = await srv.chamar('POST', '/api/mesa/validar-agencia', { cookie: agencia, corpo: corpo1 });
    assert.equal(negado.status, 409);
    assert.match(negado.dados.erro ?? JSON.stringify(negado.dados), /pausado/);
    assert.equal((await srv.chamar('POST', '/api/mesa/enviar', { cookie: agencia, corpo: corpo1 })).status, 409);
    assert.equal((await srv.chamar('POST', '/api/mesa/validar', { cookie: grdC, corpo: corpo1 })).status, 409);
    const resumo = await srv.chamar('GET', `/api/mesa/resumo?ano=${ANO}&filial_id=${f1}`, { cookie: agencia });
    assert.equal(resumo.dados.calendario.modo, 'PAUSADO');
    assert.equal((await srv.chamar('POST', '/api/mesa/validar', { cookie: adminC, corpo: { ano: ANO, filial_id: f2 } })).status, 200);
    assert.equal((await srv.chamar('POST', '/api/mesa/reabrir', { cookie: master, corpo: { ano: ANO, filial_id: f2 } })).status, 409);

    assert.equal((await srv.chamar('POST', `/api/ciclos/${ANO}/retomar`, { cookie: master })).status, 200);
    assert.equal((await srv.chamar('POST', `/api/ciclos/${ANO}/retomar`, { cookie: master })).status, 409);

    // Validar na agência: só a própria agência; o GRD não usa essa rota.
    assert.equal((await srv.chamar('POST', '/api/mesa/validar-agencia', { cookie: agencia, corpo: { ano: ANO, filial_id: f2 } })).status, 403);
    assert.equal((await srv.chamar('POST', '/api/mesa/validar-agencia', { cookie: grdC, corpo: corpo1 })).status, 403);
    const validada = await srv.chamar('POST', '/api/mesa/validar-agencia', { cookie: agencia, corpo: corpo1 });
    assert.equal(validada.status, 200);
    assert.equal(validada.dados.fluxo.validado_pela, 'AGENCIA');

    // Com o GRD obrigatório, a rota recusa.
    assert.equal((await srv.chamar('POST', '/api/mesa/reabrir', { cookie: master, corpo: corpo1 })).status, 200);
    assert.equal((await srv.chamar('PUT', `/api/ciclos/${ANO}/validacao`, { cookie: master, corpo: { obrigatoria: true } })).status, 200);
    assert.equal((await srv.chamar('POST', '/api/mesa/validar-agencia', { cookie: agencia, corpo: corpo1 })).status, 409);

    const acoes = (await db.all('SELECT acao FROM auditoria')).map((a) => a.acao);
    assert.ok(acoes.some((a) => a.includes('/pausar')) && acoes.some((a) => a.includes('/validar-agencia')));
  } finally {
    await srv.fechar();
  }
});
