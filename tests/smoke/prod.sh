#!/usr/bin/env bash
# Starts compose.prod.yaml against local stand-ins for the hosted services (see
# compose.prod.test.yaml), checks it from the outside, and removes it again.
# Uses its own project name and ports, so it can run beside the dev stack.
set -euo pipefail
cd "$(dirname "$0")/../.."

export SMOKE_HTTP_PORT="${SMOKE_HTTP_PORT:-18080}" SMOKE_HTTPS_PORT="${SMOKE_HTTPS_PORT:-18443}"
export SMOKE_PASSWORD=smoke-password
SMOKE_DIR="$(mktemp -d)"
export SMOKE_DIR
DOMAIN=api.rorater.test

cat > "$SMOKE_DIR/env" <<ENV
DOMAIN=$DOMAIN
CERTBOT_EMAIL=smoke@rorater.test
CLIENT_ID=smoke
CLIENT_SECRET=smoke
SCOPES=openid profile thumbnail
FRONTEND_URL=https://rorater.test
DATABASE_ADAPTER=pg
DATABASE_URL=postgresql://rorater:$SMOKE_PASSWORD@postgres:5432/rorater?sslmode=verify-full
DIRECT_URL=postgresql://rorater:$SMOKE_PASSWORD@postgres:5432/rorater?sslmode=require&sslaccept=strict&sslcert=/etc/ssl/rds/global-bundle.pem
REDIS_URL=rediss://:$SMOKE_PASSWORD@redis:6379
ENV

# Compose prefers shell variables over --env-file, so drop any inherited ones
# (CI sets a placeholder DIRECT_URL for every job).
while IFS='=' read -r name _; do
    if [ "$name" != DOMAIN ]; then unset "$name"; fi
done < "$SMOKE_DIR/env"
export DOMAIN

dc() {
    docker compose -p rorater-smoke --env-file "$SMOKE_DIR/env" \
        -f compose.prod.yaml -f tests/smoke/compose.prod.test.yaml "$@"
}

cleanup() {
    status=$?
    if [ "$status" -ne 0 ]; then dc logs --no-color --tail 60 || true; fi
    if [ -z "${SMOKE_KEEP:-}" ]; then
        dc --profile init down -v --remove-orphans || true
        rm -rf "$SMOKE_DIR"
    else
        echo "Kept running: SMOKE_DIR=$SMOKE_DIR"
    fi
    if [ "$status" -eq 0 ]; then echo "PRODUCTION SMOKE TEST PASSED"; else echo "PRODUCTION SMOKE TEST FAILED"; fi
}
trap cleanup EXIT

check() { # check <description> <expected> <actual>
    if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected '$2', got '$3'"; exit 1; fi
}

# A private CA and one server certificate per service.
mkdir "$SMOKE_DIR/certs"
(
    cd "$SMOKE_DIR/certs"
    openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=Smoke CA' -keyout ca.key -out ca.crt
    for host in postgres redis; do
        openssl req -newkey rsa:2048 -nodes -subj "/CN=$host" -keyout "$host.key" -out "$host.csr"
        openssl x509 -req -in "$host.csr" -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 \
            -extfile <(printf 'subjectAltName=DNS:%s' "$host") -out "$host.crt"
    done
    chmod 644 ./*.key # throwaway keys; the containers' users must read them
) 2> /dev/null

# The documented first deploy.
dc build
dc run --rm --service-ports --use-aliases certbot-init
dc run --rm migrate
dc up -d

check 'migrations exited cleanly' 0 "$(dc ps -a migrate --format '{{.ExitCode}}')"

# Trust only the CA that issued the site's certificate, so curl verifies it.
dc exec -T nginx cat "/etc/letsencrypt/live/$DOMAIN/chain.pem" > "$SMOKE_DIR/site-ca.pem"
https() {
    curl -sS --max-time 20 --cacert "$SMOKE_DIR/site-ca.pem" \
        --resolve "$DOMAIN:$SMOKE_HTTPS_PORT:127.0.0.1" "$@"
}
http() { curl -sS --max-time 20 --resolve "$DOMAIN:$SMOKE_HTTP_PORT:127.0.0.1" "$@"; }
site="https://$DOMAIN:$SMOKE_HTTPS_PORT"
plain="http://$DOMAIN:$SMOKE_HTTP_PORT"
code=(-o /dev/null -w '%{http_code}')

check 'API answers over verified HTTPS, using Postgres and Redis' \
    '{"entries":[]}' "$(https "$site/api/leaderboard/top")"
check 'HTTP/2 is on' 2 "$(https -o /dev/null -w '%{http_version}' "$site/api/leaderboard/top")"
check 'session middleware rejects anonymous users' 401 "$(https "${code[@]}" "$site/api/auth/me")"
check 'nothing is served outside /api/' 404 "$(https "${code[@]}" "$site/")"
check 'HTTP redirects to HTTPS' "301 https://$DOMAIN/api/auth/me?a=b" \
    "$(http -o /dev/null -w '%{http_code} %{redirect_url}' "$plain/api/auth/me?a=b")"

login="$(https -i -X POST -H 'Origin: https://rorater.test' "$site/api/auth/login")"
check 'login returns the Roblox URL with the production callback' 1 \
    "$(grep -c "apis.roblox.com/oauth.*redirect_uri=https%3A%2F%2F$DOMAIN%2Fapi%2Fauth%2Froblox%2Fcallback" <<< "$login")"
check 'login cookie is __Host- and Secure' 1 "$(grep -ciE '^set-cookie: __Host-oauth_state=.*; Secure' <<< "$login")"
check 'response sets HSTS' 1 "$(grep -ci '^strict-transport-security:' <<< "$login")"
check 'nginx version is hidden' 0 "$(grep -ciE '^server: nginx/' <<< "$login" || true)"
check 'other origins are refused' 403 \
    "$(https "${code[@]}" -X POST -H 'Origin: https://evil.test' "$site/api/auth/login")"
check 'oversized bodies are refused' 413 \
    "$(head -c 20000 /dev/zero | https "${code[@]}" --data-binary @- "$site/api/auth/login")"

check 'unknown hostnames are dropped over HTTP' 000 \
    "$(curl -s "${code[@]}" "http://127.0.0.1:$SMOKE_HTTP_PORT/api/leaderboard/top" || true)"
check 'unknown hostnames are dropped over HTTPS' 000 \
    "$(curl -sk "${code[@]}" "https://127.0.0.1:$SMOKE_HTTPS_PORT/api/leaderboard/top" || true)"
check 'the API publishes no port of its own' '' "$(docker port "$(dc ps -q api)")"

# Renewal goes through the running nginx, with the same flags as the service.
serial() { dc exec -T nginx cat "/etc/letsencrypt/live/$DOMAIN/cert.pem" | openssl x509 -noout -serial; }
served() {
    openssl s_client -connect "127.0.0.1:$SMOKE_HTTPS_PORT" -servername "$DOMAIN" < /dev/null 2> /dev/null \
        | openssl x509 -noout -serial
}
before="$(serial)"
dc exec -T certbot certbot renew --webroot -w /var/www/certbot --force-renewal --no-random-sleep-on-renew
after="$(serial)"
check 'certbot issued a new certificate' changed "$([ "$before" = "$after" ] && echo same || echo changed)"
dc exec -T nginx nginx -s reload 2> /dev/null
sleep 2
check 'nginx serves the new certificate after a reload' "$after" "$(served)"
check 'nginx has its periodic reload running' 1 "$(dc exec -T nginx ps | grep -c '[s]leep 6h')"
