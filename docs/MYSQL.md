# Banco de dados MySQL (produção)

Em produção a Distribuição de Metas usa um **MySQL 8.0** em servidor próprio, separado do servidor da aplicação.
A divisão de responsabilidades é:

| Quem | Faz |
|---|---|
| DBA | Cria o schema vazio e o usuário da aplicação, libera a rede e o TLS e cuida do backup |
| Aplicação | Na subida, cria as tabelas, índices e chaves estrangeiras que faltam e registra a versão do esquema em `metas_esquema`. Nas atualizações, aplica as migrações da versão nova |
| TI do servidor da aplicação | Preenche as variáveis `DB_*` no `metas.env` (docs/VARIAVEIS-AMBIENTE.md) |

Em desenvolvimento e nos testes continua sendo usado o SQLite (`DB_CLIENT=sqlite`, padrão), sem servidor de banco.

## 1. Requisitos do servidor MySQL

- **MySQL 8.0.16 ou superior**, homologado na 8.0.46. A partir da 8.0.16 as restrições `CHECK` são aplicadas.
  MariaDB não é suportado.
- InnoDB (padrão), `utf8mb4`.
- Porta 3306 (ou outra) acessível **a partir do servidor da aplicação**.
- Não é preciso mudar nenhuma configuração global do servidor. A aplicação ajusta a própria sessão a cada
  conexão: modo SQL estrito, `PIPES_AS_CONCAT`, fuso UTC e colação `utf8mb4_0900_as_ci`.

## 2. Schema e usuário (DBA)

Troque `10.0.0.20` pelo IP do servidor da aplicação e gere uma senha forte, de 24 caracteres ou mais. A senha
não deve aparecer no histórico do shell; use o cliente `mysql` interativo.

```sql
CREATE DATABASE distribuicao_metas CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci;

CREATE USER 'metas_app'@'10.0.0.20' IDENTIFIED BY '<senha forte>' REQUIRE SSL;

GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES, DROP
  ON distribuicao_metas.* TO 'metas_app'@'10.0.0.20';
```

O que cada permissão permite:
- `SELECT`, `INSERT`, `UPDATE` e `DELETE`: uso normal da aplicação.
- `CREATE`, `INDEX` e `REFERENCES`: criar as tabelas, os índices e as chaves estrangeiras na primeira subida.
- `ALTER` e `DROP`: migrações de versões futuras, só dentro do schema `distribuicao_metas`.

Nenhuma permissão global (`*.*`) é necessária.

- Sem TLS na rede interna, retire o `REQUIRE SSL` e use `DB_SSL=false`. Não é recomendado: as senhas dos usuários
  da aplicação trafegam como hash, mas os dados de metas e o login do banco iriam em texto aberto.
- O schema deve começar **vazio**. A aplicação cria as tabelas e se recusa a abrir um schema com versão de
  esquema mais nova que a dela.

## 3. TLS

O MySQL 8.0 já vem com TLS ligado e com um certificado autoassinado gerado na instalação (`ca.pem` na pasta de
dados). A aplicação confere o certificado do servidor. Para isso, informe a CA que o assinou:

1. O DBA entrega o `ca.pem` (o da pasta de dados ou o da CA interna que assinou o certificado do MySQL).
2. No servidor da aplicação:

   ```bash
   sudo install -o root -g metas -m 640 ca.pem /etc/distribuicao-metas/mysql-ca.pem
   ```

3. No `metas.env`: `DB_SSL=true` e `DB_SSL_CA=/etc/distribuicao-metas/mysql-ca.pem`.

Níveis de verificação (`DB_SSL_VERIFY`):

| Valor | Confere | Quando usar |
|---|---|---|
| `true` (padrão) | A cadeia (CA) e o nome em `DB_HOST`, que precisa constar no certificado | Certificado emitido pela CA interna com o nome DNS do MySQL (recomendado) |
| `ca` | Só a cadeia | Certificado gerado automaticamente pelo MySQL: a CA (`ca.pem` da pasta de dados) é exclusiva daquele servidor, mas o certificado não traz o nome DNS |
| `false` | Nada (só cifra) | Provisório; não protege contra um servidor falso na rede |

Se a verificação falhar, o log diz o motivo: CA desconhecida (falta `DB_SSL_CA`) ou nome fora do certificado.

## 4. Rede

- No servidor MySQL, libere a porta 3306 **só para o IP do servidor da aplicação**:

  ```bash
  sudo firewall-cmd --permanent --add-rich-rule='rule family=ipv4 source address=10.0.0.20 port port=3306 protocol=tcp accept'
  sudo firewall-cmd --reload
  ```

- Teste a conexão a partir do servidor da aplicação:

  ```bash
  timeout 3 bash -c '</dev/tcp/mysql.cooperativa.local/3306' && echo porta-aberta
  ```

- No servidor da aplicação não há nada a liberar no SELinux: a regra do Apache (`httpd_can_network_connect`) vale
  só para o Apache, e o serviço da aplicação pode abrir conexões de saída.

## 5. Configurar a aplicação

No `/etc/distribuicao-metas/metas.env`:

```
DB_CLIENT=mysql
DB_HOST=mysql.cooperativa.local
DB_PORT=3306
DB_NAME=distribuicao_metas
DB_USER=metas_app
DB_PASSWORD=<senha forte>
DB_SSL=true
DB_SSL_CA=/etc/distribuicao-metas/mysql-ca.pem
DB_POOL_SIZE=10
```

Para não deixar a senha no `metas.env`, ela pode ficar num arquivo próprio:

```bash
sudo install -o root -g metas -m 640 /dev/null /etc/distribuicao-metas/db-senha
sudo vi /etc/distribuicao-metas/db-senha
```

Grave só a senha no arquivo e troque `DB_PASSWORD` por `DB_PASSWORD_FILE=/etc/distribuicao-metas/db-senha`.

Depois: `sudo systemctl restart distribuicao-metas` (ou rode o `instalar.sh`). Na primeira subida, o log mostra:

```
Tabelas criadas no MySQL (esquema versão 1).
Ambiente: production · banco de dados: mysql://metas_app@mysql.cooperativa.local:3306/distribuicao_metas (TLS)
```

Em seguida, crie o primeiro administrador: `sudo metas-admin criar-admin <login> "<nome>"`.

### Mensagens de erro na subida

| Mensagem (`journalctl -u distribuicao-metas`) | Causa | Solução |
|---|---|---|
| `conexão recusada` / `tempo esgotado` | Porta fechada ou MySQL parado | Firewall do MySQL (seção 4) e `systemctl status mysqld` no servidor de banco |
| `acesso negado para metas_app` | Senha errada, usuário criado para outro host ou usuário com `REQUIRE SSL` e `DB_SSL=false` | Confira `DB_PASSWORD`, o `'metas_app'@'<ip>'` do `CREATE USER` e o `DB_SSL` |
| `o schema "…" não existe ou o usuário … não tem acesso a ele` | Schema não criado ou sem `GRANT` para o usuário | Seção 2 |
| `não tem permissão para criar ou alterar tabelas` | `GRANT` incompleto | Seção 2 |
| `o certificado do MySQL não é de uma autoridade conhecida` | `DB_SSL_CA` não informado ou com a CA errada | Seção 3 |
| `o nome "…" não consta no certificado do MySQL` | `DB_HOST` diferente do nome do certificado | Use o nome do certificado ou `DB_SSL_VERIFY=ca` (seção 3) |
| `MySQL x.y não suportado` | Versão anterior à 8.0.16 | Atualize o MySQL |
| `versão de esquema … mais nova que a desta aplicação` | Aplicação mais antiga que o banco | Instale a versão atual da aplicação |

## 6. Levar dados existentes para o MySQL

Para levar um banco SQLite (a instalação Windows, um servidor de homologação ou o `data/metas.db` de
desenvolvimento) para o MySQL **vazio**:

```bash
sudo systemctl stop distribuicao-metas
sudo metas-admin importar-sqlite /caminho/metas.db
sudo systemctl start distribuicao-metas
```

O comando:
- copia todas as tabelas com os mesmos ids, numa única transação: se falhar, nada fica gravado;
- deixa o arquivo de origem intacto (trabalha numa cópia; bancos de versões antigas são convertidos nessa cópia);
- não leva as sessões abertas;
- registra a cópia na auditoria (`COPIA_SQLITE_MYSQL`).

Usuários que entravam pelo Entra ID chegam sem senha: use `metas-admin redefinir-senha <login>` ou o botão **Nova
senha**.

## 7. Backup e restauração

Com MySQL, o backup é feito no servidor de banco. O backup diário local da aplicação, que vale só para o SQLite,
é desligado pelo instalador. Sugestão para o DBA:

```bash
mysqldump --single-transaction --routines --triggers --set-gtid-purged=OFF \
  -u backup -p distribuicao_metas | gzip > distribuicao_metas-$(date +%F).sql.gz
```

`--single-transaction` gera uma cópia consistente sem bloquear a aplicação. Antes de atualizar a aplicação para
uma versão nova, confirme que há um backup recente: a versão nova pode alterar tabelas na primeira subida.

Restauração: pare a aplicação, restaure o dump no schema e inicie a aplicação.

```bash
gunzip < arquivo.sql.gz | mysql -u root -p distribuicao_metas
```

## 8. Desempenho

- O pool usa até `DB_POOL_SIZE` conexões (padrão 10); confira o `max_connections` do servidor.
- As cargas (histórico, metas, posição) são gravadas em lotes de 500 linhas por comando, o que reduz as idas ao
  servidor de banco.
- Latência de rede entre os servidores pesa no Painel com muitas agências, que faz várias consultas por agência.
  Mantenha os dois servidores na mesma rede/datacenter.
