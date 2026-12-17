#!/bin/sh
set -eu

if [ "$(id -u)" = 0 ]; then
  if [ "$AUTH_STORE_PATH" = /data/bitbucket/auth.enc ]; then
    test ! -L /data/bitbucket
    install -d -m 0700 -o 1000 -g 1000 /data/bitbucket
  fi
  exec setpriv --reuid=1000 --regid=1000 --clear-groups --no-new-privs /bin/sh "$0" "$@"
fi

test "$(id -u)" = 1000
exec "$@"
