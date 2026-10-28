# Apache: Distribuição de Metas numa SUBPASTA de um nome já publicado (ex.: https://apps.exemplo.coop.br/metas),
# dividindo o VirtualHost com outros sistemas. Para um nome próprio na raiz, use distribuicao-metas.conf.
#
# Instalação (a extensão .inc evita que o conf.d carregue o arquivo fora do VirtualHost):
#   sudo cp deploy/apache/distribuicao-metas-subpasta.inc /etc/httpd/conf.d/
#   e, dentro do <VirtualHost *:443> existente desse nome, ANTES de qualquer "ProxyPass /" de outro sistema:
#       Include conf.d/distribuicao-metas-subpasta.inc
#
# Troque /metas pela subpasta escolhida: deve ser a mesma do PUBLIC_URL no metas.env
# (PUBLIC_URL=https://apps.exemplo.coop.br/metas). O caminho é repassado inteiro ao Node, que responde só dentro
# dele; a porta 3000 é a do PORT no metas.env. Passo a passo: docs/APACHE.md

# /metas sem a barra final vai para /metas/ (assim o Apache não repassa /metas-outro-sistema).
RedirectMatch 301 ^/metas$ /metas/

# Importações grandes (até 50 MB) e geração de sugestões podem levar alguns minutos (timeout=300).
ProxyPass        /metas/ http://127.0.0.1:3000/metas/ retry=0 timeout=300
ProxyPassReverse /metas/ http://127.0.0.1:3000/metas/

<Location /metas/>
    # O mod_proxy já acrescenta X-Forwarded-For (IP do usuário, usado na auditoria com TRUST_PROXY=true).
    RequestHeader set X-Forwarded-Proto "https"
    # Mesmo limite de corpo da aplicação (50 MB).
    LimitRequestBody 52428800
</Location>
