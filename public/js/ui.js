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

// Código aleatório para a segunda confirmação (sem caracteres ambíguos como 0/O e 1/I).
function codigoAleatorio(tamanho = 6) {
  const letras = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(tamanho));
  return [...bytes].map((b) => letras[b % letras.length]).join('');
}

// Segunda confirmação de ação em massa ou irreversível: o usuário digita o código mostrado. Devolve true/false.
export function confirmarDigitando(mensagem, { titulo = 'Confirmar', ok = 'Confirmar', perigo = true } = {}) {
  const codigo = codigoAleatorio();
  return new Promise((resolve) => {
    modal({
      titulo, largura: 480,
      montar(corpo, fechar) {
        corpo.innerHTML = `<form class="form-modal" novalidate>
          <p>${esc(mensagem)}</p>
          <p>Para confirmar, digite o código <strong class="codigo-confirmacao">${codigo}</strong></p>
          <label class="campo">Código<input name="codigo" autocomplete="off" spellcheck="false" maxlength="${codigo.length}" aria-describedby="cd-ajuda"></label>
          <small class="ajuda" id="cd-ajuda">Letras maiúsculas ou minúsculas.</small>
          <div class="modal-acoes"><button type="button" class="btn" data-nao>Cancelar</button>
            <button class="btn ${perigo ? 'btn-perigo' : 'btn-primario'}" data-sim disabled>${esc(ok)}</button></div>
        </form>`;
        const form = corpo.querySelector('form');
        const campo = form.elements.codigo;
        const botao = form.querySelector('[data-sim]');
        let respondido = false;
        const responder = (v) => { if (!respondido) { respondido = true; fechar(); resolve(v); } };
        campo.addEventListener('input', () => { botao.disabled = campo.value.trim().toUpperCase() !== codigo; });
        form.querySelector('[data-nao]').addEventListener('click', () => responder(false));
        form.addEventListener('submit', (e) => { e.preventDefault(); if (!botao.disabled) responder(true); });
        corpo.closest('dialog').addEventListener('close', () => responder(false));
        campo.focus();
      },
    });
  });
}

// Caixa de multisseleção com busca (filtros do Painel). `opcoes`: [{ valor, rotulo }]; `selecionados`: valores
// marcados (vazio = todos). `aoMudar(lista)` recebe os valores marcados.
export function multiSelecao(el, { rotulo, opcoes, selecionados = [], aoMudar, todos = 'Todas' }) {
  const marcados = new Set(selecionados.map(String));
  el.classList.add('multi');
  el.innerHTML = `<details>
    <summary><span class="multi-rotulo">${esc(rotulo)}</span> <span class="multi-resumo"></span></summary>
    <div class="multi-painel">
      <input type="search" placeholder="Buscar…" aria-label="Buscar em ${esc(rotulo)}">
      <div class="multi-acoes"><button type="button" class="btn btn-mini" data-todos>Marcar visíveis</button>
        <button type="button" class="btn btn-mini" data-limpar>Limpar</button></div>
      <div class="multi-lista" role="group" aria-label="${esc(rotulo)}">${opcoes.map((o) => `<label class="check"><input type="checkbox" value="${esc(o.valor)}"${marcados.has(String(o.valor)) ? ' checked' : ''}>
        <span>${esc(o.rotulo)}</span></label>`).join('') || '<span class="muted">Nenhuma opção.</span>'}</div>
    </div></details>`;
  const resumo = el.querySelector('.multi-resumo');
  const caixas = [...el.querySelectorAll('.multi-lista input')];
  const atualizarResumo = () => {
    const n = caixas.filter((c) => c.checked).length;
    resumo.textContent = n === 0 ? todos : n === 1 ? caixas.find((c) => c.checked).nextElementSibling.textContent.trim() : `${n} selecionadas`;
    el.classList.toggle('multi-ativo', n > 0);
  };
  const avisar = () => { atualizarResumo(); aoMudar(caixas.filter((c) => c.checked).map((c) => c.value)); };
  el.querySelector('.multi-lista').addEventListener('change', avisar);
  el.querySelector('input[type="search"]').addEventListener('input', (e) => {
    const termo = e.target.value.trim().toLowerCase();
    for (const c of caixas) c.closest('label').hidden = termo && !c.nextElementSibling.textContent.toLowerCase().includes(termo);
  });
  el.querySelector('[data-todos]').addEventListener('click', () => { caixas.filter((c) => !c.closest('label').hidden).forEach((c) => { c.checked = true; }); avisar(); });
  el.querySelector('[data-limpar]').addEventListener('click', () => { caixas.forEach((c) => { c.checked = false; }); avisar(); });
  // Fecha ao clicar fora.
  document.addEventListener('click', (e) => { if (!el.contains(e.target)) el.querySelector('details').open = false; });
  atualizarResumo();
}
