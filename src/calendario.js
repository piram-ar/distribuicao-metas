// Calendário do ciclo (v2.3): janela de distribuição (ciclos.distribuicao_inicio/fim) e janelas mensais de ajuste
// (ciclo_janelas). As regras de situação ficam em shared/calendario.js; aqui, leitura e gravação, com as regras de
// edição: janela que já terminou só pode ser prorrogada (novo fechamento a partir de hoje); janela em curso não muda
// a abertura; só janela futura é excluída; janelas de ajuste não se sobrepõem. Quem edita: parametros.editar
// (administrador e planejador master). "Hoje" é a data local do servidor, como nos vínculos (src/vinculos.js).
// v2.4: pausa do ciclo para manutenção (ciclo_pausas; não mexe nas datas) e a opção "validação do GRD obrigatória".
import { ErroNegocio } from './erros.js';
import { hoje } from './vinculos.js';
import {
  situacaoCalendario, janelasDoCiclo, ehDataIso, dataBr, mesPorExtenso, janelaPelaRegra,
} from '../shared/calendario.js';

const agora = () => new Date().toISOString();

async function cicloExistente(db, ano) {
  const ciclo = await db.get('SELECT * FROM ciclos WHERE ano = ?', ano);
  if (!ciclo) throw new ErroNegocio(404, `Ciclo ${ano} não cadastrado.`);
  return ciclo;
}

const listarAjustes = (db, ano) => db.all('SELECT * FROM ciclo_janelas WHERE ano_ciclo = ? ORDER BY mes', ano);
export const pausaAberta = async (db, ano) => (await db.get('SELECT * FROM ciclo_pausas WHERE ano_ciclo = ? AND fim IS NULL', ano)) ?? null;

// Situação de hoje (modo, janela atual e próxima, pausa): base da trava de edição da Mesa e do fluxo.
export async function situacaoDoCiclo(db, ano, { dia = hoje() } = {}) {
  const ciclo = await cicloExistente(db, ano);
  return situacaoCalendario(ciclo, await listarAjustes(db, ano), dia, await pausaAberta(db, ano));
}

export async function obterCalendario(db, ano) {
  const ciclo = await cicloExistente(db, ano);
  const ajustes = await listarAjustes(db, ano);
  const pausas = await db.all('SELECT * FROM ciclo_pausas WHERE ano_ciclo = ? ORDER BY inicio DESC, id DESC', ano);
  const pausa = pausas.find((x) => x.fim === null) ?? null;
  const dia = hoje();
  return {
    ano,
    hoje: dia,
    distribuicao: { inicio: ciclo.distribuicao_inicio ?? null, fim: ciclo.distribuicao_fim ?? null },
    ajustes,
    janelas: janelasDoCiclo(ciclo, ajustes),
    situacao: situacaoCalendario(ciclo, ajustes, dia, pausa),
    pausa,
    pausas,
    validacao_grd_obrigatoria: Number(ciclo.validacao_grd_obrigatoria ?? 0) === 1,
  };
}

// ---------------------------------------------------------------- Pausa do ciclo (v2.4)

// Pausa o ciclo para manutenção: a Mesa fica só para consulta e o fluxo (enviar, validar, devolver, reabrir) para, para
// quem não é administrador (src/mesa.js). As datas das janelas não mudam. Motivo obrigatório (aparece para todos).
export async function pausarCiclo(db, ano, { motivo } = {}, { usuario = null } = {}) {
  await cicloExistente(db, ano);
  const texto = String(motivo ?? '').trim();
  if (!texto) throw new ErroNegocio(422, 'Informe o motivo da pausa (ele aparece para as agências e os GRDs).');
  if (texto.length > 500) throw new ErroNegocio(422, 'O motivo da pausa pode ter até 500 caracteres.');
  await db.transacao(async () => {
    if (await pausaAberta(db, ano)) throw new ErroNegocio(409, `O ciclo ${ano} já está pausado.`);
    await db.run('INSERT INTO ciclo_pausas (ano_ciclo, inicio, fim, motivo, pausado_por, retomado_por) VALUES (?, ?, NULL, ?, ?, NULL)',
      ano, agora(), texto, usuario);
  });
  return obterCalendario(db, ano);
}

export async function retomarCiclo(db, ano, { usuario = null } = {}) {
  await cicloExistente(db, ano);
  await db.transacao(async () => {
    const pausa = await pausaAberta(db, ano);
    if (!pausa) throw new ErroNegocio(409, `O ciclo ${ano} não está pausado.`);
    await db.run('UPDATE ciclo_pausas SET fim = ?, retomado_por = ? WHERE id = ?', agora(), usuario, pausa.id);
  });
  return obterCalendario(db, ano);
}

// Validação do GRD obrigatória no ciclo (v2.4; padrão: não). Desligada, a agência pode validar a própria distribuição
// sem enviar ao GRD. Ligar não desfaz as agências já validadas por elas mesmas.
export async function definirValidacaoGrd(db, ano, { obrigatoria } = {}) {
  await cicloExistente(db, ano);
  if (typeof obrigatoria !== 'boolean') throw new ErroNegocio(422, 'Informe se a validação do GRD é obrigatória (sim ou não).');
  await db.run('UPDATE ciclos SET validacao_grd_obrigatoria = ?, atualizado_em = ? WHERE ano = ?', obrigatoria ? 1 : 0, agora(), ano);
  return obterCalendario(db, ano);
}

function lerData(valor, rotulo) {
  const texto = String(valor ?? '').trim();
  const iso = /^\d{2}\/\d{2}\/\d{4}$/.test(texto) ? texto.split('/').reverse().join('-') : texto;
  if (!ehDataIso(iso)) throw new ErroNegocio(422, `${rotulo}: informe uma data válida (DD/MM/AAAA).`);
  return iso;
}

// Regras comuns de alteração de uma janela (`atual` = como está gravada, ou null se nova).
function conferirAlteracao(atual, inicio, fim, dia, nome) {
  if (fim < inicio) throw new ErroNegocio(422, `${nome}: o fechamento (${dataBr(fim)}) é anterior à abertura (${dataBr(inicio)}).`);
  const mudou = !atual || atual.inicio !== inicio || atual.fim !== fim;
  if (!mudou) return;
  if (fim < dia) throw new ErroNegocio(422, `${nome}: o fechamento não pode ficar no passado (${dataBr(fim)}). Para prorrogar, informe uma data a partir de hoje.`);
  if (atual && atual.inicio <= dia && inicio !== atual.inicio) {
    throw new ErroNegocio(422, `${nome}: a janela já abriu em ${dataBr(atual.inicio)}; só o fechamento pode mudar (prorrogar ou antecipar).`);
  }
}

// Janela de distribuição do ciclo. As duas datas vazias removem a janela (só se ela ainda não abriu).
export async function definirDistribuicao(db, ano, { inicio, fim } = {}) {
  const ciclo = await cicloExistente(db, ano);
  const dia = hoje();
  const atual = ciclo.distribuicao_inicio && ciclo.distribuicao_fim ? { inicio: ciclo.distribuicao_inicio, fim: ciclo.distribuicao_fim } : null;
  const vazio = (v) => v === null || v === undefined || String(v).trim() === '';
  if (vazio(inicio) && vazio(fim)) {
    if (atual && atual.inicio <= dia) throw new ErroNegocio(422, `A janela de distribuição já abriu em ${dataBr(atual.inicio)} e não pode ser removida; ajuste o fechamento.`);
    await db.run('UPDATE ciclos SET distribuicao_inicio = NULL, distribuicao_fim = NULL, atualizado_em = ? WHERE ano = ?', agora(), ano);
    return obterCalendario(db, ano);
  }
  const ini = lerData(inicio, 'Abertura da distribuição');
  const f = lerData(fim, 'Fechamento da distribuição');
  conferirAlteracao(atual, ini, f, dia, 'Distribuição do ciclo');
  await db.run('UPDATE ciclos SET distribuicao_inicio = ?, distribuicao_fim = ?, atualizado_em = ? WHERE ano = ?', ini, f, agora(), ano);
  return obterCalendario(db, ano);
}

async function conferirSobreposicao(db, ano, inicio, fim, idIgnorar = null) {
  const outra = (await listarAjustes(db, ano)).find((j) => j.id !== idIgnorar && j.inicio <= fim && inicio <= j.fim);
  if (outra) {
    throw new ErroNegocio(422, `As datas coincidem com a janela de ajuste de ${mesPorExtenso(outra.mes)} (${dataBr(outra.inicio)} a ${dataBr(outra.fim)}): as janelas de ajuste não podem se sobrepor.`);
  }
}

function lerMes(valor) {
  const mes = Number(valor);
  if (!Number.isInteger(mes) || mes < 1 || mes > 12) throw new ErroNegocio(422, 'Escolha o mês de referência da janela (janeiro a dezembro).');
  return mes;
}

const textoObservacao = (v) => (String(v ?? '').trim().slice(0, 500) || null);

export async function criarJanela(db, ano, corpo, { usuario = null } = {}) {
  await cicloExistente(db, ano);
  const mes = lerMes(corpo.mes);
  const nome = `Ajuste de ${mesPorExtenso(mes)}`;
  if (await db.get('SELECT 1 FROM ciclo_janelas WHERE ano_ciclo = ? AND mes = ?', ano, mes)) {
    throw new ErroNegocio(409, `O ciclo ${ano} já tem janela de ajuste de ${mesPorExtenso(mes)}: altere as datas dela.`);
  }
  const inicio = lerData(corpo.inicio, `${nome}: abertura`);
  const fim = lerData(corpo.fim, `${nome}: fechamento`);
  conferirAlteracao(null, inicio, fim, hoje(), nome);
  await conferirSobreposicao(db, ano, inicio, fim);
  await db.run(`INSERT INTO ciclo_janelas (ano_ciclo, mes, inicio, fim, observacao, atualizado_em, atualizado_por)
    VALUES (?, ?, ?, ?, ?, ?, ?)`, ano, mes, inicio, fim, textoObservacao(corpo.observacao), agora(), usuario);
  return obterCalendario(db, ano);
}

async function janelaDoCiclo(db, ano, id) {
  const janela = await db.get('SELECT * FROM ciclo_janelas WHERE id = ? AND ano_ciclo = ?', id, ano);
  if (!janela) throw new ErroNegocio(404, 'Janela de ajuste não encontrada.');
  return janela;
}

// O mês de referência não muda (exclua e crie outra, se a janela ainda não abriu).
export async function alterarJanela(db, ano, id, corpo, { usuario = null } = {}) {
  const atual = await janelaDoCiclo(db, ano, id);
  const nome = `Ajuste de ${mesPorExtenso(atual.mes)}`;
  const inicio = corpo.inicio === undefined ? atual.inicio : lerData(corpo.inicio, `${nome}: abertura`);
  const fim = corpo.fim === undefined ? atual.fim : lerData(corpo.fim, `${nome}: fechamento`);
  conferirAlteracao(atual, inicio, fim, hoje(), nome);
  await conferirSobreposicao(db, ano, inicio, fim, atual.id);
  const observacao = corpo.observacao === undefined ? atual.observacao : textoObservacao(corpo.observacao);
  await db.run('UPDATE ciclo_janelas SET inicio = ?, fim = ?, observacao = ?, atualizado_em = ?, atualizado_por = ? WHERE id = ?',
    inicio, fim, observacao, agora(), usuario, atual.id);
  return obterCalendario(db, ano);
}

export async function excluirJanela(db, ano, id) {
  const atual = await janelaDoCiclo(db, ano, id);
  if (atual.inicio <= hoje()) {
    throw new ErroNegocio(422, `A janela de ajuste de ${mesPorExtenso(atual.mes)} já abriu em ${dataBr(atual.inicio)} e fica no histórico; ajuste o fechamento se precisar.`);
  }
  await db.run('DELETE FROM ciclo_janelas WHERE id = ?', atual.id);
  return obterCalendario(db, ano);
}

// Cria as janelas que faltam pela regra (abre no dia D; fecha no n-ésimo dia de segunda a sexta antes do fim do mês),
// nos meses de `de` a `ate` do ano do ciclo. Meses que já têm janela, cuja janela terminaria no passado ou que se
// sobreporiam a outra ficam de fora, com o motivo.
export async function gerarJanelas(db, ano, corpo, { usuario = null } = {}) {
  await cicloExistente(db, ano);
  const diaAbertura = Number(corpo.dia_abertura ?? 20);
  const nDiaUtil = Number(corpo.dia_util_fechamento ?? 2);
  const de = lerMes(corpo.de ?? 1);
  const ate = lerMes(corpo.ate ?? 12);
  if (!Number.isInteger(diaAbertura) || diaAbertura < 1 || diaAbertura > 28) throw new ErroNegocio(422, 'O dia de abertura deve ficar entre 1 e 28.');
  if (!Number.isInteger(nDiaUtil) || nDiaUtil < 1 || nDiaUtil > 10) throw new ErroNegocio(422, 'Informe de 1 (último) a 10 dias úteis antes do fim do mês para o fechamento.');
  if (ate < de) throw new ErroNegocio(422, 'O mês final deve ser igual ou posterior ao inicial.');
  const dia = hoje();
  const criadas = [];
  const ignoradas = [];
  for (let mes = de; mes <= ate; mes++) {
    const { inicio, fim } = janelaPelaRegra(ano, mes, diaAbertura, nDiaUtil);
    const nome = mesPorExtenso(mes);
    try {
      if (await db.get('SELECT 1 FROM ciclo_janelas WHERE ano_ciclo = ? AND mes = ?', ano, mes)) throw new ErroNegocio(409, 'já tem janela');
      if (fim < dia) throw new ErroNegocio(422, 'terminaria no passado');
      await conferirSobreposicao(db, ano, inicio, fim);
      await db.run(`INSERT INTO ciclo_janelas (ano_ciclo, mes, inicio, fim, observacao, atualizado_em, atualizado_por)
        VALUES (?, ?, ?, ?, NULL, ?, ?)`, ano, mes, inicio, fim, agora(), usuario);
      criadas.push(mes);
    } catch (e) {
      if (!(e instanceof ErroNegocio)) throw e;
      ignoradas.push({ mes, motivo: `${nome}: ${e.status === 422 && e.message.startsWith('As datas') ? 'coincide com outra janela' : e.message}` });
    }
  }
  return { ...(await obterCalendario(db, ano)), criadas, ignoradas };
}
