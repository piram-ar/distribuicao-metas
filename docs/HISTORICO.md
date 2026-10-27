# Histórico do projeto

Registro das versões e das decisões tomadas, com o motivo. A memória técnica para quem for alterar o código
está no [CLAUDE.md](../CLAUDE.md).

## v1.1.0 — 26/10/2026 · Acesso por perfil e login pelo Microsoft Entra ID

**Pedido:** regras de acesso para três perfis, usando o login corporativo da cooperativa (Microsoft), ajustando
a aplicação publicada no servidor e o instalador.

Entregue:
- Login pelo Microsoft Entra ID (OpenID Connect com PKCE); MFA e Acesso Condicional da cooperativa continuam
  valendo, e a senha nunca passa pela aplicação.
- Perfis Administrador, Planejador master e Planejador agência, verificados pelo servidor em cada rota.
- Tela **Usuários e acessos**: cadastro de usuários, matriz de perfis e consulta da auditoria.
- Auditoria de logins, acessos negados e de toda alteração; a homologação registra quem homologou e as cargas
  registram o usuário.
- Instalador com parâmetros do Entra ID, HTTPS com certificado `.pfx`, proxy de saída e `config.json` protegido.
- Modo de login simulado para desenvolvimento local (usuários de exemplo de cada perfil).

Decisões:
| Decisão | Motivo |
|---|---|
| Entra ID (e não AD local/LDAP) | A cooperativa usa Microsoft 365; evita expor o AD e herda MFA |
| Perfil cadastrado na aplicação (e não por grupos do Entra) | O planejador master/administrador gerencia sem depender da TI para cada mudança |
| Planejador agência vê só as próprias filiais | Pedido do usuário |
| Master não edita a Mesa; agência não reabre homologação | Separação de funções: quem distribui não reabre o que homologou. Ajustável em `MATRIZ` (`src/acesso.js`) |
| Usuário que já acessou não pode ser excluído, só inativado | Preservar o histórico da auditoria |
| Sempre um administrador ativo | Ninguém perde o acesso à gestão |

## v1.0.0 — 25/10/2026 · Primeira versão

Entregue a partir da especificação "Sistema de Desdobramento e Distribuição de Metas":
- Cadastros com integridade referencial e inativação lógica: Filiais, Segmentos, Gerentes, Grupos de Carteira,
  Carteiras e Produtos.
- Importação CSV/XLSX de Metas da Matriz, Histórico e Posição da Carteira, com mapeamento de colunas,
  validação simulada e log de erros por linha.
- Importação CSV/XLSX em todas as telas de cadastro, com modelos para download (pedido posterior do usuário).
- Parâmetros: alçada, pesos de histórico e tamanho, curva de sazonalidade.
- Motor de sugestão com arredondamento pelos maiores restos; Mesa de Distribuição com validação de alçada,
  conciliação soma zero, "Redistribuir diferença proporcionalmente" e homologação.
- Pacote de instalação para Windows Server (tarefa agendada, backup, desinstalação) e guia `INSTALACAO.md`.

Decisões:
| Decisão | Motivo |
|---|---|
| Node.js + SQLite embutido, sem dependências npm | Instalação simples na VM: só o Node.js; nada a baixar do npm |
| Valores inteiros ×100 e `BigInt` na alçada | Precisão decimal exata exigida pela especificação |
| Motor compartilhado entre navegador e servidor | Mesma regra validada na tela e ao gravar |
| SheetJS embutido em `public/vendor` | Funcionar em rede sem internet |
| `npm.cmd` / `iniciar-local.cmd` | A política de execução do PowerShell bloqueia `npm.ps1`; não alteramos a política da máquina |

## Publicação

- 26/10/2026 — Código publicado em <https://github.com/piram-ar/distribuicao-metas> (público) e pacote v1.1.0
  disponível na Release `v1.1.0`, para download direto no servidor (o e-mail corporativo bloqueia `.zip`).
