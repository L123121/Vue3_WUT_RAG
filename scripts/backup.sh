#!/usr/bin/env bash
# ======================================================================
# 武理小精灵 — 一键备份（SQLite + MySQL + 上传文件 + Qdrant 快照）
#
# 用法（在部署目录执行，即 docker-compose.yml 所在目录）:
#   bash scripts/backup.sh
#   BACKUP_DIR=/data/backups BACKUP_KEEP=30 bash scripts/backup.sh
#
# 定时（crontab -e，每天 03:30 备份）:
#   30 3 * * * cd /opt/wuli-elf && BACKUP_DIR=/data/backups bash scripts/backup.sh >> /var/log/wuli-elf-backup.log 2>&1
#
# 恢复方法见 deploy/README.md「备份与恢复」小节。
# ======================================================================
set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-./backups}"
BACKUP_KEEP="${BACKUP_KEEP:-14}"
COMPOSE_PROJECT="${COMPOSE_PROJECT:-wuli-elf}"
COMPOSE_ENV_FILE="${COMPOSE_ENV_FILE:-./deploy/.env.production}"
QDRANT_URL="${QDRANT_URL:-http://127.0.0.1:6333}"
QDRANT_COLLECTION="${QDRANT_COLLECTION:-wuli_elf_chunks}"

STAMP="$(date +%Y%m%d-%H%M%S)"
SQLITE_VOLUME="${COMPOSE_PROJECT}_backend-data"
UPLOADS_VOLUME="${COMPOSE_PROJECT}_uploads-data"

log() { echo "[backup $(date '+%F %T')] $*"; }

# compose 文件里使用 ${MYSQL_PASSWORD} 等插值变量；Compose 插值只读 shell 环境或
# --env-file，不会读 service 的 env_file。统一通过 --env-file 指向生产环境文件。
compose() {
  if [ -f "$COMPOSE_ENV_FILE" ]; then
    docker compose --env-file "$COMPOSE_ENV_FILE" -p "$COMPOSE_PROJECT" "$@"
  else
    docker compose -p "$COMPOSE_PROJECT" "$@"
  fi
}

mkdir -p "$BACKUP_DIR"

# ---------- 1. SQLite（一致性备份：优先 better-sqlite3 .backup，退化 tar 冷拷贝） ----------
log "备份 SQLite..."
if BACKEND_IMAGE="$(compose images -q backend 2>/dev/null)" && [ -n "$BACKEND_IMAGE" ]; then
  # 用项目镜像自带的 better-sqlite3 在容器内做在线 backup，WAL 进行中也能拿到一致快照；
  # 依赖装在 /app/backend/node_modules，必须在 /app/backend 下运行 node
  docker run --rm \
    --workdir /app/backend \
    -v "${SQLITE_VOLUME}:/data" \
    -v "$(cd "$BACKUP_DIR" && pwd):/backup" \
    "$BACKEND_IMAGE" node -e "
      const db = require('better-sqlite3')('/data/store.db', { readonly: true });
      db.backup('/backup/store-${STAMP}.db')
        .then(() => { db.close(); console.log('sqlite backup ok'); })
        .catch((e) => { console.error(e.message); process.exit(1); });
    "
  log "SQLite 完成: store-${STAMP}.db"
else
  log "未找到 backend 镜像，退化为 tar 冷拷贝（建议先 docker compose -p $COMPOSE_PROJECT stop backend）"
  docker run --rm \
    -v "${SQLITE_VOLUME}:/data:ro" \
    -v "$(cd "$BACKUP_DIR" && pwd):/backup" \
    alpine tar czf "/backup/backend-data-${STAMP}.tar.gz" -C /data .
  log "SQLite 完成: backend-data-${STAMP}.tar.gz"
fi

# ---------- 2. MySQL（默认生产关系库：用户/会话/Job/附件元数据/反馈） ----------
log "备份 MySQL..."
if [ -n "$(compose ps -q mysql 2>/dev/null)" ]; then
  MYSQL_DUMP_FILE="${BACKUP_DIR}/mysql-${STAMP}.sql"
  # 在 mysql 容器内用服务自身环境变量认证，避免宿主机解析/传递密码；
  # --single-transaction 保证一致性快照，--no-tablespaces 避免普通用户缺少 PROCESS 权限报错
  compose exec -T mysql sh -c \
    'MYSQL_PWD="$MYSQL_PASSWORD" mysqldump -u"$MYSQL_USER" --single-transaction --quick --no-tablespaces --routines --triggers --databases "$MYSQL_DATABASE"' \
    > "$MYSQL_DUMP_FILE"
  if [ ! -s "$MYSQL_DUMP_FILE" ]; then
    log "错误: MySQL 备份文件为空（${MYSQL_DUMP_FILE}）"
    exit 1
  fi
  log "MySQL 完成: mysql-${STAMP}.sql"
else
  log "警告: mysql 服务未运行，跳过 MySQL 备份（若使用 SQLite 后端可忽略）"
fi

# ---------- 3. 上传文件 ----------
log "备份上传文件..."
docker run --rm \
  -v "${UPLOADS_VOLUME}:/data:ro" \
  -v "$(cd "$BACKUP_DIR" && pwd):/backup" \
  alpine tar czf "/backup/uploads-${STAMP}.tar.gz" -C /data .
log "上传文件完成: uploads-${STAMP}.tar.gz"

# ---------- 4. Qdrant 快照（官方 snapshot API，避免运行中冷拷贝不一致） ----------
log "创建 Qdrant 快照..."
SNAPSHOT_NAME="$(curl -sf -X POST "${QDRANT_URL}/collections/${QDRANT_COLLECTION}/snapshots" | sed -n 's/.*"name":"\([^"]*\)".*/\1/p')"
if [ -z "${SNAPSHOT_NAME:-}" ]; then
  log "警告: Qdrant 快照创建失败（集合 ${QDRANT_COLLECTION} 不存在或服务未启动），跳过"
else
  curl -sf -o "${BACKUP_DIR}/qdrant-${STAMP}.snapshot" "${QDRANT_URL}/collections/${QDRANT_COLLECTION}/snapshots/${SNAPSHOT_NAME}"
  # 远端快照用完即删，避免占用向量库存储
  curl -sf -X DELETE "${QDRANT_URL}/collections/${QDRANT_COLLECTION}/snapshots/${SNAPSHOT_NAME}" >/dev/null || true
  log "Qdrant 完成: qdrant-${STAMP}.snapshot"
fi

# ---------- 5. 本地轮转（每类各保留最近 BACKUP_KEEP 份） ----------
log "轮转：每类保留最近 ${BACKUP_KEEP} 份..."
for prefix in store- backend-data- mysql- uploads- qdrant-; do
  ls -1t "${BACKUP_DIR}/${prefix}"* 2>/dev/null | tail -n +$((BACKUP_KEEP + 1)) | while read -r old; do
    rm -f "$old"
    log "  清理过期备份: $(basename "$old")"
  done
done

log "全部完成，备份目录: ${BACKUP_DIR}"
