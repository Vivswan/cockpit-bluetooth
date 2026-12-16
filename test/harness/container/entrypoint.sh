#!/bin/sh
# One system bus, a fake bluetoothd, the harness scripts in name order, then Cockpit serving the page as HARNESS_USER:
# root (the default) has administrative access, limited is a plain user without it. dbusmock stays root either way.
set -eu

mkdir -p /run/dbus
dbus-daemon --system --fork

python3 -m dbusmock --system --template bluez5 &

for script in /harness/*.py
do
    python3 "$script"
done

# --reset-env gives the session a login's environment for that user: its HOME, SHELL, USER, LOGNAME and PATH.
exec setpriv --reuid="${HARNESS_USER:-root}" --regid="${HARNESS_USER:-root}" --init-groups --reset-env \
    env XDG_DATA_DIRS=/src/dist-root:/usr/local/share:/usr/share \
    "$COCKPIT_WS" --no-tls -p "${HARNESS_PORT:-9090}" -a 0.0.0.0 --local-session=cockpit-bridge
