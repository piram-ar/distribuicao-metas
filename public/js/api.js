// Sessão expirada: guarda a tela atual e vai para o login; a tela é restaurada depois.
export function irParaLogin() {
  try { sessionStorage.setItem('metas.retorno', location.hash); } catch { /* sem armazenamento */ }
  location.href = '/auth/login';
}

export async function api(metodo, caminho, corpo) {
  const resposta = await fetch(caminho, {
    method: metodo,
    // O cabeçalho X-Metas-Requisicao é exigido pelo servidor em toda alteração (proteção contra CSRF).
    headers: { 'X-Metas-Requisicao': '1', ...(corpo ? { 'Content-Type': 'application/json' } : {}) },
    body: corpo ? JSON.stringify(corpo) : undefined,
  });
  if (resposta.status === 401) {
    irParaLogin();
    throw new Error('Sessão expirada. Redirecionando para o login…');
  }
  if (resposta.status === 428) {
    // Senha temporária (redefinida pelo administrador): é preciso definir a senha pessoal antes de continuar.
    location.href = '/auth/trocar-senha';
    throw new Error('Defina a sua nova senha para continuar…');
  }
  const dados = await resposta.json().catch(() => ({}));
  if (!resposta.ok) {
    const erro = new Error(dados.erro || `Erro HTTP ${resposta.status}`);
    erro.status = resposta.status;
    erro.detalhes = dados.detalhes;
    throw erro;
  }
  return dados;
}

export const get = (caminho) => api('GET', caminho);
export const post = (caminho, corpo) => api('POST', caminho, corpo ?? {});
export const put = (caminho, corpo) => api('PUT', caminho, corpo);
export const patch = (caminho, corpo) => api('PATCH', caminho, corpo);
export const del = (caminho) => api('DELETE', caminho);
