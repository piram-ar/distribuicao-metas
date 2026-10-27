// Dados de exemplo: cooperativa com 2 agências (sob o mesmo GRD), 3 segmentos, 5 gerentes de negócio,
// 8 grupos de carteira, 15 carteiras (uma ainda sem grupo), 4 produtos, 24 meses de histórico
// (out/2024 a set/2026), posição em 30/09/2026 e metas da Matriz para o ciclo 2027.
// Gerador pseudoaleatório com semente fixa.
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { abrirBanco, transacao } from './db.js';
import { registrarVinculo } from './vinculos.js';
import { somarAnoMes } from '../shared/engine.js';

const TABELAS = [
  'distribuicao_mensal', 'distribuicao_itens', 'distribuicoes', 'fluxo_eventos', 'fluxo_filial', 'import_logs',
  'posicao_carteira', 'historico_movimentacao', 'metas_matriz', 'ciclos',
  'vinculos_carteira_grupo', 'vinculos_grupo_gerente', 'vinculos_filial_grd',
  'carteiras', 'grupos_carteira', 'gerentes', 'produtos', 'segmentos', 'filiais', 'grds',
];
// Início dos vínculos de exemplo: o começo do histórico importado.
const INICIO_VINCULOS = '2024-10-01';

export const ANO_CICLO_EXEMPLO = 2027;

export function bancoVazio(db) {
  return db.prepare('SELECT COUNT(*) AS n FROM filiais').get().n === 0;
}

function gerador(semente) {
  return () => {
    semente = (semente + 0x6d2b79f5) | 0;
    let t = Math.imul(semente ^ (semente >>> 15), 1 | semente);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Curvas sazonais de referência (Jan..Dez) por produto; o agro tem safra própria no crédito.
const SAZONALIDADE = {
  CRED: [0.85, 0.9, 1.1, 1.0, 1.0, 0.95, 1.0, 1.05, 1.0, 1.0, 1.1, 1.25],
  RDC: [1.3, 0.8, 0.9, 0.95, 0.9, 0.85, 0.9, 0.95, 0.9, 1.0, 1.15, 1.5],
  SEG: [0.8, 0.9, 1.0, 1.0, 1.1, 1.0, 0.95, 1.0, 1.05, 1.1, 1.1, 1.0],
  CONS: [0.9, 0.95, 1.05, 1.0, 1.0, 0.95, 1.0, 1.05, 1.0, 1.0, 1.05, 1.05],
};
const SAFRA_AGRO = [0.7, 0.7, 0.8, 0.9, 1.0, 1.1, 1.3, 1.4, 1.3, 1.1, 0.9, 0.8];

// Produção mensal por unidade de "tamanho" de carteira (centavos; seguro em apólices).
const BASE_MENSAL = {
  CRED: { PF: 38_000_000, PJ: 52_000_000, AG: 45_000_000 },
  RDC: { PF: 60_000_000, PJ: 90_000_000, AG: 140_000_000 },
  SEG: { PF: 22, PJ: 9, AG: 7 },
  CONS: { PF: 16_000_000, PJ: 12_000_000, AG: 21_000_000 },
};
const ASSOCIADOS = { PF: 900, PJ: 180, AG: 120 };
const VOLUME = { PF: 1_800_000_000, PJ: 2_500_000_000, AG: 4_000_000_000 };
const PREMIO_SEGURO = 54_000;

export function popularSeed(db) {
  const rnd = gerador(20270101);
  const entre = (a, b) => a + (b - a) * rnd();

  transacao(db, () => {
    db.exec('UPDATE usuarios SET grd_id = NULL');
    for (const t of TABELAS) db.exec(`DELETE FROM ${t}`);
    const inserir = (sql, ...params) => Number(db.prepare(sql).run(...params).lastInsertRowid);
    const vincular = (tipo, dono, alvo) => registrarVinculo(db, tipo, dono, alvo, { inicio: INICIO_VINCULOS, usuario: 'dados de exemplo' });

    const grdSql = 'INSERT INTO grds (matricula, nome, email) VALUES (?, ?, ?)';
    const grd = {
      OESTE: inserir(grdSql, '30101', 'Marcos Regional', 'marcos.regional@coop.exemplo'),
      NORTE: inserir(grdSql, '30102', 'Luciana Regional', 'luciana.regional@coop.exemplo'),
    };
    const filial = {
      F1: inserir('INSERT INTO filiais (codigo_filial, nome, cidade_uf, porte) VALUES (?, ?, ?, ?)', '0101', 'Agência Centro', 'Cascavel/PR', 'PORTE_V'),
      F2: inserir('INSERT INTO filiais (codigo_filial, nome, cidade_uf, porte) VALUES (?, ?, ?, ?)', '0102', 'Agência Vale Norte', 'Toledo/PR', 'PORTE_III'),
    };
    for (const f of Object.values(filial)) vincular('filial_grd', f, grd.OESTE);

    const seg = {
      PF: inserir('INSERT INTO segmentos (codigo, nome, descricao) VALUES (?, ?, ?)', 'PF-VAR', 'PF Varejo', 'Pessoas físicas com renda mensal até R$ 15 mil.'),
      PJ: inserir('INSERT INTO segmentos (codigo, nome, descricao) VALUES (?, ?, ?)', 'PJ-MIC', 'PJ Micro', 'Microempresas e MEIs com faturamento anual até R$ 360 mil.'),
      AG: inserir('INSERT INTO segmentos (codigo, nome, descricao) VALUES (?, ?, ?)', 'AGRO', 'Agronegócio', 'Produtores rurais e cooperados do agro.'),
    };
    const produtoSql = 'INSERT INTO produtos (codigo, nome, familia_produto, natureza_meta, unidade_medida) VALUES (?, ?, ?, ?, ?)';
    const prod = {
      CRED: inserir(produtoSql, 'CRED-PES', 'Crédito Pessoal', 'CREDITO', 'FLUXO_PRODUCAO', 'MONETARIO'),
      RDC: inserir(produtoSql, 'CAPT-RDC', 'Depósito a Prazo (RDC)', 'CAPTACAO', 'ESTOQUE_SALDO', 'MONETARIO'),
      SEG: inserir(produtoSql, 'SEG-VIDA', 'Seguro de Vida', 'SEGUROS', 'FLUXO_PRODUCAO', 'QUANTIDADE'),
      CONS: inserir(produtoSql, 'CONS-AUTO', 'Consórcio Auto', 'CONSORCIOS', 'FLUXO_PRODUCAO', 'MONETARIO'),
    };
    const gerenteSql = 'INSERT INTO gerentes (matricula, nome, email, filial_id, segmento_principal_id) VALUES (?, ?, ?, ?, ?)';
    const gn = {
      ANA: inserir(gerenteSql, '10234', 'Ana Ribeiro', 'ana.ribeiro@coop.exemplo', filial.F1, seg.PF),
      BRUNO: inserir(gerenteSql, '10457', 'Bruno Tavares', 'bruno.tavares@coop.exemplo', filial.F1, seg.PJ),
      CARLA: inserir(gerenteSql, '10589', 'Carla Menezes', 'carla.menezes@coop.exemplo', filial.F1, seg.AG),
      DIEGO: inserir(gerenteSql, '20113', 'Diego Farias', 'diego.farias@coop.exemplo', filial.F2, seg.PF),
      ELISA: inserir(gerenteSql, '20376', 'Elisa Kovalski', 'elisa.kovalski@coop.exemplo', filial.F2, seg.AG),
    };

    // O gerente de negócios atua sobre o grupo: [chave, nome, agência, segmento, gerente].
    const grupo = {};
    for (const [k, nome, f, s, g] of [
      ['F1PF', 'Varejo Urbano Centro', 'F1', 'PF', 'ANA'],
      ['F1UN', 'Varejo Universitário', 'F1', 'PF', 'BRUNO'],
      ['F1PJ', 'Empresas Centro', 'F1', 'PJ', 'BRUNO'],
      ['F1AG', 'Agro Centro', 'F1', 'AG', 'CARLA'],
      ['F2PF', 'Varejo Vale Norte', 'F2', 'PF', 'DIEGO'],
      ['F2PJ', 'Empresas Vale Norte', 'F2', 'PJ', 'DIEGO'],
      ['F2AI', 'Agroindústria Vale', 'F2', 'PJ', 'ELISA'],
      ['F2AG', 'Agro Vale Norte', 'F2', 'AG', 'ELISA'],
    ]) {
      grupo[k] = inserir('INSERT INTO grupos_carteira (nome, filial_id, segmento_id) VALUES (?, ?, ?)', nome, filial[f], seg[s]);
      vincular('grupo_gerente', grupo[k], gn[g]);
    }

    // [código, nome, grupo, segmento, agência, tamanho relativo]
    const definicoes = [
      ['C0101-01', 'Varejo Centro I', 'F1PF', 'PF', 'F1', 1.25],
      ['C0101-02', 'Varejo Centro II', 'F1PF', 'PF', 'F1', 0.95],
      ['C0101-03', 'Varejo Universitário', 'F1UN', 'PF', 'F1', 0.6],
      ['C0101-04', 'Micro Comércio', 'F1PJ', 'PJ', 'F1', 1.1],
      ['C0101-05', 'Micro Serviços', 'F1PJ', 'PJ', 'F1', 0.85],
      ['C0101-06', 'Agro Grãos', 'F1AG', 'AG', 'F1', 1.3],
      ['C0101-07', 'Agro Pecuária', 'F1AG', 'AG', 'F1', 0.8],
      ['C0101-08', 'Agro Integrados', 'F1AG', 'AG', 'F1', 0.55],
      ['C0102-01', 'Varejo Vale I', 'F2PF', 'PF', 'F2', 1.0],
      ['C0102-02', 'Varejo Vale II', 'F2PF', 'PF', 'F2', 0.75],
      ['C0102-03', 'Micro Vale', 'F2PJ', 'PJ', 'F2', 0.9],
      ['C0102-04', 'PJ Agroindústria', 'F2AI', 'PJ', 'F2', 0.7],
      ['C0102-05', 'Agro Vale Grãos', 'F2AG', 'AG', 'F2', 1.15],
      ['C0102-06', 'Agro Vale Leite', 'F2AG', 'AG', 'F2', 0.65],
    ];

    const inserirCarteira = db.prepare(`INSERT INTO carteiras
      (codigo_carteira, nome, filial_id, segmento_id, qtd_associados_ativos, potencial_financeiro_estimado)
      VALUES (?, ?, ?, ?, ?, ?)`);
    const inserirPosicao = db.prepare(`INSERT INTO posicao_carteira
      (data_base, carteira_id, segmento_id, qtd_associados, volume_carteira_atual, indice_inadimplencia) VALUES (?, ?, ?, ?, ?, ?)`);
    const inserirHistorico = db.prepare(`INSERT INTO historico_movimentacao
      (ano_mes, filial_id, carteira_id, produto_id, valor_realizado, quantidade_realizada) VALUES (?, ?, ?, ?, ?, ?)`);

    const primeiroMes = '2024-10';
    const ultimos12 = new Set(Array.from({ length: 12 }, (_, i) => somarAnoMes(primeiroMes, 12 + i)));
    const realizado12m = new Map(); // "agência|segmento|produto" → soma da métrica da meta

    for (const [codigo, nome, g, s, f, tamanho] of definicoes) {
      const associados = Math.round(ASSOCIADOS[s] * tamanho * entre(0.9, 1.1));
      const volume = Math.round((VOLUME[s] * tamanho * entre(0.85, 1.15)) / 100) * 100;
      const carteiraId = Number(inserirCarteira.run(codigo, nome, filial[f], seg[s], associados, Math.round(volume * 1.4)).lastInsertRowid);
      vincular('carteira_grupo', carteiraId, grupo[g]);
      inserirPosicao.run('2026-09-30', carteiraId, seg[s], associados, volume, Math.round(entre(0.005, 0.06) * 10000) / 10000);

      for (const p of Object.keys(prod)) {
        const desempenho = entre(0.75, 1.3); // diferencia histórico de tamanho
        for (let t = 0; t < 24; t++) {
          const anoMes = somarAnoMes(primeiroMes, t);
          const mes = Number(anoMes.slice(5)) - 1;
          const curva = SAZONALIDADE[p][mes] * (p === 'CRED' && s === 'AG' ? SAFRA_AGRO[mes] : 1);
          const fator = BASE_MENSAL[p][s] * tamanho * desempenho * curva * (1 + 0.007 * t);
          let valor;
          let quantidade = 0;
          if (p === 'SEG') {
            const apolices = Math.max(0, Math.round(fator * entre(0.7, 1.3)));
            quantidade = apolices * 100;
            valor = apolices * PREMIO_SEGURO;
          } else if (p === 'RDC') {
            valor = Math.round(fator * entre(-0.2, 1.6)); // variação líquida pode ser negativa
          } else {
            valor = Math.round(fator * entre(p === 'CONS' ? 0.6 : 0.85, p === 'CONS' ? 1.4 : 1.15));
          }
          inserirHistorico.run(anoMes, filial[f], carteiraId, prod[p], valor, quantidade);
          if (ultimos12.has(anoMes)) {
            const k = `${f}|${s}|${p}`;
            realizado12m.set(k, (realizado12m.get(k) || 0) + (p === 'SEG' ? quantidade : valor));
          }
        }
      }
    }

    // Carteira nova, cadastrada na agência e ainda não incluída em nenhum grupo.
    const nova = Number(inserirCarteira.run('C0101-09', 'Varejo Centro III', filial.F1, seg.PF, 310, 520_000_000).lastInsertRowid);
    inserirPosicao.run('2026-09-30', nova, seg.PF, 310, 380_000_000, 0.012);

    db.prepare(`INSERT INTO ciclos (ano, percentual_max_variacao_gn_bp, peso_historico_bp, peso_tamanho_carteira_bp, curva_sazonalidade, meses_historico, atualizado_em)
      VALUES (?, 1500, 6000, 4000, 'HISTORICA', 24, ?)`).run(ANO_CICLO_EXEMPLO, new Date().toISOString());

    const inserirMeta = db.prepare(`INSERT INTO metas_matriz (ano_ciclo, filial_id, segmento_id, produto_id, valor_meta_anual, importado_em)
      VALUES (?, ?, ?, ?, ?, ?)`);
    for (const f of Object.keys(filial)) {
      for (const s of Object.keys(seg)) {
        for (const p of Object.keys(prod)) {
          const base = realizado12m.get(`${f}|${s}|${p}`) || 0;
          const crescimento = entre(1.06, 1.15);
          const meta = p === 'SEG'
            ? Math.round((base * crescimento) / 100) * 100 // apólices inteiras
            : Math.round((Math.max(base, BASE_MENSAL[p][s] * 3) * crescimento) / 100_000) * 100_000; // R$ mil
          inserirMeta.run(ANO_CICLO_EXEMPLO, filial[f], seg[s], prod[p], meta, new Date().toISOString());
        }
      }
    }
  });
}

// Usuários para testar os perfis no login simulado (desenvolvimento). Os vínculos com agências e
// GRD são refeitos pelo código/matrícula, pois a recarga recria os cadastros.
const USUARIOS_EXEMPLO = [
  ['admin@exemplo.coop', 'Administrador (exemplo)', 'ADMINISTRADOR', [], null],
  ['master@exemplo.coop', 'Patrícia Planejamento (master)', 'PLANEJADOR_MASTER', [], null],
  ['grd@exemplo.coop', 'Marcos Regional (GRD 0101 e 0102)', 'GRD', [], '30101'],
  ['agencia.0101@exemplo.coop', 'Rafael Centro (agência 0101)', 'PLANEJADOR_AGENCIA', ['0101'], null],
  ['agencia.0102@exemplo.coop', 'Juliana Vale Norte (agência 0102)', 'PLANEJADOR_AGENCIA', ['0102'], null],
];

export function garantirUsuariosExemplo(db) {
  transacao(db, () => {
    for (const [login, nome, perfil, filiais, matriculaGrd] of USUARIOS_EXEMPLO) {
      let usuario = db.prepare('SELECT id, grd_id FROM usuarios WHERE login = ?').get(login);
      const grd = matriculaGrd ? db.prepare('SELECT id FROM grds WHERE matricula = ?').get(matriculaGrd) : null;
      if (!usuario) {
        const { lastInsertRowid } = db.prepare('INSERT INTO usuarios (login, nome, perfil, grd_id, criado_em) VALUES (?, ?, ?, ?, ?)')
          .run(login, nome, perfil, grd?.id ?? null, new Date().toISOString());
        usuario = { id: Number(lastInsertRowid) };
      } else if (grd && !usuario.grd_id) {
        db.prepare('UPDATE usuarios SET grd_id = ? WHERE id = ?').run(grd.id, usuario.id);
      }
      if (db.prepare('SELECT 1 FROM usuario_filiais WHERE usuario_id = ?').get(usuario.id)) continue;
      for (const codigo of filiais) {
        const filial = db.prepare('SELECT id FROM filiais WHERE codigo_filial = ?').get(codigo);
        if (filial) db.prepare('INSERT INTO usuario_filiais (usuario_id, filial_id) VALUES (?, ?)').run(usuario.id, filial.id);
      }
    }
  });
}

// Execução direta: `npm run seed` recria o banco com os dados de exemplo.
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { carregarConfig } = await import('./config.js');
  const { dbPath } = carregarConfig(raiz);
  popularSeed(abrirBanco(dbPath));
  console.log(`Banco ${dbPath} recriado com os dados de exemplo (ciclo 2027).`);
}
