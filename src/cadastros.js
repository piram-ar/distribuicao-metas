// Cadastros genéricos (agências, segmentos, produtos, carteiras, grupos, responsáveis, GRDs): listar, criar,
// atualizar, inativar, excluir e importar, a partir dos metadados de src/entidades.js. Confere unicidade, tamanho
// de texto e referências antes de gravar (os dois bancos recusam igual) e grava os vínculos por src/vinculos.js.
import { ENTIDADES, PAPEIS, layoutCadastro } from './entidades.js';
import { ErroNegocio } from './erros.js';
import { transacao, classificarErroSql } from './db.js';
import {
  registrarVinculo, lerVigencia, definirCarteirasDoGrupo, definirSegmentosDaAgencia, segmentosSemGrupo, TIPOS_VINCULO,
} from './vinculos.js';
import { parseCentavos } from '../shared/numeros.js';
import { aceitaNegativo } from '../shared/engine.js';
import { CODIGO_ASSOCIADOS, ehProdutoReferencia } from '../shared/produtos-referencia.js';

// Os produtos 1, 15 e 22 são usados pelo cálculo da sugestão pelo código: não mudam de código, não saem nem inativam.
const exigirNaoReferencia = (produto, acao) => {
  if (produto && ehProdutoReferencia(produto.codigo)) {
    throw new ErroNegocio(409, `O produto ${produto.codigo} (${produto.nome}) não pode ser ${acao}: o cálculo da sugestão depende dele.`);
  }
};

function definicao(nome) {
  const def = ENTIDADES[nome];
  if (!def) throw new ErroNegocio(404, `Cadastro "${nome}" não existe.`);
  return def;
}

const vazio = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
// Mesmos limites das colunas do MySQL (src/db-mysql.js), para os dois bancos recusarem igual.
const tamanhoMaximo = (campo) => (campo.tipo === 'textarea' ? 5000 : /^(codigo|matricula)/.test(campo.nome) ? 50 : 200);
// Campos gravados na própria tabela: sem os virtuais (vigência) e sem as listas (tabela de ligação).
const persistidos = (def) => def.campos.filter((c) => !c.virtual && c.tipo !== 'lista');

// Caixa de seleção: formulário (1/0, true/false, "on") e importação (SIM/NAO, S/N, X).
const VERDADEIROS = new Set(['1', 'TRUE', 'SIM', 'S', 'ON', 'X', 'YES', 'Y']);
const FALSOS = new Set(['0', 'FALSE', 'NAO', 'NÃO', 'N', 'OFF', 'NO']);
function lerBooleano(valor) {
  const t = String(valor).trim().toUpperCase();
  if (VERDADEIROS.has(t)) return 1;
  if (FALSOS.has(t)) return 0;
  return null;
}

// Percentual (tipo 'percentual', guardado em pontos-base): número = já em pontos-base (clientes de API); texto = o
// percentual como a pessoa digita ("15" ou "15,5"). Devolve null se inválido ou fora de 0 a 100%.
function lerPercentual(valor) {
  const bp = typeof valor === 'number' ? Math.round(valor) : parseCentavos(String(valor).replace('%', ''));
  return bp === null || !Number.isSafeInteger(bp) || bp < 0 || bp > 10000 ? null : bp;
}

// `cache` (importação): ids existentes de cada tabela referenciada, para não consultar o banco a cada linha.
async function normalizarRegistro(db, def, entrada, cache = null) {
  const registro = {};
  const erros = [];
  for (const campo of persistidos(def)) {
    let valor = entrada[campo.nome];
    if (vazio(valor)) {
      if (campo.padrao !== undefined) registro[campo.nome] = campo.padrao;
      else if (campo.obrigatorio) erros.push(`${campo.rotulo} é obrigatório.`);
      else registro[campo.nome] = campo.tipo === 'inteiro' || campo.tipo === 'moeda' ? 0 : null;
      continue;
    }
    switch (campo.tipo) {
      case 'texto':
      case 'textarea':
        valor = String(valor).trim();
        if (campo.maiusculo) valor = valor.toUpperCase();
        if (valor.length > tamanhoMaximo(campo)) erros.push(`${campo.rotulo} deve ter no máximo ${tamanhoMaximo(campo)} caracteres.`);
        break;
      case 'email':
        valor = String(valor).trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(valor) || valor.length > 254) erros.push(`${campo.rotulo} inválido.`);
        break;
      case 'inteiro':
        valor = Number(String(valor).replace(/\./g, ''));
        if (!Number.isSafeInteger(valor) || valor < 0) erros.push(`${campo.rotulo} deve ser um inteiro não negativo.`);
        break;
      case 'moeda':
        // Número = já em centavos (clientes de API); texto = formato brasileiro.
        valor = typeof valor === 'number' ? Math.round(valor) : parseCentavos(valor);
        if (valor === null) erros.push(`${campo.rotulo}: valor inválido.`);
        break;
      case 'enum':
        if (!Object.hasOwn(campo.opcoes, valor)) erros.push(`${campo.rotulo}: opção inválida.`);
        break;
      case 'booleano':
        valor = lerBooleano(valor);
        if (valor === null) erros.push(`${campo.rotulo}: use sim ou não.`);
        break;
      case 'percentual':
        valor = lerPercentual(valor);
        if (valor === null) erros.push(`${campo.rotulo}: informe um percentual entre 0 e 100.`);
        break;
      case 'ref':
        valor = Number(valor);
        if (cache ? !(await cache.ids(campo.ref)).has(valor) : !(await db.get(`SELECT 1 FROM ${campo.ref} WHERE id = ?`, valor))) {
          erros.push(`${campo.rotulo}: registro não encontrado.`);
        }
        break;
    }
    registro[campo.nome] = valor;
  }
  if (erros.length) throw new ErroNegocio(422, erros.join(' '), erros);
  return registro;
}

const ativo = async (db, tabela, id) => (await db.get(`SELECT status FROM ${tabela} WHERE id = ?`, id))?.status === 'ATIVO';

// Regras de consistência entre cadastros, além das chaves estrangeiras. `atual` = registro antes da alteração.
// A hierarquia é agência → grupo de carteira → carteira; os responsáveis (gerente, assistente e promotor de negócios)
// atuam no grupo. O segmento só qualifica os cadastros: não restringe nenhum vínculo entre eles.
const REGRAS = {
  async carteiras(db, reg, atual) {
    if (!reg.grupo_carteira_id) return;
    const grupo = await db.get('SELECT * FROM grupos_carteira WHERE id = ?', reg.grupo_carteira_id);
    if (grupo.filial_id !== reg.filial_id) throw new ErroNegocio(422, 'O grupo de carteira pertence a outra agência.');
    if (grupo.status !== 'ATIVO' && atual?.grupo_carteira_id !== grupo.id) throw new ErroNegocio(422, 'O grupo de carteira está inativo.');
  },
  async grupos_carteira(db, reg, atual) {
    // O grupo nasce num segmento atendido pela agência (ou num segmento administrativo). Vale ao criar e ao mudar a
    // agência ou o segmento; grupos que já existiam continuam valendo.
    if (reg.segmento_id && (!atual || atual.filial_id !== reg.filial_id || atual.segmento_id !== reg.segmento_id)) {
      const seg = await db.get('SELECT codigo, nome, administrativo FROM segmentos WHERE id = ?', reg.segmento_id);
      const atendido = await db.get('SELECT 1 AS ok FROM filial_segmentos WHERE filial_id = ? AND segmento_id = ?', reg.filial_id, reg.segmento_id);
      if (Number(seg.administrativo) !== 1 && !atendido) {
        const { codigo_filial: codigo } = await db.get('SELECT codigo_filial FROM filiais WHERE id = ?', reg.filial_id);
        throw new ErroNegocio(422, `A agência ${codigo} não atende o segmento ${seg.codigo} (${seg.nome}). Inclua o segmento em "Segmentos atendidos" no cadastro da agência ou use um segmento administrativo.`);
      }
    }
    for (const p of PAPEIS) {
      if (!reg[p.coluna]) continue;
      const pessoa = await db.get(`SELECT * FROM ${p.tabela} WHERE id = ?`, reg[p.coluna]);
      if (pessoa.filial_id !== reg.filial_id) throw new ErroNegocio(422, `O ${p.rotulo.toLowerCase()} pertence a outra agência.`);
      if (pessoa.status !== 'ATIVO' && atual?.[p.coluna] !== pessoa.id) throw new ErroNegocio(422, `O ${p.rotulo.toLowerCase()} está desligado.`);
    }
    if (!atual) return;
    const { n } = await db.get('SELECT COUNT(*) AS n FROM carteiras WHERE grupo_carteira_id = ? AND filial_id <> ?', atual.id, reg.filial_id);
    if (n) throw new ErroNegocio(422, `O grupo possui ${n} carteira(s) de outra agência. Retire-as antes de mudar a agência.`);
  },
  ...Object.fromEntries(PAPEIS.map((p) => [p.tabela, async (db, reg, atual) => {
    if (!atual) return;
    const { n } = await db.get(`SELECT COUNT(*) AS n FROM grupos_carteira WHERE ${p.coluna} = ? AND filial_id <> ?`, atual.id, reg.filial_id);
    if (n) throw new ErroNegocio(422, `O ${p.singular.toLowerCase()} responde por ${n} grupo(s) de outra agência. Indique outro responsável nesses grupos antes de mudar a agência.`);
  }])),
  async filiais(db, reg, atual) {
    if (reg.grd_id && atual?.grd_id !== reg.grd_id && !(await ativo(db, 'grds', reg.grd_id))) throw new ErroNegocio(422, 'O GRD está inativo.');
  },
  async produtos(db, reg, atual) {
    const extra = Number(reg.extra) === 1;
    if (extra && String(reg.codigo).trim().toUpperCase() === CODIGO_ASSOCIADOS) {
      throw new ErroNegocio(422, `O produto ${CODIGO_ASSOCIADOS} (associados) recebe meta: não pode ser produto extra.`);
    }
    if (!atual) return;
    if (String(reg.codigo).trim().toUpperCase() !== String(atual.codigo).trim().toUpperCase()) exigirNaoReferencia(atual, 'alterado de código');
    // Produto extra não recebe meta: só pode ser marcado se ainda não tem meta nem distribuição.
    if (extra && Number(atual.extra) !== 1) {
      const { n } = await db.get(`SELECT (SELECT COUNT(*) FROM metas_matriz WHERE produto_id = ?)
        + (SELECT COUNT(*) FROM distribuicoes WHERE produto_id = ?) AS n`, atual.id, atual.id);
      if (n) throw new ErroNegocio(422, 'O produto já tem metas ou distribuições: um produto extra não recebe meta. Retire-as antes de marcar "Produto extra".');
    }
    if (atual.unidade_medida !== reg.unidade_medida || atual.natureza_meta !== reg.natureza_meta) {
      const { n } = await db.get('SELECT COUNT(*) AS n FROM metas_matriz WHERE produto_id = ?', atual.id);
      if (n) throw new ErroNegocio(422, 'Unidade e natureza não podem mudar: o produto já possui metas cadastradas.');
    }
    // Deixar de aceitar negativos (ou passar para Fluxo/Produção) só sem metas ou distribuições negativas gravadas.
    if (aceitaNegativo(atual) && !aceitaNegativo(reg)) {
      const { n } = await db.get(`SELECT (SELECT COUNT(*) FROM metas_matriz WHERE produto_id = ? AND valor_meta_anual < 0)
        + (SELECT COUNT(*) FROM distribuicao_mensal m JOIN distribuicao_itens i ON i.id = m.item_id JOIN distribuicoes d ON d.id = i.distribuicao_id
          WHERE d.produto_id = ? AND (m.valor_ajustado < 0 OR m.valor_sugerido < 0)) AS n`, atual.id, atual.id);
      if (n) throw new ErroNegocio(422, 'O produto já tem metas ou distribuições com valores negativos: corrija-as antes de desmarcar "Aceita números negativos".');
    }
  },
};

// Inativação: quem ainda tem vínculos vigentes precisa entregá-los antes (desligamento, promoção).
const ANTES_DE_INATIVAR = {
  async produtos(db, id) {
    exigirNaoReferencia(await db.get('SELECT codigo, nome FROM produtos WHERE id = ?', id), 'inativado');
  },
  async grds(db, id) {
    const { n } = await db.get('SELECT COUNT(*) AS n FROM filiais WHERE grd_id = ?', id);
    if (n) throw new ErroNegocio(409, `O GRD ainda gere ${n} agência(s). Transfira as agências para outro GRD (botão "Agências") antes de desligar.`);
  },
  ...Object.fromEntries(PAPEIS.map((p) => [p.tabela, async (db, id) => {
    const { n } = await db.get(`SELECT COUNT(*) AS n FROM grupos_carteira WHERE ${p.coluna} = ? AND status = 'ATIVO'`, id);
    if (n) throw new ErroNegocio(409, `O ${p.singular.toLowerCase()} responde por ${n} grupo(s) de carteira. Indique o novo ${p.rotulo.toLowerCase()} em cada grupo (ou deixe o campo vazio) antes de desligar.`);
  }])),
  async grupos_carteira(db, id) {
    const { n } = await db.get('SELECT COUNT(*) AS n FROM carteiras WHERE grupo_carteira_id = ?', id);
    if (n) throw new ErroNegocio(409, `O grupo ainda contém ${n} carteira(s). Retire ou transfira as carteiras antes de inativar.`);
  },
};

function traduzirErroSql(erro, def) {
  const c = classificarErroSql(erro);
  if (c?.tipo === 'unico') {
    const rotulos = c.colunas.map((col) => def.campos.find((f) => f.nome === col)?.rotulo || col).join(' + ');
    return new ErroNegocio(409, `Já existe ${def.genero === 'a' ? 'uma' : 'um'} ${def.singular.toLowerCase()} com o mesmo valor em ${rotulos}.`);
  }
  if (c?.tipo === 'referencia') {
    return new ErroNegocio(409, `Não é possível excluir: há ${def.vinculos} vinculados a este registro. Use a inativação.`);
  }
  if (c?.tipo === 'regra') return new ErroNegocio(422, 'Valor fora das regras permitidas.');
  if (c?.tipo === 'tamanho') {
    const rotulo = def.campos.find((f) => f.nome === c.coluna)?.rotulo || c.coluna;
    return new ErroNegocio(422, `${rotulo}: texto longo demais.`);
  }
  return erro;
}

// Colunas calculadas (só leitura) por cadastro.
const LISTAGENS = {
  grupos_carteira: `SELECT g.*, (SELECT COUNT(*) FROM carteiras c WHERE c.grupo_carteira_id = g.id) AS qtd_carteiras
    FROM grupos_carteira g ORDER BY g.id`,
  grds: (db) => `SELECT r.*, (SELECT ${db.sql.listar('f.codigo_filial')} FROM (SELECT codigo_filial FROM filiais WHERE grd_id = r.id ORDER BY codigo_filial) f) AS agencias
    FROM grds r ORDER BY r.id`,
  ...Object.fromEntries(PAPEIS.map((p) => [p.tabela, (db) => `SELECT pe.*, (SELECT ${db.sql.listar('g.nome')}
    FROM (SELECT nome FROM grupos_carteira WHERE ${p.coluna} = pe.id AND status = 'ATIVO' ORDER BY nome) g) AS grupos
    FROM ${p.tabela} pe ORDER BY pe.id`])),
};

export async function listar(db, nome) {
  definicao(nome);
  const sql = LISTAGENS[nome] ?? `SELECT * FROM ${nome} ORDER BY id`;
  const linhas = await db.all(typeof sql === 'function' ? sql(db) : sql);
  if (nome === 'filiais') {
    const porAgencia = await segmentosPorAgencia(db);
    for (const l of linhas) l.segmentos = porAgencia.get(l.id) ?? [];
  }
  return linhas;
}

// Segmentos atendidos por agência: Map(filial_id → [segmento_id]).
async function segmentosPorAgencia(db) {
  const mapa = new Map();
  for (const l of await db.all('SELECT filial_id, segmento_id FROM filial_segmentos ORDER BY filial_id, segmento_id')) {
    if (!mapa.has(l.filial_id)) mapa.set(l.filial_id, []);
    mapa.get(l.filial_id).push(l.segmento_id);
  }
  return mapa;
}

// Após gravar: registra as trocas de vínculo no histórico e aplica extras do formulário
// (a lista de carteiras do grupo).
// `atual`: registro antes da alteração (null na inclusão); vínculo que não mudou não é regravado.
async function aposGravar(db, nome, def, id, reg, entrada, { usuario, atual = null }) {
  const inicio = lerVigencia(entrada.vigencia);
  for (const campo of def.campos.filter((c) => c.vinculo)) {
    if (atual && (atual[campo.nome] ?? null) === (reg[campo.nome] ?? null)) continue;
    await registrarVinculo(db, campo.vinculo, id, reg[campo.nome], { inicio, usuario });
  }
  if (nome === 'grupos_carteira' && entrada.carteiras !== undefined) {
    await definirCarteirasDoGrupo(db, id, entrada.carteiras, { inicio, usuario });
    // O formulário escolhe a principal (ou nenhuma): prevalece sobre a regra "primeira carteira de grupo vazio".
    await db.run('UPDATE grupos_carteira SET carteira_principal_id = ? WHERE id = ?', reg.carteira_principal_id ?? null, id);
  }
  if (nome === 'filiais' && entrada.segmentos !== undefined) await definirSegmentosDaAgencia(db, id, entrada.segmentos);
  // Segmento que passa a ser administrativo sai das agências (não é atendido nem exigido); o que deixa de ser passa a
  // ser atendido pelas agências que têm grupo ativo nele.
  if (nome === 'segmentos' && atual && Number(atual.administrativo) !== Number(reg.administrativo)) {
    if (Number(reg.administrativo) === 1) await db.run('DELETE FROM filial_segmentos WHERE segmento_id = ?', id);
    else {
      await db.run(`INSERT INTO filial_segmentos (filial_id, segmento_id) SELECT DISTINCT g.filial_id, g.segmento_id FROM grupos_carteira g
        WHERE g.segmento_id = ? AND g.status = 'ATIVO'
          AND NOT EXISTS (SELECT 1 FROM filial_segmentos x WHERE x.filial_id = g.filial_id AND x.segmento_id = g.segmento_id)`, id);
    }
  }
  // Carteira principal (opcional desde a v2.1): no máximo uma, sempre entre as carteiras do grupo.
  if (nome === 'grupos_carteira') {
    if (reg.carteira_principal_id) {
      const principal = await db.get('SELECT codigo_carteira, grupo_carteira_id FROM carteiras WHERE id = ?', reg.carteira_principal_id);
      if (principal.grupo_carteira_id !== id) {
        throw new ErroNegocio(422, `A carteira principal (${principal.codigo_carteira}) precisa estar entre as carteiras do grupo.`);
      }
    }
  }
}

// Chave natural única sem distinguir maiúsculas nem espaços nas pontas, igual nos dois bancos
// (o índice único do SQLite distingue maiúsculas; o do MySQL, não).
async function exigirChaveLivre(db, nome, def, reg, id = null) {
  const outro = await buscarPorChave(db, nome, def, reg);
  if (outro && outro.id !== id) {
    const rotulos = def.chave.map((k) => def.campos.find((c) => c.nome === k)?.rotulo || k).join(' + ');
    throw new ErroNegocio(409, `Já existe ${def.genero === 'a' ? 'uma' : 'um'} ${def.singular.toLowerCase()} com o mesmo valor em ${rotulos}.`);
  }
}

// `cache` e `chaveConferida`: usados pela importação, que já carregou as referências e procurou a chave.
export async function criar(db, nome, entrada, { usuario = null, cache = null, chaveConferida = false } = {}) {
  const def = definicao(nome);
  const reg = await normalizarRegistro(db, def, entrada, cache);
  if (!chaveConferida) await exigirChaveLivre(db, nome, def, reg);
  await REGRAS[nome]?.(db, reg, null);
  const colunas = Object.keys(reg);
  try {
    return await transacao(db, async () => {
      const { lastInsertRowid: id } = await db.run(`INSERT INTO ${nome} (${colunas.join(', ')}) VALUES (${colunas.map(() => '?').join(', ')})`,
        ...colunas.map((c) => reg[c]));
      await aposGravar(db, nome, def, id, reg, entrada, { usuario });
      return db.get(`SELECT * FROM ${nome} WHERE id = ?`, id);
    });
  } catch (e) {
    throw traduzirErroSql(e, def);
  }
}

export async function atualizar(db, nome, id, entrada, { usuario = null, cache = null, atual: dado = null } = {}) {
  const def = definicao(nome);
  const atual = dado ?? await db.get(`SELECT * FROM ${nome} WHERE id = ?`, id);
  if (!atual) throw new ErroNegocio(404, `${def.singular} não encontrad${def.genero}.`);
  const reg = await normalizarRegistro(db, def, entrada, cache);
  await exigirChaveLivre(db, nome, def, reg, id);
  await REGRAS[nome]?.(db, reg, atual);
  if (reg.status === 'INATIVO' && atual.status === 'ATIVO') await ANTES_DE_INATIVAR[nome]?.(db, id);
  const colunas = Object.keys(reg);
  try {
    return await transacao(db, async () => {
      await db.run(`UPDATE ${nome} SET ${colunas.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, ...colunas.map((c) => reg[c]), id);
      await aposGravar(db, nome, def, id, reg, entrada, { usuario, atual });
      return db.get(`SELECT * FROM ${nome} WHERE id = ?`, id);
    });
  } catch (e) {
    throw traduzirErroSql(e, def);
  }
}

// Inativar/reativar. Onde o status tem histórico (gerentes e GRDs: desligamento e readmissão), a mudança vale a
// partir de `vigencia` (vazia = hoje).
export async function alterarStatus(db, nome, id, status, { vigencia = null, usuario = null } = {}) {
  const def = definicao(nome);
  if (!['ATIVO', 'INATIVO'].includes(status)) throw new ErroNegocio(422, 'Status inválido.');
  if (!(await db.get(`SELECT 1 FROM ${nome} WHERE id = ?`, id))) throw new ErroNegocio(404, `${def.singular} não encontrad${def.genero}.`);
  if (status === 'INATIVO') await ANTES_DE_INATIVAR[nome]?.(db, id);
  const vinculo = def.campos.find((c) => c.nome === 'status').vinculo;
  if (vinculo) await registrarVinculo(db, vinculo, id, status, { inicio: lerVigencia(vigencia), usuario });
  else await db.run(`UPDATE ${nome} SET status = ? WHERE id = ?`, status, id);
  return await db.get(`SELECT * FROM ${nome} WHERE id = ?`, id);
}

// Pendências de estrutura para o Painel, nas agências do escopo (null = todas): carteiras ativas sem grupo,
// grupos ativos sem gerente, segmentos atendidos sem grupo na agência e carteiras ativas sem posição de associados
// (produto 1) na data-base mais recente dele (aviso: não impede enviar). A carteira principal é opcional desde a v2.1.
export async function pendenciasEstrutura(db, permitidas = null) {
  const doEscopo = (linhas) => linhas.filter((l) => !permitidas || permitidas.has(l.filial_id));
  const [carteiras, semGerente, semGrupo, semAssociados] = await Promise.all([
    db.all(`SELECT c.id, c.codigo_carteira, c.nome, c.filial_id, f.codigo_filial, f.nome AS filial_nome, s.nome AS segmento_nome
      FROM carteiras c JOIN filiais f ON f.id = c.filial_id JOIN segmentos s ON s.id = c.segmento_id
      WHERE c.status = 'ATIVO' AND c.grupo_carteira_id IS NULL ORDER BY f.codigo_filial, c.codigo_carteira`),
    db.all(`SELECT g.id, g.nome, g.filial_id, f.codigo_filial, f.nome AS filial_nome, s.nome AS segmento_nome
      FROM grupos_carteira g JOIN filiais f ON f.id = g.filial_id LEFT JOIN segmentos s ON s.id = g.segmento_id
      WHERE g.status = 'ATIVO' AND g.gerente_id IS NULL ORDER BY f.codigo_filial, g.nome`),
    segmentosSemGrupo(db),
    db.all(`SELECT c.id, c.codigo_carteira, c.nome, c.filial_id, f.codigo_filial, f.nome AS filial_nome, s.nome AS segmento_nome
      FROM carteiras c JOIN filiais f ON f.id = c.filial_id JOIN segmentos s ON s.id = c.segmento_id
      WHERE c.status = 'ATIVO' AND NOT EXISTS (SELECT 1 FROM posicao_carteira p JOIN produtos pr ON pr.id = p.produto_id
        WHERE pr.codigo = ? AND p.carteira_id = c.id
          AND p.data_base = (SELECT MAX(x.data_base) FROM posicao_carteira x WHERE x.produto_id = pr.id))
      ORDER BY f.codigo_filial, c.codigo_carteira`, CODIGO_ASSOCIADOS),
  ]);
  return {
    carteiras_sem_grupo: doEscopo(carteiras), grupos_sem_gerente: doEscopo(semGerente),
    segmentos_sem_grupo: doEscopo(semGrupo), carteiras_sem_associados: doEscopo(semAssociados),
  };
}

// ---------------- Importação de cadastros (CSV/XLSX) ----------------

const comparavel = (v) => String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const codigoNormalizado = (v) => String(v ?? '').trim().toUpperCase();

// Referências carregadas uma vez por importação (uma consulta por tabela, não uma por célula). As tabelas
// referenciadas não mudam durante a carga de outro cadastro.
function criarCache(db) {
  const tabelas = new Map();
  const carregar = (tabela) => {
    if (!tabelas.has(tabela)) {
      tabelas.set(tabela, db.all(`SELECT * FROM ${tabela}`).then((linhas) => {
        const porCodigo = new Map();
        const codigo = ENTIDADES[tabela]?.codigo;
        for (const l of linhas) {
          const k = codigoNormalizado(l[codigo]);
          if (!porCodigo.has(k)) porCodigo.set(k, []);
          porCodigo.get(k).push(l);
        }
        return { porCodigo, ids: new Set(linhas.map((l) => l.id)) };
      }));
    }
    return tabelas.get(tabela);
  };
  return {
    porCodigo: async (tabela, valor) => (await carregar(tabela)).porCodigo.get(codigoNormalizado(valor)) ?? [],
    ids: async (tabela) => (await carregar(tabela)).ids,
  };
}

// Converte o texto de uma célula para o valor do campo. Referências chegam pelo
// código do registro referenciado (ex.: codigo_filial) e enums pelo código ou rótulo.
async function converterCelula(cache, campo, valor, linha) {
  switch (campo.tipo) {
    case 'ref': {
      const alvo = ENTIDADES[campo.ref];
      let candidatos = await cache.porCodigo(campo.ref, valor);
      // Grupos de carteira só têm nome único dentro da agência: desambigua pela agência da linha.
      if (candidatos.length > 1 && campo.ref === 'grupos_carteira' && linha.codigo_filial) {
        const [filial] = await cache.porCodigo('filiais', linha.codigo_filial);
        if (filial) candidatos = candidatos.filter((c) => c.filial_id === filial.id);
      }
      if (!candidatos.length) return { erro: `${alvo.singular} "${String(valor).trim()}" não cadastrad${alvo.genero}.` };
      if (candidatos.length > 1) return { erro: `Há mais de ${alvo.genero === 'a' ? 'uma' : 'um'} ${alvo.singular.toLowerCase()} com o nome "${String(valor).trim()}".` };
      return { valor: candidatos[0].id };
    }
    case 'lista': {
      const alvo = ENTIDADES[campo.ref];
      const ids = [];
      for (const codigo of String(valor).split(/[,;|]/).map((c) => c.trim()).filter(Boolean)) {
        const [reg] = await cache.porCodigo(campo.ref, codigo);
        if (!reg) return { erro: `${alvo.singular} "${codigo}" não cadastrad${alvo.genero}.` };
        ids.push(reg.id);
      }
      return { valor: ids };
    }
    case 'enum': {
      const alvo = comparavel(valor);
      const opcao = Object.entries(campo.opcoes).find(([k, r]) => comparavel(k) === alvo || comparavel(r) === alvo);
      return opcao ? { valor: opcao[0] } : { erro: `Valor inválido. Use: ${Object.values(campo.opcoes).join(', ')}.` };
    }
    case 'inteiro': {
      const v = parseCentavos(valor);
      return v === null || v < 0 || v % 100 !== 0 ? { erro: 'Informe um número inteiro não negativo.' } : { valor: v / 100 };
    }
    case 'moeda': {
      const v = parseCentavos(valor);
      return v === null ? { erro: 'Valor numérico inválido.' } : { valor: v };
    }
    case 'booleano': {
      const v = lerBooleano(valor);
      return v === null ? { erro: 'Use SIM ou NAO.' } : { valor: v };
    }
    case 'percentual': {
      // Na planilha o percentual vem como texto ("15") ou como número da célula (15): os dois são o percentual.
      const v = lerPercentual(String(valor));
      return v === null ? { erro: 'Informe um percentual entre 0 e 100 (ex.: 15 ou 12,5).' } : { valor: v };
    }
    case 'data':
      try { return { valor: lerVigencia(valor) }; } catch (e) { return { erro: e.message }; }
    default:
      return { valor: String(valor).trim() };
  }
}

async function buscarPorChave(db, nome, def, valores) {
  if (def.chave.some((k) => valores[k] === undefined || valores[k] === null)) return null;
  const condicoes = def.chave.map((k) => (def.campos.find((c) => c.nome === k).tipo === 'ref' ? `${k} = ?` : `UPPER(TRIM(${k})) = UPPER(TRIM(?))`));
  return await db.get(`SELECT * FROM ${nome} WHERE ${condicoes.join(' AND ')}`, ...def.chave.map((k) => valores[k])) || null;
}

// Chave natural como texto, igual para o registro do banco e para a linha importada.
const textoDaChave = (def, valores) => def.chave.map((k) => codigoNormalizado(valores[k])).join('|');

// Compara a linha importada com o registro atual do jeito que o formulário gravaria (linha sem mudança não é regravada).
function mesmoValor(campo, novo, atual) {
  if (campo.tipo === 'lista') return [...(novo ?? [])].sort().join(',') === [...(atual ?? [])].sort().join(',');
  const norm = (v) => {
    if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) return null;
    if (['ref', 'inteiro', 'moeda', 'booleano', 'percentual'].includes(campo.tipo)) return Number(v);
    let t = String(v).trim();
    if (campo.maiusculo) t = t.toUpperCase();
    if (campo.tipo === 'email') t = t.toLowerCase();
    return t;
  };
  return norm(novo) === norm(atual);
}

// Inclui ou atualiza registros linha a linha com as mesmas validações do formulário.
//  - Coluna fora do arquivo (não mapeada) mantém o valor atual; célula vazia numa coluna do arquivo apaga o valor,
//    exceto nos campos obrigatórios e no status, que ficam como estão (com aviso).
//  - Cada linha roda em um savepoint (uma linha com erro não afeta as demais); em modo simulação a transação
//    inteira é desfeita, então o resultado é exatamente o da carga real.
//  - Desempenho: referências e registros atuais são carregados uma vez; linha igual ao registro atual não é gravada.
export async function importarCadastro(db, nome, linhas, { simular = true, arquivo = null, usuario = null } = {}) {
  const def = definicao(nome);
  if (!Array.isArray(linhas) || !linhas.length) throw new ErroNegocio(400, 'Nenhuma linha recebida.');
  if (linhas.length > 50000) throw new ErroNegocio(413, 'Arquivo muito grande (máximo de 50.000 linhas).');
  const layout = layoutCadastro(nome);
  const campos = layout.colunas.map((col) => ({ col, campo: def.campos.find((c) => c.nome === col.campo) }));
  const listas = def.campos.filter((c) => c.tipo === 'lista');
  const erros = [];
  const avisos = [];
  const vistas = new Map();
  let incluidas = 0;
  let atualizadas = 0;
  let semAlteracao = 0;
  let linhasComErro = 0;

  await transacao(db, async () => {
    const cache = criarCache(db);
    // Registros atuais pela chave natural (com as listas, como os segmentos da agência), atualizados a cada gravação.
    const existentes = new Map((await listar(db, nome)).map((r) => [textoDaChave(def, r), r]));

    for (const [indice, bruta] of linhas.entries()) {
      const linha = bruta._linha ?? indice + 2;
      const errosLinha = [];
      const erro = (coluna, mensagem) => errosLinha.push({ linha, coluna, valor: String(bruta[coluna] ?? ''), mensagem });
      const valores = {};
      const vazias = [];
      for (const { col, campo } of campos) {
        if (!Object.hasOwn(bruta, col.nome)) continue; // coluna fora do arquivo: mantém o valor atual
        const celula = bruta[col.nome];
        if (vazio(celula)) { vazias.push({ col, campo }); continue; }
        const r = await converterCelula(cache, campo, celula, bruta);
        if (r.erro) erro(col.nome, r.erro);
        else valores[campo.nome] = r.valor;
      }
      const temChave = !errosLinha.length && def.chave.every((k) => valores[k] !== undefined);
      const existente = temChave ? existentes.get(textoDaChave(def, valores)) ?? null : null;
      if (!existente) {
        for (const col of layout.colunas) if (col.obrigatoria && vazio(bruta[col.nome])) erro(col.nome, 'Campo obrigatório para incluir um registro novo.');
      } else {
        // Célula vazia apaga o valor; obrigatório e status não ficam vazios (mantêm o atual).
        const mantidas = [];
        for (const { col, campo } of vazias) {
          if (campo.virtual) continue;
          if (campo.obrigatorio || campo.nome === 'status') mantidas.push(col.nome);
          else valores[campo.nome] = campo.tipo === 'lista' ? [] : null;
        }
        if (mantidas.length) avisos.push({ linha, mensagem: `Coluna(s) obrigatória(s) vazia(s), mantida(s) com o valor atual: ${mantidas.join(', ')}.` });
      }
      if (errosLinha.length) { linhasComErro++; erros.push(...errosLinha); continue; }

      const chave = textoDaChave(def, valores);
      if (vistas.has(chave)) avisos.push({ linha, mensagem: `Mesma chave da linha ${vistas.get(chave)}; esta linha atualiza o registro novamente.` });
      vistas.set(chave, linha);

      if (existente && def.campos.every((c) => c.virtual || !Object.hasOwn(valores, c.nome) || mesmoValor(c, valores[c.nome], existente[c.nome]))) {
        semAlteracao++;
        continue;
      }
      try {
        const gravado = await transacao(db, async () => (existente
          ? atualizar(db, nome, existente.id, { ...existente, ...valores }, { usuario, cache, atual: existente })
          : criar(db, nome, valores, { usuario, cache, chaveConferida: true })));
        for (const c of listas) gravado[c.nome] = valores[c.nome] ?? existente?.[c.nome] ?? [];
        existentes.set(chave, gravado);
        if (existente) atualizadas++; else incluidas++;
      } catch (e) {
        if (!(e instanceof ErroNegocio)) throw e;
        linhasComErro++;
        erros.push({ linha, coluna: '', valor: '', mensagem: e.message });
      }
    }

    if (!simular && incluidas + atualizadas) {
      await db.run(`INSERT INTO import_logs (tipo, arquivo, criado_em, total_linhas, linhas_importadas, linhas_com_erro, erros_json, avisos_json, usuario)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, `cad:${nome}`, arquivo, new Date().toISOString(), linhas.length, incluidas + atualizadas, linhasComErro,
      JSON.stringify(erros.slice(0, 5000)), JSON.stringify(avisos.slice(0, 5000)), usuario);
    }
  }, { desfazer: simular });

  const validas = incluidas + atualizadas + semAlteracao;
  return {
    tipo: `cad:${nome}`, simulacao: simular, total: linhas.length, validas, importadas: simular ? 0 : validas,
    incluidas, atualizadas, sem_alteracao: semAlteracao, linhas_com_erro: linhasComErro, total_erros: erros.length, total_avisos: avisos.length,
    erros: erros.slice(0, 1000), avisos: avisos.slice(0, 500),
  };
}

// Ações em lote da tela de cadastros: ativar, inativar ou excluir vários registros. Cada um roda num savepoint
// próprio (um registro com vínculo não impede os demais) e o resultado lista o que não foi possível.
export const ACOES_EM_LOTE = ['ativar', 'inativar', 'excluir'];
export async function acaoEmLote(db, nome, acao, ids, { vigencia = null, usuario = null } = {}) {
  const def = definicao(nome);
  if (!ACOES_EM_LOTE.includes(acao)) throw new ErroNegocio(422, 'Ação em lote inválida.');
  if (!Array.isArray(ids) || !ids.length) throw new ErroNegocio(422, 'Selecione ao menos um registro.');
  if (ids.length > 5000) throw new ErroNegocio(413, 'Selecione no máximo 5.000 registros por vez.');
  const unicos = [...new Set(ids.map(Number))];
  if (unicos.some((id) => !Number.isSafeInteger(id) || id <= 0)) throw new ErroNegocio(422, 'Lista de registros inválida.');
  const inicio = lerVigencia(vigencia);
  let concluidos = 0;
  const falhas = [];
  for (const id of unicos) {
    const reg = await db.get(`SELECT * FROM ${nome} WHERE id = ?`, id);
    const rotulo = reg ? def.rotulo.map((c) => reg[c]).join(' · ') : `#${id}`;
    try {
      if (!reg) throw new ErroNegocio(404, `${def.singular} não encontrad${def.genero}.`);
      await transacao(db, async () => {
        if (acao === 'excluir') await excluir(db, nome, id);
        else {
          const status = acao === 'ativar' ? 'ATIVO' : 'INATIVO';
          if (reg.status !== status) await alterarStatus(db, nome, id, status, { vigencia: inicio, usuario });
        }
      });
      concluidos++;
    } catch (e) {
      if (!(e instanceof ErroNegocio)) throw e;
      falhas.push({ id, registro: rotulo, mensagem: e.message });
    }
  }
  return { acao, total: unicos.length, concluidos, falhas };
}

export async function excluir(db, nome, id) {
  const def = definicao(nome);
  if (nome === 'produtos') exigirNaoReferencia(await db.get('SELECT codigo, nome FROM produtos WHERE id = ?', id), 'excluído');
  try {
    await transacao(db, async () => {
      // O histórico só do próprio registro (agência, segmento e situação do gerente/GRD) sai junto; vínculos com
      // outros registros (grupos, agências) continuam impedindo a exclusão.
      for (const t of Object.values(TIPOS_VINCULO).filter((v) => v.doProprio && v.tabelaDono === nome)) {
        await db.run(`DELETE FROM ${t.tabela} WHERE ${t.dono} = ?`, id);
      }
      const { changes } = await db.run(`DELETE FROM ${nome} WHERE id = ?`, id);
      if (!changes) throw new ErroNegocio(404, `${def.singular} não encontrad${def.genero}.`);
    });
  } catch (e) {
    throw traduzirErroSql(e, def);
  }
  return { ok: true };
}
