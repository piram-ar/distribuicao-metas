import fs from 'node:fs';
import { ErroNegocio } from './erros.js';
import { ENTIDADES, layoutCadastro } from './entidades.js';
import * as cadastros from './cadastros.js';
import * as mesa from './mesa.js';
import { LAYOUTS, importar, listarLogs, obterLog } from './importacao.js';
import { popularSeed } from './seed.js';
import { parseDecimal } from '../shared/numeros.js';
import { transacao } from './db.js';
import * as acesso from './acesso.js';
import { historicoVinculos, definirAgenciasDoGrd, lerVigencia } from './vinculos.js';
import { listarExportacoes, exportar } from './exportacao.js';

const LIMITE_CORPO = 50 * 1024 * 1024;

function lerCorpo(req) {
  return new Promise((resolve, reject) => {
    const partes = [];
    let tamanho = 0;
    req.on('data', (p) => {
      tamanho += p.length;
      if (tamanho > LIMITE_CORPO) { reject(new ErroNegocio(413, 'Requisição muito grande.')); req.destroy(); }
      else partes.push(p);
    });
    req.on('end', () => {
      if (!partes.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(partes).toString('utf8'))); }
      catch { reject(new ErroNegocio(400, 'JSON inválido.')); }
    });
    req.on('error', reject);
  });
}

function enviarJson(res, status, dados) {
  const corpo = JSON.stringify(dados);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(corpo);
}

function inteiro(valor, nome) {
  const n = Number(valor);
  if (!Number.isSafeInteger(n)) throw new ErroNegocio(400, `Parâmetro "${nome}" inválido.`);
  return n;
}

// Percentual informado na tela (ex.: 15 ou "15,5") → basis points.
function bp(valor, nome) {
  const n = parseDecimal(valor);
  if (n === null || n < 0 || n > 100) throw new ErroNegocio(422, `${nome} deve estar entre 0 e 100%.`);
  return Math.round(n * 100);
}

function dadosCiclo(corpo, base = {}) {
  const ciclo = {
    percentual_max_variacao_gn_bp: corpo.percentual_max_variacao_gn !== undefined
      ? bp(corpo.percentual_max_variacao_gn, 'Trava de alçada') : base.percentual_max_variacao_gn_bp ?? 1500,
    peso_historico_bp: corpo.peso_historico !== undefined ? bp(corpo.peso_historico, 'Peso do histórico') : base.peso_historico_bp ?? 6000,
    curva_sazonalidade: corpo.curva_sazonalidade ?? base.curva_sazonalidade ?? 'HISTORICA',
    meses_historico: corpo.meses_historico !== undefined ? Number(corpo.meses_historico) : base.meses_historico ?? 24,
  };
  ciclo.peso_tamanho_carteira_bp = 10000 - ciclo.peso_historico_bp;
  if (!['HISTORICA', 'LINEAR'].includes(ciclo.curva_sazonalidade)) throw new ErroNegocio(422, 'Curva de sazonalidade inválida.');
  if (!Number.isInteger(ciclo.meses_historico) || ciclo.meses_historico < 12 || ciclo.meses_historico > 24) {
    throw new ErroNegocio(422, 'A janela de histórico deve ter entre 12 e 24 meses.');
  }
  return ciclo;
}

const VERSAO = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// Campos do corpo registrados na auditoria (as linhas de importação e os itens da mesa ficam de fora).
function resumoParaAuditoria(corpo) {
  const resumo = {};
  for (const [k, v] of Object.entries(corpo || {})) {
    if (Array.isArray(v)) resumo[k] = ['filiais', 'carteiras'].includes(k) ? v : `${v.length} registro(s)`;
    else if (v === null || typeof v !== 'object') resumo[k] = v;
  }
  return resumo;
}

export function criarApi(db, { permitirRecarregarExemplo = true, auth = null, aposRecarregarExemplo = null } = {}) {
  const rotas = [];
  // `permissao`: null = qualquer usuário autenticado; `publica` dispensa login (só /api/saude).
  const rota = (metodo, padrao, permissao, fn, { publica = false, auditar = metodo !== 'GET' } = {}) => {
    const chaves = [];
    const regex = new RegExp('^' + padrao.replace(/:(\w+)/g, (_, k) => { chaves.push(k); return '([^/]+)'; }) + '$');
    rotas.push({ metodo, padrao, regex, chaves, permissao, fn, publica, auditar });
  };
  const filialDaDistribuicao = (id) => {
    const d = db.prepare('SELECT filial_id FROM distribuicoes WHERE id = ?').get(id);
    if (!d) throw new ErroNegocio(404, 'Distribuição não encontrada.');
    return d.filial_id;
  };

  rota('GET', '/api/saude', null, () => {
    db.prepare('SELECT 1').get();
    return { ok: true, versao: VERSAO, node: process.versions.node };
  }, { publica: true });

  rota('GET', '/api/meta', null, () => ({
    versao: VERSAO,
    recursos: { recarregarExemplo: permitirRecarregarExemplo },
    entidades: ENTIDADES,
    layouts: LAYOUTS,
    layoutsCadastro: Object.fromEntries(Object.keys(ENTIDADES).map((k) => [k, layoutCadastro(k)])),
    perfis: acesso.PERFIS,
  }));

  // ---- Sessão ----
  rota('GET', '/api/sessao', null, ({ usuario }) => ({
    modo: auth?.modo ?? 'desativado',
    usuario: { id: usuario.id, login: usuario.login, nome: usuario.nome, perfil: usuario.perfil, filiais: usuario.filiais, grd_id: usuario.grd_id ?? null },
    permissoes: acesso.PERMISSOES.filter((p) => acesso.pode(usuario, p)),
  }));
  rota('POST', '/api/sessao/sair', null, async ({ req, res }) => ({ redirecionar: auth ? await auth.sair(req, res) : '/' }), { auditar: false });

  // ---- Usuários e auditoria ----
  rota('GET', '/api/usuarios', 'usuarios', () => acesso.listarUsuarios(db));
  rota('POST', '/api/usuarios', 'usuarios', ({ corpo }) => acesso.criarUsuario(db, corpo));
  rota('PUT', '/api/usuarios/:id', 'usuarios', ({ p, corpo }) => acesso.atualizarUsuario(db, inteiro(p.id, 'id'), corpo));
  rota('PATCH', '/api/usuarios/:id/status', 'usuarios', ({ p, corpo }) => acesso.alterarStatusUsuario(db, inteiro(p.id, 'id'), corpo.status));
  rota('DELETE', '/api/usuarios/:id', 'usuarios', ({ p }) => acesso.excluirUsuario(db, inteiro(p.id, 'id')));
  rota('GET', '/api/auditoria', 'auditoria', ({ q }) => acesso.listarAuditoria(db, q));

  // ---- Cadastros genéricos ----
  rota('GET', '/api/cad/:entidade', 'cadastros.ver', ({ p }) => cadastros.listar(db, p.entidade));
  rota('POST', '/api/cad/:entidade', 'cadastros.editar', ({ p, corpo, usuario }) => cadastros.criar(db, p.entidade, corpo, { usuario: usuario.login }));
  rota('POST', '/api/cad/:entidade/importar', 'cadastros.editar', ({ p, corpo, usuario }) =>
    cadastros.importarCadastro(db, p.entidade, corpo.linhas, { simular: corpo.simular !== false, arquivo: corpo.arquivo ?? null, usuario: usuario.login }),
  { auditar: (corpo) => corpo.simular === false });
  rota('PUT', '/api/cad/:entidade/:id', 'cadastros.editar', ({ p, corpo, usuario }) =>
    cadastros.atualizar(db, p.entidade, inteiro(p.id, 'id'), corpo, { usuario: usuario.login }));
  rota('PATCH', '/api/cad/:entidade/:id/status', 'cadastros.editar', ({ p, corpo }) => cadastros.alterarStatus(db, p.entidade, inteiro(p.id, 'id'), corpo.status));
  rota('DELETE', '/api/cad/:entidade/:id', 'cadastros.editar', ({ p }) => cadastros.excluir(db, p.entidade, inteiro(p.id, 'id')));

  // ---- Vínculos com vigência ----
  rota('GET', '/api/vinculos/:entidade/:id', 'cadastros.ver', ({ p }) => historicoVinculos(db, p.entidade, inteiro(p.id, 'id')));
  rota('POST', '/api/grds/:id/agencias', 'cadastros.editar', ({ p, corpo, usuario }) =>
    definirAgenciasDoGrd(db, inteiro(p.id, 'id'), corpo.filiais, { inicio: lerVigencia(corpo.vigencia), usuario: usuario.login }));

  // ---- Exportação para análise (Power BI) ----
  rota('GET', '/api/exportacao', 'exportacao', () => listarExportacoes());
  rota('GET', '/api/exportacao/:tipo', 'exportacao', ({ p, q }) => exportar(db, p.tipo, { ano: q.ano }));

  // ---- Ciclos e parâmetros de governança ----
  rota('GET', '/api/ciclos', null, () => db.prepare('SELECT * FROM ciclos ORDER BY ano DESC').all());
  rota('POST', '/api/ciclos', 'parametros.editar', ({ corpo }) => {
    const ano = inteiro(corpo.ano, 'ano');
    if (ano < 2000 || ano > 2100) throw new ErroNegocio(422, 'Ano inválido.');
    if (db.prepare('SELECT 1 FROM ciclos WHERE ano = ?').get(ano)) throw new ErroNegocio(409, `O ciclo ${ano} já existe.`);
    const base = corpo.copiar_de ? db.prepare('SELECT * FROM ciclos WHERE ano = ?').get(Number(corpo.copiar_de)) : {};
    const c = dadosCiclo(corpo, base || {});
    db.prepare(`INSERT INTO ciclos (ano, percentual_max_variacao_gn_bp, peso_historico_bp, peso_tamanho_carteira_bp, curva_sazonalidade, meses_historico, atualizado_em)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(ano, c.percentual_max_variacao_gn_bp, c.peso_historico_bp, c.peso_tamanho_carteira_bp, c.curva_sazonalidade, c.meses_historico, new Date().toISOString());
    return mesa.obterCiclo(db, ano);
  });
  rota('PUT', '/api/ciclos/:ano', 'parametros.editar', ({ p, corpo }) => {
    const ano = inteiro(p.ano, 'ano');
    const atual = mesa.obterCiclo(db, ano);
    const c = dadosCiclo(corpo, atual);
    db.prepare(`UPDATE ciclos SET percentual_max_variacao_gn_bp = ?, peso_historico_bp = ?, peso_tamanho_carteira_bp = ?,
      curva_sazonalidade = ?, meses_historico = ?, atualizado_em = ? WHERE ano = ?`)
      .run(c.percentual_max_variacao_gn_bp, c.peso_historico_bp, c.peso_tamanho_carteira_bp, c.curva_sazonalidade, c.meses_historico, new Date().toISOString(), ano);
    return mesa.obterCiclo(db, ano);
  });
  rota('POST', '/api/ciclos/:ano/regerar', 'parametros.editar', ({ p }) => mesa.regerarCiclo(db, inteiro(p.ano, 'ano')));

  // ---- Metas da Matriz ----
  rota('GET', '/api/metas', 'metas.ver', ({ q }) => {
    const ano = inteiro(q.ano, 'ano');
    const filtroFilial = q.filial_id ? 'AND m.filial_id = ?' : '';
    const args = q.filial_id ? [ano, inteiro(q.filial_id, 'filial_id')] : [ano];
    return db.prepare(`SELECT m.*, f.codigo_filial, f.nome AS filial_nome, s.codigo AS segmento_codigo, s.nome AS segmento_nome,
        p.codigo AS produto_codigo, p.nome AS produto_nome, p.unidade_medida, p.natureza_meta, p.familia_produto,
        COALESCE(ff.status, 'RASCUNHO') AS fluxo_status, d.id AS distribuicao_id,
        (SELECT SUM(dm.valor_ajustado) FROM distribuicao_itens di JOIN distribuicao_mensal dm ON dm.item_id = di.id
          WHERE di.distribuicao_id = d.id) AS distribuido
      FROM metas_matriz m
      JOIN filiais f ON f.id = m.filial_id JOIN segmentos s ON s.id = m.segmento_id JOIN produtos p ON p.id = m.produto_id
      LEFT JOIN distribuicoes d ON d.ano_ciclo = m.ano_ciclo AND d.filial_id = m.filial_id AND d.segmento_id = m.segmento_id AND d.produto_id = m.produto_id
      LEFT JOIN fluxo_filial ff ON ff.ano_ciclo = m.ano_ciclo AND ff.filial_id = m.filial_id
      WHERE m.ano_ciclo = ? ${filtroFilial}
      ORDER BY f.codigo_filial, s.nome, p.nome`).all(...args);
  });
  rota('DELETE', '/api/metas/:id', 'metas.editar', ({ p }) => {
    const meta = db.prepare('SELECT * FROM metas_matriz WHERE id = ?').get(inteiro(p.id, 'id'));
    if (!meta) throw new ErroNegocio(404, 'Meta não encontrada.');
    if (mesa.fluxoDaFilial(db, meta.ano_ciclo, meta.filial_id).status !== 'RASCUNHO') {
      throw new ErroNegocio(409, 'A distribuição desta agência foi enviada ou validada neste ciclo: a meta não pode ser excluída.');
    }
    transacao(db, () => {
      db.prepare('DELETE FROM distribuicoes WHERE ano_ciclo = ? AND filial_id = ? AND segmento_id = ? AND produto_id = ?')
        .run(meta.ano_ciclo, meta.filial_id, meta.segmento_id, meta.produto_id);
      db.prepare('DELETE FROM metas_matriz WHERE id = ?').run(meta.id);
    });
    return { ok: true };
  });

  // ---- Importação ----
  rota('POST', '/api/importacao/:tipo', 'importacao', ({ p, corpo, usuario }) =>
    importar(db, p.tipo, corpo.linhas, { simular: corpo.simular !== false, arquivo: corpo.arquivo ?? null, usuario: usuario.login }),
  { auditar: (corpo) => corpo.simular === false });
  rota('GET', '/api/importacao/logs', 'importacao', () => listarLogs(db));
  rota('GET', '/api/importacao/logs/:id', 'importacao', ({ p }) => obterLog(db, inteiro(p.id, 'id')));

  // ---- Mesa de distribuição ----
  const par = (o) => [inteiro(o.ano, 'ano'), inteiro(o.filial_id, 'filial_id'), inteiro(o.segmento_id, 'segmento_id'), inteiro(o.produto_id, 'produto_id')];
  // Planejador agência e GRD só enxergam e alteram as agências do seu escopo (acesso.exigirFilial).
  const parDaFilial = (o, usuario) => {
    const args = par(o);
    acesso.exigirFilial(usuario, args[1]);
    return args;
  };
  rota('GET', '/api/painel', 'painel.ver', ({ q, usuario }) => mesa.painel(db, inteiro(q.ano, 'ano'), acesso.filiaisPermitidas(usuario)));
  rota('GET', '/api/mesa/filiais', 'mesa.ver', ({ usuario }) => {
    const permitidas = acesso.filiaisPermitidas(usuario);
    return db.prepare("SELECT * FROM filiais WHERE status = 'ATIVO' ORDER BY codigo_filial").all()
      .filter((f) => !permitidas || permitidas.has(f.id));
  });
  rota('GET', '/api/mesa/resumo', 'mesa.ver', ({ q, usuario }) => {
    const filialId = inteiro(q.filial_id, 'filial_id');
    acesso.exigirFilial(usuario, filialId);
    return mesa.resumoFilial(db, inteiro(q.ano, 'ano'), filialId);
  });
  rota('GET', '/api/mesa/distribuicao', 'mesa.ver', ({ q, usuario }) => mesa.carregarDistribuicao(db, ...parDaFilial(q, usuario)));
  rota('POST', '/api/mesa/distribuicao/regerar', 'mesa.editar', ({ corpo, usuario }) =>
    mesa.regerarDistribuicao(db, ...parDaFilial(corpo, usuario), { usuario }));
  rota('PUT', '/api/mesa/distribuicao/:id', 'mesa.editar', ({ p, corpo, usuario }) => {
    const id = inteiro(p.id, 'id');
    acesso.exigirFilial(usuario, filialDaDistribuicao(id));
    return mesa.salvarDistribuicao(db, id, corpo.itens, { usuario });
  });
  // Fluxo: agência envia → GRD valida ou devolve → planejamento reabre se preciso.
  const etapa = (acao) => ({ corpo, usuario }) => {
    const filialId = inteiro(corpo.filial_id, 'filial_id');
    acesso.exigirFilial(usuario, filialId);
    return acao(db, inteiro(corpo.ano, 'ano'), filialId, usuario.login, corpo.motivo);
  };
  rota('POST', '/api/mesa/enviar', 'mesa.enviar', etapa(mesa.enviarFilial));
  rota('POST', '/api/mesa/validar', 'mesa.validar', etapa(mesa.validarFilial));
  rota('POST', '/api/mesa/devolver', 'mesa.devolver', etapa(mesa.devolverFilial));
  rota('POST', '/api/mesa/reabrir', 'mesa.reabrir', etapa(mesa.reabrirFilial));

  // ---- Administração ----
  rota('POST', '/api/admin/recarregar-exemplo', 'admin.exemplo', () => {
    if (!permitirRecarregarExemplo) throw new ErroNegocio(403, 'A recarga de dados de exemplo está desativada nesta instalação.');
    popularSeed(db);
    aposRecarregarExemplo?.();
    return { ok: true };
  });

  return async function tratar(req, res, url) {
    if (!url.pathname.startsWith('/api/')) return false;
    for (const r of rotas) {
      if (r.metodo !== req.method) continue;
      const m = url.pathname.match(r.regex);
      if (!m) continue;
      let usuario = null;
      try {
        if (!r.publica) {
          usuario = auth ? auth.usuarioDaRequisicao(req) : { login: 'sem-autenticacao', perfil: 'ADMINISTRADOR', filiais: [] };
          if (!usuario) throw new ErroNegocio(401, 'Sessão expirada ou inexistente. Entre novamente.');
          // Proteção contra CSRF: um formulário de outro site não consegue enviar este cabeçalho.
          if (req.method !== 'GET' && req.headers['x-metas-requisicao'] !== '1') throw new ErroNegocio(403, 'Requisição recusada (cabeçalho de origem ausente).');
          if (r.permissao) acesso.exigir(usuario, r.permissao);
        }
        const p = Object.fromEntries(r.chaves.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
        const corpo = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await lerCorpo(req) : {};
        const q = Object.fromEntries(url.searchParams);
        const resultado = (await r.fn({ p, q, corpo, usuario, req, res })) ?? { ok: true };
        if (r.auditar === true || (typeof r.auditar === 'function' && r.auditar(corpo))) {
          acesso.auditar(db, {
            usuario: usuario?.login, acao: `${r.metodo} ${r.padrao}`,
            detalhe: { ...p, ...resumoParaAuditoria(corpo) }, ip: auth?.ipDe(req) ?? req.socket.remoteAddress,
          });
        }
        enviarJson(res, 200, resultado);
      } catch (e) {
        if (e instanceof ErroNegocio) {
          if (e.status === 403 && usuario) {
            acesso.auditar(db, { usuario: usuario.login, acao: 'ACESSO_NEGADO', detalhe: `${req.method} ${url.pathname}`, ip: auth?.ipDe(req) ?? null });
          }
          enviarJson(res, e.status, { erro: e.message, detalhes: e.detalhes });
        } else { console.error(e); enviarJson(res, 500, { erro: `Erro interno: ${e.message}` }); }
      }
      return true;
    }
    enviarJson(res, 404, { erro: 'Rota não encontrada.' });
    return true;
  };
}
