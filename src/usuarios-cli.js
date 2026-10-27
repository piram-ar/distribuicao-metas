// Administração de usuários pelo terminal do servidor, para o login local (AUTH_MODE=local).
// Usado para criar o primeiro administrador e para recuperar o acesso de um administrador bloqueado.
// No Linux é chamado pelo atalho metas-admin (deploy/linux/metas-admin), que carrega o metas.env.
//
//   node src/usuarios-cli.js criar-admin <login> <nome completo>
//   node src/usuarios-cli.js redefinir-senha <login>
//   node src/usuarios-cli.js listar
//   node src/usuarios-cli.js importar-sqlite <arquivo.db>   (copia um banco SQLite para o MySQL vazio)
//
// A senha temporária é gerada aqui e mostrada uma única vez; o usuário define a senha pessoal no primeiro login.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { carregarConfig } from './config.js';
import { abrirBanco } from './db.js';
import * as acesso from './acesso.js';
import { gerarHash, senhaTemporaria } from './senhas.js';
import { ErroNegocio } from './erros.js';
import { copiarSqliteParaMysql } from './copiar-sqlite-mysql.js';

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [comando, login, ...resto] = process.argv.slice(2);

const AJUDA = `Uso:
  criar-admin <login> <nome completo>   cria um administrador com senha temporária
  redefinir-senha <login>               gera nova senha temporária, desbloqueia e encerra as sessões
  listar                                lista os usuários cadastrados
  importar-sqlite <arquivo.db>          copia um banco SQLite (desenvolvimento ou Windows) para o MySQL vazio`;

function mostrarSenha(usuario, senha) {
  console.log(`\nUsuário: ${usuario.login} (${usuario.nome})`);
  console.log(`Senha temporária: ${senha}`);
  console.log('\nEntregue a senha à pessoa por um canal seguro. Ela será obrigada a trocá-la no primeiro login.');
}

async function executar() {
  const config = carregarConfig(raiz);
  if (config.auth.modo !== 'local') {
    console.warn(`Aviso: AUTH_MODE é "${config.auth.modo}"; as senhas só são usadas com AUTH_MODE=local.`);
  }
  const db = await abrirBanco(config.banco, { log: (m) => console.log(m) });
  try {
    if (comando === 'importar-sqlite') {
      if (!login) throw new ErroNegocio(400, 'Informe o arquivo: importar-sqlite <arquivo.db>');
      const contagem = await copiarSqliteParaMysql(login, db);
      console.log(`\nCópia concluída: ${Object.values(contagem).reduce((a, b) => a + b, 0)} registro(s) em ${config.banco.descricao}.`);
      console.log('Usuários que entravam pelo Entra ID não têm senha: gere uma com "redefinir-senha <login>" ou em Usuários e acessos.');
      return;
    }
    if (comando === 'listar') {
      const linhas = (await acesso.listarUsuarios(db)).map((u) => ({
        login: u.login, nome: u.nome, perfil: u.perfil, status: u.status,
        senha: !u.possui_senha ? 'sem senha' : u.senha_temporaria ? 'temporária' : 'definida',
        bloqueado_ate: u.bloqueado_ate && Date.parse(u.bloqueado_ate) > Date.now() ? u.bloqueado_ate : '',
        ultimo_acesso: u.ultimo_acesso ?? '',
      }));
      console.table(linhas);
      return;
    }
    if (comando === 'criar-admin') {
      if (!login || !resto.length) throw new ErroNegocio(400, 'Informe o login e o nome: criar-admin <login> <nome completo>');
      const senha = senhaTemporaria();
      const usuario = await acesso.criarUsuario(db, { login, nome: resto.join(' '), perfil: 'ADMINISTRADOR' }, { senhaHash: await gerarHash(senha) });
      await acesso.auditar(db, { usuario: 'metas-admin', acao: 'USUARIO_CRIADO_TERMINAL', detalhe: { login: usuario.login, perfil: usuario.perfil } });
      mostrarSenha(usuario, senha);
      return;
    }
    if (comando === 'redefinir-senha') {
      if (!login) throw new ErroNegocio(400, 'Informe o login: redefinir-senha <login>');
      const existente = await db.get('SELECT id FROM usuarios WHERE login = ?', String(login).trim().toLowerCase());
      if (!existente) throw new ErroNegocio(404, `Usuário ${login} não encontrado.`);
      const senha = senhaTemporaria();
      const usuario = await acesso.definirSenhaTemporaria(db, existente.id, await gerarHash(senha));
      await acesso.auditar(db, { usuario: 'metas-admin', acao: 'SENHA_REDEFINIDA_TERMINAL', detalhe: { login: usuario.login } });
      mostrarSenha(usuario, senha);
      if (usuario.status !== 'ATIVO') console.log('Atenção: o usuário está INATIVO; reative-o em Usuários e acessos para que consiga entrar.');
      return;
    }
    console.log(AJUDA);
    process.exitCode = comando ? 1 : 0;
  } finally {
    await db.fechar();
  }
}

executar().catch((e) => {
  console.error(`Erro: ${e.message}`);
  process.exitCode = 1;
});
