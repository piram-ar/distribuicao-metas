# Apache como proxy reverso HTTPS

O Apache (httpd) recebe os acessos em HTTPS, cuida do certificado e repassa tudo para o Node.js, que escuta só em
`127.0.0.1:3000`. A aplicação não precisa de nenhum módulo além do proxy, e o Apache não serve arquivos dela.
Modelo pronto: `deploy/apache/distribuicao-metas.conf` (no pacote).

> A aplicação precisa ficar na **raiz** de um nome próprio (ex.: `https://metas.cooperativa.com.br/`). Ela não
> funciona em subpasta (`https://intranet.cooperativa.com.br/metas/`), porque usa caminhos absolutos (`/api`,
> `/auth`). Se o servidor já atende outros sites, crie um nome DNS novo e um `VirtualHost` próprio.

## 1. Módulos

```bash
sudo dnf install -y httpd mod_ssl
httpd -M 2>/dev/null | grep -E 'ssl|proxy_module|proxy_http|headers'
```

Devem aparecer `ssl_module`, `proxy_module`, `proxy_http_module` e `headers_module`. No Rocky Linux, os módulos
de proxy e headers já vêm habilitados no httpd (`/etc/httpd/conf.modules.d/00-proxy.conf` e `00-base.conf`).

## 2. Certificado

Peça à TI um certificado para o nome do sistema (da autoridade certificadora interna ou pública) e instale:

```bash
sudo install -m 644 metas.cooperativa.com.br.crt       /etc/pki/tls/certs/
sudo install -m 600 metas.cooperativa.com.br.key       /etc/pki/tls/private/
sudo install -m 644 metas.cooperativa.com.br-cadeia.crt /etc/pki/tls/certs/     # se houver cadeia intermediária
sudo restorecon -RF /etc/pki/tls
```

Se o certificado veio em `.pfx` (formato do Windows), converta antes:

```bash
openssl pkcs12 -in certificado.pfx -clcerts -nokeys -out metas.cooperativa.com.br.crt
openssl pkcs12 -in certificado.pfx -nocerts -nodes  -out metas.cooperativa.com.br.key
openssl pkcs12 -in certificado.pfx -cacerts -nokeys -out metas.cooperativa.com.br-cadeia.crt
```

O `openssl` pede a senha do `.pfx` de forma interativa: não a coloque na linha de comando. Apague o `.pfx` e
os arquivos intermediários do diretório de trabalho depois.

## 3. VirtualHost

```bash
sudo cp deploy/apache/distribuicao-metas.conf /etc/httpd/conf.d/
sudo vi /etc/httpd/conf.d/distribuicao-metas.conf
```

Troque todas as ocorrências de `metas.exemplo.coop.br` pelo nome real (inclusive nos nomes dos arquivos de certificado, se for o caso). Pontos do modelo:

| Diretiva | Por quê |
|---|---|
| `ProxyPass / http://127.0.0.1:3000/` | Repassa tudo ao Node. A porta deve ser a mesma do `PORT` no `metas.env`. |
| `ProxyPreserveHost On` | Mantém o nome original na requisição. |
| `RequestHeader set X-Forwarded-Proto "https"` | Informa que o acesso original foi HTTPS. |
| `X-Forwarded-For` (automático do mod_proxy) | IP real do usuário, registrado na auditoria com `TRUST_PROXY=true`. |
| `ProxyTimeout 300` | Importações grandes e geração de sugestões podem demorar. |
| `LimitRequestBody 52428800` | Mesmo limite de 50 MB da aplicação para importações. |
| `<VirtualHost *:80>` com `Redirect` | Todo acesso HTTP vai para HTTPS (o cookie de sessão só trafega em HTTPS). |

Os cabeçalhos de segurança (HSTS, CSP, X-Frame-Options, X-Content-Type-Options, Referrer-Policy) são enviados
pela própria aplicação; não é preciso repeti-los no Apache.

Se o servidor já tem um `ssl.conf` com um `VirtualHost _default_:443`, ele continua atendendo os outros nomes;
o nosso `VirtualHost` responde só pelo `ServerName` configurado.

## 4. SELinux

O Rocky Linux vem com SELinux em modo `enforcing`, que por padrão impede o Apache de abrir conexões de rede,
inclusive para o Node em `127.0.0.1:3000`. Sem a liberação, o navegador mostra **503** e o log do Apache diz
`(13)Permission denied: AH00957: http: attempt to connect to 127.0.0.1:3000 failed`.

Opção recomendada, a liberação padrão para proxy reverso:

```bash
getsebool httpd_can_network_connect          # off = bloqueado
sudo setsebool -P httpd_can_network_connect 1
```

Opção mais restrita, que libera só a porta do Node como porta web:

```bash
sudo dnf install -y policycoreutils-python-utils
sudo semanage port -a -t http_port_t -p tcp 3000     # se a porta já tiver outro tipo, use -m em vez de -a
```

Não desligue o SELinux (`setenforce 0`) para resolver o 503.

## 5. Firewall

Só as portas do Apache precisam ficar abertas; a 3000 continua fechada (o Node escuta apenas em `127.0.0.1`):

```bash
sudo firewall-cmd --permanent --add-service=https --add-service=http
sudo firewall-cmd --reload
```

## 6. Ativar e testar

```bash
sudo apachectl configtest          # Syntax OK
sudo systemctl enable --now httpd
sudo systemctl reload httpd
curl -s -D - -o /dev/null https://metas.cooperativa.com.br/auth/login   # HTTP/1.1 200, com Strict-Transport-Security
curl -s  https://metas.cooperativa.com.br/api/saude                # {"ok":true,...}
curl -sI http://metas.cooperativa.com.br/ | head -3                # 301 para https://
```

Se o certificado é de uma autoridade interna e o `curl` reclamar, teste com `curl --cacert cadeia.crt ...` ou
pelo navegador de uma estação da rede.

## 7. Problemas comuns

| Sintoma | Onde olhar | Solução |
|---|---|---|
| 503 Service Unavailable | `/var/log/httpd/distribuicao-metas-error.log` | `Permission denied` → passo 4 (SELinux). `Connection refused` → o Node está parado: `systemctl status distribuicao-metas`. |
| 502 / Proxy Error após alguns minutos | log de erro do Apache (timeout) | Aumente `ProxyTimeout` e confira o log da aplicação (`journalctl -u distribuicao-metas`). |
| 413 Request Entity Too Large na importação | arquivo maior que 50 MB | Divida o arquivo. |
| Abre o site padrão do Apache ou outro site | `ServerName` diferente do nome acessado | Acerte o `ServerName` e o DNS; `httpd -S` lista os VirtualHosts. |
| Login não "segura" a sessão | Acesso por HTTP ou por um nome diferente do `PUBLIC_URL` | Use o endereço exato do `PUBLIC_URL`. |
| Bloqueios do SELinux | `sudo ausearch -m avc -ts recent` | Use a liberação do passo 4. |
