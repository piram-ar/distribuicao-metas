// Utilitários da interface: escape de HTML (todo texto vindo do servidor passa por esc), formatação de números e
// datas, avisos (toasts), diálogos modais, download de arquivos e preferências do usuário no navegador.
import { formatarComUnidade, formatarValor } from '../shared/numeros.js';

export { formatarComUnidade, formatarValor };

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function formatarPct(valor, casas = 1) {
  if (valor === Infinity) return '+∞%';
  if (valor === -Infinity) return '−∞%';
  const texto = Math.abs(valor).toLocaleString('pt-BR', { minimumFractionDigits: casas, maximumFractionDigits: casas });
  if (Number(texto.replace(',', '.')) === 0) return `0,${'0'.repeat(casas)}%`;
  return `${valor > 0 ? '+' : '−'}${texto}%`;
}

export function formatarFracao(valor, casas = 1) {
  return `${(valor * 100).toLocaleString('pt-BR', { minimumFractionDigits: casas, maximumFractionDigits: casas })}%`;
}

export function formatarDataHora(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
}

export function toast(mensagem, tipo = 'info', duracao = 4500) {
  let pilha = document.getElementById('toasts');
  if (!pilha) {
    pilha = document.createElement('div');
    pilha.id = 'toasts';
    document.body.append(pilha);
  }
  const item = document.createElement('div');
  item.className = `toast toast-${tipo}`;
  item.setAttribute('role', tipo === 'erro' ? 'alert' : 'status');
  item.textContent = mensagem;
  pilha.append(item);
  setTimeout(() => item.remove(), duracao);
}

export function erroToast(erro) {
  const extra = Array.isArray(erro.detalhes) && erro.detalhes.length && typeof erro.detalhes[0] === 'string'
    ? ` ${erro.detalhes.slice(0, 3).join(' ')}` : '';
  toast(erro.message + extra, 'erro', 7000);
}

// Diálogo modal genérico. `montar(corpo, fechar)` preenche o conteúdo.
export function modal({ titulo, largura = 560, montar }) {
  const dialogo = document.createElement('dialog');
  dialogo.className = 'modal';
  dialogo.style.width = `min(${largura}px, calc(100vw - 32px))`;
  dialogo.innerHTML = `<div class="modal-cab"><h2>${esc(titulo)}</h2><button type="button" class="btn-icone" data-fechar aria-label="Fechar">✕</button></div><div class="modal-corpo"></div>`;
  document.body.append(dialogo);
  const fechar = () => { dialogo.close(); dialogo.remove(); };
  dialogo.querySelector('[data-fechar]').addEventListener('click', fechar);
  dialogo.addEventListener('cancel', (e) => { e.preventDefault(); fechar(); });
  montar(dialogo.querySelector('.modal-corpo'), fechar);
  dialogo.showModal();
  return fechar;
}

export function confirmar(mensagem, { titulo = 'Confirmar', ok = 'Confirmar', perigo = false } = {}) {
  return new Promise((resolve) => {
    modal({
      titulo, largura: 460,
      montar(corpo, fechar) {
        corpo.innerHTML = `<p>${esc(mensagem)}</p>
          <div class="modal-acoes"><button type="button" class="btn" data-nao>Cancelar</button>
          <button type="button" class="btn ${perigo ? 'btn-perigo' : 'btn-primario'}" data-sim>${esc(ok)}</button></div>`;
        corpo.querySelector('[data-nao]').addEventListener('click', () => { fechar(); resolve(false); });
        corpo.querySelector('[data-sim]').addEventListener('click', () => { fechar(); resolve(true); });
        corpo.querySelector('[data-sim]').focus();
      },
    });
  });
}

export function opcoesHtml(lista, selecionado, { valor = (o) => o.id, rotulo = (o) => o.nome, vazio = null } = {}) {
  const inicio = vazio !== null ? `<option value="">${esc(vazio)}</option>` : '';
  return inicio + lista.map((o) => {
    const v = valor(o);
    return `<option value="${esc(v)}"${String(v) === String(selecionado ?? '') ? ' selected' : ''}>${esc(rotulo(o))}</option>`;
  }).join('');
}

export function estadoVazio(titulo, texto = '') {
  return `<div class="vazio"><strong>${esc(titulo)}</strong>${texto ? `<p>${esc(texto)}</p>` : ''}</div>`;
}

export function baixarArquivo(nome, conteudo, tipo = 'text/csv;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([conteudo], { type: tipo }));
  const a = Object.assign(document.createElement('a'), { href: url, download: nome });
  document.body.append(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export function lerPreferencia(chave, padrao = null) {
  try { return JSON.parse(localStorage.getItem(`metas.${chave}`)) ?? padrao; } catch { return padrao; }
}

export function gravarPreferencia(chave, valor) {
  try { localStorage.setItem(`metas.${chave}`, JSON.stringify(valor)); } catch { /* sem armazenamento */ }
}
