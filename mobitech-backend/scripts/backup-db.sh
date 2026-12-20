#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

ENV_FILE=".env.production"
COMPOSE_FILE="docker-compose.production.yml"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "Missing $ENV_FILE" >&2
  exit 1
fi

set -a
# This file is created by the server owner and must be mode 600.
# shellcheck disable=SC1091
source "$ENV_FILE"
set +a

: "${BACKUP_BUCKET:?BACKUP_BUCKET is required}"
: "${BACKUP_S3_ACCESS_KEY_ID:?BACKUP_S3_ACCESS_KEY_ID is required}"
: "${BACKUP_S3_SECRET_ACCESS_KEY:?BACKUP_S3_SECRET_ACCESS_KEY is required}"
: "${BACKUP_ENCRYPTION_PASSPHRASE:?BACKUP_ENCRYPTION_PASSPHRASE is required}"
: "${S3_ENDPOINT:?S3_ENDPOINT is required}"

export AWS_ACCESS_KEY_ID="$BACKUP_S3_ACCESS_KEY_ID"
export AWS_SECRET_ACCESS_KEY="$BACKUP_S3_SECRET_ACCESS_KEY"
export AWS_DEFAULT_REGION="${S3_REGION:-ru-central1}"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
ARCHIVE="$TMP_DIR/mobitech-postgres-$STAMP.dump.gz.gpg"

docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" exec -T db \
  pg_dump -U mobitech -d mobitech --format=custom \
  | gzip -1 \
  | gpg --batch --yes --pinentry-mode loopback \
      --passphrase-fd 3 --symmetric --cipher-algo AES256 \
      --output "$ARCHIVE" 3<<<"$BACKUP_ENCRYPTION_PASSPHRASE"

aws s3 cp "$ARCHIVE" \
  "s3://$BACKUP_BUCKET/postgres/mobitech-postgres-$STAMP.dump.gz.enc" \
  --endpoint-url "$S3_ENDPOINT" \
  --only-show-errors

echo "Encrypted database backup uploaded: postgres/mobitech-postgres-$STAMP.dump.gz.gpg"
