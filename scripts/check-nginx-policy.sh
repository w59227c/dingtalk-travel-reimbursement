#!/bin/sh
set -eu

config="nginx/default.conf"
proxy="nginx/expense-proxy.conf"

for required in \
    "server_tokens off" \
    "access_log off" \
    "Content-Security-Policy" \
    "frame-src 'self' blob:" \
    "worker-src 'self' blob:" \
    "application/javascript mjs" \
    "gzip_static on;" \
    "gzip_vary on;" \
    "X-Content-Type-Options" \
    "Cache-Control" \
    "client_body_temp_path /var/cache/nginx/client_temp" \
    "proxy_temp_path /var/cache/nginx/proxy_temp" \
    "proxy_request_buffering off" \
    "upstream expense_backend {" \
    "zone expense_backend 64k;" \
    "resolver 127.0.0.11 valid=5s ipv6=off;" \
    "server backend:8000 resolve;" \
    "client_max_body_size 25m"
do
    grep -F "$required" "$config" >/dev/null
done

if ! awk '
    /^[[:space:]]*upstream expense_backend \{/ { upstream = 1 }
    upstream && /^[[:space:]]*resolver_timeout 2s;/ { bounded = 1 }
    /^[[:space:]]*}/ { upstream = 0 }
    END { if (!bounded) exit 1 }
' "$config"; then
    echo "The backend upstream must retry failed Docker DNS lookups promptly." >&2
    exit 1
fi

if ! grep -Eq '^[[:space:]]*proxy_next_upstream[[:space:]]+off;' "$proxy" ||
    grep -E '^[[:space:]]*proxy_next_upstream[[:space:]]+' "$config" "$proxy" |
        grep -Ev 'proxy_next_upstream[[:space:]]+off;' >/dev/null; then
    echo "Nginx must not replay API requests against a different upstream." >&2
    exit 1
fi

if ! grep -Eq '^[[:space:]]*error_log[[:space:]]+/dev/null[[:space:]]*;' "$config" || \
    grep -E '^[[:space:]]*error_log[[:space:]]+' "$config" "$proxy" | \
        grep -Ev 'error_log[[:space:]]+/dev/null[[:space:]]*;' >/dev/null; then
    echo "Nginx HTTP errors must not persist request URLs or query values." >&2
    exit 1
fi

for location in \
    'location ~ ^/api/reimbursements/drafts/[^/]+/files$ {' \
    'location = /api/admin/receipts/diagnose {'
do
    if ! awk -v marker="$location" '
        index($0, marker) { inside = 1; matched = 1 }
        inside && /^[[:space:]]*proxy_request_buffering[[:space:]]+off;/ { streaming = 1 }
        inside && /^[[:space:]]*}/ { inside = 0 }
        END { if (!matched || !streaming) exit 1 }
    ' "$config"; then
        echo "Each upload location must disable request buffering: $location" >&2
        exit 1
    fi
done

for required in \
    "proxy_pass http://expense_backend;" \
    "proxy_set_header X-Forwarded-Proto" \
    "proxy_set_header X-Request-ID" \
    "proxy_hide_header Cache-Control" \
    "proxy_max_temp_file_size 0" \
    "proxy_read_timeout 360s" \
    "proxy_send_timeout 360s"
do
    grep -F "$required" "$proxy" >/dev/null
done

if grep -Eq 'listen[[:space:]]+443|ssl_certificate' "$config" "$proxy"; then
    echo "Application Nginx must not contain TLS material; terminate HTTPS upstream." >&2
    exit 1
fi

if grep -Eq 'limit_req|limit_req_zone|\$proxy_add_x_forwarded_for' "$config" "$proxy"; then
    echo "Application Nginx must not rate-limit or trust caller-provided forwarding chains." >&2
    exit 1
fi

for compose in docker-compose.yml docs/deployment/compose.yaml docs/deployment/compose.dev.yaml
do
    if ! awk '
        /^services:[[:space:]]*$/ { services = 1; next }
        /^[^#[:space:]]/ { services = 0; web = 0 }
        services && /^  web:[[:space:]]*$/ { web = 1; next }
        /^  [^#[:space:]]/ { web = 0 }
        !web { next }
        /^    [^#[:space:]]/ { split($1, key, ":"); field = key[1] }
        { sub(/[[:space:]]+#.*/, ""); sub(/[[:space:]]+$/, "") }
        $0 == "    read_only: true" { readonly_web = 1 }
        field == "security_opt" && $0 == "      - no-new-privileges:true" { no_privileges = 1 }
        field == "tmpfs" && $0 == "      - /var/cache/nginx:uid=101,gid=101,mode=0700,size=33554432" { cache = 1 }
        field == "tmpfs" && $0 == "      - /var/run:uid=101,gid=101,mode=0700,size=1048576" { run = 1 }
        field == "healthcheck" && /http:\/\/127\.0\.0\.1:8080\/ && wget .*http:\/\/127\.0\.0\.1:8080\/api\/ready"/ { health = 1 }
        END { if (!readonly_web || !no_privileges || !cache || !run || !health) exit 1 }
    ' "$compose"; then
        echo "Web service must declare its security settings, Nginx tmpfs mounts and proxied readiness check: $compose" >&2
        exit 1
    fi
done

echo "Nginx deployment policy checks passed"
