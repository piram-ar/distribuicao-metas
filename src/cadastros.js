import { ENTIDADES, layoutCadastro } from './entidades.js';
import { ErroNegocio } from './erros.js';
import { transacao } from './db.js';
import { registrarVinculo, lerVigencia, definirCarteirasDoGrupo } from './vinculos.js';
import { parseCentavos } from '../shared/numeros.js';

function definicao(nome) {
  const def = ENTIDADES[nome];
  if (!def) throw new ErroNegocio(404, `Cadastro "${nome}" não existe.`);
  return def;
}

const vazio = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
const persistidos = (def) => def.campos.filter((c) => !c.virtual);

function normalizarRegistro(db, def, entrada) {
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
        break;
      case 'email':
        valor = String(valor).trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(valor)) erros.push(`${campo.rotulo} inválido.`);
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
      case 'ref':
        valor = Number(valor);
        if (!db.prepare(`SELECT 1 FROM ${campo.ref} WHERE id = ?`).get(valor)) erros.push(`${campo.rotulo}: registro não encontrado.`);
        break;
    }
    registro[campo.nome] = valor;
  }
  if (erros.length) throw new ErroNegocio(422, erros.join(' '), erros);
  return registro;
}

const ativo = (db, tabela, id) => db.prepare(`SELECT status FROM ${tabela} WHERE id = ?`).get(id)?.status === 'ATIVO';

// Regras de consistência entre cadastros, além das chaves estrangeiras. `atual` = registro antes da alteração.
// A hierarquia é agência → segmento → grupo de carteira → carteira; o gerente de negócios atua no grupo.
const REGRAS = {
  carteiras(db, reg, atual) {
    if (!reg.grupo_carteira_id) return;
    const grupo = db.prepare('SELECT * FROM grupos_carteira WHERE id = ?').get(reg.grupo_carteira_id);
    if (grupo.filial_id !== reg.filial_id) throw new ErroNegocio(422, 'O grupo de carteira pertence a outra agência.');
    if (grupo.segmento_id && grupo.segmento_id !== reg.segmento_id) throw new ErroNegocio(422, 'O segmento da carteira difere do segmento do grupo de carteira.');
    if (grupo.status !== 'ATIVO' && atual?.grupo_carteira_id !== grupo.id) throw new ErroNegocio(422, 'O grupo de carteira está inativo.');
  },
  grupos_carteira(db, reg, atual) {
    if (reg.gerente_id) {
      const gerente = db.prepare('SELECT * FROM gerentes WHERE id = ?').get(reg.gerente_id);
      if (gerente.filial_id !== reg.filial_id) throw new ErroNegocio(422, 'O gerente de negócios pertence a outra agência.');
      if (gerente.status !== 'ATIVO' && atual?.gerente_id !== gerente.id) throw new ErroNegocio(422, 'O gerente de negócios está inativo.');
    }
    if (!atual) return;
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM carteiras WHERE grupo_carteira_id = ? AND (filial_id <> ? OR segmento_id <> ?)')
      .get(atual.id, reg.filial_id, reg.segmento_id);
    if (n) throw new ErroNegocio(422, `O grupo possui ${n} carteira(s) de outra agência ou segmento. Retire-as antes de mudar a agência ou o segmento.`);
  },
  gerentes(db, reg, atual) {
    if (!atual) return;
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM grupos_carteira WHERE gerente_id = ? AND filial_id <> ?').get(atual.id, reg.filial_id);
    if (n) throw new ErroNegocio(422, `O gerente conduz ${n} grupo(s) de outra agência. Transfira os grupos antes de mudar a agência.`);
  },
  filiais(db, reg, atual) {
    if (reg.grd_id && atual?.grd_id !== reg.grd_id && !ativo(db, 'grds', reg.grd_id)) throw new ErroNegocio(422, 'O GRD está inativo.');
  },
  produtos(db, reg, atual) {
    if (!atual || (atual.unidade_medida === reg.unidade_medida && atual.natureza_meta === reg.natureza_meta)) return;
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM metas_matriz WHERE produto_id = ?').get(atual.id);
    if (n) throw new ErroNegocio(422, 'Unidade e natureza não podem mudar: o produto já possui metas cadastradas.');
  },
};

// Inativação: quem ainda tem vínculos vigentes precisa entregá-los antes (desligamento, promoção).
const ANTES_DE_INATIVAR = {
  grds(db, id) {
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM filiais WHERE grd_id = ?').get(id);
    if (n) throw new ErroNegocio(409, `O GRD ainda gere ${n} agência(s). Transfira as agências para outro GRD (botão "Agências") antes de inativar.`);
  },
  gerentes(db, id) {
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM grupos_carteira WHERE gerente_id = ? AND status = 'ATIVO'").get(id);
    if (n) throw new ErroNegocio(409, `O gerente conduz ${n} grupo(s) de carteira. Indique o novo gerente em cada grupo antes de inativar.`);
  },
  grupos_carteira(db, id) {
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM carteiras WHERE grupo_carteira_id = ?').get(id);
    if (n) throw new ErroNegocio(409, `O grupo ainda contém ${n} carteira(s). Retire ou transfira as carteiras antes de inativar.`);
  },
};

function traduzirErroSql(erro, def) {
  const msg = String(erro.message);
  if (msg.includes('UNIQUE constraint failed')) {
    const colunas = msg.split(':')[1].split(',').map((s) => s.trim().split('.')[1]);
    const rotulos = colunas.map((c) => def.campos.find((f) => f.nome === c)?.rotulo || c).join(' + ');
    return new ErroNegocio(409, `Já existe ${def.genero === 'a' ? 'uma' : 'um'} ${def.singular.toLowerCase()} com o mesmo valor em ${rotulos}.`);
  }
  if (msg.includes('FOREIGN KEY constraint failed')) {
    return new ErroNegocio(409, `Não é possível excluir: há ${def.vinculos} vinculados a este registro. Use a inativação.`);
  }
  if (msg.includes('CHECK constraint failed')) return new ErroNegocio(422, 'Valor fora das regras permitidas.');
  return erro;
}

// Colunas calculadas (só leitura) por cadastro.
const LISTAGENS = {
  grupos_carteira: `SELECT g.*, (SELECT COUNT(*) FROM carteiras c WHERE c.grupo_carteira_id = g.id) AS qtd_carteiras
    FROM grupos_carteira g ORDER BY g.id`,
  grds: `SELECT r.*, (SELECT GROUP_CONCAT(f.codigo_filial, ', ') FROM (SELECT codigo_filial FROM filiais WHERE grd_id = r.id ORDER BY codigo_filial) f) AS agencias
    FROM grds r ORDER BY r.id`,
  gerentes: `SELECT ge.*, (SELECT GROUP_CONCAT(g.nome, ', ') FROM (SELECT nome FROM grupos_carteira WHERE gerente_id = ge.id AND status = 'ATIVO' ORDER BY nome) g) AS grupos
    FROM gerentes ge ORDER BY ge.id`,
};

export function listar(db, nome) {
  definicao(nome);
  return db.prepare(LISTAGENS[nome] ?? `SELECT * FROM ${nome} ORDER BY id`).all();
}

// Após gravar: registra as trocas de vínculo no histórico e aplica extras do formulário
// (a lista de carteiras do grupo).
function aposGravar(db, nome, def, id, reg, entrada, { usuario }) {
  const inicio = lerVigencia(entrada.vigencia);
  for (const campo of def.campos.filter((c) => c.vinculo)) {
    registrarVinculo(db, campo.vinculo, id, reg[campo.nome], { inicio, usuario });
  }
  if (nome === 'grupos_carteira' && entrada.carteiras !== undefined) {
    definirCarteirasDoGrupo(db, id, entrada.carteiras, { inicio, usuario });
  }
}

export function criar(db, nome, entrada, { usuario = null } = {}) {
  const def = definicao(nome);
  const reg = normalizarRegistro(db, def, entrada);
  REGRAS[nome]?.(db, reg, null);
  const colunas = Object.keys(reg);
  try {
    return transacao(db, () => {
      const id = Number(db.prepare(`INSERT INTO ${nome} (${colunas.join(', ')}) VALUES (${colunas.map(() => '?').join(', ')})`)
        .run(...colunas.map((c) => reg[c])).lastInsertRowid);
      aposGravar(db, nome, def, id, reg, entrada, { usuario });
      return db.prepare(`SELECT * FROM ${nome} WHERE id = ?`).get(id);
    });
  } catch (e) {
    throw traduzirErroSql(e, def);
  }
}

export function atualizar(db, nome, id, entrada, { usuario = null } = {}) {
  const def = definicao(nome);
  const atual = db.prepare(`SELECT * FROM ${nome} WHERE id = ?`).get(id);
  if (!atual) throw new ErroNegocio(404, `${def.singular} não encontrad${def.genero}.`);
  const reg = normalizarRegistro(db, def, entrada);
  REGRAS[nome]?.(db, reg, atual);
  if (reg.status === 'INATIVO' && atual.status === 'ATIVO') ANTES_DE_INATIVAR[nome]?.(db, id);
  const colunas = Object.keys(reg);
  try {
    return transacao(db, () => {
      db.prepare(`UPDATE ${nome} SET ${colunas.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...colunas.map((c) => reg[c]), id);
      aposGravar(db, nome, def, id, reg, entrada, { usuario });
      return db.prepare(`SELECT * FROM ${nome} WHERE id = ?`).get(id);
    });
  } catch (e) {
    throw traduzirErroSql(e, def);
  }
}

export function alterarStatus(db, nome, id, status) {
  const def = definicao(nome);
  if (!['ATIVO', 'INATIVO'].includes(status)) throw new ErroNegocio(422, 'Status inválido.');
  if (!db.prepare(`SELECT 1 FROM ${nome} WHERE id = ?`).get(id)) throw new ErroNegocio(404, `${def.singular} não encontrad${def.genero}.`);
  if (status === 'INATIVO') ANTES_DE_INATIVAR[nome]?.(db, id);
  db.prepare(`UPDATE ${nome} SET status = ? WHERE id = ?`).run(status, id);
  return db.prepare(`SELECT * FROM ${nome} WHERE id = ?`).get(id);
}

// ---------------- Importação de cadastros (CSV/XLSX) ----------------

const comparavel = (v) => String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// Converte o texto de uma célula para o valor do campo. Referências chegam pelo
// código do registro referenciado (ex.: codigo_filial) e enums pelo código ou rótulo.
function converterCelula(db, campo, valor, linha) {
  switch (campo.tipo) {
    case 'ref': {
      const alvo = ENTIDADES[campo.ref];
      let candidatos = db.prepare(`SELECT * FROM ${campo.ref} WHERE UPPER(TRIM(${alvo.codigo})) = UPPER(TRIM(?))`).all(String(valor));
      // Grupos de carteira só têm nome único dentro da agência: desambigua pela agência da linha.
      if (candidatos.length > 1 && campo.ref === 'grupos_carteira' && linha.codigo_filial) {
        const filial = db.prepare('SELECT id FROM filiais WHERE UPPER(TRIM(codigo_filial)) = UPPER(TRIM(?))').get(String(linha.codigo_filial));
        if (filial) candidatos = candidatos.filter((c) => c.filial_id === filial.id);
      }
      if (!candidatos.length) return { erro: `${alvo.singular} "${String(valor).trim()}" não cadastrad${alvo.genero}.` };
      if (candidatos.length > 1) return { erro: `Há mais de ${alvo.genero === 'a' ? 'uma' : 'um'} ${alvo.singular.toLowerCase()} com o nome "${String(valor).trim()}".` };
      return { valor: candidatos[0].id };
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
    case 'data':
      try { return { valor: lerVigencia(valor) }; } catch (e) { return { erro: e.message }; }
    default:
      return { valor: String(valor).trim() };
  }
}

function buscarPorChave(db, nome, def, valores) {
  if (def.chave.some((k) => valores[k] === undefined || valores[k] === null)) return null;
  const condicoes = def.chave.map((k) => (def.campos.find((c) => c.nome === k).tipo === 'ref' ? `${k} = ?` : `UPPER(TRIM(${k})) = UPPER(TRIM(?))`));
  return db.prepare(`SELECT * FROM ${nome} WHERE ${condicoes.join(' AND ')}`).get(...def.chave.map((k) => valores[k])) || null;
}

// Inclui ou atualiza registros linha a linha com as mesmas validações do formulário.
// Cada linha roda em um savepoint (uma linha com erro não afeta as demais); em modo
// simulação a transação inteira é desfeita, então o resultado é exatamente o da carga real.
export function importarCadastro(db, nome, linhas, { simular = true, arquivo = null, usuario = null } = {}) {
  const def = definicao(nome);
  if (!Array.isArray(linhas) || !linhas.length) throw new ErroNegocio(400, 'Nenhuma linha recebida.');
  if (linhas.length > 50000) throw new ErroNegocio(413, 'Arquivo muito grande (máximo de 50.000 linhas).');
  const layout = layoutCadastro(nome);
  const erros = [];
  const avisos = [];
  const vistas = new Map();
  let incluidas = 0;
  let atualizadas = 0;
  let linhasComErro = 0;

  db.exec('BEGIN');
  try {
    linhas.forEach((bruta, indice) => {
      const linha = bruta._linha ?? indice + 2;
      const errosLinha = [];
      const erro = (coluna, mensagem) => errosLinha.push({ linha, coluna, valor: String(bruta[coluna] ?? ''), mensagem });
      const valores = {};
      for (const col of layout.colunas) {
        const campo = def.campos.find((c) => c.nome === col.campo);
        const celula = bruta[col.nome];
        if (vazio(celula)) continue; // coluna ausente ou vazia: mantém o valor atual (ou o padrão, na inclusão)
        const r = converterCelula(db, campo, celula, bruta);
        if (r.erro) erro(col.nome, r.erro);
        else valores[campo.nome] = r.valor;
      }
      const existente = errosLinha.length ? null : buscarPorChave(db, nome, def, valores);
      if (!existente) {
        for (const col of layout.colunas) if (col.obrigatoria && vazio(bruta[col.nome])) erro(col.nome, 'Campo obrigatório para incluir um registro novo.');
      }
      if (errosLinha.length) { linhasComErro++; erros.push(...errosLinha); return; }

      const chave = def.chave.map((k) => String(valores[k]).toUpperCase()).join('|');
      if (vistas.has(chave)) avisos.push({ linha, mensagem: `Mesma chave da linha ${vistas.get(chave)}; esta linha atualiza o registro novamente.` });
      vistas.set(chave, linha);

      try {
        transacao(db, () => {
          if (existente) atualizar(db, nome, existente.id, { ...existente, ...valores }, { usuario });
          else criar(db, nome, valores, { usuario });
        });
        if (existente) atualizadas++; else incluidas++;
      } catch (e) {
        if (!(e instanceof ErroNegocio)) throw e;
        linhasComErro++;
        erros.push({ linha, coluna: '', valor: '', mensagem: e.message });
      }
    });

    if (simular) db.exec('ROLLBACK');
    else {
      if (incluidas + atualizadas) {
        db.prepare(`INSERT INTO import_logs (tipo, arquivo, criado_em, total_linhas, linhas_importadas, linhas_com_erro, erros_json, avisos_json, usuario)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(`cad:${nome}`, arquivo, new Date().toISOString(), linhas.length, incluidas + atualizadas, linhasComErro,
            JSON.stringify(erros.slice(0, 5000)), JSON.stringify(avisos.slice(0, 5000)), usuario);
      }
      db.exec('COMMIT');
    }
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw e;
  }

  const validas = incluidas + atualizadas;
  return {
    tipo: `cad:${nome}`, simulacao: simular, total: linhas.length, validas, importadas: simular ? 0 : validas,
    incluidas, atualizadas, linhas_com_erro: linhasComErro, total_erros: erros.length, total_avisos: avisos.length,
    erros: erros.slice(0, 1000), avisos: avisos.slice(0, 500),
  };
}

export function excluir(db, nome, id) {
  const def = definicao(nome);
  try {
    const { changes } = db.prepare(`DELETE FROM ${nome} WHERE id = ?`).run(id);
    if (!changes) throw new ErroNegocio(404, `${def.singular} não encontrad${def.genero}.`);
  } catch (e) {
    throw traduzirErroSql(e, def);
  }
  return { ok: true };
}
