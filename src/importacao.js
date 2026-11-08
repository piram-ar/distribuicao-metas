// Importação de metas da Matriz, histórico realizado e posição das carteiras (layouts em LAYOUTS). Cada carga
// valida todas as linhas antes de gravar e pode ser simulada (validação sem gravar). Registra um log por carga.
import { ErroNegocio } from './erros.js';
import { transacao } from './db.js';
import { parseCentavos, parseDecimal } from '../shared/numeros.js';
import { aceitaNegativo } from '../shared/engine.js';

export const LAYOUTS = {
  metas: {
    titulo: 'Metas Anuais da Matriz',
    descricao: 'Meta anual Top-Down por Agência, Segmento e Produto. Substitui a meta existente da mesma chave.',
    colunas: [
      { nome: 'ano_ciclo', obrigatoria: true, exemplo: '2027' },
      { nome: 'codigo_filial', obrigatoria: true, exemplo: '0101' },
      { nome: 'codigo_segmento', obrigatoria: true, exemplo: 'PF-VAR' },
      { nome: 'codigo_produto', obrigatoria: true, exemplo: 'CRED-PES' },
      { nome: 'valor_meta_anual', obrigatoria: true, exemplo: '12.500.000,00' },
    ],
  },
  historico: {
    titulo: 'Histórico de Movimentação',
    descricao: 'Realizado mensal por carteira e produto (12 a 24 meses), somado no grupo de carteira pelo vínculo vigente. Para produtos de estoque, informe a variação líquida do mês.',
    colunas: [
      { nome: 'ano_mes', obrigatoria: true, exemplo: '2026-09' },
      { nome: 'codigo_filial', obrigatoria: true, exemplo: '0101' },
      { nome: 'codigo_carteira', obrigatoria: true, exemplo: 'C0101-01' },
      { nome: 'codigo_produto', obrigatoria: true, exemplo: 'CRED-PES' },
      { nome: 'valor_realizado', obrigatoria: true, exemplo: '412.380,55' },
      { nome: 'quantidade_realizada', obrigatoria: false, exemplo: '37' },
    ],
  },
  posicao: {
    titulo: 'Posição Atual da Carteira',
    descricao: 'Baseline de associados e volume por carteira. Usa-se a data-base mais recente de cada carteira.',
    colunas: [
      { nome: 'data_base', obrigatoria: true, exemplo: '2026-09-30' },
      { nome: 'codigo_carteira', obrigatoria: true, exemplo: 'C0101-01' },
      { nome: 'codigo_segmento', obrigatoria: true, exemplo: 'PF-VAR' },
      { nome: 'qtd_associados', obrigatoria: true, exemplo: '1180' },
      { nome: 'volume_carteira_atual', obrigatoria: true, exemplo: '22.400.000,00' },
      { nome: 'indice_inadimplencia', obrigatoria: false, exemplo: '2,35' },
    ],
  },
};

const vazio = (v) => v === undefined || v === null || String(v).trim() === '';
const chave = (v) => String(v ?? '').trim().toUpperCase();
const dois = (n) => String(n).padStart(2, '0');

export function parseAnoMes(valor) {
  const s = String(valor).trim();
  const montar = (ano, mes) => (Number(mes) >= 1 && Number(mes) <= 12 ? `${ano}-${dois(Number(mes))}` : null);
  let m;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})(?:[-/.]\d{1,2})?(?:[T ].*)?$/))) return montar(m[1], m[2]);
  if ((m = s.match(/^(\d{1,2})[-/.](\d{4})$/))) return montar(m[2], m[1]);
  if ((m = s.match(/^\d{1,2}[-/.](\d{1,2})[-/.](\d{4})$/))) return montar(m[2], m[1]);
  if ((m = s.match(/^(\d{4})(\d{2})$/))) return montar(m[1], m[2]);
  return null;
}

export function parseData(valor) {
  const s = String(valor).trim();
  let ano, mes, dia, m;
  if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/))) [ano, mes, dia] = [m[1], m[2], m[3]];
  else if ((m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/))) [ano, mes, dia] = [m[3], m[2], m[1]];
  else if (/^\d{5}$/.test(s)) {
    // Número de série de data do Excel (dias desde 1899-12-30).
    const d = new Date(Date.UTC(1899, 11, 30) + Number(s) * 86400000);
    return d.toISOString().slice(0, 10);
  } else return null;
  const d = new Date(Date.UTC(Number(ano), Number(mes) - 1, Number(dia)));
  if (d.getUTCFullYear() !== Number(ano) || d.getUTCMonth() !== Number(mes) - 1 || d.getUTCDate() !== Number(dia)) return null;
  return `${ano}-${dois(mes)}-${dois(dia)}`;
}

async function carregarReferencias(db) {
  const porCodigo = (linhas, campo) => new Map(linhas.map((l) => [chave(l[campo]), l]));
  return {
    filiais: porCodigo(await db.all('SELECT * FROM filiais'), 'codigo_filial'),
    segmentos: porCodigo(await db.all('SELECT * FROM segmentos'), 'codigo'),
    produtos: porCodigo(await db.all('SELECT * FROM produtos'), 'codigo'),
    carteiras: porCodigo(await db.all(`SELECT c.*, f.codigo_filial, s.codigo AS segmento_codigo FROM carteiras c
      JOIN filiais f ON f.id = c.filial_id JOIN segmentos s ON s.id = c.segmento_id`), 'codigo_carteira'),
    ciclos: new Set((await db.all('SELECT ano FROM ciclos')).map((c) => c.ano)),
    bloqueadas: new Map((await db.all("SELECT ano_ciclo, filial_id, status FROM fluxo_filial WHERE status <> 'RASCUNHO'")).map((h) => [`${h.ano_ciclo}|${h.filial_id}`, h.status])),
    paresComGrupo: new Set((await db.all(`SELECT DISTINCT g.filial_id, g.segmento_id FROM grupos_carteira g
      JOIN carteiras c ON c.grupo_carteira_id = g.id WHERE g.status = 'ATIVO' AND c.status = 'ATIVO'`)).map((p) => `${p.filial_id}|${p.segmento_id}`)),
  };
}

function referencia(mapa, valor, coluna, rotulo, erro, aviso) {
  const reg = mapa.get(chave(valor));
  if (!reg) erro(coluna, `${rotulo} "${String(valor).trim()}" não cadastrado(a).`);
  else if (reg.status === 'INATIVO') aviso(`${rotulo} ${String(valor).trim()} está inativo(a).`);
  return reg;
}

const VALIDADORES = {
  metas(b, ref, erro, aviso) {
    const ano = Number(String(b.ano_ciclo).trim());
    if (!Number.isInteger(ano) || ano < 2000 || ano > 2100) erro('ano_ciclo', 'Ano inválido (esperado AAAA).');
    const filial = referencia(ref.filiais, b.codigo_filial, 'codigo_filial', 'Agência', erro, aviso);
    const segmento = referencia(ref.segmentos, b.codigo_segmento, 'codigo_segmento', 'Segmento', erro, aviso);
    const produto = referencia(ref.produtos, b.codigo_produto, 'codigo_produto', 'Produto', erro, aviso);
    const valor = parseCentavos(b.valor_meta_anual);
    if (valor === null) erro('valor_meta_anual', 'Valor numérico inválido.');
    else if (produto) {
      if (produto.unidade_medida === 'QUANTIDADE' && valor % 100 !== 0) erro('valor_meta_anual', 'Produto medido em quantidade: informe um número inteiro.');
      if (valor < 0 && !aceitaNegativo(produto)) {
        erro('valor_meta_anual', 'Meta de fluxo/produção não pode ser negativa (marque "Aceita números negativos" no cadastro do produto).');
      }
    }
    const etapa = filial && ref.bloqueadas.get(`${ano}|${filial.id}`);
    if (etapa) erro('codigo_filial', `Distribuição da agência ${etapa === 'VALIDADA' ? 'já validada' : 'enviada para validação'} em ${ano}. ${etapa === 'VALIDADA' ? 'Reabra a agência' : 'Peça ao GRD para devolver'} antes de reimportar.`);
    if (filial && segmento && !ref.paresComGrupo.has(`${filial.id}|${segmento.id}`)) aviso('Não há grupos de carteira ativos (com carteiras) deste segmento na agência: a meta não poderá ser distribuída.');
    if (Number.isInteger(ano) && !ref.ciclos.has(ano)) aviso(`Ciclo ${ano} não existe e será criado com os parâmetros padrão.`);
    return {
      chave: `${ano}|${filial?.id}|${segmento?.id}|${produto?.id}`,
      ano, filial_id: filial?.id, segmento_id: segmento?.id, produto_id: produto?.id, valor,
    };
  },

  historico(b, ref, erro, aviso) {
    const anoMes = parseAnoMes(b.ano_mes);
    if (!anoMes) erro('ano_mes', 'Formato inválido (esperado AAAA-MM).');
    const filial = referencia(ref.filiais, b.codigo_filial, 'codigo_filial', 'Agência', erro, aviso);
    const carteira = referencia(ref.carteiras, b.codigo_carteira, 'codigo_carteira', 'Carteira', erro, aviso);
    const produto = referencia(ref.produtos, b.codigo_produto, 'codigo_produto', 'Produto', erro, aviso);
    if (filial && carteira && carteira.filial_id !== filial.id) erro('codigo_carteira', `A carteira pertence à agência ${carteira.codigo_filial}.`);
    const valor = parseCentavos(b.valor_realizado);
    if (valor === null) erro('valor_realizado', 'Valor numérico inválido.');
    const quantidade = vazio(b.quantidade_realizada) ? 0 : parseCentavos(b.quantidade_realizada);
    if (quantidade === null) erro('quantidade_realizada', 'Quantidade numérica inválida.');
    return {
      chave: `${anoMes}|${carteira?.id}|${produto?.id}`,
      ano_mes: anoMes, filial_id: filial?.id, carteira_id: carteira?.id, produto_id: produto?.id, valor, quantidade,
    };
  },

  posicao(b, ref, erro, aviso) {
    const dataBase = parseData(b.data_base);
    if (!dataBase) erro('data_base', 'Data inválida (esperado AAAA-MM-DD ou DD/MM/AAAA).');
    const carteira = referencia(ref.carteiras, b.codigo_carteira, 'codigo_carteira', 'Carteira', erro, aviso);
    const segmento = referencia(ref.segmentos, b.codigo_segmento, 'codigo_segmento', 'Segmento', erro, aviso);
    if (carteira && segmento && carteira.segmento_id !== segmento.id) erro('codigo_segmento', `O segmento da carteira no cadastro é ${carteira.segmento_codigo}.`);
    const qtd = parseCentavos(b.qtd_associados);
    if (qtd === null || qtd < 0 || qtd % 100 !== 0) erro('qtd_associados', 'Informe um número inteiro não negativo.');
    const volume = parseCentavos(b.volume_carteira_atual);
    if (volume === null) erro('volume_carteira_atual', 'Valor numérico inválido.');
    let inadimplencia = null;
    if (!vazio(b.indice_inadimplencia)) {
      inadimplencia = parseDecimal(b.indice_inadimplencia);
      // Aceita fração (0,0235) ou percentual (2,35 ou "2,35%").
      if (inadimplencia !== null && (inadimplencia > 1 || String(b.indice_inadimplencia).includes('%'))) inadimplencia /= 100;
      if (inadimplencia === null || inadimplencia < 0 || inadimplencia > 1) erro('indice_inadimplencia', 'Índice inválido (use 0 a 100%).');
    }
    return {
      chave: `${dataBase}|${carteira?.id}`,
      data_base: dataBase, carteira_id: carteira?.id, segmento_id: segmento?.id,
      qtd: qtd === null ? null : qtd / 100, volume, inadimplencia,
    };
  },
};

// INSERT de várias linhas por comando (lotes de 500): poucas idas ao banco mesmo com o MySQL em outro servidor.
// `chaves`/`atualizar`: em chave única repetida, atualiza essas colunas (upsert).
async function inserirEmLotes(db, tabela, colunas, valores, { chaves = null, atualizar = [] } = {}) {
  const linha = `(${colunas.map(() => '?').join(', ')})`;
  const sufixo = chaves ? ` ${db.sql.aoConflitar(chaves, atualizar)}` : '';
  for (let i = 0; i < valores.length; i += 500) {
    const lote = valores.slice(i, i + 500);
    await db.run(`INSERT INTO ${tabela} (${colunas.join(', ')}) VALUES ${lote.map(() => linha).join(', ')}${sufixo}`, ...lote.flat());
  }
}

const GRAVADORES = {
  async metas(db, registros) {
    for (const ano of new Set(registros.map((r) => r.ano))) {
      await db.run(`${db.sql.inserirIgnorando} INTO ciclos (ano, atualizado_em) VALUES (?, ?)`, ano, new Date().toISOString());
    }
    const quando = new Date().toISOString();
    await inserirEmLotes(db, 'metas_matriz', ['ano_ciclo', 'filial_id', 'segmento_id', 'produto_id', 'valor_meta_anual', 'importado_em'],
      registros.map((r) => [r.ano, r.filial_id, r.segmento_id, r.produto_id, r.valor, quando]),
      { chaves: ['ano_ciclo', 'filial_id', 'segmento_id', 'produto_id'], atualizar: ['valor_meta_anual', 'importado_em'] });
  },
  async historico(db, registros) {
    await inserirEmLotes(db, 'historico_movimentacao', ['ano_mes', 'filial_id', 'carteira_id', 'produto_id', 'valor_realizado', 'quantidade_realizada'],
      registros.map((r) => [r.ano_mes, r.filial_id, r.carteira_id, r.produto_id, r.valor, r.quantidade]),
      { chaves: ['ano_mes', 'carteira_id', 'produto_id'], atualizar: ['filial_id', 'valor_realizado', 'quantidade_realizada'] });
  },
  async posicao(db, registros) {
    await inserirEmLotes(db, 'posicao_carteira', ['data_base', 'carteira_id', 'segmento_id', 'qtd_associados', 'volume_carteira_atual', 'indice_inadimplencia'],
      registros.map((r) => [r.data_base, r.carteira_id, r.segmento_id, r.qtd, r.volume, r.inadimplencia]),
      { chaves: ['data_base', 'carteira_id'], atualizar: ['segmento_id', 'qtd_associados', 'volume_carteira_atual', 'indice_inadimplencia'] });
    // A posição mais recente de cada carteira também atualiza o cadastro dela.
    const carteiras = [...new Set(registros.map((r) => r.carteira_id))];
    for (let i = 0; i < carteiras.length; i += 500) {
      const lote = carteiras.slice(i, i + 500);
      await db.run(`UPDATE carteiras SET qtd_associados_ativos = (SELECT p.qtd_associados FROM posicao_carteira p
        WHERE p.carteira_id = carteiras.id ORDER BY p.data_base DESC LIMIT 1) WHERE id IN (${lote.map(() => '?').join(', ')})`, ...lote);
    }
  },
};

// Valida as linhas (já mapeadas para as colunas do layout) e, fora do modo
// simulação, grava as válidas em uma transação e registra o log da carga.
export async function importar(db, tipo, linhas, { simular = true, arquivo = null, usuario = null } = {}) {
  const layout = LAYOUTS[tipo];
  if (!layout) throw new ErroNegocio(404, `Tipo de carga "${tipo}" desconhecido.`);
  if (!Array.isArray(linhas) || !linhas.length) throw new ErroNegocio(400, 'Nenhuma linha recebida.');
  if (linhas.length > 200000) throw new ErroNegocio(413, 'Arquivo muito grande (máximo de 200.000 linhas).');

  const ref = await carregarReferencias(db);
  const erros = [];
  const avisos = [];
  const validas = new Map();
  let linhasComErro = 0;

  linhas.forEach((bruta, indice) => {
    const linha = bruta._linha ?? indice + 2;
    const errosLinha = [];
    const erro = (coluna, mensagem) => errosLinha.push({ linha, coluna, valor: String(bruta[coluna] ?? ''), mensagem });
    const aviso = (mensagem) => avisos.push({ linha, mensagem });
    for (const col of layout.colunas) if (col.obrigatoria && vazio(bruta[col.nome])) erro(col.nome, 'Campo obrigatório vazio.');
    const registro = errosLinha.length ? null : VALIDADORES[tipo](bruta, ref, erro, aviso);
    if (errosLinha.length) { linhasComErro++; erros.push(...errosLinha); return; }
    const anterior = validas.get(registro.chave);
    if (anterior) aviso(`Mesma chave da linha ${anterior.linha}; prevalece esta linha.`);
    validas.set(registro.chave, { ...registro, linha });
  });

  let importadas = 0;
  if (!simular && validas.size) {
    await transacao(db, async () => {
      await GRAVADORES[tipo](db, [...validas.values()]);
      await db.run(`INSERT INTO import_logs (tipo, arquivo, criado_em, total_linhas, linhas_importadas, linhas_com_erro, erros_json, avisos_json, usuario)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, tipo, arquivo, new Date().toISOString(), linhas.length, validas.size, linhasComErro,
      JSON.stringify(erros.slice(0, 5000)), JSON.stringify(avisos.slice(0, 5000)), usuario);
    });
    importadas = validas.size;
  }

  return {
    tipo, simulacao: simular, total: linhas.length, validas: validas.size, importadas,
    linhas_com_erro: linhasComErro, total_erros: erros.length, total_avisos: avisos.length,
    erros: erros.slice(0, 1000), avisos: avisos.slice(0, 500),
  };
}

export async function listarLogs(db) {
  return await db.all(`SELECT id, tipo, arquivo, criado_em, total_linhas, linhas_importadas, linhas_com_erro, usuario
    FROM import_logs ORDER BY id DESC LIMIT 100`);
}

export async function obterLog(db, id) {
  const log = await db.get('SELECT * FROM import_logs WHERE id = ?', id);
  if (!log) throw new ErroNegocio(404, 'Log não encontrado.');
  return { ...log, erros: JSON.parse(log.erros_json), avisos: JSON.parse(log.avisos_json) };
}
