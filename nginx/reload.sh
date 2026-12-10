#!/bin/sh
# Run by the nginx image's entrypoint just before nginx starts. nginx reads
# certificates only at startup or reload, so reload periodically to pick up the
# ones certbot has renewed.
(
    while :; do
        sleep 6h
        nginx -s reload
    done
) &
