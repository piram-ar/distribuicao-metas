# Histórico do projeto

Registro das versões e das decisões tomadas, com o motivo. A memória técnica para quem for alterar o código
está no [CLAUDE.md](../CLAUDE.md).

## v1.2.0 — 26/10/2026 · Distribuição por grupo de carteira, GRD e histórico de vínculos

**Pedido:**
- modo de exibição claro, escuro ou padrão do sistema;
- porte das agências como Porte I a VI;
- cadastro de GRD (Gerente Regional de Desenvolvimento), com perfil de acesso às agências que gere, podendo
  ajustar os números ou só validar o lançado pela agência ou sugerido pelo modelo;
- no grupo de carteira, seleção das carteiras contempladas;
- gestão dos vínculos carteira → grupo → gerente de negócios com datas, para analisar no Power BI;
- hierarquia agência → segmento → grupo → carteira → associados → produtos, com distribuição e acompanhamento
  sempre no nível do grupo de carteira.

Entregue:
- A Mesa distribui a meta entre **grupos de carteira** (antes, entre carteiras); o gerente de negócios passou
  da carteira para o grupo. Histórico e tamanho do grupo = soma das carteiras dele.
- Cadastro de **GRD**, campo GRD e porte I–VI na agência, perfil **GRD** com escopo pelas agências sob gestão
  e botão **Agências** para transferi-las (promoção ou desligamento).
- **Fluxo de validação** em duas etapas: agência envia → GRD ajusta, valida ou devolve com motivo; o GRD
  também pode validar direto a sugestão; o planejamento reabre. Substitui a homologação da v1.1.
- **Histórico de vínculos** com vigência (carteira → grupo, grupo → gerente, agência → GRD), botão Histórico
  nos cadastros e coluna `data_vigencia` nas importações.
- Seleção das carteiras no formulário do grupo (carteiras cadastradas antes na agência).
- Tela **Exportar para Power BI** com 5 bases (vínculos, realizado mensal por grupo, metas mensais por grupo).
- Tema claro, escuro ou do sistema, aplicado também na tela de login.
- Migração automática de bancos 1.0/1.1 (ver INSTALACAO.md, 9.4). Testes: de 20 para 28.

Decisões:
| Decisão | Motivo |
|---|---|
| A agência aponta para o GRD (e não o GRD para uma lista de agências) | Cada agência tem um único GRD por vez; o vínculo com vigência fica na agência, o acesso do GRD é derivado (muda sozinho na transferência) e a troca em massa é feita pela tela do GRD |
| Validação em duas etapas (Rascunho → Enviada → Validada) | Escolha do usuário: registra separadamente quem distribuiu e quem conferiu; o GRD pode devolver com motivo |
| Realizado continua importado por carteira | Escolha do usuário: mantém o detalhe para o Power BI e permite remontar grupos sem reimportar |
| Sugestão usa a composição atual do grupo; o Power BI usa o vínculo vigente em cada mês | Para prever, vale quem está no grupo hoje; para avaliar desempenho no tempo, vale quem estava em cada mês |
| Vínculo vigente na tabela principal + tabela de histórico | Consultas do dia a dia simples e análise temporal completa; uma única função (`registrarVinculo`) mantém os dois coerentes |
| GRD com agências, gerente com grupos e grupo com carteiras não podem ser inativados | Força a transferência explícita (com data) no desligamento ou na promoção |
| Na migração, distribuições e homologações em andamento são descartadas e o porte fica em branco | A distribuição mudou de nível (carteira → grupo) e não há correspondência segura entre Pequeno/Médio/Grande e Porte I–VI |
| O código mantém `filial`; a interface diz "agência" | Evita uma migração de nomes em todo o banco e nos layouts de importação já usados |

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
