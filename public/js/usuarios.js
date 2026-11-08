// Tela "Usuários e acessos": cadastro de usuários e perfis, senhas temporárias, agências vinculadas e auditoria.
import { get, post, put, patch, del } from './api.js';
import { esc, modal, confirmar, toast, erroToast, estadoVazio, formatarDataHora, lerPreferencia, gravarPreferencia } from './ui.js';

// O que cada perfil faz, para a aba "Perfis e permissões" (espelha src/acesso.js e o fluxo em src/mesa.js).
const PERFIS_ORDEM = ['ADMINISTRADOR', 'PLANEJADOR_MASTER', 'GRD', 'PLANEJADOR_AGENCIA'];
const RECURSOS = [
  ['Painel do ciclo e Mesa: consultar', 'todas', 'todas', 'agências sob gestão', 'agências vinculadas'],
  ['Mesa: editar e salvar no rascunho', '✓', '—', '✓', '✓'],
  ['Enviar a distribuição para validação do GRD', '✓', '—', '—', '✓'],
  ['Mesa: ajustar a distribuição enviada', '✓', '—', '✓', '—'],
  ['Validar (o enviado ou direto a sugestão) / devolver', '✓', '—', '✓', '—'],
  ['Reabrir agência validada', '✓', '✓', '—', '—'],
  ['Metas da Matriz, parâmetros do ciclo e importação de dados', '✓', '✓', '—', '—'],
  ['Cadastros (agências, GRDs, gerentes, assistentes, promotores, carteiras, grupos, produtos)', '✓', '✓', '—', '—'],
  ['Exportar para Power BI', '✓', '✓', '—', '—'],
  ['Usuários, perfis e auditoria', '✓', '—', '—', '—'],
];

const ABAS = { usuarios: 'Usuários', perfis: 'Perfis e permissões', auditoria: 'Auditoria' };

export async function telaUsuarios(raiz, ctx) {
  const perfis = ctx.meta.perfis;
  const { modo } = ctx.sessao;
  const local = modo === 'local';
  const s = { aba: lerPreferencia('usu.aba', 'usuarios'), busca: '', usuarios: [], filiais: [], grds: [] };
  if (!ABAS[s.aba]) s.aba = 'usuarios';

  raiz.innerHTML = `
    <header class="tela-cab">
      <div>
        <h1>Usuários e acessos</h1>
        <p class="sub">${local
          ? 'Login com usuário e senha: cada usuário cadastrado recebe uma senha temporária, que deve trocar no primeiro acesso. Aqui se define quem pode entrar, com qual perfil e em quais agências.'
          : modo === 'entra'
          ? 'O login é feito pelo Microsoft Entra ID; aqui se define quem pode entrar, com qual perfil e em quais agências.'
          : modo === 'simulado' ? 'Modo de desenvolvimento: o login é simulado. Em produção o login é feito pelo Microsoft Entra ID.'
            : 'Atenção: a autenticação está desativada nesta instalação — os perfis só valem com o Microsoft Entra ID configurado.'}</p>
      </div>
    </header>
    <nav class="abas" role="tablist">${Object.entries(ABAS).map(([k, t]) => `<button role="tab" class="aba" data-aba="${k}">${esc(t)}</button>`).join('')}</nav>
    <section class="cartao" id="usu-corpo"></section>`;
  const corpo = raiz.querySelector('#usu-corpo');

  raiz.querySelectorAll('.aba').forEach((b) => b.addEventListener('click', () => {
    s.aba = b.dataset.aba;
    gravarPreferencia('usu.aba', s.aba);
    abrirAba();
  }));
  await abrirAba();

  async function abrirAba() {
    raiz.querySelectorAll('.aba').forEach((b) => {
      b.classList.toggle('ativo', b.dataset.aba === s.aba);
      b.setAttribute('aria-selected', String(b.dataset.aba === s.aba));
    });
    if (s.aba === 'usuarios') await carregarUsuarios();
    else if (s.aba === 'perfis') renderPerfis();
    else await carregarAuditoria();
  }

  // ---------------- Usuários ----------------
  async function carregarUsuarios() {
    [s.usuarios, s.filiais, s.grds] = await Promise.all([get('/api/usuarios'), get('/api/cad/filiais'), get('/api/cad/grds')]);
    corpo.innerHTML = `
      <div class="lista-cab">
        <input type="search" id="usu-busca" placeholder="Buscar por nome, login ou agência…" value="${esc(s.busca)}" aria-label="Buscar">
        <button class="btn btn-primario" id="usu-novo">Novo usuário</button>
      </div>
      <div class="tabela-wrap"><table class="tabela">
        <thead><tr><th>Nome</th><th>Login${modo === 'entra' ? ' (Entra ID)' : ''}</th><th>Perfil</th><th>Agências</th><th>Status</th><th>Último acesso</th><th></th></tr></thead>
        <tbody></tbody>
      </table></div>`;
    const tbody = corpo.querySelector('tbody');
    const desenhar = () => {
      const termo = s.busca.trim().toLowerCase();
      const visiveis = s.usuarios.filter((u) => !termo || [u.nome, u.login, perfis[u.perfil].rotulo, u.grd_nome ?? '', ...u.filiais_detalhe.map((f) => `${f.codigo_filial} ${f.nome}`)]
        .some((t) => t.toLowerCase().includes(termo)));
      tbody.innerHTML = visiveis.length ? visiveis.map((u) => `<tr class="${u.status === 'INATIVO' ? 'inativo' : ''}">
        <td>${esc(u.nome)}${u.id === ctx.sessao.usuario.id ? ' <span class="selo">você</span>' : ''}</td>
        <td>${esc(u.login)}${local ? situacaoSenha(u)
          : u.entra_oid || modo !== 'entra' ? '' : ' <span class="muted" title="O vínculo com a conta do Entra ID é feito no primeiro acesso.">(aguardando 1º acesso)</span>'}</td>
        <td>${esc(perfis[u.perfil].rotulo)}</td>
        <td>${['PLANEJADOR_AGENCIA', 'GRD'].includes(u.perfil)
          ? `${u.perfil === 'GRD' ? `<span class="muted">GRD ${esc(u.grd_nome ?? '?')}:</span> ` : ''}${esc(u.filiais_detalhe.map((f) => f.codigo_filial).join(', ')) || '<span class="txt-erro">nenhuma</span>'}`
          : '<span class="muted">todas</span>'}</td>
        <td><span class="selo ${u.status === 'ATIVO' ? 'selo-ok' : ''}">${u.status === 'ATIVO' ? 'Ativo' : 'Inativo'}</span></td>
        <td>${esc(formatarDataHora(u.ultimo_acesso)) || '<span class="muted">nunca</span>'}</td>
        <td class="acoes-linha">
          <button class="btn btn-mini" data-acao="editar" data-id="${u.id}">Editar</button>
          ${local ? `<button class="btn btn-mini" data-acao="senha" data-id="${u.id}" title="Gera uma senha temporária, desbloqueia a conta e encerra as sessões abertas">Nova senha</button>` : ''}
          <button class="btn btn-mini" data-acao="status" data-id="${u.id}">${u.status === 'ATIVO' ? 'Inativar' : 'Reativar'}</button>
          ${u.ultimo_acesso ? '' : `<button class="btn btn-mini btn-perigo-texto" data-acao="excluir" data-id="${u.id}">Excluir</button>`}
        </td></tr>`).join('')
        : `<tr><td colspan="7">${estadoVazio('Nenhum usuário encontrado.')}</td></tr>`;
    };
    desenhar();
    corpo.querySelector('#usu-busca').addEventListener('input', (e) => { s.busca = e.target.value; desenhar(); });
    corpo.querySelector('#usu-novo').addEventListener('click', () => abrirFormulario(null));
    tbody.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-acao]');
      if (!b) return;
      const u = s.usuarios.find((x) => x.id === Number(b.dataset.id));
      try {
        if (b.dataset.acao === 'editar') abrirFormulario(u);
        if (b.dataset.acao === 'senha') {
          if (!(await confirmar(`Gerar uma nova senha temporária para ${u.nome}? A senha atual deixa de valer, a conta é desbloqueada e as sessões abertas são encerradas.`,
            { titulo: 'Nova senha temporária', ok: 'Gerar senha' }))) return;
          const r = await post(`/api/usuarios/${u.id}/senha`);
          mostrarSenhaTemporaria(r, r.senha_temporaria_gerada);
          if (u.id === ctx.sessao.usuario.id) return;
          await carregarUsuarios();
        }
        if (b.dataset.acao === 'status') {
          const inativar = u.status === 'ATIVO';
          if (inativar && !(await confirmar(`Inativar ${u.nome}? As sessões abertas serão encerradas e o acesso fica bloqueado.`, { titulo: 'Inativar usuário', ok: 'Inativar', perigo: true }))) return;
          await patch(`/api/usuarios/${u.id}/status`, { status: inativar ? 'INATIVO' : 'ATIVO' });
          toast(inativar ? 'Usuário inativado.' : 'Usuário reativado.', 'sucesso');
          await carregarUsuarios();
        }
        if (b.dataset.acao === 'excluir') {
          if (!(await confirmar(`Excluir o usuário ${u.login}?`, { titulo: 'Excluir usuário', ok: 'Excluir', perigo: true }))) return;
          await del(`/api/usuarios/${u.id}`);
          toast('Usuário excluído.', 'sucesso');
          await carregarUsuarios();
        }
      } catch (err) { erroToast(err); }
    });
  }

  function abrirFormulario(u) {
    const filiaisDoUsuario = new Set(u?.filiais ?? []);
    const opcoesFiliais = s.filiais.filter((f) => f.status === 'ATIVO' || filiaisDoUsuario.has(f.id));
    modal({
      titulo: u ? `Editar ${u.nome}` : 'Novo usuário',
      largura: 640,
      montar(caixa, fechar) {
        caixa.innerHTML = `<form class="form-modal" novalidate>
          <div class="grade-form">
            ${modo === 'entra' ? `<label class="campo campo-largo">Login no Microsoft Entra ID *
              <input name="login" type="email" value="${esc(u?.login ?? '')}" placeholder="nome.sobrenome@cooperativa.com.br" required autocomplete="off">
              <small class="muted">O mesmo usado para entrar no Microsoft 365 (UPN). No primeiro acesso a conta é vinculada pelo identificador do Entra ID.</small>
            </label>` : `<label class="campo campo-largo">Login *
              <input name="login" value="${esc(u?.login ?? '')}" placeholder="nome.sobrenome" required autocomplete="off" autocapitalize="none" spellcheck="false">
              <small class="muted">Letras, números, ponto, hífen ou sublinhado (ou um e-mail).${local && !u ? ' Ao cadastrar, o sistema gera uma senha temporária para você entregar à pessoa.' : ''}</small>
            </label>`}
            ${modo === 'entra' && u?.entra_oid ? `<label class="check campo-largo"><input type="checkbox" name="desvincular">
              Desfazer o vínculo com a conta do Entra ID (use se a conta foi recriada; o próximo acesso vincula de novo)</label>` : ''}
            <label class="campo campo-largo">Nome *<input name="nome" value="${esc(u?.nome ?? '')}" required></label>
            <label class="campo campo-largo">Perfil *<select name="perfil">${Object.entries(perfis).map(([k, p]) =>
              `<option value="${k}"${k === (u?.perfil ?? 'PLANEJADOR_AGENCIA') ? ' selected' : ''}>${esc(p.rotulo)}</option>`).join('')}</select>
              <small class="muted" data-descricao></small>
            </label>
            <label class="campo campo-largo" data-grd>Cadastro de GRD *
              <select name="grd_id"><option value="">—</option>${s.grds.filter((g) => g.status === 'ATIVO' || g.id === u?.grd_id).map((g) =>
                `<option value="${g.id}"${g.id === u?.grd_id ? ' selected' : ''}>${esc(g.matricula)} · ${esc(g.nome)}${g.agencias ? ` (${esc(g.agencias)})` : ' (sem agências)'}</option>`).join('')}</select>
              <small class="muted">O GRD enxerga as agências sob a gestão deste cadastro; as trocas de agência são feitas em Cadastros → Gerentes Regionais.</small>
            </label>
            <fieldset class="campo campo-largo" data-filiais>
              <legend>Agências que distribui *</legend>
              <div class="lista-filiais">${opcoesFiliais.map((f) => `<label><input type="checkbox" name="filial" value="${f.id}"${filiaisDoUsuario.has(f.id) ? ' checked' : ''}>
                ${esc(f.codigo_filial)} · ${esc(f.nome)}${f.status === 'INATIVO' ? ' (inativa)' : ''}</label>`).join('') || '<span class="muted">Nenhuma agência cadastrada.</span>'}</div>
            </fieldset>
          </div>
          <p class="erro-form" hidden></p>
          <div class="modal-acoes"><button type="button" class="btn" data-cancelar>Cancelar</button>
            <button class="btn btn-primario">${u ? 'Salvar alterações' : 'Cadastrar'}</button></div>
        </form>`;
        const form = caixa.querySelector('form');
        const atualizarPerfil = () => {
          const perfil = form.elements.perfil.value;
          form.querySelector('[data-descricao]').textContent = perfis[perfil].descricao;
          form.querySelector('[data-filiais]').hidden = perfil !== 'PLANEJADOR_AGENCIA';
          form.querySelector('[data-grd]').hidden = perfil !== 'GRD';
        };
        atualizarPerfil();
        form.elements.perfil.addEventListener('change', atualizarPerfil);
        form.querySelector('[data-cancelar]').addEventListener('click', fechar);
        form.elements.login.focus();
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          const dados = {
            login: form.elements.login.value,
            nome: form.elements.nome.value,
            perfil: form.elements.perfil.value,
            filiais: [...form.querySelectorAll('input[name="filial"]:checked')].map((c) => Number(c.value)),
            grd_id: form.elements.grd_id.value ? Number(form.elements.grd_id.value) : null,
            desvincular: Boolean(form.elements.desvincular?.checked),
          };
          try {
            const salvo = u ? await put(`/api/usuarios/${u.id}`, dados) : await post('/api/usuarios', dados);
            fechar();
            if (salvo.senha_temporaria_gerada) mostrarSenhaTemporaria(salvo, salvo.senha_temporaria_gerada);
            else toast(u ? 'Usuário atualizado.' : 'Usuário cadastrado.', 'sucesso');
            if (u?.id === ctx.sessao.usuario.id) { location.reload(); return; }
            await carregarUsuarios();
          } catch (err) {
            const p = form.querySelector('.erro-form');
            p.hidden = false;
            p.textContent = err.message;
          }
        });
      },
    });
  }

  function situacaoSenha(u) {
    if (u.bloqueado_ate && Date.parse(u.bloqueado_ate) > Date.now()) {
      return ` <span class="selo selo-erro" title="Bloqueado até ${esc(formatarDataHora(u.bloqueado_ate))} por tentativas inválidas">bloqueado</span>`;
    }
    if (!u.possui_senha) return ' <span class="selo" title="Use Nova senha para gerar a senha temporária">sem senha</span>';
    if (u.senha_temporaria) return ' <span class="selo" title="Ainda não trocou a senha temporária">senha temporária</span>';
    return '';
  }

  // A senha temporária só existe nesta resposta: o servidor guarda apenas o hash.
  function mostrarSenhaTemporaria(u, senha) {
    modal({
      titulo: 'Senha temporária',
      largura: 480,
      montar(caixa, fechar) {
        caixa.innerHTML = `<div class="form-modal">
          <p>Entregue ao usuário <strong>${esc(u.nome)}</strong> (login <strong>${esc(u.login)}</strong>) por um canal seguro:</p>
          <p class="senha-temporaria"><code>${esc(senha)}</code></p>
          <p class="sub">Ela não será mostrada de novo. No primeiro acesso o sistema obriga a pessoa a definir uma senha pessoal.
            Se ela for perdida, gere outra pelo botão <em>Nova senha</em>.</p>
          <div class="modal-acoes"><button type="button" class="btn" data-copiar>Copiar</button>
            <button type="button" class="btn btn-primario" data-fechar>Concluído</button></div>
        </div>`;
        caixa.querySelector('[data-copiar]').addEventListener('click', async () => {
          try { await navigator.clipboard.writeText(senha); toast('Senha copiada.', 'sucesso'); } catch { toast('Não foi possível copiar: selecione e copie a senha.', 'erro'); }
        });
        const ok = caixa.querySelector('[data-fechar]');
        ok.addEventListener('click', fechar);
        ok.focus();
      },
    });
  }

  // ---------------- Perfis ----------------
  function renderPerfis() {
    const chaves = PERFIS_ORDEM;
    corpo.innerHTML = `
      <div class="cartoes-perfis">${chaves.map((k) => `<p><strong>${esc(perfis[k].rotulo)}:</strong> ${esc(perfis[k].descricao)}</p>`).join('')}</div>
      <div class="tabela-wrap"><table class="tabela matriz-perfis">
        <thead><tr><th>Funcionalidade</th>${chaves.map((k) => `<th>${esc(perfis[k].rotulo)}</th>`).join('')}</tr></thead>
        <tbody>${RECURSOS.map(([nome, ...valores]) => `<tr><td>${esc(nome)}</td>${valores.map((v) => `<td class="${v === '—' ? 'muted' : ''}">${esc(v)}</td>`).join('')}</tr>`).join('')}</tbody>
      </table></div>
      <p class="sub">As permissões são verificadas pelo servidor em cada operação; a interface apenas esconde o que o perfil não pode usar.
        Toda alteração fica registrada na aba Auditoria. Fluxo da distribuição: a agência distribui e envia → o GRD ajusta, valida ou devolve → o planejamento pode reabrir uma agência validada.</p>`;
  }

  // ---------------- Auditoria ----------------
  async function carregarAuditoria(filtros = { usuario: '', acao: '' }) {
    const eventos = await get(`/api/auditoria?${new URLSearchParams({ ...filtros, limite: 500 })}`);
    corpo.innerHTML = `
      <form class="lista-cab" id="aud-filtros">
        <input name="usuario" type="search" placeholder="Usuário" value="${esc(filtros.usuario)}" aria-label="Filtrar por usuário">
        <input name="acao" type="search" placeholder="Ação (ex.: LOGIN, homologar, cad)" value="${esc(filtros.acao)}" aria-label="Filtrar por ação">
        <button class="btn">Filtrar</button>
        <span class="muted">${eventos.length} evento(s) mais recentes</span>
      </form>
      <div class="tabela-wrap"><table class="tabela">
        <thead><tr><th>Data</th><th>Usuário</th><th>Ação</th><th>Detalhe</th><th>IP</th></tr></thead>
        <tbody>${eventos.length ? eventos.map((ev) => `<tr>
          <td>${esc(new Date(ev.em).toLocaleString('pt-BR'))}</td><td>${esc(ev.usuario || '')}</td>
          <td class="${['LOGIN_NEGADO', 'ACESSO_NEGADO'].includes(ev.acao) ? 'txt-erro' : ''}">${esc(ev.acao)}</td>
          <td class="detalhe-auditoria">${esc(ev.detalhe || '')}</td><td>${esc(ev.ip || '')}</td></tr>`).join('')
          : `<tr><td colspan="5">${estadoVazio('Nenhum evento registrado.')}</td></tr>`}</tbody>
      </table></div>`;
    corpo.querySelector('#aud-filtros').addEventListener('submit', (e) => {
      e.preventDefault();
      const f = e.target.elements;
      carregarAuditoria({ usuario: f.usuario.value.trim(), acao: f.acao.value.trim() }).catch(erroToast);
    });
  }
}
