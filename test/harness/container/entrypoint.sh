#!/bin/sh
# One system bus, a fake bluetoothd, the harness scripts in name order, then Cockpit serving the page.
set -eu

mkdir -p /run/dbus
dbus-daemon --system --fork

python3 -m dbusmock --system --template bluez5 &

for script in /harness/*.py
do
    python3 "$script"
done

export XDG_DATA_DIRS=/src/dist-root:/usr/local/share:/usr/share
exec "$COCKPIT_WS" --no-tls -p 9090 -a 0.0.0.0 --local-session=cockpit-bridge
