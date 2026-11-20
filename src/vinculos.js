import { ErroNegocio } from './erros.js';
import { transacao } from './db.js';
import { PAPEIS } from './entidades.js';

// Vínculos com vigência: carteira → grupo, grupo → responsáveis (gerente, assistente e promotor de negócios),
// agência → GRD, responsável → agência e segmento, e a situação (admissão/desligamento) dos responsáveis e GRDs.
// O vínculo vigente fica na própria tabela (coluna `coluna`) e o histórico em `tabela`, com
// início inclusivo e fim exclusivo. É o que permite analisar, no tempo, o desempenho do grupo
// independente do gerente e os grupos/carteiras por onde cada gerente passou.
//  - `situacao`: o alvo é o texto do status (ATIVO/INATIVO), não um registro de outra tabela.
//  - `doProprio`: histórico só do dono; é apagado junto quando o registro é excluído.
export const SITUACOES = { ATIVO: 'Ativo (admissão ou readmissão)', INATIVO: 'Desligado' };

// Vínculos de cada papel de responsável (ex.: grupo_gerente, gerente_filial, gerente_segmento, gerente_situacao).
const vinculosDoPapel = ({ papel, tabela, coluna, rotulo }) => ({
  [`grupo_${papel}`]: {
    tabela: `vinculos_grupo_${papel}`, dono: 'grupo_carteira_id', alvo: coluna,
    tabelaDono: 'grupos_carteira', coluna, tabelaAlvo: tabela,
    rotulo: `Grupo de carteira → ${rotulo.toLowerCase()}`,
  },
  [`${papel}_filial`]: {
    tabela: `vinculos_${papel}_filial`, dono: coluna, alvo: 'filial_id',
    tabelaDono: tabela, coluna: 'filial_id', tabelaAlvo: 'filiais',
    rotulo: `${rotulo} → agência`, doProprio: true,
  },
  [`${papel}_segmento`]: {
    tabela: `vinculos_${papel}_segmento`, dono: coluna, alvo: 'segmento_id',
    tabelaDono: tabela, coluna: 'segmento_principal_id', tabelaAlvo: 'segmentos',
    rotulo: `${rotulo} → segmento`, doProprio: true,
  },
  [`${papel}_situacao`]: {
    tabela: `vinculos_${papel}_situacao`, dono: coluna, alvo: 'situacao',
    tabelaDono: tabela, coluna: 'status', situacao: true,
    rotulo: `${rotulo}: admissão e desligamento`, doProprio: true,
  },
});

export const TIPOS_VINCULO = {
  carteira_grupo: {
    tabela: 'vinculos_carteira_grupo', dono: 'carteira_id', alvo: 'grupo_carteira_id',
    tabelaDono: 'carteiras', coluna: 'grupo_carteira_id', tabelaAlvo: 'grupos_carteira',
    rotulo: 'Carteira → grupo de carteira',
  },
  filial_grd: {
    tabela: 'vinculos_filial_grd', dono: 'filial_id', alvo: 'grd_id',
    tabelaDono: 'filiais', coluna: 'grd_id', tabelaAlvo: 'grds',
    rotulo: 'Agência → GRD',
  },
  ...Object.assign({}, ...PAPEIS.map(vinculosDoPapel)),
  grd_situacao: {
    tabela: 'vinculos_grd_situacao', dono: 'grd_id', alvo: 'situacao',
    tabelaDono: 'grds', coluna: 'status', situacao: true,
    rotulo: 'GRD: admissão e desligamento', doProprio: true,
  },
};

const dois = (n) => String(n).padStart(2, '0');
export function hoje() {
  const d = new Date();
  return `${d.getFullYear()}-${dois(d.getMonth() + 1)}-${dois(d.getDate())}`;
}
const formatar = (iso) => iso.split('-').reverse().join('/');

// Data de vigência informada (AAAA-MM-DD ou DD/MM/AAAA); vazia = hoje. Não aceita data futura.
export function lerVigencia(valor) {
  if (valor === undefined || valor === null || String(valor).trim() === '') return hoje();
  const s = String(valor).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) {
    const br = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (br) m = [s, br[3], dois(br[2]), dois(br[1])];
  }
  const d = m && new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (!d || d.getUTCDate() !== Number(m[3]) || d.getUTCMonth() !== Number(m[2]) - 1) {
    throw new ErroNegocio(422, 'Data de vigência inválida (use DD/MM/AAAA).');
  }
  const iso = `${m[1]}-${m[2]}-${m[3]}`;
  if (iso > hoje()) throw new ErroNegocio(422, 'A data de vigência não pode ser futura.');
  return iso;
}

// Troca o vínculo de `donoId` para `novoId` (null = sem vínculo) a partir de `inicio`.
// Encerra o vínculo vigente na véspera lógica (fim = início do novo); uma troca no mesmo dia
// do início do vínculo atual o substitui (correção). Devolve true se houve mudança.
export async function registrarVinculo(db, tipo, donoId, novoId, { inicio = hoje(), usuario = null } = {}) {
  const t = TIPOS_VINCULO[tipo];
  novoId = novoId ?? null;
  return transacao(db, async () => {
    const atual = await db.get(`SELECT * FROM ${t.tabela} WHERE ${t.dono} = ? AND fim IS NULL`, donoId);
    await db.run(`UPDATE ${t.tabelaDono} SET ${t.coluna} = ? WHERE id = ?`, novoId, donoId);
    if (tipo === 'carteira_grupo') await ajustarPrincipal(db, donoId, novoId);
    if ((atual?.[t.alvo] ?? null) === novoId) return false;
    if (atual) {
      if (inicio < atual.inicio) {
        throw new ErroNegocio(422, `A vigência (${formatar(inicio)}) é anterior ao início do vínculo atual (${formatar(atual.inicio)}).`);
      }
      if (inicio === atual.inicio) (await db.run(`DELETE FROM ${t.tabela} WHERE id = ?`, atual.id));
      else (await db.run(`UPDATE ${t.tabela} SET fim = ? WHERE id = ?`, inicio, atual.id));
    } else {
      const { ultimo } = await db.get(`SELECT MAX(fim) AS ultimo FROM ${t.tabela} WHERE ${t.dono} = ?`, donoId);
      if (ultimo && inicio < ultimo) {
        throw new ErroNegocio(422, `A vigência (${formatar(inicio)}) é anterior ao fim do último vínculo (${formatar(ultimo)}).`);
      }
    }
    if (novoId !== null) {
      await db.run(`INSERT INTO ${t.tabela} (${t.dono}, ${t.alvo}, inicio, registrado_em, registrado_por) VALUES (?, ?, ?, ?, ?)`, donoId, novoId, inicio, new Date().toISOString(), usuario);
    }
    return true;
  });
}

// Carteira principal (opcional desde a v2.1), chamada depois de a carteira trocar de grupo:
//  - a principal que sai do grupo deixa de ser a principal dele (o grupo fica sem principal);
//  - a primeira carteira de um grupo vazio vira a principal dele.
async function ajustarPrincipal(db, carteiraId, grupoId) {
  await db.run('UPDATE grupos_carteira SET carteira_principal_id = NULL WHERE carteira_principal_id = ? AND id <> ?', carteiraId, grupoId ?? 0);
  if (grupoId !== null) {
    await db.run(`UPDATE grupos_carteira SET carteira_principal_id = ? WHERE id = ? AND carteira_principal_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM carteiras WHERE grupo_carteira_id = ? AND id <> ?)`, carteiraId, grupoId, grupoId, carteiraId);
  }
}

const NOMES = {
  carteiras: "codigo_carteira || ' · ' || nome",
  grupos_carteira: 'nome',
  segmentos: "codigo || ' · ' || nome",
  ...Object.fromEntries(PAPEIS.map((p) => [p.tabela, "matricula || ' · ' || nome"])),
  grds: "matricula || ' · ' || nome",
  filiais: "codigo_filial || ' · ' || nome",
};

// Histórico de um registro, olhando para os dois lados: como dono (ex.: grupos de uma carteira)
// e como alvo (ex.: carteiras que passaram pelo grupo).
export async function historicoVinculos(db, entidade, id) {
  const linhas = [];
  for (const [tipo, t] of Object.entries(TIPOS_VINCULO)) {
    if (t.situacao) {
      if (t.tabelaDono !== entidade) continue;
      linhas.push(...(await db.all(`SELECT id, inicio, fim, registrado_em, registrado_por, situacao FROM ${t.tabela}
        WHERE ${t.dono} = ? ORDER BY inicio DESC, id DESC`, id)).map(({ situacao, ...l }) => ({ ...l, relacionado: SITUACOES[situacao], tipo, rotulo: t.rotulo, lado: 'dono' })));
      continue;
    }
    for (const [lado, chave, outra, outraTabela] of [['dono', t.dono, t.alvo, t.tabelaAlvo], ['alvo', t.alvo, t.dono, t.tabelaDono]]) {
      if ((lado === 'dono' ? t.tabelaDono : t.tabelaAlvo) !== entidade) continue;
      linhas.push(...(await db.all(`SELECT v.id, v.inicio, v.fim, v.registrado_em, v.registrado_por, x.${NOMES[outraTabela]} AS relacionado
        FROM ${t.tabela} v JOIN ${outraTabela} x ON x.id = v.${outra}
        WHERE v.${chave} = ? ORDER BY v.inicio DESC, v.id DESC`, id)).map((l) => ({ ...l, tipo, rotulo: t.rotulo, lado })));
    }
  }
  return linhas;
}

// Carteiras contempladas pelo grupo: a lista enviada passa a ser a composição do grupo.
// Carteiras de outro grupo são transferidas; as que saem da lista ficam sem grupo.
export async function definirCarteirasDoGrupo(db, grupoId, carteiraIds, { inicio = hoje(), usuario = null } = {}) {
  if (!Array.isArray(carteiraIds)) throw new ErroNegocio(422, 'Lista de carteiras inválida.');
  const grupo = await db.get('SELECT * FROM grupos_carteira WHERE id = ?', grupoId);
  if (!grupo) throw new ErroNegocio(404, 'Grupo de carteira não encontrado.');
  const ids = new Set(carteiraIds.map(Number));
  const atuais = (await db.all('SELECT id FROM carteiras WHERE grupo_carteira_id = ?', grupoId)).map((c) => c.id);
  if (ids.size && grupo.status !== 'ATIVO') throw new ErroNegocio(422, 'O grupo está inativo: reative-o antes de vincular carteiras.');
  return transacao(db, async () => {
    let incluidas = 0;
    let removidas = 0;
    for (const id of ids) {
      const c = await db.get('SELECT * FROM carteiras WHERE id = ?', id);
      if (!c) throw new ErroNegocio(422, `Carteira ${id} não encontrada.`);
      if (c.grupo_carteira_id === grupoId) continue;
      if (c.filial_id !== grupo.filial_id) throw new ErroNegocio(422, `A carteira ${c.codigo_carteira} é de outra agência.`);
      if (c.status !== 'ATIVO') throw new ErroNegocio(422, `A carteira ${c.codigo_carteira} está inativa.`);
      await registrarVinculo(db, 'carteira_grupo', id, grupoId, { inicio, usuario });
      incluidas++;
    }
    for (const id of atuais) {
      if (ids.has(id)) continue;
      await registrarVinculo(db, 'carteira_grupo', id, null, { inicio, usuario });
      removidas++;
    }
    return { incluidas, removidas };
  });
}

// Cada segmento atendido pela agência ativa (filial_segmentos; segmento ativo e não administrativo) precisa de ao
// menos um grupo que possa receber meta: ativo e com carteira ativa. Devolve as combinações que faltam (uma agência,
// ou todas com `filialId` nulo).
export function segmentosSemGrupo(db, filialId = null) {
  return db.all(`SELECT f.id AS filial_id, f.codigo_filial, f.nome AS filial_nome, s.id AS segmento_id, s.nome AS segmento_nome
    FROM filial_segmentos fs JOIN filiais f ON f.id = fs.filial_id JOIN segmentos s ON s.id = fs.segmento_id
    WHERE f.status = 'ATIVO' AND s.status = 'ATIVO' AND s.administrativo = 0 ${filialId === null ? '' : 'AND f.id = ?'}
      AND NOT EXISTS (SELECT 1 FROM grupos_carteira g JOIN carteiras c ON c.grupo_carteira_id = g.id
        WHERE g.filial_id = f.id AND g.segmento_id = s.id AND g.status = 'ATIVO' AND c.status = 'ATIVO')
    ORDER BY f.codigo_filial, s.nome`, ...(filialId === null ? [] : [filialId]));
}

// Segmentos atendidos pela agência: a lista enviada passa a ser a da agência. Só entram segmentos ativos e não
// administrativos; um segmento só sai da agência se ela não tiver grupo ativo nele.
export async function definirSegmentosDaAgencia(db, filialId, segmentoIds) {
  if (!Array.isArray(segmentoIds)) throw new ErroNegocio(422, 'Lista de segmentos inválida.');
  const ids = new Set(segmentoIds.map(Number).filter((n) => Number.isInteger(n) && n > 0));
  const atuais = new Set((await db.all('SELECT segmento_id FROM filial_segmentos WHERE filial_id = ?', filialId)).map((l) => l.segmento_id));
  return transacao(db, async () => {
    let incluidos = 0;
    let removidos = 0;
    for (const id of ids) {
      if (atuais.has(id)) continue;
      const seg = await db.get('SELECT * FROM segmentos WHERE id = ?', id);
      if (!seg) throw new ErroNegocio(422, `Segmento ${id} não encontrado.`);
      if (Number(seg.administrativo) === 1) throw new ErroNegocio(422, `O segmento ${seg.codigo} é administrativo: não é atendido pelas agências.`);
      if (seg.status !== 'ATIVO') throw new ErroNegocio(422, `O segmento ${seg.codigo} está inativo.`);
      await db.run('INSERT INTO filial_segmentos (filial_id, segmento_id) VALUES (?, ?)', filialId, id);
      incluidos++;
    }
    for (const id of atuais) {
      if (ids.has(id)) continue;
      const { n } = await db.get("SELECT COUNT(*) AS n FROM grupos_carteira WHERE filial_id = ? AND segmento_id = ? AND status = 'ATIVO'", filialId, id);
      if (n) {
        const { codigo } = await db.get('SELECT codigo FROM segmentos WHERE id = ?', id);
        throw new ErroNegocio(422, `A agência tem ${n} grupo(s) de carteira ativo(s) no segmento ${codigo}. Inative-os ou mude o segmento deles antes de retirar o segmento da agência.`);
      }
      await db.run('DELETE FROM filial_segmentos WHERE filial_id = ? AND segmento_id = ?', filialId, id);
      removidos++;
    }
    return { incluidos, removidos };
  });
}

// Agências sob a gestão do GRD: a lista enviada passa a ser a carteira de agências dele.
// Usado na promoção ou no desligamento: as agências marcadas saem do GRD anterior.
export async function definirAgenciasDoGrd(db, grdId, filialIds, { inicio = hoje(), usuario = null } = {}) {
  if (!Array.isArray(filialIds)) throw new ErroNegocio(422, 'Lista de agências inválida.');
  const grd = await db.get('SELECT * FROM grds WHERE id = ?', grdId);
  if (!grd) throw new ErroNegocio(404, 'GRD não encontrado.');
  const ids = new Set(filialIds.map(Number));
  if (ids.size && grd.status !== 'ATIVO') throw new ErroNegocio(422, 'O GRD está inativo: reative-o antes de vincular agências.');
  const atuais = (await db.all('SELECT id FROM filiais WHERE grd_id = ?', grdId)).map((f) => f.id);
  return transacao(db, async () => {
    let incluidas = 0;
    let removidas = 0;
    for (const id of ids) {
      const f = await db.get('SELECT * FROM filiais WHERE id = ?', id);
      if (!f) throw new ErroNegocio(422, `Agência ${id} não encontrada.`);
      if (f.grd_id === grdId) continue;
      await registrarVinculo(db, 'filial_grd', id, grdId, { inicio, usuario });
      incluidas++;
    }
    for (const id of atuais) {
      if (ids.has(id)) continue;
      await registrarVinculo(db, 'filial_grd', id, null, { inicio, usuario });
      removidas++;
    }
    return { incluidas, removidas };
  });
}
