// Tela "Parâmetros do ciclo": pesos histórico/tamanho, curva de sazonalidade, janela de histórico e, desde a v2.3, o
// calendário do ciclo (janela de distribuição e janelas mensais de ajuste). A trava de alçada é do cadastro de cada
// produto desde a v2.2.
import { get, post, put } from './api.js';
import { esc, modal, confirmar, toast, erroToast, estadoVazio, formatarDataHora } from './ui.js';
import { telaCalendario } from './calendario.js';

export async function telaParametros(raiz, ctx) {
  const ciclos = await get('/api/ciclos');

  raiz.innerHTML = `
    <header class="tela-cab">
      <div>
        <h1>Parâmetros do ciclo</h1>
        <p class="sub">Regras de governança aplicadas pelo motor de sugestão e pelas travas da mesa de distribuição.</p>
      </div>
      <button class="btn" id="pr-novo">Novo ciclo</button>
    </header>
    <section id="pr-corpo"></section>`;

  raiz.querySelector('#pr-novo').addEventListener('click', novoCiclo);

  const ciclo = ciclos.find((c) => c.ano === ctx.ano) || ciclos[0];
  const corpo = raiz.querySelector('#pr-corpo');
  if (!ciclo) {
    corpo.innerHTML = estadoVazio('Nenhum ciclo cadastrado.', 'Crie um ciclo ou importe metas da Matriz.');
    return;
  }

  const pct = (bp) => (bp / 100).toLocaleString('pt-BR', { maximumFractionDigits: 2 });
  corpo.innerHTML = `
    <form class="cartao form-parametros" id="pr-form" novalidate>
      <h2>Ciclo ${ciclo.ano}</h2>
      <p class="sub">${ciclo.atualizado_em ? `Última alteração em ${esc(formatarDataHora(ciclo.atualizado_em))}.` : ''}</p>

      <fieldset>
        <legend>Trava de alçada</legend>
        <p class="ajuda">A trava de alçada é definida em cada produto: <a href="#/cadastros?e=produtos">Cadastros → Produtos e Serviços</a>,
          campos "Respeita a trava de alçada" e "Trava de alçada (%)". Nos produtos com a trava, a meta anual de cada grupo de carteira
          só pode variar até o percentual do produto sobre a meta sugerida; nos demais, o ajuste é livre.</p>
      </fieldset>

      <fieldset>
        <legend>Pesos do algoritmo de sugestão</legend>
        <div class="pesos">
          <label class="campo">Peso do histórico (%)
            <input name="peso_historico" type="range" min="0" max="100" step="5" value="${ciclo.peso_historico_bp / 100}">
          </label>
          <div class="pesos-valores">
            <div><span>Histórico</span><strong id="pr-ph">${pct(ciclo.peso_historico_bp)}%</strong></div>
            <div><span>Tamanho do grupo</span><strong id="pr-pt">${pct(ciclo.peso_tamanho_carteira_bp)}%</strong></div>
          </div>
        </div>
        <div class="pesos pesos-sub">
          <label class="campo">Tamanho do grupo: peso dos associados (%)
            <input name="peso_associados" type="range" min="0" max="100" step="5" value="${(ciclo.peso_associados_bp ?? 5000) / 100}">
          </label>
          <div class="pesos-valores">
            <div><span>Associados</span><strong id="pr-pa">${pct(ciclo.peso_associados_bp ?? 5000)}%</strong></div>
            <div><span>Saldo do produto</span><strong id="pr-ps">${pct(10000 - (ciclo.peso_associados_bp ?? 5000))}%</strong></div>
          </div>
        </div>
        <p class="ajuda">S<sub>g</sub> = H<sub>g</sub> × peso_histórico + P<sub>g</sub> × peso_tamanho. H = participação do grupo de carteira no realizado do produto. P = participação no saldo do produto × peso_saldo + participação em associados (produto 1) × peso_associados, descontada a inadimplência do grupo (produto 15 ÷ produto 22), somando as carteiras do grupo na posição importada. Produto sem posição usa só os associados. Cada par de pesos soma 100%.</p>
        <label class="campo">Janela de histórico
          <select name="meses_historico">${[12, 15, 18, 21, 24].map((n) => `<option value="${n}"${n === ciclo.meses_historico ? ' selected' : ''}>${n} meses</option>`).join('')}</select>
        </label>
      </fieldset>

      <fieldset>
        <legend>Curva de sazonalidade</legend>
        <label class="opcao"><input type="radio" name="curva_sazonalidade" value="HISTORICA" ${ciclo.curva_sazonalidade === 'HISTORICA' ? 'checked' : ''}>
          <span><strong>Histórica</strong> — peso de cada mês igual à média do realizado do produto na agência naquele mês.</span></label>
        <label class="opcao"><input type="radio" name="curva_sazonalidade" value="LINEAR" ${ciclo.curva_sazonalidade === 'LINEAR' ? 'checked' : ''}>
          <span><strong>Linear</strong> — 1/12 da meta anual em cada mês.</span></label>
      </fieldset>

      <div class="aviso">Pesos, janela e curva afetam apenas sugestões geradas após a alteração. Para aplicá-los às distribuições em rascunho, use “Regerar distribuições em rascunho” (os ajustes dos gestores serão descartados).</div>

      <div class="form-acoes">
        <button type="button" class="btn btn-perigo-texto" id="pr-regerar">Regerar distribuições em rascunho</button>
        <button type="submit" class="btn btn-primario">Salvar parâmetros</button>
      </div>
    </form>
    <section class="cartao" id="pr-calendario"></section>`;

  const form = corpo.querySelector('#pr-form');
  const faixa = form.elements.peso_historico;
  faixa.addEventListener('input', () => {
    corpo.querySelector('#pr-ph').textContent = `${faixa.value}%`;
    corpo.querySelector('#pr-pt').textContent = `${100 - Number(faixa.value)}%`;
  });
  const faixaAssociados = form.elements.peso_associados;
  faixaAssociados.addEventListener('input', () => {
    corpo.querySelector('#pr-pa').textContent = `${faixaAssociados.value}%`;
    corpo.querySelector('#pr-ps').textContent = `${100 - Number(faixaAssociados.value)}%`;
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await put(`/api/ciclos/${ciclo.ano}`, {
        peso_historico: faixa.value,
        peso_associados: faixaAssociados.value,
        meses_historico: Number(form.elements.meses_historico.value),
        curva_sazonalidade: form.elements.curva_sazonalidade.value,
      });
      await ctx.recarregarCiclos();
      toast('Parâmetros salvos.', 'sucesso');
      ctx.renderizar();
    } catch (err) { erroToast(err); }
  });

  corpo.querySelector('#pr-regerar').addEventListener('click', async () => {
    const ok = await confirmar(`Todas as distribuições em rascunho do ciclo ${ciclo.ano} serão recalculadas com os parâmetros salvos. Ajustes manuais serão perdidos; agências enviadas ao GRD ou validadas não são afetadas.`,
      { titulo: 'Regerar distribuições', ok: 'Regerar', perigo: true });
    if (!ok) return;
    try {
      const r = await post(`/api/ciclos/${ciclo.ano}/regerar`);
      toast(`${r.regeradas} distribuição(ões) regerada(s).${r.falhas.length ? ` ${r.falhas.length} falha(s): ${r.falhas[0]}` : ''}`, r.falhas.length ? 'alerta' : 'sucesso');
    } catch (err) { erroToast(err); }
  });

  function novoCiclo() {
    modal({
      titulo: 'Novo ciclo de metas',
      largura: 420,
      montar(el, fechar) {
        const proximo = Math.max(...ciclos.map((c) => c.ano), new Date().getFullYear()) + 1;
        el.innerHTML = `<form id="nc" class="form-modal">
          <label class="campo">Ano<input name="ano" type="number" min="2000" max="2100" value="${proximo}" required></label>
          ${ciclos.length ? `<label class="campo">Copiar parâmetros de<select name="copiar_de">${ciclos.map((c) => `<option value="${c.ano}">${c.ano}</option>`).join('')}</select></label>` : ''}
          <p class="erro-form" hidden></p>
          <div class="modal-acoes"><button type="button" class="btn" data-cancelar>Cancelar</button><button class="btn btn-primario">Criar ciclo</button></div>
        </form>`;
        const f = el.querySelector('#nc');
        f.querySelector('[data-cancelar]').addEventListener('click', fechar);
        f.addEventListener('submit', async (e) => {
          e.preventDefault();
          try {
            const novo = await post('/api/ciclos', { ano: Number(f.elements.ano.value), copiar_de: f.elements.copiar_de?.value });
            fechar();
            ctx.ano = novo.ano;
            await ctx.recarregarCiclos();
            toast(`Ciclo ${novo.ano} criado.`, 'sucesso');
            ctx.renderizar();
          } catch (err) {
            const p = f.querySelector('.erro-form');
            p.hidden = false;
            p.textContent = err.message;
          }
        });
      },
    });
  }

  await telaCalendario(corpo.querySelector('#pr-calendario'), { ano: ciclo.ano, podeEditar: ctx.pode('parametros.editar') });
}
