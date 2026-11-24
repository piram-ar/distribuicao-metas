import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { raiz } from './servidor-apoio.js';

// Conferências estáticas das telas (public/js), que não rodam no Node por dependerem do navegador.

test('interface: a tela não chama as próprias funções antes de declarar as constantes que elas usam', () => {
  // Uma tela é `export async function telaX(raiz, …) { … }`. As funções declaradas dentro dela existem desde o
  // início (hoisting), mas as constantes (`const f = () => …`) só a partir da própria linha. Um `await carregar()`
  // no meio do corpo, antes de uma dessas constantes, quebra com "can't access lexical declaration … before
  // initialization" quando o caminho percorrido a usa (v2.1.0: Cadastros aberto direto numa aba de cadastro).
  const pasta = path.join(raiz, 'public', 'js');
  let telas = 0;
  for (const nome of fs.readdirSync(pasta).filter((n) => n.endsWith('.js'))) {
    const linhas = fs.readFileSync(path.join(pasta, nome), 'utf8').split(/\r?\n/);
    for (let i = 0; i < linhas.length; i++) {
      if (!/^export async function tela\w*\(/.test(linhas[i])) continue;
      telas++;
      const fim = linhas.findIndex((l, j) => j > i && l === '}');
      const corpo = linhas.slice(i + 1, fim).map((texto, k) => ({ texto, n: i + k + 2 }));
      const doCorpo = corpo.filter((l) => /^ {2}\S/.test(l.texto)); // só o nível de cima da tela
      const funcoes = doCorpo.map((l) => l.texto.match(/^ {2}(?:async )?function (\w+)/)?.[1]).filter(Boolean);
      const chamaFuncaoLocal = (texto) => /\bawait\b/.test(texto) && funcoes.some((f) => new RegExp(`\\b${f}\\(`).test(texto));
      const primeira = doCorpo.find((l) => chamaFuncaoLocal(l.texto));
      if (!primeira) continue;
      const depois = doCorpo.filter((l) => l.n > primeira.n && /^ {2}const \w+ = (?:async )?(?:\(|\w+ =>|function)/.test(l.texto));
      assert.deepEqual(depois.map((l) => `${nome}:${l.n}`), [],
        `${nome}:${primeira.n} chama uma função da tela antes de declarar estas constantes; mova a chamada para o fim`);
    }
  }
  assert.ok(telas >= 8, `só ${telas} telas encontradas: o padrão de declaração mudou?`);
});
