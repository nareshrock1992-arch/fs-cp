# Omni Platform — Backup and Restore Guide

**Target OS:** Debian Bookworm (12)

---

## What to Back Up

| Data | Location | Priority |
|------|----------|----------|
| `.env` | `deploy/.env` | **Critical** |
| PostgreSQL databases | Docker volume | **Critical** |
| Recordings | `FS_RECORDING_DIR` from `.env` | High |
| Uploaded files | `deploy/uploads/` | High |
| FreeSWITCH config | `FS_CONF_DIR` from `.env` | High |
| FS-ENRS configuration backups (file copies taken before every Config Center change) | Docker volume `enrs_platform_data` | High |
| SSL certificates | `deploy/ssl/` | Medium |
| Deployment scripts | `deploy/` (git-tracked) | Medium — use git |

---

## PostgreSQL Backup

### Dump both databases

```bash
cd /opt/omni/deploy

# CC database
docker compose exec -T postgres \
  pg_dump -U postgres fs_cc \
  | gzip > backups/postgres/fs_cc_$(date +%Y%m%d_%H%M%S).sql.gz

# ENRS database
docker compose exec -T postgres \
  pg_dump -U postgres fs_enrs \
  | gzip > backups/postgres/fs_enrs_$(date +%Y%m%d_%H%M%S).sql.gz
```

### Dump all databases at once

```bash
docker compose exec -T postgres \
  pg_dumpall -U postgres \
  | gzip > backups/postgres/all_databases_$(date +%Y%m%d_%H%M%S).sql.gz
```

### Automated daily backup (cron)

Create `/etc/cron.d/omni-backup`:

```
# Daily database backup at 02:00
0 2 * * * root \
  cd /opt/omni/deploy && \
  docker compose exec -T postgres pg_dump -U postgres fs_cc | gzip > backups/postgres/fs_cc_$(date +\%Y\%m\%d).sql.gz && \
  docker compose exec -T postgres pg_dump -U postgres fs_enrs | gzip > backups/postgres/fs_enrs_$(date +\%Y\%m\%d).sql.gz

# Keep 30 days of backups
30 2 * * * root find /opt/omni/deploy/backups/postgres -name "*.sql.gz" -mtime +30 -delete
```

---

## PostgreSQL Restore

### Restore the automatic backup taken before start (OPS-4)

Every `docker compose up -d` first saves both databases in `backups/postgres/auto/`
(`<date>-fs_cc.dump`, `<date>-fs_enrs.dump`, UTC time, newest 5 kept). Use these after a failed upgrade.
Only `docker compose up -d` takes this backup (`docker compose start` and `restart` do not), so always
upgrade with `up -d`.
Run the commands in the `deploy/` folder. `postgres` below is `POSTGRES_ADMIN_USER` from `.env`
(default `postgres`); `fs_cc_user` / `fs_enrs_user` are `CC_DB_USER` / `ENRS_DB_USER`.

```bash
sudo ls -l backups/postgres/auto/        # pick the pair from just before the upgrade (root-only files)
# 1. Copy the chosen pair somewhere safe first: every start replaces the oldest backup
sudo cp -p backups/postgres/auto/20261212-101500-fs_* /root/
# 2. Stop the applications (postgres keeps running)
sudo docker compose stop cc-backend enrs-backend cc-frontend enrs-frontend agent-desktop nginx
# 3. Empty each database and give it back to its application user
sudo docker compose exec postgres psql -U postgres -c "DROP DATABASE fs_cc WITH (FORCE);" -c "CREATE DATABASE fs_cc OWNER fs_cc_user;"
sudo docker compose exec postgres psql -U postgres -c "DROP DATABASE fs_enrs WITH (FORCE);" -c "CREATE DATABASE fs_enrs OWNER fs_enrs_user;"
# 4. Load the backups as the application users
sudo sh -c 'docker compose exec -T postgres pg_restore -U postgres -d fs_cc --no-owner --role=fs_cc_user < /root/20261212-101500-fs_cc.dump'
sudo sh -c 'docker compose exec -T postgres pg_restore -U postgres -d fs_enrs --no-owner --role=fs_enrs_user < /root/20261212-101500-fs_enrs.dump'
#    Expected: "errors ignored on restore: 2" (two default-privilege lines only the admin may set). Set them now:
sudo docker compose exec postgres psql -U postgres -d fs_cc -c "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO fs_cc_user; ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO fs_cc_user;"
sudo docker compose exec postgres psql -U postgres -d fs_enrs -c "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO fs_enrs_user; ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO fs_enrs_user;"
# 5. Start the release that belongs to these backups (the OLD release folder after a failed upgrade)
cd <old release>/deploy && sudo docker compose up -d --no-build
```
If the old release also has this backup step, starting it takes one more backup first; that is expected.

### Restore a single database

```bash
# Restore CC database
gunzip -c backups/postgres/fs_cc_20260801_020000.sql.gz \
  | docker compose exec -T postgres psql -U postgres -d fs_cc

# Restore ENRS database
gunzip -c backups/postgres/fs_enrs_20260801_020000.sql.gz \
  | docker compose exec -T postgres psql -U postgres -d fs_enrs
```

### Full restore from scratch

```bash
# 1. Stop applications (leave postgres running)
docker compose stop cc-backend enrs-backend cc-frontend enrs-frontend agent-desktop nginx

# 2. Drop and recreate databases
docker compose exec postgres psql -U postgres -c "DROP DATABASE IF EXISTS fs_cc;"
docker compose exec postgres psql -U postgres -c "DROP DATABASE IF EXISTS fs_enrs;"
docker compose exec postgres psql -U postgres -c "CREATE DATABASE fs_cc OWNER fs_cc_user;"
docker compose exec postgres psql -U postgres -c "CREATE DATABASE fs_enrs OWNER fs_enrs_user;"

# 3. Restore
gunzip -c backups/postgres/fs_cc_TIMESTAMP.sql.gz \
  | docker compose exec -T postgres psql -U postgres -d fs_cc
gunzip -c backups/postgres/fs_enrs_TIMESTAMP.sql.gz \
  | docker compose exec -T postgres psql -U postgres -d fs_enrs

# 4. Restart everything
docker compose up -d
```

---

## .env Backup

```bash
# Backup
cp deploy/.env backups/configs/env_$(date +%Y%m%d).bak

# The .env file is excluded from git (.gitignore) — back it up separately
# Store it encrypted or in a secrets manager — it contains all credentials
```

---

## Recordings Backup

Recordings are written by FreeSWITCH to the host path in `FS_RECORDING_DIR`.

```bash
# Read the path from .env
FS_RECORDING_DIR=$(grep '^FS_RECORDING_DIR=' /opt/omni/deploy/.env | cut -d= -f2)

# Rsync to remote (example)
rsync -avz --progress \
  "${FS_RECORDING_DIR}/" \
  backup-server:/backups/omni/recordings/

# Tar archive
tar -czf backups/recordings_$(date +%Y%m%d).tar.gz "${FS_RECORDING_DIR}"
```

---

## FreeSWITCH Configuration Backup

```bash
FS_CONF_DIR=$(grep '^FS_CONF_DIR=' /opt/omni/deploy/.env | cut -d= -f2)

tar -czf backups/configs/freeswitch_$(date +%Y%m%d).tar.gz "${FS_CONF_DIR}"
```

---

## FS-ENRS Configuration Backups (volume `enrs_platform_data`)

Before FS-ENRS changes a FreeSWITCH file it manages, it saves a copy of the current file and checks the copy byte
for byte. If the copy cannot be verified, nothing is changed. These copies are the **restorable file backups**.
The database keeps a separate **version history** (the Config Center "History" tab); both are needed for a full
rollback.

| Item | Where | Shown in FS-ENRS (Platform → Configuration → health) |
|---|---|---|
| Restorable file backups | `/var/lib/fs-enrs/data/config-backups` in the `enrs-backend` container, on the named volume `enrs_platform_data` | "Restorable file backups" |
| Database version history | `config_versions` table in the `fs_enrs` database (PostgreSQL backup above) | "Database version history" |

**What the health check reports**

| Health text | Meaning | What to do |
|---|---|---|
| Persistent volume mounted at /var/lib/fs-enrs/data | Correct | Nothing |
| NOT persistent … container's overlay layer | The volume is missing (old compose file or a custom run command) | Use this compose file; check `docker volume ls` shows `enrs_platform_data` |
| unnamed Docker volume | Started without the named volume (for example plain `docker run -v /var/lib/fs-enrs/data`) | Start with `docker compose`, which uses the named volume |
| mount table could not be read | Persistence not verified | Check the container runs with this compose file |

A writable directory alone is never reported as persistent.

**Rules**

- `docker compose down` keeps the volume. **`docker compose down -v` deletes it** (and the databases) — never in production.
- Upgrades and container re-creates keep the volume, because it has a fixed name.
- The one-shot service `enrs-data-init` gives the volume to the `node` user on every start. It runs as root with
  no network, changes only that directory, and exits.

The commands below use the FS-ENRS backend image named in `.env` (`ENRS_BACKEND_IMAGE`). They bypass the image's
normal start-up (`--entrypoint sh`, which would otherwise try to migrate the database) and run without network.
The copies can contain FreeSWITCH settings with passwords: keep `backups/configs` readable by root only (`chmod 700`),
out of git and off shared storage.

**Back up the volume to a file**

```bash
cd /opt/omni/deploy
IMG=$(grep '^ENRS_BACKEND_IMAGE=' .env | cut -d= -f2)
mkdir -p backups/configs && chmod 700 backups/configs
docker run --rm --network none --user 0:0 --entrypoint sh \
  -v enrs_platform_data:/data:ro -v "$PWD/backups/configs:/out" "$IMG" \
  -c 'tar -czf /out/enrs_platform_data_$(date +%Y%m%d_%H%M%S).tar.gz -C /data .'
ls -l backups/configs/enrs_platform_data_*.tar.gz
```

**Restore the volume from a file** (stops `enrs-backend` for a moment; calls are not affected)

```bash
cd /opt/omni/deploy
IMG=$(grep '^ENRS_BACKEND_IMAGE=' .env | cut -d= -f2)
docker compose stop enrs-backend
docker run --rm --network none --user 0:0 --entrypoint sh \
  -v enrs_platform_data:/data -v "$PWD/backups/configs:/in:ro" "$IMG" \
  -c 'tar -xzf /in/enrs_platform_data_YYYYMMDD_HHMMSS.tar.gz -C /data && chown -R node:node /data'
docker compose up -d enrs-backend
```

The restore adds the saved files back; files created after the backup stay (the backup store only grows, so this is
safe). Files are given back to the `node` user so FS-ENRS can keep writing new backups.

**Before upgrading from a release without this volume:** earlier releases kept backups inside the container
(`/app/data/config-backups`), where they are lost when the container is replaced. To keep them:
`docker cp omni-enrs-backend:/app/data/config-backups ./backups/configs/pre-volume-config-backups` before the upgrade.
FS-ENRS releases from R1 on show **Restorable file backups: Persistent volume** on the Config Center health panel;
older releases show the backup directory without that check.

**Check that the volume survives a re-create** (laptop or test server with Docker only — never on a customer
system): `bash deploy/tests/backup-volume-restore.sh`. It uses its own test volume and removes it at the end.

---

## Uploads Backup

```bash
tar -czf backups/uploads_$(date +%Y%m%d).tar.gz deploy/uploads/
```

---

## Full Platform Backup (all at once)

```bash
#!/usr/bin/env bash
# Run as: sudo bash deploy/scripts/backup.sh (if you create this script)

set -euo pipefail
DEPLOY=/opt/omni/deploy
BACKUP_DIR="${DEPLOY}/backups"
TS=$(date +%Y%m%d_%H%M%S)

mkdir -p "${BACKUP_DIR}/postgres" "${BACKUP_DIR}/configs"

source <(grep -E '^(FS_CONF_DIR|FS_RECORDING_DIR)=' "${DEPLOY}/.env")

# Databases
cd "${DEPLOY}"
docker compose exec -T postgres pg_dump -U postgres fs_cc   | gzip > "${BACKUP_DIR}/postgres/fs_cc_${TS}.sql.gz"
docker compose exec -T postgres pg_dump -U postgres fs_enrs | gzip > "${BACKUP_DIR}/postgres/fs_enrs_${TS}.sql.gz"

# Configs
cp "${DEPLOY}/.env" "${BACKUP_DIR}/configs/env_${TS}.bak"
tar -czf "${BACKUP_DIR}/configs/freeswitch_${TS}.tar.gz" "${FS_CONF_DIR}" 2>/dev/null || true

# FS-ENRS restorable configuration backups (named volume enrs_platform_data)
IMG=$(grep '^ENRS_BACKEND_IMAGE=' "${DEPLOY}/.env" | cut -d= -f2)
docker run --rm --network none --user 0:0 --entrypoint sh \n  -v enrs_platform_data:/data:ro -v "${BACKUP_DIR}/configs:/out" "$IMG" \n  -c "tar -czf /out/enrs_platform_data_${TS}.tar.gz -C /data ."
chmod 700 "${BACKUP_DIR}/configs"

echo "Backup complete: ${BACKUP_DIR}"
```

---

## Disaster Recovery

### Complete platform rebuild

1. **Provision a new server** with the same OS.

2. **Restore `.env`:**
   ```bash
   cp /path/to/backup/env_TIMESTAMP.bak /opt/omni/deploy/.env
   ```

3. **Restore FreeSWITCH config:**
   ```bash
   tar -xzf backups/configs/freeswitch_TIMESTAMP.tar.gz -C /
   ```

4. **Run prepare scripts:**
   ```bash
   sudo bash deploy/scripts/prepare-directories.sh
   sudo bash deploy/scripts/prepare-freeswitch.sh
   bash deploy/scripts/generate-self-signed.sh
   ```

5. **Start the stack:**
   ```bash
   docker compose up -d
   ```

6. **Restore databases:**
   ```bash
   docker compose stop cc-backend enrs-backend cc-frontend enrs-frontend agent-desktop nginx

   docker compose exec postgres psql -U postgres -c "DROP DATABASE IF EXISTS fs_cc; CREATE DATABASE fs_cc OWNER fs_cc_user;"
   docker compose exec postgres psql -U postgres -c "DROP DATABASE IF EXISTS fs_enrs; CREATE DATABASE fs_enrs OWNER fs_enrs_user;"

   gunzip -c backups/postgres/fs_cc_TIMESTAMP.sql.gz   | docker compose exec -T postgres psql -U postgres -d fs_cc
   gunzip -c backups/postgres/fs_enrs_TIMESTAMP.sql.gz | docker compose exec -T postgres psql -U postgres -d fs_enrs

   docker compose up -d
   ```

7. **Restore recordings:**
   ```bash
   FS_RECORDING_DIR=$(grep '^FS_RECORDING_DIR=' deploy/.env | cut -d= -f2)
   rsync -avz backup-server:/backups/omni/recordings/ "${FS_RECORDING_DIR}/"
   ```

8. **Verify:**
   ```bash
   bash deploy/scripts/verify-install.sh
   ```

---

## Recovery Point Objectives

| Component | Recommended Backup Frequency |
|-----------|------------------------------|
| PostgreSQL | Daily minimum; hourly for active production |
| `.env` | After every change |
| Recordings | Daily rsync |
| FS config | After every change |

---

## Backup Storage

- Store backups **off the deployment server** (remote host, S3, NAS)
- `.env` contains all platform secrets — encrypt it before off-site storage: `gpg --symmetric backups/configs/env_TIMESTAMP.bak`
- Test restores regularly — a backup never tested is not a backup
