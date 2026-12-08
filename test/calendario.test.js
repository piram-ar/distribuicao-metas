// v2.3: calendário do ciclo — janela de distribuição, janelas mensais de ajuste, regras de edição das janelas e a trava
// da Mesa (fora da janela só consulta; na janela do mês M só M em diante; agência validada volta para o rascunho).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bancoVazio } from './apoio.js';
import { popularSeed, ANO_CICLO_EXEMPLO as ANO, ANO_CICLO_ANDAMENTO } from '../src/seed.js';
import * as mesa from '../src/mesa.js';
import * as calendario from '../src/calendario.js';
import { hoje } from '../src/vinculos.js';
import { situacaoCalendario, diaUtilDoFim, janelaPelaRegra, textoSituacao, ehDataIso } from '../shared/calendario.js';
import { soma } from '../shared/engine.js';
import { exportar } from '../src/exportacao.js';

async function novoBanco() {
  const db = await bancoVazio();
  await popularSeed(db);
  return db;
}
const idFilial = async (db, codigo) => (await db.get('SELECT id FROM filiais WHERE codigo_filial = ?', codigo)).id;
const deslocar = (dias) => {
  const d = new Date(`${hoje()}T12:00:00`);
  d.setDate(d.getDate() + dias);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const admin = { login: 'admin', perfil: 'ADMINISTRADOR', filiais: [] };
const grd = { login: 'grd', perfil: 'GRD', filiais: [] };

// Janela gravada direto (sem as regras de edição), para montar o cenário.
async function janela(db, ano, mes, inicio, fim) {
  await db.run(`INSERT INTO ciclo_janelas (ano_ciclo, mes, inicio, fim, atualizado_em) VALUES (?, ?, ?, ?, ?)`, ano, mes, inicio, fim, new Date().toISOString());
}

test('calendário: situação do dia, dias úteis do fim do mês e regra de geração', () => {
  const ciclo = { distribuicao_inicio: '2026-12-15', distribuicao_fim: '2027-01-15' };
  const ajustes = [{ id: 1, mes: 1, inicio: '2027-01-20', fim: '2027-01-28' }, { id: 2, mes: 2, inicio: '2027-02-20', fim: '2027-02-25' }];
  assert.equal(situacaoCalendario({}, [], '2027-01-01').modo, 'LIVRE');
  assert.equal(situacaoCalendario({}, [], '2027-01-01').mes_minimo, 1);
  const fechado = situacaoCalendario(ciclo, ajustes, '2026-12-01');
  assert.deepEqual([fechado.modo, fechado.proxima.tipo, fechado.mes_minimo], ['FECHADO', 'DISTRIBUICAO', null]);
  assert.match(textoSituacao(fechado), /Próxima: distribuição do ciclo, de 15\/12 a 15\/01\/2027/);
  assert.equal(situacaoCalendario(ciclo, ajustes, '2026-12-15').modo, 'DISTRIBUICAO');
  assert.equal(situacaoCalendario(ciclo, ajustes, '2027-01-15').modo, 'DISTRIBUICAO'); // o último dia entra
  const entre = situacaoCalendario(ciclo, ajustes, '2027-01-16');
  assert.deepEqual([entre.modo, entre.proxima.mes], ['FECHADO', 1]);
  const ajuste = situacaoCalendario(ciclo, ajustes, '2027-02-21');
  assert.deepEqual([ajuste.modo, ajuste.mes_minimo, ajuste.atual.id], ['AJUSTE', 2, 2]);
  assert.match(textoSituacao(ajuste), /ajuste de fevereiro aberta até 25\/02\/2027: fevereiro e os meses seguintes/);
  // A distribuição prevalece se coincidir com um ajuste.
  assert.equal(situacaoCalendario(ciclo, [{ id: 3, mes: 1, inicio: '2027-01-10', fim: '2027-01-12' }], '2027-01-11').modo, 'DISTRIBUICAO');
  assert.match(textoSituacao(situacaoCalendario(ciclo, ajustes, '2027-03-01')), /Não há janela futura/);

  // Penúltimo dia de segunda a sexta: dez/2026 termina numa quinta (31) → 30; jan/2027 termina num domingo → 28 (quinta).
  assert.equal(diaUtilDoFim(2026, 12, 2), '2026-12-30');
  assert.equal(diaUtilDoFim(2027, 1, 1), '2027-01-29');
  assert.equal(diaUtilDoFim(2027, 1, 2), '2027-01-28');
  assert.deepEqual(janelaPelaRegra(2027, 2, 20, 2), { mes: 2, inicio: '2027-02-20', fim: '2027-02-25' });
  // Abertura depois do fechamento: a janela fica de um dia só.
  assert.deepEqual(janelaPelaRegra(2027, 1, 28, 5), { mes: 1, inicio: '2027-01-25', fim: '2027-01-25' });
  assert.equal(ehDataIso('2027-02-29'), false);
  assert.equal(ehDataIso('2028-02-29'), true);
});

test('calendário: regras de edição das janelas (prorrogar, não sobrepor, não apagar o que já abriu)', async () => {
  const db = await novoBanco();
  let cal = await calendario.obterCalendario(db, ANO);
  assert.equal(cal.situacao.modo, 'LIVRE');

  // Distribuição: abre hoje e fecha daqui a 10 dias; datas também em DD/MM/AAAA.
  const br = (iso) => iso.split('-').reverse().join('/');
  cal = await calendario.definirDistribuicao(db, ANO, { inicio: br(hoje()), fim: deslocar(10) });
  assert.deepEqual([cal.distribuicao.inicio, cal.situacao.modo], [hoje(), 'DISTRIBUICAO']);
  await assert.rejects(() => calendario.definirDistribuicao(db, ANO, { inicio: deslocar(1), fim: deslocar(10) }), /já abriu/);
  await assert.rejects(() => calendario.definirDistribuicao(db, ANO, {}), /não pode ser removida/);
  await assert.rejects(() => calendario.definirDistribuicao(db, ANO, { inicio: hoje(), fim: deslocar(-1) }), /anterior à abertura|passado/);
  cal = await calendario.definirDistribuicao(db, ANO, { inicio: hoje(), fim: deslocar(20) }); // prorroga
  assert.equal(cal.distribuicao.fim, deslocar(20));
  await assert.rejects(() => calendario.definirDistribuicao(db, ANO, { inicio: '31/02/2027', fim: deslocar(20) }), /data válida/);

  // Ajuste: mês único, sem sobreposição, fechamento não pode ficar no passado.
  cal = await calendario.criarJanela(db, ANO, { mes: 3, inicio: deslocar(30), fim: deslocar(35), observacao: 'Fechamento antecipado pelo feriado' }, { usuario: 'master' });
  const marco = cal.ajustes.find((j) => j.mes === 3);
  assert.equal(marco.atualizado_por, 'master');
  await assert.rejects(() => calendario.criarJanela(db, ANO, { mes: 3, inicio: deslocar(40), fim: deslocar(41) }), /já tem janela/);
  await assert.rejects(() => calendario.criarJanela(db, ANO, { mes: 4, inicio: deslocar(34), fim: deslocar(38) }), /sobrepor/);
  await assert.rejects(() => calendario.criarJanela(db, ANO, { mes: 4, inicio: deslocar(-5), fim: deslocar(-1) }), /passado/);
  await assert.rejects(() => calendario.criarJanela(db, ANO, { mes: 13, inicio: deslocar(50), fim: deslocar(51) }), /mês de referência/);
  cal = await calendario.alterarJanela(db, ANO, marco.id, { inicio: deslocar(31) });
  assert.equal(cal.ajustes.find((j) => j.mes === 3).inicio, deslocar(31));

  // Janela que já terminou: só o fechamento muda (prorrogação), para hoje ou depois; não sai do calendário.
  await janela(db, ANO, 1, deslocar(-10), deslocar(-2));
  const janeiro = (await calendario.obterCalendario(db, ANO)).ajustes.find((j) => j.mes === 1);
  await assert.rejects(() => calendario.alterarJanela(db, ANO, janeiro.id, { fim: deslocar(-1) }), /passado/);
  await assert.rejects(() => calendario.alterarJanela(db, ANO, janeiro.id, { inicio: deslocar(-9), fim: hoje() }), /já abriu/);
  await assert.rejects(() => calendario.excluirJanela(db, ANO, janeiro.id), /já abriu/);
  cal = await calendario.alterarJanela(db, ANO, janeiro.id, { fim: hoje() });
  assert.equal(cal.ajustes.find((j) => j.mes === 1).fim, hoje());
  cal = await calendario.excluirJanela(db, ANO, marco.id);
  assert.ok(!cal.ajustes.some((j) => j.mes === 3));

  // Gerador pela regra: só cria o que falta e o que não terminaria no passado.
  const outroAno = ANO + 1;
  await db.run('INSERT INTO ciclos (ano, peso_historico_bp, peso_tamanho_carteira_bp, curva_sazonalidade, meses_historico) VALUES (?, 6000, 4000, ?, 24)', outroAno, 'HISTORICA');
  await calendario.criarJanela(db, outroAno, { mes: 2, inicio: `${outroAno}-02-01`, fim: `${outroAno}-02-03` });
  const gerado = await calendario.gerarJanelas(db, outroAno, { dia_abertura: 20, dia_util_fechamento: 2, de: 1, ate: 4 }, { usuario: 'master' });
  assert.deepEqual(gerado.criadas, [1, 3, 4]);
  assert.match(gerado.ignoradas[0].motivo, /fevereiro: já tem janela/);
  const jan = gerado.ajustes.find((j) => j.mes === 1);
  assert.deepEqual({ mes: jan.mes, inicio: jan.inicio, fim: jan.fim }, janelaPelaRegra(outroAno, 1, 20, 2));
  await assert.rejects(() => calendario.gerarJanelas(db, outroAno, { dia_abertura: 30 }), /entre 1 e 28/);
});

test('mesa: fora das janelas só consulta; o administrador edita; enviar e validar continuam valendo', async () => {
  const db = await novoBanco();
  const filial = await idFilial(db, '0101');
  const agencia = { login: 'agencia.0101', perfil: 'PLANEJADOR_AGENCIA', filiais: [filial] };
  const { pares } = await mesa.resumoFilial(db, ANO, filial);
  const par = pares.find((p) => p.produto_codigo === 'CRED-PES' && p.segmento_codigo === 'PF-VAR');
  const dist = await mesa.carregarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id);
  const [a, b] = dist.itens;
  const passo = Math.round(a.meses[5] * 0.01);
  const troca = [
    { grupo_id: a.grupo_id, meses: a.meses.map((v, m) => (m === 5 ? v - passo : v)) },
    { grupo_id: b.grupo_id, meses: b.meses.map((v, m) => (m === 5 ? v + passo : v)) },
  ];
  // Distribuição encerrada ontem: fechado.
  await calendario.definirDistribuicao(db, ANO, { inicio: deslocar(-1), fim: hoje() });
  await db.run('UPDATE ciclos SET distribuicao_fim = ? WHERE ano = ?', deslocar(-1), ANO);
  assert.equal((await mesa.carregarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id)).calendario.modo, 'FECHADO');
  await assert.rejects(() => mesa.salvarDistribuicao(db, dist.id, troca, { usuario: agencia }), /Fora das janelas/);
  await assert.rejects(() => mesa.regerarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id, { usuario: grd }), /Fora das janelas/);
  assert.equal((await mesa.salvarDistribuicao(db, dist.id, troca, { usuario: admin })).delta, 0);
  // Chamada interna (geração sob demanda) não olha o calendário; enviar e validar também não.
  assert.equal((await mesa.enviarFilial(db, ANO, filial, 'agencia.0101')).fluxo.status, 'ENVIADA');
  assert.equal((await mesa.validarFilial(db, ANO, filial, 'grd')).fluxo.status, 'VALIDADA');
  // Validada e fora da janela de ajuste: nem o administrador altera sem reabrir.
  await assert.rejects(() => mesa.salvarDistribuicao(db, dist.id, troca, { usuario: admin }), /validada/);
});

test('mesa: na janela de ajuste do mês M só M em diante muda; validada volta para o rascunho com a versão anterior', async () => {
  const db = await novoBanco();
  const filial = await idFilial(db, '0101');
  const agencia = { login: 'agencia.0101', perfil: 'PLANEJADOR_AGENCIA', filiais: [filial] };
  const { pares } = await mesa.resumoFilial(db, ANO, filial);
  const par = pares.find((p) => p.produto_codigo === 'CRED-PES' && p.segmento_codigo === 'PF-VAR');
  const dist = await mesa.carregarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id);
  const [a, b] = dist.itens;
  const trocar = (mes, fator = 0.01) => {
    const passo = Math.round(a.meses[mes] * fator);
    return [
      { grupo_id: a.grupo_id, meses: a.meses.map((v, m) => (m === mes ? v - passo : v)) },
      { grupo_id: b.grupo_id, meses: b.meses.map((v, m) => (m === mes ? v + passo : v)) },
    ];
  };
  await mesa.validarFilial(db, ANO, filial, 'grd');
  await janela(db, ANO, 3, deslocar(-1), deslocar(1)); // ajuste de março aberto hoje
  const aberta = await mesa.carregarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id);
  assert.deepEqual([aberta.calendario.modo, aberta.calendario.mes_minimo], ['AJUSTE', 3]);

  // Fevereiro fica como está; março em diante muda.
  await assert.rejects(() => mesa.salvarDistribuicao(db, dist.id, trocar(1), { usuario: agencia }), /janela de ajuste de março, só março e os meses seguintes/);
  const s = await mesa.salvarDistribuicao(db, dist.id, trocar(2), { usuario: agencia });
  assert.equal(s.delta, 0);
  const r = await mesa.resumoFilial(db, ANO, filial);
  assert.equal(r.fluxo.status, 'RASCUNHO');
  assert.equal(r.eventos[0].evento, 'REABRIR');
  assert.match(r.eventos[0].observacao, /^Janela de ajuste de março\/\d{4} .*precisa ser validada de novo/);
  const versoes = await db.all('SELECT versao, mes_inicio, motivo, anterior_json FROM distribuicao_versoes WHERE distribuicao_id = ?', dist.id);
  assert.equal(versoes.length, 1);
  assert.equal(versoes[0].mes_inicio, 3);
  assert.deepEqual(JSON.parse(versoes[0].anterior_json).itens.find((i) => i.grupo_id === a.grupo_id).ajustados, a.meses);
  // Segundo salvamento na mesma janela: sem nova versão nem novo evento.
  await mesa.salvarDistribuicao(db, dist.id, trocar(3), { usuario: agencia });
  assert.equal((await db.all('SELECT 1 FROM distribuicao_versoes WHERE distribuicao_id = ?', dist.id)).length, 1);
  assert.equal((await mesa.resumoFilial(db, ANO, filial)).eventos[0].evento, 'REABRIR');
  // O administrador altera qualquer mês, mesmo na janela.
  const atual = await mesa.carregarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id);
  const [a2, b2] = atual.itens;
  const passo = Math.round(a2.meses[0] * 0.01);
  await mesa.salvarDistribuicao(db, dist.id, [
    { grupo_id: a2.grupo_id, meses: a2.meses.map((v, m) => (m === 0 ? v - passo : v)) },
    { grupo_id: b2.grupo_id, meses: b2.meses.map((v, m) => (m === 0 ? v + passo : v)) },
  ], { usuario: admin });

  // Regerar na janela: refaz de março em diante; janeiro e fevereiro ficam como estavam.
  const antes = await mesa.carregarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id);
  const regerada = await mesa.regerarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id, { usuario: agencia });
  assert.equal(regerada.mes_inicio, 3);
  for (const item of regerada.itens) {
    assert.deepEqual(item.meses.slice(0, 2), antes.itens.find((i) => i.grupo_id === item.grupo_id).meses.slice(0, 2));
  }
  assert.equal(soma(regerada.itens.flatMap((i) => i.meses)), regerada.meta_anual);
});

test('mesa: janela de ajuste de janeiro grava versão a partir de janeiro', async () => {
  const db = await novoBanco();
  const filial = await idFilial(db, '0101');
  const agencia = { login: 'agencia.0101', perfil: 'PLANEJADOR_AGENCIA', filiais: [filial] };
  const { pares } = await mesa.resumoFilial(db, ANO, filial);
  const par = pares.find((p) => p.produto_codigo === 'CRED-PES' && p.segmento_codigo === 'PF-VAR');
  const dist = await mesa.carregarDistribuicao(db, ANO, filial, par.segmento_id, par.produto_id);
  await janela(db, ANO, 1, hoje(), hoje());
  const [a, b] = dist.itens;
  const passo = Math.round(a.meses[0] * 0.01);
  await mesa.salvarDistribuicao(db, dist.id, [
    { grupo_id: a.grupo_id, meses: a.meses.map((v, m) => (m === 0 ? v - passo : v)) },
    { grupo_id: b.grupo_id, meses: b.meses.map((v, m) => (m === 0 ? v + passo : v)) },
  ], { usuario: agencia });
  const [versao] = await db.all('SELECT mes_inicio FROM distribuicao_versoes WHERE distribuicao_id = ?', dist.id);
  assert.equal(versao.mes_inicio, 1);
  // Agência em rascunho: nada a reabrir.
  assert.ok(!(await mesa.resumoFilial(db, ANO, filial)).eventos.length);
});

test('dados de exemplo: o ciclo em andamento tem calendário e o ciclo novo não', async () => {
  const db = await novoBanco();
  const andamento = await calendario.obterCalendario(db, ANO_CICLO_ANDAMENTO);
  assert.deepEqual(andamento.distribuicao, { inicio: `${ANO_CICLO_ANDAMENTO - 1}-12-15`, fim: `${ANO_CICLO_ANDAMENTO}-01-15` });
  assert.equal(andamento.ajustes.length, 12);
  assert.ok(andamento.ajustes.every((j) => j.inicio.endsWith('-20') && j.fim >= j.inicio));
  assert.equal((await calendario.obterCalendario(db, ANO)).situacao.modo, 'LIVRE');
  // Base do Power BI.
  const base = await exportar(db, 'calendario_ciclo', { ano: ANO_CICLO_ANDAMENTO });
  assert.deepEqual(base.colunas, ['ano_ciclo', 'tipo', 'mes_referencia', 'abertura', 'fechamento', 'observacao']);
  assert.equal(base.linhas.length, 13);
  assert.deepEqual(base.linhas[0].slice(1, 5), ['DISTRIBUICAO', null, `${ANO_CICLO_ANDAMENTO - 1}-12-15`, `${ANO_CICLO_ANDAMENTO}-01-15`]);
  assert.equal((await exportar(db, 'calendario_ciclo', { ano: ANO })).linhas.length, 0);
});
