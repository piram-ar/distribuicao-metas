import { ErroNegocio } from './erros.js';
import { transacao } from './db.js';

const agora = () => new Date().toISOString();

export const PERFIS = {
  ADMINISTRADOR: {
    rotulo: 'Administrador',
    descricao: 'Acesso total, inclusive usuários e auditoria.',
  },
  PLANEJADOR_MASTER: {
    rotulo: 'Planejador master',
    descricao: 'Regras do planejamento, metas da cooperativa, produtos, cadastros e cargas. Acompanha todas as filiais e reabre homologações.',
  },
  GRD: {
    rotulo: 'GRD (Gerente Regional)',
    descricao: 'Acompanha as agências sob sua gestão: ajusta os números lançados pela agência ou sugeridos pelo modelo, valida ou devolve a distribuição.',
  },
  PLANEJADOR_AGENCIA: {
    rotulo: 'Planejador agência',
    descricao: 'Distribui as metas das agências vinculadas a ele entre os grupos de carteira e envia para a validação do GRD.',
  },
};

// Permissão → perfis que a possuem. O servidor valida cada rota com esta tabela;
// a interface usa a mesma lista apenas para esconder o que o perfil não pode usar.
// A etapa do fluxo (rascunho/enviada/validada) restringe ainda mais a edição: ver src/mesa.js (exigirEdicao).
const MATRIZ = {
  'painel.ver': ['ADMINISTRADOR', 'PLANEJADOR_MASTER', 'GRD', 'PLANEJADOR_AGENCIA'],
  'mesa.ver': ['ADMINISTRADOR', 'PLANEJADOR_MASTER', 'GRD', 'PLANEJADOR_AGENCIA'],
  'mesa.editar': ['ADMINISTRADOR', 'GRD', 'PLANEJADOR_AGENCIA'],
  'mesa.enviar': ['ADMINISTRADOR', 'PLANEJADOR_AGENCIA'],
  'mesa.validar': ['ADMINISTRADOR', 'GRD'],
  'mesa.devolver': ['ADMINISTRADOR', 'GRD'],
  'mesa.reabrir': ['ADMINISTRADOR', 'PLANEJADOR_MASTER'],
  'metas.ver': ['ADMINISTRADOR', 'PLANEJADOR_MASTER'],
  'metas.editar': ['ADMINISTRADOR', 'PLANEJADOR_MASTER'],
  'parametros.ver': ['ADMINISTRADOR', 'PLANEJADOR_MASTER'],
  'parametros.editar': ['ADMINISTRADOR', 'PLANEJADOR_MASTER'],
  'importacao': ['ADMINISTRADOR', 'PLANEJADOR_MASTER'],
  'cadastros.ver': ['ADMINISTRADOR', 'PLANEJADOR_MASTER'],
  'cadastros.editar': ['ADMINISTRADOR', 'PLANEJADOR_MASTER'],
  'exportacao': ['ADMINISTRADOR', 'PLANEJADOR_MASTER'],
  'usuarios': ['ADMINISTRADOR'],
  'auditoria': ['ADMINISTRADOR'],
  'admin.exemplo': ['ADMINISTRADOR'],
};

export const PERMISSOES = Object.keys(MATRIZ);

export function pode(usuario, permissao) {
  if (!MATRIZ[permissao]) throw new Error(`Permissão desconhecida: ${permissao}`);
  return Boolean(usuario && MATRIZ[permissao].includes(usuario.perfil));
}

export function exigir(usuario, permissao) {
  if (!pode(usuario, permissao)) throw new ErroNegocio(403, 'Seu perfil não tem permissão para esta operação.');
}

// Agências que o usuário pode ver na Mesa e no Painel: null = todas.
// Planejador agência: as vinculadas ao usuário. GRD: as que estão hoje sob a gestão dele.
export function filiaisPermitidas(usuario) {
  return ['PLANEJADOR_AGENCIA', 'GRD'].includes(usuario.perfil) ? new Set(usuario.filiais) : null;
}

export function exigirFilial(usuario, filialId) {
  const permitidas = filiaisPermitidas(usuario);
  if (permitidas && !permitidas.has(filialId)) throw new ErroNegocio(403, 'Você não tem acesso a esta agência.');
}

// ---------------------------------------------------------------- Usuários

// Agências do usuário: vínculo direto (planejador agência) ou as do GRD vigente (perfil GRD).
function filiaisDetalhe(db, u) {
  if (u.perfil === 'GRD') {
    return db.prepare('SELECT id, codigo_filial, nome FROM filiais WHERE grd_id = ? ORDER BY codigo_filial').all(u.grd_id ?? -1);
  }
  return db.prepare(`SELECT f.id, f.codigo_filial, f.nome FROM usuario_filiais uf JOIN filiais f ON f.id = uf.filial_id
    WHERE uf.usuario_id = ? ORDER BY f.codigo_filial`).all(u.id);
}

export function obterUsuario(db, id) {
  const u = db.prepare('SELECT * FROM usuarios WHERE id = ?').get(id);
  return u ? { ...u, filiais: filiaisDetalhe(db, u).map((f) => f.id) } : null;
}

export function listarUsuarios(db) {
  return db.prepare(`SELECT u.*, r.matricula AS grd_matricula, r.nome AS grd_nome FROM usuarios u
    LEFT JOIN grds r ON r.id = u.grd_id ORDER BY u.nome COLLATE NOCASE`).all().map((u) => {
    const detalhe = filiaisDetalhe(db, u);
    return { ...u, filiais: detalhe.map((f) => f.id), filiais_detalhe: detalhe };
  });
}

function normalizarLogin(login) {
  const texto = String(login ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(texto)) {
    throw new ErroNegocio(422, 'Informe o login do Microsoft Entra ID no formato usuario@dominio (UPN ou e-mail).');
  }
  return texto;
}

function validarEntrada(db, corpo, atual = null) {
  const login = corpo.login !== undefined ? normalizarLogin(corpo.login) : atual?.login;
  const nome = String(corpo.nome ?? atual?.nome ?? '').trim();
  const perfil = corpo.perfil ?? atual?.perfil;
  if (!login) throw new ErroNegocio(422, 'O login é obrigatório.');
  if (!nome) throw new ErroNegocio(422, 'O nome é obrigatório.');
  if (!PERFIS[perfil]) throw new ErroNegocio(422, 'Perfil inválido.');
  let filiais = corpo.filiais !== undefined ? corpo.filiais : atual?.perfil === 'PLANEJADOR_AGENCIA' ? atual.filiais : [];
  if (!Array.isArray(filiais)) throw new ErroNegocio(422, 'Agências inválidas.');
  filiais = [...new Set(filiais.map(Number))];
  if (perfil !== 'PLANEJADOR_AGENCIA') filiais = [];
  else if (!filiais.length) throw new ErroNegocio(422, 'Vincule ao menos uma agência ao planejador agência.');
  for (const id of filiais) {
    if (!Number.isSafeInteger(id) || !db.prepare('SELECT 1 FROM filiais WHERE id = ?').get(id)) {
      throw new ErroNegocio(422, 'Agência vinculada não encontrada.');
    }
  }
  // O GRD enxerga as agências que estão sob a gestão do cadastro de GRD indicado.
  let grdId = null;
  if (perfil === 'GRD') {
    grdId = Number(corpo.grd_id !== undefined ? corpo.grd_id : atual?.grd_id);
    if (!Number.isSafeInteger(grdId) || !db.prepare('SELECT 1 FROM grds WHERE id = ?').get(grdId)) {
      throw new ErroNegocio(422, 'Indique o cadastro de GRD correspondente a este usuário.');
    }
  }
  return { login, nome, perfil, filiais, grdId };
}

function gravarFiliais(db, usuarioId, filiais) {
  db.prepare('DELETE FROM usuario_filiais WHERE usuario_id = ?').run(usuarioId);
  const inserir = db.prepare('INSERT INTO usuario_filiais (usuario_id, filial_id) VALUES (?, ?)');
  for (const f of filiais) inserir.run(usuarioId, f);
}

function exigirLoginLivre(db, login, id = null) {
  const outro = db.prepare('SELECT id FROM usuarios WHERE login = ?').get(login);
  if (outro && outro.id !== id) throw new ErroNegocio(409, `Já existe um usuário com o login ${login}.`);
}

// Sempre deve restar ao menos um administrador ativo, para ninguém perder o acesso à gestão.
function exigirOutroAdministrador(db, id) {
  const restantes = db.prepare("SELECT COUNT(*) AS n FROM usuarios WHERE perfil = 'ADMINISTRADOR' AND status = 'ATIVO' AND id <> ?").get(id).n;
  if (!restantes) throw new ErroNegocio(409, 'É preciso manter ao menos um administrador ativo.');
}

export function criarUsuario(db, corpo) {
  const dados = validarEntrada(db, corpo);
  exigirLoginLivre(db, dados.login);
  return transacao(db, () => {
    const { lastInsertRowid } = db.prepare('INSERT INTO usuarios (login, nome, perfil, grd_id, criado_em) VALUES (?, ?, ?, ?, ?)')
      .run(dados.login, dados.nome, dados.perfil, dados.grdId, agora());
    gravarFiliais(db, Number(lastInsertRowid), dados.filiais);
    return obterUsuario(db, Number(lastInsertRowid));
  });
}

export function atualizarUsuario(db, id, corpo) {
  const atual = obterUsuario(db, id);
  if (!atual) throw new ErroNegocio(404, 'Usuário não encontrado.');
  const dados = validarEntrada(db, corpo, atual);
  exigirLoginLivre(db, dados.login, id);
  if (atual.perfil === 'ADMINISTRADOR' && dados.perfil !== 'ADMINISTRADOR' && atual.status === 'ATIVO') exigirOutroAdministrador(db, id);
  return transacao(db, () => {
    // Trocar o login (ou pedir explicitamente) desfaz o vínculo com a conta do Entra ID:
    // o próximo acesso vincula de novo pelo login.
    const oid = dados.login === atual.login && corpo.desvincular !== true ? atual.entra_oid : null;
    db.prepare('UPDATE usuarios SET login = ?, nome = ?, perfil = ?, grd_id = ?, entra_oid = ?, atualizado_em = ? WHERE id = ?')
      .run(dados.login, dados.nome, dados.perfil, dados.grdId, oid, agora(), id);
    gravarFiliais(db, id, dados.filiais);
    if (oid !== atual.entra_oid) db.prepare('DELETE FROM sessoes WHERE usuario_id = ?').run(id);
    return obterUsuario(db, id);
  });
}

export function alterarStatusUsuario(db, id, status) {
  if (!['ATIVO', 'INATIVO'].includes(status)) throw new ErroNegocio(422, 'Status inválido.');
  const atual = obterUsuario(db, id);
  if (!atual) throw new ErroNegocio(404, 'Usuário não encontrado.');
  if (status === 'INATIVO' && atual.perfil === 'ADMINISTRADOR') exigirOutroAdministrador(db, id);
  return transacao(db, () => {
    db.prepare('UPDATE usuarios SET status = ?, atualizado_em = ? WHERE id = ?').run(status, agora(), id);
    if (status === 'INATIVO') db.prepare('DELETE FROM sessoes WHERE usuario_id = ?').run(id);
    return obterUsuario(db, id);
  });
}

export function excluirUsuario(db, id) {
  const atual = obterUsuario(db, id);
  if (!atual) throw new ErroNegocio(404, 'Usuário não encontrado.');
  if (atual.perfil === 'ADMINISTRADOR' && atual.status === 'ATIVO') exigirOutroAdministrador(db, id);
  if (atual.ultimo_acesso) throw new ErroNegocio(409, 'O usuário já acessou o sistema: inative-o em vez de excluir, para preservar o histórico.');
  db.prepare('DELETE FROM usuarios WHERE id = ?').run(id);
  return { ok: true };
}

// Administradores informados na instalação: criados se ainda não existirem (primeiro acesso).
export function garantirAdministradores(db, logins = []) {
  const criados = [];
  for (const bruto of logins) {
    const login = normalizarLogin(bruto);
    if (db.prepare('SELECT 1 FROM usuarios WHERE login = ?').get(login)) continue;
    db.prepare("INSERT INTO usuarios (login, nome, perfil, criado_em) VALUES (?, ?, 'ADMINISTRADOR', ?)").run(login, login, agora());
    criados.push(login);
  }
  return criados;
}

// ---------------------------------------------------------------- Auditoria

export function auditar(db, { usuario = null, acao, detalhe = null, ip = null }) {
  db.prepare('INSERT INTO auditoria (em, usuario, acao, detalhe, ip) VALUES (?, ?, ?, ?, ?)')
    .run(agora(), usuario, acao, detalhe === null ? null : typeof detalhe === 'string' ? detalhe : JSON.stringify(detalhe), ip);
}

export function listarAuditoria(db, { usuario = '', acao = '', limite = 500 } = {}) {
  return db.prepare(`SELECT * FROM auditoria
    WHERE (? = '' OR usuario LIKE '%' || ? || '%') AND (? = '' OR acao LIKE '%' || ? || '%')
    ORDER BY id DESC LIMIT ?`).all(usuario, usuario, acao, acao, Math.min(Math.max(Number(limite) || 500, 1), 5000));
}
