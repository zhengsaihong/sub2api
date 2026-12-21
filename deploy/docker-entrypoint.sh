#!/bin/sh
set -e

# Fix data directory permissions when running as root.
# Docker named volumes / host bind-mounts may be owned by root,
# preventing the non-root sub2api user from writing files.
if [ "$(id -u)" = "0" ]; then
    mkdir -p /app/data
    # Use || true to avoid failure on read-only mounted files (e.g. config.yaml:ro)
    chown -R sub2api:sub2api /app/data 2>/dev/null || true
    # Re-invoke this script as sub2api so the flag-detection below
    # also runs under the correct user.
    exec su-exec sub2api "$0" "$@"
fi

# Compatibility: if the first arg looks like a flag (e.g. --help),
# prepend the default binary so it behaves the same as the old
# ENTRYPOINT ["/app/sub2api"] style.
if [ "${1#-}" != "$1" ]; then
    set -- /app/sub2api "$@"
fi

if [ "${METER_ENABLED:-true}" = "true" ] && [ -f /app/meter/server.mjs ] && [ -n "${SUB2API_POOL_CONFIG:-}" ]; then
    /usr/local/bin/node /app/meter/server.mjs &
    meter_pid=$!
    "$@" &
    app_pid=$!
    trap 'kill "$meter_pid" "$app_pid" 2>/dev/null || true' INT TERM EXIT
    while kill -0 "$meter_pid" 2>/dev/null && kill -0 "$app_pid" 2>/dev/null; do
        sleep 1
    done
    kill "$meter_pid" "$app_pid" 2>/dev/null || true
    wait "$meter_pid" 2>/dev/null || true
    wait "$app_pid" 2>/dev/null || true
    exit 1
fi

exec "$@"
