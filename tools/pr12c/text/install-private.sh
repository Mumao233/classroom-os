#!/bin/sh
# Run once on an empty, dedicated cluster. No DNS, application accounts or HTTP activation.
set -eu
umask 077
base=/opt/classroom-text
rel=$base/current
ops=$rel/tools/pr12c/text
pg=$base/pg/usr/lib/postgresql/17/bin
data=/var/lib/classroom-pg/data
conf=/etc/classroom-text
cd "$ops"
[ "$(id -u)" = 0 ]
[ ! -e "$data" ] && [ ! -e "$conf" ] && [ ! -e /run/classroom-text/http.sock ] || exit 1
[ ! -e /etc/systemd/system/classroom-pg.service ] || exit 1
for name in classroom-pg classroom-text classroom-issue classroom-passwords; do
    if getent passwd "$name" >/dev/null || getent group "$name" >/dev/null; then exit 1; fi
done
[ "$(stat -c '%U:%a' "$base")" = root:755 ]
[ "$(stat -c '%U:%a' "$ops")" = root:755 ]
[ -x "$base/venv/bin/python" ]
LD_LIBRARY_PATH="$base/pg/usr/lib/x86_64-linux-gnu" "$pg/postgres" --version | grep -F 'PostgreSQL) 17.'
if ss -H -lnt 'sport = :55437' | grep -q .; then exit 1; fi
echo '177ee5c98048e6249839eb9d6bb89c64584c8ce9cbe457c09687627d43c1ca47  /opt/classroom-text/stage/passwords' | sha256sum -c -
# These are service identities only. No student or administrator gets an OS or cloud login.
systemd-sysusers - <<'IDENTITIES'
g classroom-passwords -
u classroom-pg - "Classroom dedicated PostgreSQL" /nonexistent /usr/sbin/nologin
u classroom-text - "Classroom text HTTP" /nonexistent /usr/sbin/nologin
u classroom-issue - "Classroom one-time issuance" /nonexistent /usr/sbin/nologin
IDENTITIES
install -d -o root -g root -m 0711 "$conf"
install -g classroom-passwords -m 0440 "$base/stage/passwords" "$conf/passwords"
printf '%s\n' '{"sha256":"177ee5c98048e6249839eb9d6bb89c64584c8ce9cbe457c09687627d43c1ca47","expires_at":"2027-03-01T00:00:00Z"}' >"$conf/passwords-approval"
install -m 0600 "$rel/release.json" "$conf/release"
install -d -m 0700 -o classroom-pg -g classroom-pg /var/lib/classroom-pg
for unit in classroom-pg.service classroom-text.socket classroom-text.service classroom-issue.service classroom-period.service classroom-period.timer; do
    [ ! -e "/etc/systemd/system/$unit" ]
    install -m 0644 "$ops/$unit" "/etc/systemd/system/$unit"
done
export LD_LIBRARY_PATH=$base/pg/usr/lib/x86_64-linux-gnu
runuser -u classroom-pg -- env LD_LIBRARY_PATH="$LD_LIBRARY_PATH" "$pg/initdb" -D "$data" \
    -U classroom_operator -E UTF8 --locale=C.UTF-8 --data-checksums --auth-local=peer --auth-host=reject
for file in postgresql.conf pg_hba.conf; do
    install -m 0600 -o classroom-pg -g classroom-pg "$ops/$file" "$data/$file"
done
printf '%s\n' 'classroom_ops root classroom_operator' >"$data/pg_ident.conf"
chown classroom-pg:classroom-pg "$data/pg_ident.conf"
systemctl daemon-reload
systemd-analyze verify /etc/systemd/system/classroom-pg.service /etc/systemd/system/classroom-text.service /etc/systemd/system/classroom-issue.service /etc/systemd/system/classroom-period.service
systemctl start classroom-pg.service
"$pg/createdb" -h /run/classroom-pg -p 55437 -U classroom_operator --maintenance-db=postgres -T template0 classroom_text
unset LD_LIBRARY_PATH
"$base/venv/bin/python" -I -B "$ops/site_ops.py" migrate
