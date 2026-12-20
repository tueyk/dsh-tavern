#!/usr/bin/env bash
# Install/update the dsht-sync service files on a Debian/Ubuntu-like VPS (run as root).
# Paths, user, service name, listen address/port and base path can be overridden with
# DSHT_SYNC_* environment variables; defaults are generic installation defaults.
# It does not edit nginx; include deploy/nginx-cloud-save.conf in the existing HTTPS server.
set -euo pipefail

HERE=$(cd -- "$(dirname -- "$0")/.." && pwd)

SERVICE_NAME=${DSHT_SYNC_SERVICE_NAME:-dsht-sync}
PREFIX=${DSHT_SYNC_PREFIX:-/opt/dsht-sync}
APP=${DSHT_SYNC_APP_DIR:-$PREFIX/app}
CONF_DIR=${DSHT_SYNC_CONFIG_DIR:-/etc/dsht-sync}
CONF=${DSHT_SYNC_CONFIG_FILE:-$CONF_DIR/config.json}
DATA=${DSHT_SYNC_DATA_DIR:-/var/lib/dsht-sync}
INIT=${DSHT_SYNC_INIT_PATH:-/usr/local/sbin/dsht-sync-init}
SERVICE_USER=${DSHT_SYNC_USER:-dshtsync}
LISTEN_HOST=${DSHT_SYNC_LISTEN_HOST:-127.0.0.1}
LISTEN_PORT=${DSHT_SYNC_LISTEN_PORT:-9451}
BASE_PATH=${DSHT_SYNC_BASE_PATH:-/cloud-save}
PYTHON_BIN=${DSHT_SYNC_PYTHON:-$(command -v python3 || true)}
UNIT_DIR=${DSHT_SYNC_UNIT_DIR:-/etc/systemd/system}
UNIT=${UNIT_DIR}/${SERVICE_NAME}.service

if [ "$(id -u)" != 0 ]; then
  echo "install.sh must run as root" >&2
  exit 1
fi
if [ -z "$PYTHON_BIN" ] || [ ! -x "$PYTHON_BIN" ]; then
  echo "python3 is required (or set DSHT_SYNC_PYTHON)" >&2
  exit 1
fi

if ! getent group "$SERVICE_USER" >/dev/null 2>&1; then
  groupadd --system "$SERVICE_USER"
fi
if ! id "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --gid "$SERVICE_USER" --home-dir "$DATA" --shell /usr/sbin/nologin "$SERVICE_USER"
fi

install -d -m 0755 "$PREFIX" "$APP"
rm -rf "$APP/dsht_sync"
cp -a "$HERE/dsht_sync" "$APP/dsht_sync"
chown -R root:root "$APP"
chmod -R u=rwX,go=rX "$APP"
install -m 0755 "$HERE/tools/dsht-sync-init" "$INIT"
install -d -m 0750 -o root -g "$SERVICE_USER" "$CONF_DIR"
install -d -m 0700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$DATA"

if [ ! -f "$CONF" ]; then
  "$INIT" --config "$CONF" --data-dir "$DATA" \
    --host "$LISTEN_HOST" --port "$LISTEN_PORT" --base-path "$BASE_PATH"
  chgrp "$SERVICE_USER" "$CONF"
  chmod 0640 "$CONF"
else
  chgrp "$SERVICE_USER" "$CONF" 2>/dev/null || true
  chmod 0640 "$CONF" 2>/dev/null || true
  echo "保留已有配置 $CONF（不会重新显示或轮换访问令牌）"
fi

sed_escape() {
  printf '%s' "$1" | sed -e 's/[\\&|]/\\&/g'
}
esc_user=$(sed_escape "$SERVICE_USER")
esc_app=$(sed_escape "$APP")
esc_python=$(sed_escape "$PYTHON_BIN")
esc_conf=$(sed_escape "$CONF")
esc_data=$(sed_escape "$DATA")

tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
sed \
  -e "s|@SERVICE_USER@|$esc_user|g" \
  -e "s|@APP_DIR@|$esc_app|g" \
  -e "s|@PYTHON_BIN@|$esc_python|g" \
  -e "s|@CONF_FILE@|$esc_conf|g" \
  -e "s|@DATA_DIR@|$esc_data|g" \
  "$HERE/deploy/dsht-sync.service.in" > "$tmp"
install -d -m 0755 "$UNIT_DIR"
install -m 0644 "$tmp" "$UNIT"

systemctl daemon-reload
systemctl enable "${SERVICE_NAME}.service"
systemctl restart "${SERVICE_NAME}.service"
sleep 1
systemctl --no-pager --full status "${SERVICE_NAME}.service" || true
echo
echo "下一步：把 $HERE/deploy/nginx-cloud-save.conf 中的 upstream 与路径改成与 $CONF 一致，加入现有 HTTPS server 后执行 nginx -t 并 reload。"
