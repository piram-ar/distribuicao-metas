#!/bin/bash
# Instala ou atualiza a Distribuição de Metas no Rocky Linux 9 (ou outro RHEL 9 com systemd).
# Execute como root, a partir da pasta extraída do pacote:
#
#   sudo bash deploy/instalar.sh --url https://metas.cooperativa.com.br     (primeira instalação, raiz do site)
#   sudo bash deploy/instalar.sh --url https://apps.cooperativa.com.br/metas (primeira instalação, em subpasta)
#   sudo bash deploy/instalar.sh                                            (atualização; prefira o metas-atualizar)
#
# Opções:
#   --url  <https://...>   endereço público (PUBLIC_URL) gravado no metas.env; pode terminar numa subpasta
#   --node <caminho>       executável do Node.js (padrão: runtime do pacote, /opt/nodejs/bin/node ou o node do PATH)
#
# O script é idempotente: pode ser executado de novo sem perder dados. Guia completo: docs/DEPLOY-LINUX.md
set -euo pipefail

APP=distribuicao-metas
PREFIXO=/opt/distribuicao-metas
DADOS=/var/lib/distribuicao-metas
CONF=/etc/distribuicao-metas
ENVFILE=$CONF/metas.env
USUARIO=metas
MANTER_VERSOES=3

PACOTE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
URL=""
NODE_BIN=""

msg() { printf '\n==> %s\n' "$*"; }
aviso() { printf 'AVISO: %s\n' "$*" >&2; }
falha() { printf '\nERRO: %s\n' "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --url) URL="${2:-}"; shift 2 ;;
    --node) NODE_BIN="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) falha "Opção desconhecida: $1 (use --help)" ;;
  esac
done

[ "$(id -u)" -eq 0 ] || falha "Execute como root: sudo bash $0"
[ -f "$PACOTE/app/server.js" ] || falha "Pacote incompleto: $PACOTE/app/server.js não encontrado."
command -v systemctl >/dev/null || falha "systemd não encontrado."
if [ -n "$URL" ]; then
  URL="${URL%/}"
  [[ "$URL" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~-]+)*$ ]] \
    || falha "--url deve ser https://nome-do-servidor ou https://nome-do-servidor/subpasta, ex.: https://metas.cooperativa.com.br"
fi

VERSAO=$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$PACOTE/app/package.json" | head -1)
[ -n "$VERSAO" ] || falha "Versão não encontrada em app/package.json."
msg "Distribuição de Metas $VERSAO"

# ------------------------------------------------------------------ Node.js
if [ -z "$NODE_BIN" ]; then
  RUNTIME=$(ls "$PACOTE"/runtime/node-v*-linux-x64.tar.xz 2>/dev/null | head -1 || true)
  if [ -n "$RUNTIME" ]; then
    NOME_NODE=$(basename "$RUNTIME" .tar.xz)
    if [ ! -x "/opt/$NOME_NODE/bin/node" ]; then
      msg "Instalando $NOME_NODE (incluído no pacote) em /opt/$NOME_NODE"
      tar -xJf "$RUNTIME" -C /opt --no-same-owner
    fi
    ln -sfn "/opt/$NOME_NODE" /opt/nodejs
    NODE_BIN=/opt/nodejs/bin/node
  elif [ -x /opt/nodejs/bin/node ]; then
    NODE_BIN=/opt/nodejs/bin/node
  else
    NODE_BIN=$(command -v node || true)
  fi
fi
[ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] \
  || falha "Node.js não encontrado. Instale o Node.js 22.13+ (docs/DEPLOY-LINUX.md, passo 2) ou informe --node /caminho/bin/node."
"$NODE_BIN" --disable-warning=ExperimentalWarning -e '
  const [maior, menor] = process.versions.node.split(".").map(Number);
  if (maior < 22 || (maior === 22 && menor < 13)) {
    console.error("Node.js " + process.versions.node + " é antigo: a aplicação exige 22.13 ou superior.");
    process.exit(1);
  }
  require("node:sqlite");' || falha "Node.js incompatível em $NODE_BIN."
msg "Node.js $("$NODE_BIN" --version) em $NODE_BIN"

# ------------------------------------------------------------------ Usuário de serviço e pastas
if ! id "$USUARIO" >/dev/null 2>&1; then
  msg "Criando o usuário de serviço $USUARIO (sem login)"
  useradd --system --user-group --home-dir "$DADOS" --no-create-home --shell /sbin/nologin --comment "Distribuicao de Metas" "$USUARIO"
fi
install -d -m 755 "$PREFIXO" "$PREFIXO/releases"
install -d -o "$USUARIO" -g "$USUARIO" -m 750 "$DADOS" "$DADOS/backups"
install -d -o root -g "$USUARIO" -m 750 "$CONF"

# ------------------------------------------------------------------ Variáveis de ambiente
if [ ! -f "$ENVFILE" ]; then
  install -o root -g "$USUARIO" -m 640 "$PACOTE/deploy/metas.env.exemplo" "$ENVFILE"
  msg "Criado $ENVFILE (a partir de metas.env.exemplo)"
fi
if [ -n "$URL" ]; then
  sed -i "s#^PUBLIC_URL=.*#PUBLIC_URL=$URL#" "$ENVFILE"
fi
chown root:"$USUARIO" "$ENVFILE"
chmod 640 "$ENVFILE"

ler_env() { sed -n "s/^$1=//p" "$ENVFILE" | tail -1 | tr -d '\r'; }
if ler_env PUBLIC_URL | grep -q 'exemplo\.coop\.br'; then
  falha "Defina o endereço público: execute de novo com --url https://nome-do-servidor ou edite PUBLIC_URL em $ENVFILE."
fi
if [ "$(ler_env DB_CLIENT)" = "mysql" ] && { ler_env DB_HOST | grep -q 'exemplo\.coop\.br' || [ "$(ler_env DB_PASSWORD)" = "troque-esta-senha" ]; }; then
  falha "Preencha a conexão com o MySQL em $ENVFILE (DB_HOST, DB_NAME, DB_USER, DB_PASSWORD; docs/MYSQL.md) e execute de novo."
fi
PORTA=$(ler_env PORT); PORTA=${PORTA:-3000}
# Subpasta do PUBLIC_URL ('' na raiz do site, '/metas' em https://apps.cooperativa.com.br/metas): a aplicação
# responde só dentro dela, inclusive na conferência de saúde abaixo.
BASE=$(ler_env PUBLIC_URL | sed -E 's#^[a-zA-Z]+://[^/]+##; s#/+$##')
CLIENTE=$(ler_env DB_CLIENT); CLIENTE=${CLIENTE:-sqlite}
DB=""
if [ "$CLIENTE" = "mysql" ]; then
  msg "Banco: MySQL em $(ler_env DB_HOST):$(ler_env DB_PORT)/$(ler_env DB_NAME) (as tabelas são criadas/atualizadas pela aplicação na subida)"
else
  DB=$(ler_env DB_PATH)
  case "$DB" in
    "$DADOS"/*) ;;
    *) aviso "DB_PATH ($DB) está fora de $DADOS: o serviço só tem permissão de escrita em $DADOS (ReadWritePaths)." ;;
  esac
fi

# ------------------------------------------------------------------ Aplicação
# Uma pasta por versão em releases/; o link "current" aponta para a ativa (volta rápida em caso de problema).
DESTINO="$PREFIXO/releases/$VERSAO"
ANTERIOR=$(readlink -f "$PREFIXO/current" 2>/dev/null || true)
msg "Copiando a aplicação para $DESTINO"
rm -rf "$DESTINO.novo"
cp -r "$PACOTE/app" "$DESTINO.novo"
chown -R root:root "$DESTINO.novo"
chmod -R u=rwX,go=rX "$DESTINO.novo"

if [ "$CLIENTE" = "mysql" ] && [ -n "$ANTERIOR" ]; then
  aviso "MySQL: confirme que o DBA tem um backup recente do schema antes de seguir (a nova versão pode atualizar as tabelas)."
fi
if [ -n "$DB" ] && [ -f "$DB" ]; then
  msg "Backup do banco antes da atualização"
  (cd / && runuser -u "$USUARIO" -- "$NODE_BIN" --disable-warning=ExperimentalWarning --env-file="$ENVFILE" \
    "$DESTINO.novo/src/backup.js" "$DADOS/backups" 30) || falha "Backup falhou: atualização interrompida (nada foi alterado)."
fi

systemctl stop "$APP" 2>/dev/null || true
rm -rf "$DESTINO"
mv "$DESTINO.novo" "$DESTINO"
ln -sfn "$DESTINO" "$PREFIXO/current"

# ------------------------------------------------------------------ systemd e metas-admin
msg "Instalando o serviço systemd, o backup diário, o metas-admin e o metas-atualizar"
for unidade in distribuicao-metas.service distribuicao-metas-backup.service distribuicao-metas-backup.timer; do
  sed "s#@NODE@#$NODE_BIN#g" "$PACOTE/deploy/$unidade" > "/etc/systemd/system/$unidade"
  chmod 644 "/etc/systemd/system/$unidade"
done
sed "s#@NODE@#$NODE_BIN#g" "$PACOTE/deploy/metas-admin" > /usr/local/bin/metas-admin
chmod 755 /usr/local/bin/metas-admin
install -m 755 "$PACOTE/deploy/metas-atualizar" /usr/local/bin/metas-atualizar
if command -v restorecon >/dev/null; then
  restorecon -RF "$PREFIXO" "$DADOS" "$CONF" /usr/local/bin/metas-admin /usr/local/bin/metas-atualizar /etc/systemd/system/distribuicao-metas* || true
fi
systemctl daemon-reload
if [ "$CLIENTE" = "mysql" ]; then
  # Com MySQL, o backup é do servidor de banco (rotina do DBA): o backup local do SQLite fica desligado.
  systemctl disable --now distribuicao-metas-backup.timer >/dev/null 2>&1 || true
else
  systemctl enable --now distribuicao-metas-backup.timer >/dev/null
fi
systemctl enable distribuicao-metas >/dev/null
systemctl start distribuicao-metas

msg "Aguardando a aplicação responder em http://127.0.0.1:$PORTA$BASE/"
OK=0
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$PORTA$BASE/api/saude" >/dev/null 2>&1; then OK=1; break; fi
  sleep 1
done
if [ "$OK" != 1 ]; then
  journalctl -u "$APP" -n 30 --no-pager || true
  VOLTA=""
  if [ -n "$ANTERIOR" ] && [ "$ANTERIOR" != "$DESTINO" ]; then
    VOLTA=" Para voltar à versão anterior: sudo ln -sfn $ANTERIOR $PREFIXO/current && sudo systemctl restart $APP (se o banco foi convertido, restaure também o backup: docs/DEPLOY-LINUX.md, seção 8)."
  fi
  falha "A aplicação não respondeu. Veja o log acima (journalctl -u $APP).$VOLTA"
fi

# Mantém as últimas $MANTER_VERSOES versões em releases/.
ls -1dt "$PREFIXO"/releases/*/ 2>/dev/null | tail -n +$((MANTER_VERSOES + 1)) | while read -r antiga; do
  [ "$(readlink -f "$antiga")" = "$DESTINO" ] || rm -rf "$antiga"
done

msg "Distribuição de Metas $VERSAO no ar em http://127.0.0.1:$PORTA$BASE/ ($(ler_env PUBLIC_URL) pelo Apache)"
cat <<FIM

Próximos passos (só na primeira instalação):
  1. Apache: copie $PACOTE/deploy/apache/distribuicao-metas.conf para /etc/httpd/conf.d/,
     ajuste nome e certificados e recarregue (docs/APACHE.md).
  2. SELinux: o Apache precisa de permissão para conectar ao Node (docs/APACHE.md, passo 4).
  3. Primeiro administrador:  sudo metas-admin criar-admin <login> <nome completo>
     A senha temporária aparece na tela; ela é trocada no primeiro login.

Operação: systemctl status $APP · journalctl -u $APP -f · backups: $([ "$CLIENTE" = "mysql" ] && echo "no servidor MySQL (DBA)" || echo "$DADOS/backups")
FIM
if command -v getsebool >/dev/null && getsebool httpd_can_network_connect 2>/dev/null | grep -q 'off$'; then
  aviso "SELinux: httpd_can_network_connect está desligado; o Apache não conseguirá repassar para o Node até o passo 2."
fi
