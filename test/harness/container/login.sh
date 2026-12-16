#!/bin/sh
# The login session's setup, sourced by entrypoint.sh under HARNESS_SESSION=login, which reads `user` afterwards: the
# account HARNESS_LOGIN names (user:password), its admin group unless HARNESS_USER=limited, the page where a login
# session finds it, and the cockpit-session socket a newer cockpit-ws needs.
set -eu

login="${HARNESS_LOGIN:-demo:bluetooth-demo}"
user="${login%%:*}"
# Resolved before the account exists: useradd gives a new user a private group of its name, which a login named
# sudo would otherwise win here over wheel.
admin_group=$(getent group sudo wheel | cut -d: -f1 | head -n 1)

# The harness's own limited account is reused. Any other existing name is refused, root included: Cockpit denies
# root's login (/etc/cockpit/disallowed-users), so its password would change for nothing.
if [ "$user" != limited ] && getent passwd "$user" > /dev/null
then
    echo "HARNESS_LOGIN names the existing account $user: use limited, or a name to create" >&2
    exit 1
fi

if [ "$user" != limited ]
then
    useradd --create-home "$user"
fi
printf '%s\n' "$login" | chpasswd

if [ "${HARNESS_USER:-root}" != limited ]
then
    usermod --append --groups "$admin_group" "$user"
fi

# cockpit-session gives the bridge a login environment, not the entrypoint's XDG_DATA_DIRS, and Cockpit serves a
# package outside the user's own data dir by checksum, cached across rebuilds; linked under that dir (what
# make devel-install does), every rebuild reaches the open session. HARNESS_PAGE is the page's directory here.
home=$(getent passwd "$user" | cut -d: -f6)
install -d -o "$user" -g "$user" "$home/.local/share/cockpit"
ln -s "${HARNESS_PAGE:-/src/dist-root/cockpit/bluetooth}" "$home/.local/share/cockpit/bluetooth"

# A newer cockpit-ws (374 here) reaches cockpit-session through this socket, which systemd serves on a real host;
# cockpit-ws 314 spawns cockpit-session itself and leaves the socket alone.
mkdir -p /run/cockpit
systemd-socket-activate --listen=/run/cockpit/session --accept --inetd "$(dirname "$COCKPIT_WS")/cockpit-session" &
