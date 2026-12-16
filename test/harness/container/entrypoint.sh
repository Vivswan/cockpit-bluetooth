#!/bin/sh
# One system bus, a fake bluetoothd and a fake systemd, the harness scripts in name order (world.sh), then Cockpit
# serving the page. HARNESS_SESSION:
#   local (the default)  one --local-session as HARNESS_USER: root has administrative access, limited is a plain user without it
#   login                cockpit-ws's login page, so several tabs work, as the user HARNESS_LOGIN names (user:password,
#                        default demo:bluetooth-demo), set up by login.sh; HARNESS_USER=limited keeps it out of the admin group
# The mocks stay root either way.
set -eu

mkdir -p /run/dbus
# --nofork keeps the daemon's messages on its stderr, in the container log (--nosyslog: the container has no syslog),
# and --print-address writes the bus address once the bus listens, which is the ready signal here; a daemon that left
# before writing it ends the container, its reason in the log above.
fifo=/run/dbus/address
mkfifo "$fifo"
dbus-daemon --system --nofork --nosyslog --print-address=3 3>"$fifo" &
if ! read -r address < "$fifo"
then
    echo "entrypoint: dbus-daemon left without printing its address" >&2
    exit 1
fi
rm "$fifo"

# Login mode keeps the BlueZ mock's call log in a file of its own, which the dev panel tails; local mode leaves it on stdout.
if [ "${HARNESS_SESSION:-local}" = login ]
then
    python3 -m dbusmock --system --template bluez5 --logfile /run/dbusmock.log &
else
    python3 -m dbusmock --system --template bluez5 &
fi
python3 -m dbusmock --system --template systemd &

sh /world.sh

if [ "${HARNESS_SESSION:-local}" = login ]
then
    sh /login.sh
    exec "$COCKPIT_WS" --no-tls -p "${HARNESS_PORT:-9090}" -a 0.0.0.0
fi

# --reset-env gives the session a login's environment for that user: its HOME, SHELL, USER, LOGNAME and PATH.
exec setpriv --reuid="${HARNESS_USER:-root}" --regid="${HARNESS_USER:-root}" --init-groups --reset-env \
    env XDG_DATA_DIRS=/src/dist-root:/usr/local/share:/usr/share \
    "$COCKPIT_WS" --no-tls -p "${HARNESS_PORT:-9090}" -a 0.0.0.0 --local-session=cockpit-bridge
