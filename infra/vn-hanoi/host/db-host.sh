#!/bin/bash
# Postgres primary bootstrap (EBS volume on /dev/sdf, self-run). Idempotent. Never prints the password.
set -euo pipefail
PGDATA_MNT=/var/lib/pgsql
DEV=/dev/sdf

# Nitro instances expose EBS as nvme; find the data volume by the attach name symlink or by the one unmounted disk.
for _ in $(seq 1 60); do
  [ -e "$DEV" ] && break
  [ -e /dev/nvme1n1 ] && DEV=/dev/nvme1n1 && break
  sleep 5
done
[ -e "$DEV" ] || { echo "data volume did not attach" >&2; exit 1; }

if ! blkid "$DEV" >/dev/null 2>&1; then mkfs.xfs "$DEV"; fi
mkdir -p "$PGDATA_MNT"
grep -q " $PGDATA_MNT " /etc/fstab || echo "UUID=$(blkid -s UUID -o value "$DEV") $PGDATA_MNT xfs defaults,nofail 0 2" >>/etc/fstab
mount -a

dnf install -y postgresql16-server postgresql16-contrib awscli >/dev/null
chown -R postgres:postgres "$PGDATA_MNT"
if [ ! -f "$PGDATA_MNT/data/PG_VERSION" ]; then
  sudo -u postgres /usr/bin/initdb -D "$PGDATA_MNT/data" --data-checksums --auth-local=peer --auth-host=scram-sha-256
fi
# Tuned for an 8 GiB host; scale with the instance type.
cat >"$PGDATA_MNT/data/conf.d.rt.conf" <<'EOF'
listen_addresses = '*'
shared_buffers = 2GB
effective_cache_size = 5GB
wal_level = replica
archive_mode = on
archive_command = '/usr/local/bin/rt-wal-archive %p %f'
archive_timeout = 300
max_wal_senders = 5
password_encryption = scram-sha-256
log_line_prefix = '%m [%p] %q%u@%d '
EOF
grep -q "conf.d.rt.conf" "$PGDATA_MNT/data/postgresql.conf" || echo "include 'conf.d.rt.conf'" >>"$PGDATA_MNT/data/postgresql.conf"
grep -q "^host all all 10.60.0.0/16" "$PGDATA_MNT/data/pg_hba.conf" || echo "host all all 10.60.0.0/16 scram-sha-256" >>"$PGDATA_MNT/data/pg_hba.conf"

# WAL archive to the Hanoi directory bucket; the bucket name is read from instance tags at run time (no value baked here).
cat >/usr/local/bin/rt-wal-archive <<'EOF'
#!/bin/bash
set -euo pipefail
BUCKET=$(cat /etc/rt/backup-bucket)
aws s3api put-object --bucket "$BUCKET" --key "wal/$2" --body "$1" >/dev/null
EOF
chmod 755 /usr/local/bin/rt-wal-archive
mkdir -p /etc/rt

systemctl enable --now postgresql
