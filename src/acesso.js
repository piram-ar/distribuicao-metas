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
    descricao: 'Distribui as metas das agências vinculadas a ele entre os grupos de carteira e envia para a validação do GRD ou, se o ciclo não a exige, valida na própria agência.',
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
  // v2.4: a agência valida a própria distribuição sem o GRD, só no rascunho e se o ciclo não exige o GRD (src/mesa.js).
  'mesa.validar_agencia': ['ADMINISTRADOR', 'PLANEJADOR_AGENCIA'],
  'mesa.devolver': ['ADMINISTRADOR', 'GRD'],
  'mesa.reabrir': ['ADMINISTRADOR', 'PLANEJADOR_MASTER'],
  'mesa.repactuar': ['ADMINISTRADOR', 'PLANEJADOR_MASTER'],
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
async function filiaisDetalhe(db, u) {
  if (u.perfil === 'GRD') {
    return db.all('SELECT id, codigo_filial, nome FROM filiais WHERE grd_id = ? ORDER BY codigo_filial', u.grd_id ?? -1);
  }
  return db.all(`SELECT f.id, f.codigo_filial, f.nome FROM usuario_filiais uf JOIN filiais f ON f.id = uf.filial_id
    WHERE uf.usuario_id = ? ORDER BY f.codigo_filial`, u.id);
}

// O hash da senha nunca sai deste módulo nem da autenticação: as consultas para a interface o omitem.
function semSegredos({ senha_hash: hash, ...u }) {
  return { ...u, possui_senha: Boolean(hash) };
}

export async function obterUsuario(db, id) {
  const u = await db.get('SELECT * FROM usuarios WHERE id = ?', id);
  return u ? { ...semSegredos(u), filiais: (await filiaisDetalhe(db, u)).map((f) => f.id) } : null;
}

export async function listarUsuarios(db) {
  const usuarios = await db.all(`SELECT u.*, r.matricula AS grd_matricula, r.nome AS grd_nome FROM usuarios u
    LEFT JOIN grds r ON r.id = u.grd_id ORDER BY lower(u.nome)`);
  const lista = [];
  for (const u of usuarios) {
    const detalhe = await filiaisDetalhe(db, u);
    lista.push({ ...semSegredos(u), filiais: detalhe.map((f) => f.id), filiais_detalhe: detalhe });
  }
  return lista;
}

// Login: nome de usuário (ex.: maria.silva) ou e-mail/UPN (obrigatório para quem entra pelo Entra ID).
function normalizarLogin(login) {
  const texto = String(login ?? '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(texto) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(texto)) {
    throw new ErroNegocio(422, 'Login em formato inválido: use letras, números, ponto, hífen ou sublinhado (3 a 64 caracteres) ou um e-mail.');
  }
  return texto;
}

async function validarEntrada(db, corpo, atual = null) {
  const login = corpo.login !== undefined ? normalizarLogin(corpo.login) : atual?.login;
  const nome = String(corpo.nome ?? atual?.nome ?? '').trim();
  const perfil = corpo.perfil ?? atual?.perfil;
  if (!login) throw new ErroNegocio(422, 'O login é obrigatório.');
  if (!nome) throw new ErroNegocio(422, 'O nome é obrigatório.');
  if (nome.length > 200) throw new ErroNegocio(422, 'O nome deve ter no máximo 200 caracteres.');
  if (!PERFIS[perfil]) throw new ErroNegocio(422, 'Perfil inválido.');
  let filiais = corpo.filiais !== undefined ? corpo.filiais : atual?.perfil === 'PLANEJADOR_AGENCIA' ? atual.filiais : [];
  if (!Array.isArray(filiais)) throw new ErroNegocio(422, 'Agências inválidas.');
  filiais = [...new Set(filiais.map(Number))];
  if (perfil !== 'PLANEJADOR_AGENCIA') filiais = [];
  else if (!filiais.length) throw new ErroNegocio(422, 'Vincule ao menos uma agência ao planejador agência.');
  for (const id of filiais) {
    if (!Number.isSafeInteger(id) || !(await db.get('SELECT 1 FROM filiais WHERE id = ?', id))) {
      throw new ErroNegocio(422, 'Agência vinculada não encontrada.');
    }
  }
  // O GRD enxerga as agências que estão sob a gestão do cadastro de GRD indicado.
  let grdId = null;
  if (perfil === 'GRD') {
    grdId = Number(corpo.grd_id !== undefined ? corpo.grd_id : atual?.grd_id);
    if (!Number.isSafeInteger(grdId) || !(await db.get('SELECT 1 FROM grds WHERE id = ?', grdId))) {
      throw new ErroNegocio(422, 'Indique o cadastro de GRD correspondente a este usuário.');
    }
  }
  return { login, nome, perfil, filiais, grdId };
}

async function gravarFiliais(db, usuarioId, filiais) {
  await db.run('DELETE FROM usuario_filiais WHERE usuario_id = ?', usuarioId);
  for (const f of filiais) await db.run('INSERT INTO usuario_filiais (usuario_id, filial_id) VALUES (?, ?)', usuarioId, f);
}

async function exigirLoginLivre(db, login, id = null) {
  const outro = await db.get('SELECT id FROM usuarios WHERE login = ?', login);
  if (outro && outro.id !== id) throw new ErroNegocio(409, `Já existe um usuário com o login ${login}.`);
}

// Sempre deve restar ao menos um administrador ativo, para ninguém perder o acesso à gestão.
async function exigirOutroAdministrador(db, id) {
  const { n } = await db.get("SELECT COUNT(*) AS n FROM usuarios WHERE perfil = 'ADMINISTRADOR' AND status = 'ATIVO' AND id <> ?", id);
  if (!n) throw new ErroNegocio(409, 'É preciso manter ao menos um administrador ativo.');
}

// `senhaHash`: hash da senha temporária (login local); o usuário é obrigado a trocá-la no primeiro acesso.
export async function criarUsuario(db, corpo, { senhaHash = null } = {}) {
  const dados = await validarEntrada(db, corpo);
  await exigirLoginLivre(db, dados.login);
  return transacao(db, async () => {
    const { lastInsertRowid: id } = await db.run(`INSERT INTO usuarios (login, nome, perfil, grd_id, senha_hash, senha_temporaria, criado_em)
      VALUES (?, ?, ?, ?, ?, ?, ?)`, dados.login, dados.nome, dados.perfil, dados.grdId, senhaHash, senhaHash ? 1 : 0, agora());
    await gravarFiliais(db, id, dados.filiais);
    return obterUsuario(db, id);
  });
}

export async function atualizarUsuario(db, id, corpo) {
  const atual = await obterUsuario(db, id);
  if (!atual) throw new ErroNegocio(404, 'Usuário não encontrado.');
  const dados = await validarEntrada(db, corpo, atual);
  await exigirLoginLivre(db, dados.login, id);
  if (atual.perfil === 'ADMINISTRADOR' && dados.perfil !== 'ADMINISTRADOR' && atual.status === 'ATIVO') await exigirOutroAdministrador(db, id);
  return transacao(db, async () => {
    // Trocar o login (ou pedir explicitamente) desfaz o vínculo com a conta do Entra ID:
    // o próximo acesso vincula de novo pelo login.
    const oid = dados.login === atual.login && corpo.desvincular !== true ? atual.entra_oid : null;
    await db.run('UPDATE usuarios SET login = ?, nome = ?, perfil = ?, grd_id = ?, entra_oid = ?, atualizado_em = ? WHERE id = ?',
      dados.login, dados.nome, dados.perfil, dados.grdId, oid, agora(), id);
    await gravarFiliais(db, id, dados.filiais);
    if (oid !== atual.entra_oid) await db.run('DELETE FROM sessoes WHERE usuario_id = ?', id);
    return obterUsuario(db, id);
  });
}

export async function alterarStatusUsuario(db, id, status) {
  if (!['ATIVO', 'INATIVO'].includes(status)) throw new ErroNegocio(422, 'Status inválido.');
  const atual = await obterUsuario(db, id);
  if (!atual) throw new ErroNegocio(404, 'Usuário não encontrado.');
  if (status === 'INATIVO' && atual.perfil === 'ADMINISTRADOR') await exigirOutroAdministrador(db, id);
  return transacao(db, async () => {
    await db.run('UPDATE usuarios SET status = ?, atualizado_em = ? WHERE id = ?', status, agora(), id);
    if (status === 'INATIVO') await db.run('DELETE FROM sessoes WHERE usuario_id = ?', id);
    return obterUsuario(db, id);
  });
}

// Nova senha temporária definida pelo administrador (esquecimento ou bloqueio): desbloqueia a conta,
// encerra as sessões abertas e obriga a troca no próximo login.
export async function definirSenhaTemporaria(db, id, senhaHash) {
  if (!(await obterUsuario(db, id))) throw new ErroNegocio(404, 'Usuário não encontrado.');
  return transacao(db, async () => {
    await db.run(`UPDATE usuarios SET senha_hash = ?, senha_temporaria = 1, falhas_login = 0, bloqueado_ate = NULL,
      senha_alterada_em = ?, atualizado_em = ? WHERE id = ?`, senhaHash, agora(), agora(), id);
    await db.run('DELETE FROM sessoes WHERE usuario_id = ?', id);
    return obterUsuario(db, id);
  });
}

export async function excluirUsuario(db, id) {
  const atual = await obterUsuario(db, id);
  if (!atual) throw new ErroNegocio(404, 'Usuário não encontrado.');
  if (atual.perfil === 'ADMINISTRADOR' && atual.status === 'ATIVO') await exigirOutroAdministrador(db, id);
  if (atual.ultimo_acesso) throw new ErroNegocio(409, 'O usuário já acessou o sistema: inative-o em vez de excluir, para preservar o histórico.');
  await db.run('DELETE FROM usuarios WHERE id = ?', id);
  return { ok: true };
}

// Administradores informados na instalação com o Entra ID: criados se ainda não existirem (primeiro acesso).
// No login local o primeiro administrador é criado pelo metas-admin (src/usuarios-cli.js), com senha temporária.
export async function garantirAdministradores(db, logins = []) {
  const criados = [];
  for (const bruto of logins) {
    const login = normalizarLogin(bruto);
    if (await db.get('SELECT 1 FROM usuarios WHERE login = ?', login)) continue;
    await db.run("INSERT INTO usuarios (login, nome, perfil, criado_em) VALUES (?, ?, 'ADMINISTRADOR', ?)", login, login, agora());
    criados.push(login);
  }
  return criados;
}

// ---------------------------------------------------------------- Auditoria

export async function auditar(db, { usuario = null, acao, detalhe = null, ip = null }) {
  await db.run('INSERT INTO auditoria (em, usuario, acao, detalhe, ip) VALUES (?, ?, ?, ?, ?)',
    agora(), usuario, acao, detalhe === null ? null : typeof detalhe === 'string' ? detalhe : JSON.stringify(detalhe), ip);
}

export async function listarAuditoria(db, { usuario = '', acao = '', limite = 500 } = {}) {
  return db.all(`SELECT * FROM auditoria
    WHERE (? = '' OR usuario LIKE '%' || ? || '%') AND (? = '' OR acao LIKE '%' || ? || '%')
    ORDER BY id DESC LIMIT ?`, usuario, usuario, acao, acao, Math.min(Math.max(Number(limite) || 500, 1), 5000));
}
