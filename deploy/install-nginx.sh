#!/usr/bin/env bash
# Sets up Provyn on a server that already hosts other sites behind nginx (AlmaLinux, docker, node 22, certbot).
# Touches only Provyn's own files: /etc/nginx/conf.d/$DOMAIN.conf, /etc/nginx/provyn.conf, provyn.service, user provyn.
# Safe to re-run: a run after DNS resolves adds HTTPS.
#   DOMAIN=provynagent.com bash /opt/provyn/deploy/install-nginx.sh
set -euo pipefail
: "${DOMAIN:?set DOMAIN}"
REPO_DIR=/opt/provyn PORT=${PORT:-8830} DATA=/var/lib/provyn
WEBROOT=/var/www/$DOMAIN CONF=/etc/nginx/conf.d/$DOMAIN.conf INC=/etc/nginx/provyn.conf
CERT=/etc/letsencrypt/live/$DOMAIN/fullchain.pem

line=$(ss -ltnp "sport = :$PORT" | tail -n +2)
if [ -n "$line" ]; then pid=$(systemctl show -p MainPID --value provyn 2>/dev/null || echo 0)
  { [ "$pid" != 0 ] && grep -q "pid=$pid," <<<"$line"; } || { echo "port $PORT is used by something else; set PORT" >&2; exit 1; }; fi

id provyn >/dev/null 2>&1 || useradd --system --home $DATA --create-home --shell /sbin/nologin provyn
usermod -aG docker provyn
install -d -o provyn -g provyn -m 0700 $DATA
chown -R root:root "$REPO_DIR" && chmod -R go-w "$REPO_DIR" && chmod -R a+rX "$REPO_DIR"
(cd "$REPO_DIR/server" && npm ci --omit=dev --no-audit --no-fund --loglevel=error)
for img in python:3.12-slim node:22-slim; do docker image inspect "$img" >/dev/null 2>&1 || docker pull -q "$img"; done

cat > /etc/systemd/system/provyn.service <<UNIT
[Unit]
Description=Provyn node (verifiable agent market, web + /v1)
After=network-online.target docker.service
Wants=docker.service
[Service]
User=provyn
Group=provyn
SupplementaryGroups=docker
WorkingDirectory=$REPO_DIR
Environment=PROVYN_HOST=127.0.0.1
Environment=PROVYN_PORT=$PORT
Environment=PROVYN_DATA=$DATA
Environment=PROVYN_RUNNER=docker
Environment=PROVYN_TRUST_PROXY=1
Environment=PROVYN_TRY=1
Environment=PROVYN_TRY_PER_HOUR=30
Environment=PROVYN_TRY_PER_IP=4
Environment=NODE_NO_WARNINGS=1
EnvironmentFile=-$DATA/provyn.env
ExecStart=/usr/bin/node $REPO_DIR/server/main.js
Restart=on-failure
RestartSec=3
MemoryMax=500M
CPUQuota=50%
TasksMax=200
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$DATA
PrivateTmp=true
UMask=0077
[Install]
WantedBy=multi-user.target
UNIT

cat > "$INC" <<NGX
server_tokens off;
client_max_body_size 128k;
absolute_redirect off;
gzip on; gzip_vary on; gzip_proxied any; gzip_comp_level 6; gzip_min_length 1024;
gzip_types text/plain text/css application/javascript text/javascript application/json image/svg+xml;
location / { proxy_pass http://127.0.0.1:$PORT; proxy_http_version 1.1; proxy_set_header Host \$host; proxy_set_header X-Forwarded-For \$client_ip; proxy_set_header X-Forwarded-Proto \$scheme; proxy_read_timeout 120s; }
NGX

install -d "$WEBROOT"
write_http_only() { cat > "$CONF" <<NGX
# Provyn: $DOMAIN (HTTP only until the certificate exists; re-run install-nginx.sh to add HTTPS)
server {
  listen 80; listen [::]:80; server_name $DOMAIN www.$DOMAIN;
  location ^~ /.well-known/acme-challenge/ { root $WEBROOT; default_type text/plain; }
  set \$client_ip \$remote_addr;
  include $INC;
}
NGX
}
write_https() { cat > "$CONF" <<NGX
# Provyn: $DOMAIN. Port 80 serves the ACME challenge; HTTPS arrives via the SNI router on :443 -> 127.0.0.1:8443.
server {
  listen 80; listen [::]:80; server_name $DOMAIN www.$DOMAIN;
  location ^~ /.well-known/acme-challenge/ { root $WEBROOT; default_type text/plain; }
  location / { return 301 https://$DOMAIN\$request_uri; }
}
server {
  listen 127.0.0.1:8443 ssl proxy_protocol; server_name $DOMAIN www.$DOMAIN;
  ssl_certificate /etc/letsencrypt/live/$DOMAIN/fullchain.pem; ssl_certificate_key /etc/letsencrypt/live/$DOMAIN/privkey.pem;
  include /etc/letsencrypt/options-ssl-nginx.conf; ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;
  if (\$host = www.$DOMAIN) { return 301 https://$DOMAIN\$request_uri; }
  add_header Strict-Transport-Security "max-age=31536000" always;
  set \$client_ip \$proxy_protocol_addr;
  include $INC;
}
NGX
}
reload() { if nginx -t 2>&1; then systemctl reload nginx; else rm -f "$CONF"; echo "nginx -t failed; removed $CONF, other sites untouched" >&2; nginx -t; exit 1; fi; }
[ -f "$CERT" ] && write_https || write_http_only
reload

systemctl daemon-reload
systemctl enable provyn >/dev/null 2>&1
systemctl restart provyn; sleep 3
curl -fsS "http://127.0.0.1:$PORT/v1/node" | head -c 240; echo
curl -fsS -o /dev/null -w "site: %{http_code}\n" "http://127.0.0.1:$PORT/"

if [ ! -f "$CERT" ]; then
  if certbot certonly --webroot -w "$WEBROOT" -d "$DOMAIN" -d "www.$DOMAIN" --non-interactive --agree-tos --register-unsafely-without-email --keep-until-expiring 2>&1 | tail -3 && [ -f "$CERT" ]; then
    write_https; reload; echo "HTTPS on: https://$DOMAIN"
  else echo "No certificate yet (DNS for $DOMAIN not live here yet). http://$DOMAIN works once DNS resolves; re-run for HTTPS."; fi
else echo "HTTPS on: https://$DOMAIN"; fi
