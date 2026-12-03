#!/usr/bin/env bash
# Copy the project to the server and run the installer there.
#   SSH=root@your-server DOMAIN=provynagent.com bash deploy/push.sh
# Local dev data (.dev, data/), keys and env files are never copied.
set -euo pipefail
: "${SSH:?set SSH}"; : "${DOMAIN:?set DOMAIN}"
cd "$(dirname "$0")/.."
rsync -az --delete --exclude node_modules --exclude contracts/node_modules --exclude .dev --exclude data --exclude .git --exclude '.env*' --exclude '*.key' \
  --exclude web/hero/src --exclude 'web/img/*.png' --exclude 'web/hero/pool-930.png' ./ "$SSH:/opt/provyn/"
ssh "$SSH" "DOMAIN=$DOMAIN bash /opt/provyn/deploy/install-nginx.sh"
