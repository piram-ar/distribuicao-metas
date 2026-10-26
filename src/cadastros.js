import { ENTIDADES, layoutCadastro } from './entidades.js';
import { ErroNegocio } from './erros.js';
import { parseCentavos } from '../shared/numeros.js';

function definicao(nome) {
  const def = ENTIDADES[nome];
  if (!def) throw new ErroNegocio(404, `Cadastro "${nome}" não existe.`);
  return def;
}

const vazio = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

function normalizarRegistro(db, def, entrada) {
  const registro = {};
  const erros = [];
  for (const campo of def.campos) {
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

// Regras de consistência entre cadastros, além das chaves estrangeiras.
const REGRAS = {
  carteiras(db, reg) {
    const grupo = db.prepare('SELECT filial_id, segmento_id FROM grupos_carteira WHERE id = ?').get(reg.grupo_carteira_id);
    const gerente = db.prepare('SELECT filial_id FROM gerentes WHERE id = ?').get(reg.gerente_id);
    if (grupo.filial_id !== gerente.filial_id) throw new ErroNegocio(422, 'O gerente pertence a uma filial diferente da filial do grupo de carteira.');
    if (grupo.segmento_id && grupo.segmento_id !== reg.segmento_id) throw new ErroNegocio(422, 'O segmento da carteira difere do segmento definido no grupo de carteira.');
  },
  gerentes(db, reg, id) {
    if (!id) return;
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM carteiras c JOIN grupos_carteira g ON g.id = c.grupo_carteira_id
      WHERE c.gerente_id = ? AND g.filial_id <> ?`).get(id, reg.filial_id);
    if (n) throw new ErroNegocio(422, `O gerente possui ${n} carteira(s) em grupos de outra filial. Transfira-as antes de mudar a filial.`);
  },
  grupos_carteira(db, reg, id) {
    if (!id) return;
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM carteiras c JOIN gerentes ge ON ge.id = c.gerente_id
      WHERE c.grupo_carteira_id = ? AND ge.filial_id <> ?`).get(id, reg.filial_id);
    if (n) throw new ErroNegocio(422, `O grupo possui ${n} carteira(s) de gerentes de outra filial.`);
    if (reg.segmento_id) {
      const { m } = db.prepare('SELECT COUNT(*) AS m FROM carteiras WHERE grupo_carteira_id = ? AND segmento_id <> ?').get(id, reg.segmento_id);
      if (m) throw new ErroNegocio(422, `O grupo possui ${m} carteira(s) de outro segmento.`);
    }
  },
  produtos(db, reg, id) {
    if (!id) return;
    const atual = db.prepare('SELECT unidade_medida, natureza_meta FROM produtos WHERE id = ?').get(id);
    if (!atual || (atual.unidade_medida === reg.unidade_medida && atual.natureza_meta === reg.natureza_meta)) return;
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM metas_matriz WHERE produto_id = ?').get(id);
    if (n) throw new ErroNegocio(422, 'Unidade e natureza não podem mudar: o produto já possui metas cadastradas.');
  },
};

function traduzirErroSql(erro, def) {
  const msg = String(erro.message);
  if (msg.includes('UNIQUE constraint failed')) {
    const colunas = msg.split(':')[1].split(',').map((s) => s.trim().split('.')[1]);
    const rotulos = colunas.map((c) => def.campos.find((f) => f.nome === c)?.rotulo || c).join(' + ');
    return new ErroNegocio(409, `Já existe ${def.singular.toLowerCase()} com o mesmo valor em ${rotulos}.`);
  }
  if (msg.includes('FOREIGN KEY constraint failed')) {
    return new ErroNegocio(409, `Não é possível excluir: há ${def.vinculos} vinculados a este registro. Use a inativação.`);
  }
  if (msg.includes('CHECK constraint failed')) return new ErroNegocio(422, 'Valor fora das regras permitidas.');
  return erro;
}

export function listar(db, nome) {
  definicao(nome);
  return db.prepare(`SELECT * FROM ${nome} ORDER BY id`).all();
}

export function criar(db, nome, entrada) {
  const def = definicao(nome);
  const reg = normalizarRegistro(db, def, entrada);
  REGRAS[nome]?.(db, reg, null);
  const colunas = Object.keys(reg);
  try {
    const { lastInsertRowid } = db.prepare(`INSERT INTO ${nome} (${colunas.join(', ')}) VALUES (${colunas.map(() => '?').join(', ')})`)
      .run(...colunas.map((c) => reg[c]));
    return db.prepare(`SELECT * FROM ${nome} WHERE id = ?`).get(lastInsertRowid);
  } catch (e) {
    throw traduzirErroSql(e, def);
  }
}

export function atualizar(db, nome, id, entrada) {
  const def = definicao(nome);
  if (!db.prepare(`SELECT 1 FROM ${nome} WHERE id = ?`).get(id)) throw new ErroNegocio(404, `${def.singular} não encontrado(a).`);
  const reg = normalizarRegistro(db, def, entrada);
  REGRAS[nome]?.(db, reg, id);
  const colunas = Object.keys(reg);
  try {
    db.prepare(`UPDATE ${nome} SET ${colunas.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...colunas.map((c) => reg[c]), id);
  } catch (e) {
    throw traduzirErroSql(e, def);
  }
  return db.prepare(`SELECT * FROM ${nome} WHERE id = ?`).get(id);
}

export function alterarStatus(db, nome, id, status) {
  const def = definicao(nome);
  if (!['ATIVO', 'INATIVO'].includes(status)) throw new ErroNegocio(422, 'Status inválido.');
  const { changes } = db.prepare(`UPDATE ${nome} SET status = ? WHERE id = ?`).run(status, id);
  if (!changes) throw new ErroNegocio(404, `${def.singular} não encontrado(a).`);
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
      // Grupos de carteira só têm nome único dentro da filial: desambigua pela filial do gerente.
      if (candidatos.length > 1 && campo.ref === 'grupos_carteira' && linha.matricula_gerente) {
        const gerente = db.prepare('SELECT filial_id FROM gerentes WHERE UPPER(TRIM(matricula)) = UPPER(TRIM(?))').get(String(linha.matricula_gerente));
        if (gerente) candidatos = candidatos.filter((c) => c.filial_id === gerente.filial_id);
      }
      if (!candidatos.length) return { erro: `${alvo.singular} "${String(valor).trim()}" não cadastrado(a).` };
      if (candidatos.length > 1) return { erro: `Há mais de um(a) ${alvo.singular.toLowerCase()} com o nome "${String(valor).trim()}".` };
      return { valor: candidatos[0].id };
    }
    case 'enum': {
      const alvo = comparavel(valor);
      const opcao = Object.entries(campo.opcoes).find(([k, r]) => comparavel(k) === alvo || comparavel(r) === alvo);
      return opcao ? { valor: opcao[0] } : { erro: `Valor inválido. Use: ${Object.keys(campo.opcoes).join(', ')}.` };
    }
    case 'inteiro': {
      const v = parseCentavos(valor);
      return v === null || v < 0 || v % 100 !== 0 ? { erro: 'Informe um número inteiro não negativo.' } : { valor: v / 100 };
    }
    case 'moeda': {
      const v = parseCentavos(valor);
      return v === null ? { erro: 'Valor numérico inválido.' } : { valor: v };
    }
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

      db.exec('SAVEPOINT linha');
      try {
        if (existente) atualizar(db, nome, existente.id, { ...existente, ...valores });
        else criar(db, nome, valores);
        db.exec('RELEASE linha');
        if (existente) atualizadas++; else incluidas++;
      } catch (e) {
        db.exec('ROLLBACK TO linha');
        db.exec('RELEASE linha');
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
    if (!changes) throw new ErroNegocio(404, `${def.singular} não encontrado(a).`);
  } catch (e) {
    throw traduzirErroSql(e, def);
  }
  return { ok: true };
}
