// API HTTP (/api/*): tabela de rotas com a permissão de cada uma, leitura do corpo JSON, proteção contra CSRF
// (cabeçalho X-Metas-Requisicao), auditoria das alterações e conversão dos erros de negócio e do banco em respostas
// 4xx legíveis. Erros inesperados vão para o log com o detalhe; o navegador recebe só uma mensagem genérica.
import fs from 'node:fs';
import { ErroNegocio } from './erros.js';
import { ENTIDADES, layoutCadastro } from './entidades.js';
import * as cadastros from './cadastros.js';
import * as mesa from './mesa.js';
import * as calendario from './calendario.js';
import { LAYOUTS, importar, listarLogs, obterLog } from './importacao.js';
import { popularSeed } from './seed.js';
import { parseDecimal } from '../shared/numeros.js';
import { classificarErroSql } from './db.js';
import * as acesso from './acesso.js';
import { historicoVinculos, definirAgenciasDoGrd, lerVigencia } from './vinculos.js';
import { listarExportacoes, exportar } from './exportacao.js';
import { gerarHash, senhaTemporaria } from './senhas.js';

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

// Lista de ids na URL ("1,2,3"); vazia = []. O 0 é aceito (ex.: agências sem GRD).
function listaDeIds(valor, nome) {
  if (valor === undefined || valor === '') return [];
  const ids = String(valor).split(',').map(Number);
  if (ids.length > 5000 || ids.some((n) => !Number.isSafeInteger(n) || n < 0)) throw new ErroNegocio(400, `Parâmetro "${nome}" inválido.`);
  return ids;
}

// Percentual informado na tela (ex.: 15 ou "15,5") → basis points.
function bp(valor, nome) {
  const n = parseDecimal(valor);
  if (n === null || n < 0 || n > 100) throw new ErroNegocio(422, `${nome} deve estar entre 0 e 100%.`);
  return Math.round(n * 100);
}

// A trava de alçada saiu do ciclo na v2.2: é do cadastro do produto (percentual_max_variacao_gn_bp fica sem uso).
function dadosCiclo(corpo, base = {}) {
  const ciclo = {
    peso_historico_bp: corpo.peso_historico !== undefined ? bp(corpo.peso_historico, 'Peso do histórico') : base.peso_historico_bp ?? 6000,
    peso_associados_bp: corpo.peso_associados !== undefined ? bp(corpo.peso_associados, 'Peso dos associados') : base.peso_associados_bp ?? 5000,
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

// Restrição do banco não tratada pela regra de negócio (ex.: texto maior que a coluna no MySQL) → erro 4xx legível.
function erroDeRestricao(erro) {
  const c = classificarErroSql(erro);
  if (!c) return null;
  if (c.tipo === 'unico') return new ErroNegocio(409, 'Já existe um registro com os mesmos dados.');
  if (c.tipo === 'referencia') return new ErroNegocio(409, 'Operação recusada: o registro tem vínculos com outros cadastros.');
  if (c.tipo === 'tamanho') return new ErroNegocio(422, `Texto longo demais${c.coluna ? ` (${c.coluna})` : ''}.`);
  return new ErroNegocio(422, 'Valor fora das regras permitidas.');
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
  // `permissao`: null = qualquer usuário autenticado; `publica` dispensa login (só /api/saude);
  // `naTrocaDeSenha`: liberada também para quem ainda precisa trocar a senha temporária.
  const rota = (metodo, padrao, permissao, fn, { publica = false, auditar = metodo !== 'GET', naTrocaDeSenha = false } = {}) => {
    const chaves = [];
    const regex = new RegExp('^' + padrao.replace(/:(\w+)/g, (_, k) => { chaves.push(k); return '([^/]+)'; }) + '$');
    rotas.push({ metodo, padrao, regex, chaves, permissao, fn, publica, auditar, naTrocaDeSenha });
  };
  const loginLocal = auth?.modo === 'local';
  // No login local, cada usuário criado (ou com a senha redefinida) recebe uma senha temporária, mostrada uma
  // única vez ao administrador; o banco guarda só o hash e o usuário é obrigado a trocá-la no primeiro acesso.
  const comSenhaTemporaria = async (fn) => {
    const senha = senhaTemporaria();
    return { ...(await fn(await gerarHash(senha))), senha_temporaria_gerada: senha };
  };
  const filialDaDistribuicao = async (id) => {
    const d = await db.get('SELECT filial_id FROM distribuicoes WHERE id = ?', id);
    if (!d) throw new ErroNegocio(404, 'Distribuição não encontrada.');
    return d.filial_id;
  };

  rota('GET', '/api/saude', null, async () => {
    await db.get('SELECT 1');
    return { ok: true, versao: VERSAO, node: process.versions.node };
  }, { publica: true });

  rota('GET', '/api/meta', null, () => ({
    versao: VERSAO,
    recursos: { recarregarExemplo: permitirRecarregarExemplo },
    entidades: ENTIDADES,
    layouts: LAYOUTS,
    layoutsCadastro: Object.fromEntries(Object.keys(ENTIDADES).map((k) => [k, layoutCadastro(k)])),
    perfis: acesso.PERFIS,
  }), { naTrocaDeSenha: true });

  // ---- Sessão ----
  rota('GET', '/api/sessao', null, ({ usuario }) => ({
    modo: auth?.modo ?? 'desativado',
    usuario: { id: usuario.id, login: usuario.login, nome: usuario.nome, perfil: usuario.perfil, filiais: usuario.filiais, grd_id: usuario.grd_id ?? null },
    permissoes: acesso.PERMISSOES.filter((p) => acesso.pode(usuario, p)),
    trocar_senha: Boolean(usuario.trocar_senha),
  }), { naTrocaDeSenha: true });
  rota('POST', '/api/sessao/sair', null, async ({ req, res }) => ({ redirecionar: auth ? await auth.sair(req, res) : '/' }),
    { auditar: false, naTrocaDeSenha: true });

  // ---- Usuários e auditoria ----
  rota('GET', '/api/usuarios', 'usuarios', () => acesso.listarUsuarios(db));
  rota('POST', '/api/usuarios', 'usuarios', ({ corpo }) => (loginLocal
    ? comSenhaTemporaria((senhaHash) => acesso.criarUsuario(db, corpo, { senhaHash }))
    : acesso.criarUsuario(db, corpo)));
  rota('POST', '/api/usuarios/:id/senha', 'usuarios', ({ p }) => {
    if (!loginLocal) throw new ErroNegocio(409, 'As senhas só são definidas aqui com o login local (AUTH_MODE=local).');
    return comSenhaTemporaria((senhaHash) => acesso.definirSenhaTemporaria(db, inteiro(p.id, 'id'), senhaHash));
  });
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
  rota('PATCH', '/api/cad/:entidade/:id/status', 'cadastros.editar', ({ p, corpo, usuario }) =>
    cadastros.alterarStatus(db, p.entidade, inteiro(p.id, 'id'), corpo.status, { vigencia: corpo.vigencia, usuario: usuario.login }));
  rota('DELETE', '/api/cad/:entidade/:id', 'cadastros.editar', ({ p }) => cadastros.excluir(db, p.entidade, inteiro(p.id, 'id')));
  rota('POST', '/api/cad/:entidade/lote', 'cadastros.editar', ({ p, corpo, usuario }) =>
    cadastros.acaoEmLote(db, p.entidade, corpo.acao, corpo.ids, { vigencia: corpo.vigencia, usuario: usuario.login }));

  // ---- Vínculos com vigência ----
  rota('GET', '/api/vinculos/:entidade/:id', 'cadastros.ver', ({ p }) => historicoVinculos(db, p.entidade, inteiro(p.id, 'id')));
  rota('POST', '/api/grds/:id/agencias', 'cadastros.editar', ({ p, corpo, usuario }) =>
    definirAgenciasDoGrd(db, inteiro(p.id, 'id'), corpo.filiais, { inicio: lerVigencia(corpo.vigencia), usuario: usuario.login }));

  // ---- Exportação para análise (Power BI) ----
  rota('GET', '/api/exportacao', 'exportacao', () => listarExportacoes());
  rota('GET', '/api/exportacao/:tipo', 'exportacao', ({ p, q }) => exportar(db, p.tipo, { ano: q.ano }));

  // ---- Ciclos e parâmetros de governança ----
  rota('GET', '/api/ciclos', null, async () => await db.all('SELECT * FROM ciclos ORDER BY ano DESC'));
  rota('POST', '/api/ciclos', 'parametros.editar', async ({ corpo }) => {
    const ano = inteiro(corpo.ano, 'ano');
    if (ano < 2000 || ano > 2100) throw new ErroNegocio(422, 'Ano inválido.');
    if (await db.get('SELECT 1 FROM ciclos WHERE ano = ?', ano)) throw new ErroNegocio(409, `O ciclo ${ano} já existe.`);
    const base = corpo.copiar_de ? await db.get('SELECT * FROM ciclos WHERE ano = ?', Number(corpo.copiar_de)) : {};
    const c = dadosCiclo(corpo, base || {});
    await db.run(`INSERT INTO ciclos (ano, peso_historico_bp, peso_tamanho_carteira_bp, peso_associados_bp,
        curva_sazonalidade, meses_historico, atualizado_em)
      VALUES (?, ?, ?, ?, ?, ?, ?)`, ano, c.peso_historico_bp, c.peso_tamanho_carteira_bp, c.peso_associados_bp,
    c.curva_sazonalidade, c.meses_historico, new Date().toISOString());
    return mesa.obterCiclo(db, ano);
  });
  rota('PUT', '/api/ciclos/:ano', 'parametros.editar', async ({ p, corpo }) => {
    const ano = inteiro(p.ano, 'ano');
    const atual = await mesa.obterCiclo(db, ano);
    const c = dadosCiclo(corpo, atual);
    await db.run(`UPDATE ciclos SET peso_historico_bp = ?, peso_tamanho_carteira_bp = ?, peso_associados_bp = ?,
      curva_sazonalidade = ?, meses_historico = ?, atualizado_em = ? WHERE ano = ?`, c.peso_historico_bp,
    c.peso_tamanho_carteira_bp, c.peso_associados_bp, c.curva_sazonalidade, c.meses_historico, new Date().toISOString(), ano);
    return mesa.obterCiclo(db, ano);
  });
  rota('POST', '/api/ciclos/:ano/regerar', 'parametros.editar', ({ p }) => mesa.regerarCiclo(db, inteiro(p.ano, 'ano')));

  // ---- Calendário do ciclo (v2.3): janela de distribuição e janelas mensais de ajuste ----
  rota('GET', '/api/ciclos/:ano/calendario', null, ({ p }) => calendario.obterCalendario(db, inteiro(p.ano, 'ano')));
  rota('PUT', '/api/ciclos/:ano/calendario/distribuicao', 'parametros.editar', ({ p, corpo }) =>
    calendario.definirDistribuicao(db, inteiro(p.ano, 'ano'), corpo));
  rota('POST', '/api/ciclos/:ano/janelas', 'parametros.editar', ({ p, corpo, usuario }) =>
    calendario.criarJanela(db, inteiro(p.ano, 'ano'), corpo, { usuario: usuario.login }));
  rota('POST', '/api/ciclos/:ano/janelas/gerar', 'parametros.editar', ({ p, corpo, usuario }) =>
    calendario.gerarJanelas(db, inteiro(p.ano, 'ano'), corpo, { usuario: usuario.login }));
  rota('PUT', '/api/ciclos/:ano/janelas/:id', 'parametros.editar', ({ p, corpo, usuario }) =>
    calendario.alterarJanela(db, inteiro(p.ano, 'ano'), inteiro(p.id, 'id'), corpo, { usuario: usuario.login }));
  rota('DELETE', '/api/ciclos/:ano/janelas/:id', 'parametros.editar', ({ p }) =>
    calendario.excluirJanela(db, inteiro(p.ano, 'ano'), inteiro(p.id, 'id')));
  // v2.4: pausa do ciclo para manutenção e validação do GRD opcional.
  rota('POST', '/api/ciclos/:ano/pausar', 'parametros.editar', ({ p, corpo, usuario }) =>
    calendario.pausarCiclo(db, inteiro(p.ano, 'ano'), corpo, { usuario: usuario.login }));
  rota('POST', '/api/ciclos/:ano/retomar', 'parametros.editar', ({ p, usuario }) =>
    calendario.retomarCiclo(db, inteiro(p.ano, 'ano'), { usuario: usuario.login }));
  rota('PUT', '/api/ciclos/:ano/validacao', 'parametros.editar', ({ p, corpo }) =>
    calendario.definirValidacaoGrd(db, inteiro(p.ano, 'ano'), corpo));

  // ---- Metas da Matriz ----
  rota('GET', '/api/metas', 'metas.ver', async ({ q }) => {
    const ano = inteiro(q.ano, 'ano');
    const filtroFilial = q.filial_id ? 'AND m.filial_id = ?' : '';
    const args = q.filial_id ? [ano, inteiro(q.filial_id, 'filial_id')] : [ano];
    return db.all(`SELECT m.*, f.codigo_filial, f.nome AS filial_nome, s.codigo AS segmento_codigo, s.nome AS segmento_nome,
        p.codigo AS produto_codigo, p.nome AS produto_nome, p.unidade_medida, p.natureza_meta, p.familia_produto,
        COALESCE(ff.status, 'RASCUNHO') AS fluxo_status, d.id AS distribuicao_id,
        (SELECT SUM(dm.valor_ajustado) FROM distribuicao_itens di JOIN distribuicao_mensal dm ON dm.item_id = di.id
          WHERE di.distribuicao_id = d.id) AS distribuido
      FROM metas_matriz m
      JOIN filiais f ON f.id = m.filial_id JOIN segmentos s ON s.id = m.segmento_id JOIN produtos p ON p.id = m.produto_id
      LEFT JOIN distribuicoes d ON d.ano_ciclo = m.ano_ciclo AND d.filial_id = m.filial_id AND d.segmento_id = m.segmento_id AND d.produto_id = m.produto_id
      LEFT JOIN fluxo_filial ff ON ff.ano_ciclo = m.ano_ciclo AND ff.filial_id = m.filial_id
      WHERE m.ano_ciclo = ? ${filtroFilial}
      ORDER BY f.codigo_filial, s.nome, p.nome`, ...args);
  });
  rota('DELETE', '/api/metas/:id', 'metas.editar', async ({ p }) => {
    await mesa.excluirMeta(db, inteiro(p.id, 'id'));
    return { ok: true };
  });
  // Exclusão em massa (v2.3): uma meta por vez, com a mesma regra da exclusão individual; devolve as que falharam.
  rota('POST', '/api/metas/lote', 'metas.editar', ({ corpo }) => mesa.excluirMetasEmLote(db, corpo.ids));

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
  rota('GET', '/api/painel', 'painel.ver', ({ q, usuario }) => mesa.painel(db, inteiro(q.ano, 'ano'), acesso.filiaisPermitidas(usuario), {
    pagina: q.pagina ? inteiro(q.pagina, 'pagina') : 1,
    porPagina: q.por_pagina ? inteiro(q.por_pagina, 'por_pagina') : 10,
    filiais: listaDeIds(q.filiais, 'filiais'),
    grds: listaDeIds(q.grds, 'grds'),
  }));
  // Os indicadores de estrutura seguem os filtros de agência e GRD do Painel (v2.3).
  rota('GET', '/api/painel/estrutura', 'painel.ver', async ({ q, usuario }) => cadastros.pendenciasEstrutura(db,
    await mesa.filiaisDoFiltro(db, acesso.filiaisPermitidas(usuario), { filiais: listaDeIds(q.filiais, 'filiais'), grds: listaDeIds(q.grds, 'grds') })));
  rota('GET', '/api/mesa/filiais', 'mesa.ver', async ({ usuario }) => {
    const permitidas = acesso.filiaisPermitidas(usuario);
    return (await db.all("SELECT * FROM filiais WHERE status = 'ATIVO' ORDER BY codigo_filial"))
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
  // Repactuação no meio do ciclo (planejamento): refaz a partir de um mês e devolve a agência para o rascunho.
  rota('POST', '/api/mesa/distribuicao/repactuar', 'mesa.repactuar', ({ corpo, usuario }) =>
    mesa.repactuarDistribuicao(db, ...parDaFilial(corpo, usuario), corpo.mes, { usuario: usuario.login, motivo: corpo.motivo }));
  rota('PUT', '/api/mesa/distribuicao/:id', 'mesa.editar', async ({ p, corpo, usuario }) => {
    const id = inteiro(p.id, 'id');
    acesso.exigirFilial(usuario, await filialDaDistribuicao(id));
    return mesa.salvarDistribuicao(db, id, corpo.itens, { usuario });
  });
  // Fluxo: agência envia → GRD valida ou devolve → planejamento reabre se preciso. Desde a v2.4 a agência pode validar
  // a própria distribuição (se o ciclo não exige o GRD), e o ciclo pausado para o fluxo de quem não é administrador.
  const etapa = (acao) => async ({ corpo, usuario }) => {
    const filialId = inteiro(corpo.filial_id, 'filial_id');
    const ano = inteiro(corpo.ano, 'ano');
    acesso.exigirFilial(usuario, filialId);
    await mesa.exigirCicloSemPausa(db, ano, usuario);
    return acao(db, ano, filialId, usuario.login, corpo.motivo);
  };
  rota('POST', '/api/mesa/enviar', 'mesa.enviar', etapa(mesa.enviarFilial));
  rota('POST', '/api/mesa/validar', 'mesa.validar', etapa(mesa.validarFilial));
  rota('POST', '/api/mesa/validar-agencia', 'mesa.validar_agencia', etapa(mesa.validarNaAgencia));
  rota('POST', '/api/mesa/devolver', 'mesa.devolver', etapa(mesa.devolverFilial));
  rota('POST', '/api/mesa/reabrir', 'mesa.reabrir', etapa(mesa.reabrirFilial));

  // ---- Administração ----
  rota('POST', '/api/admin/recarregar-exemplo', 'admin.exemplo', async () => {
    if (!permitirRecarregarExemplo) throw new ErroNegocio(403, 'A recarga de dados de exemplo está desativada nesta instalação.');
    await popularSeed(db);
    await aposRecarregarExemplo?.();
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
          usuario = auth ? await auth.usuarioDaRequisicao(req) : { login: 'sem-autenticacao', perfil: 'ADMINISTRADOR', filiais: [] };
          if (!usuario) throw new ErroNegocio(401, 'Sessão expirada ou inexistente. Entre novamente.');
          if (usuario.trocar_senha && !r.naTrocaDeSenha) throw new ErroNegocio(428, 'Defina a sua nova senha antes de continuar.');
          // Proteção contra CSRF: um formulário de outro site não consegue enviar este cabeçalho.
          if (req.method !== 'GET' && req.headers['x-metas-requisicao'] !== '1') throw new ErroNegocio(403, 'Requisição recusada (cabeçalho de origem ausente).');
          if (r.permissao) acesso.exigir(usuario, r.permissao);
        }
        let p;
        try { p = Object.fromEntries(r.chaves.map((k, i) => [k, decodeURIComponent(m[i + 1])])); } catch {
          throw new ErroNegocio(400, 'Endereço inválido.');
        }
        const corpo = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await lerCorpo(req) : {};
        const q = Object.fromEntries(url.searchParams);
        const resultado = (await r.fn({ p, q, corpo, usuario, req, res })) ?? { ok: true };
        if (r.auditar === true || (typeof r.auditar === 'function' && r.auditar(corpo))) {
          await acesso.auditar(db, {
            usuario: usuario?.login, acao: `${r.metodo} ${r.padrao}`,
            detalhe: { ...p, ...resumoParaAuditoria(corpo) }, ip: auth?.ipDe(req) ?? req.socket.remoteAddress,
          });
        }
        enviarJson(res, 200, resultado);
      } catch (bruto) {
        const e = erroDeRestricao(bruto) ?? bruto;
        try {
          if (e instanceof ErroNegocio) {
            if (e.status === 403 && usuario) {
              await acesso.auditar(db, { usuario: usuario.login, acao: 'ACESSO_NEGADO', detalhe: `${req.method} ${url.pathname}`, ip: auth?.ipDe(req) ?? null });
            }
            enviarJson(res, e.status, { erro: e.message, detalhes: e.detalhes });
          } else {
            // O detalhe (SQL, caminho, pilha) fica só no log do servidor; o navegador recebe a mensagem genérica.
            console.error(`[${new Date().toISOString()}] Erro em ${req.method} ${url.pathname}:`, e);
            enviarJson(res, 500, { erro: 'Erro interno. O detalhe foi registrado no log do servidor.' });
          }
        } catch (falha) {
          console.error(falha);
          if (!res.headersSent) enviarJson(res, 500, { erro: 'Erro interno.' });
        }
      }
      return true;
    }
    enviarJson(res, 404, { erro: 'Rota não encontrada.' });
    return true;
  };
}
