# Identidade visual — uso interno

Arquivos tirados do "Manual de identidade verbal e visual" da Sicredi (fontes e iconografia), para uso exclusivo
desta aplicação interna da cooperativa. **Não redistribua**: a Calibri (Microsoft) e a Monitor Con Pro são fontes
licenciadas, e os ícones são material de marca. Eles estão no repositório por decisão do responsável pelo
projeto; se o repositório for público, a licença das fontes e o uso da marca são de responsabilidade dele.

| Pasta | Conteúdo | Uso na interface |
|---|---|---|
| `fontes/` | Exo 2 (400, 600, 700, normal e itálico) | Títulos (itálico no título da tela) e subtítulos |
| | Nunito (400, 700, normal e itálico) | Textos corridos, listas, tabelas e formulários |
| | Calibri (400, 700) | Scripts, comandos e conteúdo técnico; o navegador usa a instalada, se houver |
| | Monitor Con Pro (300, 500, 700) | Rodapé, classificação da informação, selos de situação e textos legais |
| `icones/` | Ícones de 24 px do manual (PNG verde, 100×100), renomeados pela função | Máscara CSS (`.icone .i-<nome>`): herdam a cor do texto nos dois temas |

Para trocar um ícone, copie o PNG de 24 px de `Icones/Ícones png/icones 24px - png verde` do manual com o mesmo
nome. Para usar um ícone novo, copie o PNG para esta pasta e crie a classe `.i-<nome>` em `public/styles.css`.
O manual não inclui o arquivo do logotipo, e ele não deve ser redesenhado: se a área de marketing fornecer o
arquivo oficial, ele pode substituir o ícone da lateral.
