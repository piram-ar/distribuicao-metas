// Calendário do ciclo em Parâmetros (v2.3): janela de distribuição e janelas mensais de ajuste. As regras (situação,
// gerador pela regra) ficam em shared/calendario.js; o servidor confere a edição (src/calendario.js): janela que já
// terminou só é prorrogada, janela em curso não muda a abertura, só janela futura é excluída. v2.4: pausar/retomar o
// ciclo (sem mexer nas datas) e a opção "exigir a validação do GRD".
import { get, post, put, del } from './api.js';
import { esc, modal, confirmar, toast, erroToast, formatarDataHora } from './ui.js';
import {
  MESES_CALENDARIO, mesPorExtenso, dataBr, textoSituacao, janelaPelaRegra,
} from '../shared/calendario.js';

const classeSituacao = { LIVRE: '', DISTRIBUICAO: 'aviso-ok', AJUSTE: 'aviso-ok', FECHADO: 'aviso-alerta', PAUSADO: 'aviso-alerta' };

// Selo de cada janela em relação a hoje.
function seloJanela(j, hoje) {
  if (j.fim < hoje) return '<span class="selo">Encerrada</span>';
  if (j.inicio <= hoje) return '<span class="selo selo-ok">Aberta</span>';
  return '<span class="selo selo-enviada">Agendada</span>';
}

export async function telaCalendario(el, { ano, podeEditar }) {
  let cal;

  async function carregar() {
    cal = await get(`/api/ciclos/${ano}/calendario`);
    desenhar();
  }

  function desenhar() {
    const { hoje, distribuicao: d } = cal;
    const iniciada = d.inicio && d.inicio <= hoje;
    const ro = podeEditar ? '' : 'disabled';
    const { pausa } = cal;
    el.innerHTML = `
      <h2>Calendário do ciclo ${ano}</h2>
      <p class="sub">Fora das janelas a Mesa fica só para consulta (o administrador continua editando). Na janela de ajuste de um mês,
        só esse mês e os seguintes podem mudar; agência já validada que for ajustada volta para o rascunho e precisa ser validada de novo.
        Enviar e validar valem a qualquer momento, salvo com o ciclo pausado. Feriados não são considerados: escolha as datas de cada janela.</p>
      <div class="aviso ${classeSituacao[cal.situacao.modo]}" role="status"><strong>Hoje (${esc(dataBr(hoje))}):</strong> ${esc(textoSituacao(cal.situacao))}</div>

      <div class="calendario-pausa">
        <div>
          <h3>Pausa para manutenção</h3>
          <p class="sub">${pausa
    ? `Pausado em ${esc(formatarDataHora(pausa.inicio))}${pausa.pausado_por ? ` por ${esc(pausa.pausado_por)}` : ''}. Motivo: ${esc(pausa.motivo)}`
    : 'Pause o ciclo para ajustar metas, carteiras ou responsáveis sem mudar as datas: a Mesa fica só para consulta e enviar, validar, devolver e reabrir param até a retomada. O administrador continua editando. As janelas seguem correndo: ao retomar, prorrogue o fechamento se precisar.'}</p>
        </div>
        ${podeEditar ? `<button type="button" class="btn ${pausa ? 'btn-primario' : ''}" id="${pausa ? 'cal-retomar' : 'cal-pausar'}">${pausa ? 'Retomar ciclo' : 'Pausar ciclo'}</button>` : ''}
      </div>
      ${cal.pausas.length ? `<details class="calendario-pausas"><summary>Histórico de pausas (${cal.pausas.length})</summary>
        <div class="tabela-wrap"><table class="tabela compacta">
          <thead><tr><th>Pausado em</th><th>Por</th><th>Retomado em</th><th>Por</th><th>Motivo</th></tr></thead>
          <tbody>${cal.pausas.map((x) => `<tr><td>${esc(formatarDataHora(x.inicio))}</td><td>${esc(x.pausado_por ?? '')}</td>
            <td>${x.fim ? esc(formatarDataHora(x.fim)) : '<span class="selo selo-enviada">Em pausa</span>'}</td><td>${esc(x.retomado_por ?? '')}</td>
            <td>${esc(x.motivo)}</td></tr>`).join('')}</tbody></table></div></details>` : ''}

      <div class="calendario-validacao">
        <h3>Validação do GRD</h3>
        <label class="check"><input type="checkbox" id="cal-validacao-grd" ${cal.validacao_grd_obrigatoria ? 'checked' : ''} ${ro}> Exigir a validação do GRD neste ciclo</label>
        <small class="ajuda">Desmarcado, a agência escolhe entre enviar ao GRD e validar na própria agência. Mudar a opção não altera as agências já validadas.</small>
      </div>

      <form class="calendario-distribuicao" id="cal-dist" novalidate>
        <h3>Distribuição do ciclo</h3>
        <div class="linha-campos">
          <label class="campo">Abertura<input type="date" name="inicio" value="${esc(d.inicio ?? '')}" ${iniciada || !podeEditar ? 'disabled' : ''}></label>
          <label class="campo">Fechamento<input type="date" name="fim" value="${esc(d.fim ?? '')}" min="${esc(hoje)}" ${ro}></label>
          ${podeEditar ? `<div class="acoes-campos">
            <button class="btn btn-primario">${d.inicio ? 'Salvar datas' : 'Definir janela'}</button>
            ${d.inicio && !iniciada ? '<button type="button" class="btn btn-perigo-texto" id="cal-dist-remover">Remover</button>' : ''}
          </div>` : ''}
        </div>
        ${iniciada ? `<small class="ajuda">A distribuição já abriu em ${esc(dataBr(d.inicio))}: só o fechamento pode mudar (prorrogar ou antecipar até hoje).</small>` : ''}
      </form>

      <div class="calendario-ajustes-cab">
        <h3>Janelas mensais de ajuste</h3>
        ${podeEditar ? `<div class="acoes"><button type="button" class="btn" id="cal-gerar">Gerar pela regra</button>
          <button type="button" class="btn btn-primario" id="cal-nova">Nova janela</button></div>` : ''}
      </div>
      ${cal.ajustes.length ? `<div class="tabela-wrap"><table class="tabela compacta">
        <thead><tr><th>Mês</th><th>Abertura</th><th>Fechamento</th><th>Pode ajustar</th><th>Observação</th><th>Situação</th><th></th></tr></thead>
        <tbody>${cal.ajustes.map((j) => `<tr>
          <td>${esc(mesPorExtenso(j.mes))}</td>
          <td>${esc(dataBr(j.inicio))}</td>
          <td>${esc(dataBr(j.fim))}</td>
          <td>${j.mes === 12 ? 'Dez' : `${MESES_CALENDARIO[j.mes - 1]} a Dez`}</td>
          <td>${esc(j.observacao ?? '')}</td>
          <td>${seloJanela(j, hoje)}</td>
          <td class="acoes-linha">${podeEditar ? `<button type="button" class="btn btn-mini" data-editar="${j.id}">${j.fim < hoje ? 'Prorrogar' : 'Editar'}</button>
            ${j.inicio > hoje ? `<button type="button" class="btn btn-mini btn-perigo-texto" data-excluir="${j.id}">Excluir</button>` : ''}` : ''}</td>
        </tr>`).join('')}</tbody></table></div>`
    : '<p class="muted">Nenhuma janela de ajuste. Use "Gerar pela regra" (ex.: do dia 20 ao penúltimo dia útil) e ajuste as datas de cada mês.</p>'}`;
  }

  // Formulário de uma janela de ajuste (nova ou existente).
  function abrirJanela(j = null) {
    const { hoje } = cal;
    const usados = new Set(cal.ajustes.map((a) => a.mes));
    const iniciada = j && j.inicio <= hoje;
    modal({
      titulo: j ? `Janela de ajuste de ${mesPorExtenso(j.mes)}` : 'Nova janela de ajuste',
      largura: 480,
      montar(corpo, fechar) {
        corpo.innerHTML = `<form class="form-modal" novalidate>
          ${j ? '' : `<label class="campo">Mês de referência<select name="mes" required>${MESES_CALENDARIO.map((_, i) => i + 1).filter((m) => !usados.has(m))
    .map((m) => `<option value="${m}">${mesPorExtenso(m)}</option>`).join('')}</select>
            <small class="ajuda">Na janela, esse mês e os seguintes podem ser ajustados.</small></label>`}
          <label class="campo">Abertura<input type="date" name="inicio" value="${esc(j?.inicio ?? '')}" ${iniciada ? 'disabled' : ''} required></label>
          <label class="campo">Fechamento<input type="date" name="fim" value="${esc(j?.fim ?? '')}" min="${esc(hoje)}" required></label>
          ${iniciada ? `<small class="ajuda">A janela já abriu em ${esc(dataBr(j.inicio))}: só o fechamento muda.</small>` : ''}
          <label class="campo">Observação<input name="observacao" maxlength="500" value="${esc(j?.observacao ?? '')}" placeholder="Ex.: fechamento antecipado pelo feriado"></label>
          <p class="erro-form" hidden></p>
          <div class="modal-acoes"><button type="button" class="btn" data-cancelar>Cancelar</button><button class="btn btn-primario">Salvar</button></div>
        </form>`;
        const f = corpo.querySelector('form');
        f.querySelector('[data-cancelar]').addEventListener('click', fechar);
        f.addEventListener('submit', async (e) => {
          e.preventDefault();
          const dados = { fim: f.elements.fim.value, observacao: f.elements.observacao.value };
          if (!iniciada) dados.inicio = f.elements.inicio.value;
          try {
            cal = j ? await put(`/api/ciclos/${ano}/janelas/${j.id}`, dados) : await post(`/api/ciclos/${ano}/janelas`, { ...dados, mes: Number(f.elements.mes.value) });
            fechar();
            desenhar();
            toast('Janela de ajuste salva.', 'sucesso');
          } catch (err) {
            const p = f.querySelector('.erro-form');
            p.hidden = false;
            p.textContent = err.message;
          }
        });
      },
    });
  }

  // Gerador: abre no dia D e fecha no n-ésimo dia de segunda a sexta antes do fim do mês, com prévia das datas.
  function abrirGerador() {
    modal({
      titulo: 'Gerar janelas de ajuste pela regra',
      largura: 560,
      montar(corpo, fechar) {
        corpo.innerHTML = `<form class="form-modal" novalidate>
          <div class="linha-campos">
            <label class="campo">Abre no dia<input type="number" name="dia_abertura" min="1" max="28" value="20" required></label>
            <label class="campo">Fecha no<select name="dia_util_fechamento">${[1, 2, 3, 4, 5].map((n) => `<option value="${n}"${n === 2 ? ' selected' : ''}>${['último', 'penúltimo', 'antepenúltimo', '4º antes do fim', '5º antes do fim'][n - 1]} dia útil</option>`).join('')}</select></label>
          </div>
          <div class="linha-campos">
            <label class="campo">De<select name="de">${MESES_CALENDARIO.map((m, i) => `<option value="${i + 1}">${m}</option>`).join('')}</select></label>
            <label class="campo">Até<select name="ate">${MESES_CALENDARIO.map((m, i) => `<option value="${i + 1}"${i === 11 ? ' selected' : ''}>${m}</option>`).join('')}</select></label>
          </div>
          <small class="ajuda">Dia útil = segunda a sexta; feriados não entram. Meses que já têm janela, que terminariam no passado ou que coincidiriam
            com outra janela ficam de fora. Depois de gerar, ajuste as datas de cada mês.</small>
          <div class="tabela-wrap altura-limitada"><table class="tabela compacta"><thead><tr><th>Mês</th><th>Abertura</th><th>Fechamento</th></tr></thead><tbody data-previa></tbody></table></div>
          <div class="modal-acoes"><button type="button" class="btn" data-cancelar>Cancelar</button><button class="btn btn-primario">Gerar janelas</button></div>
        </form>`;
        const f = corpo.querySelector('form');
        const previa = () => {
          const dia = Math.min(Math.max(Number(f.elements.dia_abertura.value) || 1, 1), 28);
          const n = Number(f.elements.dia_util_fechamento.value);
          const linhas = [];
          for (let m = Number(f.elements.de.value); m <= Number(f.elements.ate.value); m++) {
            const j = janelaPelaRegra(ano, m, dia, n);
            const existe = cal.ajustes.some((a) => a.mes === m);
            linhas.push(`<tr class="${existe || j.fim < cal.hoje ? 'inativo' : ''}"><td>${esc(mesPorExtenso(m))}</td><td>${esc(dataBr(j.inicio))}</td>
              <td>${esc(dataBr(j.fim))}${existe ? ' <span class="muted">(já tem janela)</span>' : j.fim < cal.hoje ? ' <span class="muted">(passado)</span>' : ''}</td></tr>`);
          }
          f.querySelector('[data-previa]').innerHTML = linhas.join('') || '<tr><td colspan="3" class="muted">Escolha o intervalo de meses.</td></tr>';
        };
        f.addEventListener('input', previa);
        f.addEventListener('change', previa);
        previa();
        f.querySelector('[data-cancelar]').addEventListener('click', fechar);
        f.addEventListener('submit', async (e) => {
          e.preventDefault();
          try {
            const r = await post(`/api/ciclos/${ano}/janelas/gerar`, {
              dia_abertura: Number(f.elements.dia_abertura.value), dia_util_fechamento: Number(f.elements.dia_util_fechamento.value),
              de: Number(f.elements.de.value), ate: Number(f.elements.ate.value),
            });
            cal = r;
            fechar();
            desenhar();
            toast(`${r.criadas.length} janela(s) criada(s).${r.ignoradas.length ? ` Ficaram de fora: ${r.ignoradas.map((i) => i.motivo).join('; ')}.` : ''}`,
              r.criadas.length ? 'sucesso' : 'alerta', 9000);
          } catch (err) { erroToast(err); }
        });
      },
    });
  }

  el.addEventListener('submit', async (e) => {
    if (e.target.id !== 'cal-dist') return;
    e.preventDefault();
    const f = e.target;
    try {
      cal = await put(`/api/ciclos/${ano}/calendario/distribuicao`, { inicio: f.elements.inicio.value || cal.distribuicao.inicio, fim: f.elements.fim.value });
      desenhar();
      toast('Janela de distribuição salva.', 'sucesso');
    } catch (err) { erroToast(err); }
  });
  // Pausa do ciclo (v2.4): motivo obrigatório, visto pelas agências e GRDs na Mesa e no Painel.
  function abrirPausa() {
    modal({
      titulo: `Pausar o ciclo ${ano}`,
      largura: 520,
      montar(corpo, fechar) {
        corpo.innerHTML = `<form class="form-modal" novalidate>
          <p>Até a retomada, a Mesa fica só para consulta e enviar, validar, devolver e reabrir param (o administrador continua).
            As datas das janelas não mudam.</p>
          <label class="campo">Motivo (as agências e os GRDs verão esta mensagem) *<textarea name="motivo" rows="3" maxlength="500" placeholder="Ex.: revisão das metas da Matriz e troca de carteiras"></textarea></label>
          <p class="erro-form" hidden></p>
          <div class="modal-acoes"><button type="button" class="btn" data-cancelar>Cancelar</button><button class="btn btn-primario">Pausar ciclo</button></div>
        </form>`;
        const f = corpo.querySelector('form');
        f.querySelector('[data-cancelar]').addEventListener('click', fechar);
        f.elements.motivo.focus();
        f.addEventListener('submit', async (e) => {
          e.preventDefault();
          const p = f.querySelector('.erro-form');
          const motivo = f.elements.motivo.value.trim();
          if (!motivo) {
            p.hidden = false;
            p.textContent = 'Informe o motivo.';
            return;
          }
          try {
            cal = await post(`/api/ciclos/${ano}/pausar`, { motivo });
            fechar();
            desenhar();
            toast('Ciclo pausado.', 'sucesso');
          } catch (err) {
            p.hidden = false;
            p.textContent = err.message;
          }
        });
      },
    });
  }

  el.addEventListener('change', async (e) => {
    if (e.target.id !== 'cal-validacao-grd') return;
    const obrigatoria = e.target.checked;
    try {
      cal = await put(`/api/ciclos/${ano}/validacao`, { obrigatoria });
      desenhar();
      toast(obrigatoria ? 'A validação do GRD passou a ser obrigatória neste ciclo.' : 'A agência pode validar a própria distribuição neste ciclo.', 'sucesso');
    } catch (err) {
      e.target.checked = !obrigatoria;
      erroToast(err);
    }
  });
  el.addEventListener('click', async (e) => {
    const alvo = e.target.closest('button');
    if (!alvo) return;
    if (alvo.id === 'cal-pausar') abrirPausa();
    else if (alvo.id === 'cal-retomar') {
      const fim = cal.situacao.atual ? ` A ${cal.situacao.atual.tipo === 'DISTRIBUICAO' ? 'distribuição do ciclo' : `janela de ajuste de ${mesPorExtenso(cal.situacao.atual.mes)}`} fecha em ${dataBr(cal.situacao.atual.fim)}.` : '';
      if (!(await confirmar(`A Mesa e o fluxo voltam a seguir o calendário do ciclo.${fim}`, { titulo: 'Retomar o ciclo', ok: 'Retomar' }))) return;
      try {
        cal = await post(`/api/ciclos/${ano}/retomar`, {});
        desenhar();
        toast('Ciclo retomado.', 'sucesso');
      } catch (err) { erroToast(err); }
    } else if (alvo.id === 'cal-nova') abrirJanela();
    else if (alvo.id === 'cal-gerar') abrirGerador();
    else if (alvo.id === 'cal-dist-remover') {
      if (!(await confirmar('A janela de distribuição será removida do calendário.', { titulo: 'Remover janela', ok: 'Remover', perigo: true }))) return;
      try {
        cal = await put(`/api/ciclos/${ano}/calendario/distribuicao`, { inicio: '', fim: '' });
        desenhar();
      } catch (err) { erroToast(err); }
    } else if (alvo.dataset.editar) abrirJanela(cal.ajustes.find((j) => j.id === Number(alvo.dataset.editar)));
    else if (alvo.dataset.excluir) {
      const j = cal.ajustes.find((x) => x.id === Number(alvo.dataset.excluir));
      if (!(await confirmar(`A janela de ajuste de ${mesPorExtenso(j.mes)} (${dataBr(j.inicio)} a ${dataBr(j.fim)}) será excluída.`,
        { titulo: 'Excluir janela', ok: 'Excluir', perigo: true }))) return;
      try {
        cal = await del(`/api/ciclos/${ano}/janelas/${j.id}`);
        desenhar();
        toast('Janela excluída.', 'sucesso');
      } catch (err) { erroToast(err); }
    }
  });

  await carregar();
}
