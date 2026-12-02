#!/usr/bin/env sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
ENV_FILE=${NOUS_ENV_FILE:-"$ROOT/.env.production"}
SUPABASE_DIR="$ROOT/deploy/supabase-project"
COMMAND=${1:-status}
shift || true

preflight() {
  OS=$(uname -s 2>/dev/null || printf unknown)
  ARCH=$(uname -m 2>/dev/null || printf unknown)
  case "$OS/$ARCH" in
    Linux/x86_64|Linux/aarch64|Darwin/x86_64|Darwin/arm64) ;;
    *) echo "Unsupported deployment host: $OS/$ARCH." >&2; exit 1 ;;
  esac
  if ! command -v docker >/dev/null 2>&1; then
    echo "Docker is not installed. Use the official Docker Engine/Desktop installer." >&2
    exit 1
  fi
  DOCKER_INFO=$(docker info 2>&1) || {
    case "$DOCKER_INFO" in
      *permission\ denied*|*Permission\ denied*)
        echo "Docker is installed, but this account lacks permission to use the daemon." >&2 ;;
      *)
        echo "Docker is installed, but the daemon is not running or reachable." >&2 ;;
    esac
    exit 1
  }
  if ! docker compose version >/dev/null 2>&1; then
    echo "Docker Compose v2 is missing. Install the Docker Compose plugin; standalone Compose is unsupported." >&2
    exit 1
  fi
  COMPOSE_VERSION=$(docker compose version --short | sed 's/^v//')
  COMPOSE_MAJOR=${COMPOSE_VERSION%%.*}
  COMPOSE_REST=${COMPOSE_VERSION#*.}
  COMPOSE_MINOR=${COMPOSE_REST%%.*}
  if [ "$COMPOSE_MAJOR" -lt 2 ] || { [ "$COMPOSE_MAJOR" -eq 2 ] && [ "$COMPOSE_MINOR" -lt 24 ]; }; then
    echo "Docker Compose 2.24 or newer is required for safe self-hosted port overrides." >&2
    exit 1
  fi
  if [ ! -w "$ROOT/deploy" ]; then
    echo "$ROOT/deploy is not writable by the current account." >&2
    exit 1
  fi
}

ensure_env_file() {
  if [ -f "$ENV_FILE" ]; then
    return
  fi
  if [ "$COMMAND" != setup ]; then
    echo "Missing $ENV_FILE. Run setup to create the template." >&2
    exit 1
  fi
  cp "$ROOT/deploy/.env.production.example" "$ENV_FILE"
  chmod 600 "$ENV_FILE" 2>/dev/null || true
  echo "Created $ENV_FILE. Fill the public URLs and external provider credentials, then rerun setup." >&2
  exit 2
}

env_value() {
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1
}

deployment_profile() {
  PROFILE=$(env_value SUPABASE_DEPLOYMENT)
  case "$PROFILE" in
    managed|self-hosted) printf '%s' "$PROFILE" ;;
    *) echo "SUPABASE_DEPLOYMENT must be managed or self-hosted." >&2; exit 1 ;;
  esac
}

compose() {
  CODEX_ENABLED=$(env_value CODEX_APP_SERVER_ENABLED)
  if [ "$PROFILE" = self-hosted ] && [ "$CODEX_ENABLED" = true ]; then
    docker compose --project-name nous-reader --env-file "$ENV_FILE" \
      -f "$ROOT/compose.yml" -f "$ROOT/deploy/compose.self-hosted.yml" \
      -f "$ROOT/deploy/compose.codex.yml" "$@"
  elif [ "$PROFILE" = self-hosted ]; then
    docker compose --project-name nous-reader --env-file "$ENV_FILE" \
      -f "$ROOT/compose.yml" -f "$ROOT/deploy/compose.self-hosted.yml" "$@"
  elif [ "$CODEX_ENABLED" = true ]; then
    docker compose --project-name nous-reader --env-file "$ENV_FILE" \
      -f "$ROOT/compose.yml" -f "$ROOT/deploy/compose.codex.yml" "$@"
  else
    docker compose --project-name nous-reader --env-file "$ENV_FILE" -f "$ROOT/compose.yml" "$@"
  fi
}

supabase_compose() {
  docker compose --project-name nous-reader-supabase --env-file "$SUPABASE_DIR/.env" \
    -f "$SUPABASE_DIR/docker-compose.yml" -f "$ROOT/deploy/supabase.override.yml" "$@"
}

config_tool() {
  ENV_DIR=$(CDPATH= cd -- "$(dirname -- "$ENV_FILE")" && pwd)
  ENV_NAME=$(basename -- "$ENV_FILE")
  docker run --rm \
    --mount "type=bind,source=$ROOT,target=/workspace" \
    --mount "type=bind,source=$ENV_DIR,target=/nous-config" \
    --workdir /workspace \
    node:22-alpine node deploy/config.mjs "$1" "/nous-config/$ENV_NAME" ${2:+"$2"}
}

ensure_self_hosted_supabase() {
  VERSION=$(tr -d '[:space:]' < "$ROOT/deploy/SUPABASE_VERSION")
  docker run --rm \
    --mount "type=bind,source=$ROOT/deploy,target=/work" \
    --env SUPABASE_VERSION="$VERSION" \
    --entrypoint sh \
    alpine/git@sha256:fac7bc2c12aa52bff1c78a26359990e149954a60cdd5d6e20e7e009666c73e0a -ec '
      destination=/work/supabase-project
      if [ -d "$destination" ]; then
        [ -f "$destination/.nous-version" ] && [ "$(cat "$destination/.nous-version")" = "$SUPABASE_VERSION" ] || {
          echo "Existing Supabase bundle does not match deploy/SUPABASE_VERSION; back up and follow the documented upgrade procedure." >&2
          exit 1
        }
        exit 0
      fi
      work=/work/.supabase-download
      rm -rf "$work"
      git init "$work"
      cd "$work"
      git remote add origin https://github.com/supabase/supabase.git
      git sparse-checkout init --cone
      git sparse-checkout set docker
      git -c protocol.version=2 fetch --depth=1 --filter=blob:none origin "$SUPABASE_VERSION"
      [ "$(git rev-parse FETCH_HEAD)" = "$SUPABASE_VERSION" ]
      git checkout --detach FETCH_HEAD
      mv docker "$destination"
      printf "%s\n" "$SUPABASE_VERSION" > "$destination/.nous-version"
      cp "$destination/.env.example" "$destination/.env"
      cd /work
      rm -rf "$work"
    '

  if [ ! -f "$SUPABASE_DIR/.nous-secrets-generated" ]; then
    docker run --rm \
      --mount "type=bind,source=$SUPABASE_DIR,target=/workspace" \
      --workdir /workspace \
      node:22-alpine sh -ec '
        apk add --no-cache openssl >/dev/null
        sh utils/generate-keys.sh --update-env >/dev/null
        sh utils/add-new-auth-keys.sh --update-env >/dev/null
        touch .nous-secrets-generated
      '
  fi

  config_tool configure /workspace/deploy/supabase-project/.env
  chmod 600 "$ENV_FILE" "$SUPABASE_DIR/.env" 2>/dev/null || true
}

run_smoke() {
  compose --profile tools run --rm "$@" smoke || return
  compose --profile tools run --rm -T db-tools sh -ec \
    'pg_isready --dbname="$DATABASE_URL" >/dev/null && [ "$(psql "$DATABASE_URL" -Atqc "select 1")" = "1" ]' || return
  echo "Healthy: database"
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

project_storage_tool() {
  compose --profile tools run --build --rm -T --user "$(id -u):$(id -g)" source-storage-tools "$@"
}

set_release_commit() {
  # Check untracked files that can change the backend build or applied migrations.
  if ! NOUS_RELEASE_COMMIT=$(git -C "$ROOT" rev-parse HEAD 2>/dev/null) ||
    ! checkout_changes=$(git -C "$ROOT" status --porcelain --untracked-files=no 2>/dev/null) ||
    ! backend_changes=$(git -C "$ROOT" status --porcelain --untracked-files=normal -- \
      Dockerfile.dockerignore apps/backend/src packages patches 2>/dev/null) ||
    ! local_migrations=$(git -C "$ROOT" ls-files --others -- ':(glob)supabase/migrations/*.sql' 2>/dev/null) ||
    [ -n "$checkout_changes$backend_changes$local_migrations" ]; then
    NOUS_RELEASE_COMMIT=
    echo "Release commit unavailable: build source is not a clean Git checkout." >&2
  fi
  export NOUS_RELEASE_COMMIT
}

preflight
ensure_env_file
PROFILE=$(deployment_profile)

case "$COMMAND" in
  config)
    config_tool check
    compose config --quiet
    ;;
  setup)
    set_release_commit
    if [ "$PROFILE" = self-hosted ]; then
      config_tool check-bootstrap
      ensure_self_hosted_supabase
      config_tool check
      supabase_compose up -d --wait
    else
      config_tool check
    fi
    compose config --quiet
    compose up -d --build --remove-orphans --wait
    run_smoke
    compose ps
    ;;
  up)
    config_tool check
    if [ "$PROFILE" = self-hosted ]; then
      [ -f "$SUPABASE_DIR/.nous-version" ] || {
        echo "Run setup before up for a self-hosted deployment." >&2
        exit 1
      }
      supabase_compose up -d --wait
    fi
    compose up -d --remove-orphans --wait
    ;;
  status)
    config_tool check
    compose ps
    if [ "$PROFILE" = self-hosted ]; then
      supabase_compose ps
    fi
    ;;
  logs)
    compose logs -f "$@"
    ;;
  redeploy)
    release_rejected_status=65
    config_tool check || exit 1
    compose config --quiet || exit 1
    set_release_commit
    compose build || exit 1
    if migration_output=$(compose run --rm -T --no-deps migrate 2>&1); then
      printf '%s\n' "$migration_output"
    else
      printf '%s\n' "$migration_output" >&2
      case "$migration_output" in
        *"Remote migration versions not found in local migrations directory"*)
          echo "Candidate rejected before cutover: applied migration history is missing from the release." >&2
          exit "$release_rejected_status"
          ;;
      esac
      echo "Migration failed before cutover." >&2
      exit 1
    fi
    # Match the backend healthcheck's start period plus six interval/timeout cycles.
    compose run --rm -T --no-deps -e TMPDIR=/tmp backend timeout -s KILL 100s bun run apps/backend/src/server.ts --release-check
    # Migrations already passed. Keep the live frontend until the new backend is healthy.
    compose up -d --no-deps --remove-orphans --wait backend || exit 1
    compose up -d --no-deps --wait frontend || exit 1
    run_smoke --no-deps || exit 1
    compose ps || exit 1
    ;;
  smoke)
    config_tool check
    run_smoke
    ;;
  contract)
    config_tool check
    [ -n "$(env_value SUPABASE_JWT_SECRET)" ] || {
      echo "The canonical Auth/RLS contract test requires SUPABASE_JWT_SECRET on a disposable self-hosted or staging environment." >&2
      exit 1
    }
    compose --profile tools run --rm contract-test
    ;;
  codex-login)
    [ "$(env_value CODEX_APP_SERVER_ENABLED)" = true ] || {
      echo "Set CODEX_APP_SERVER_ENABLED=true before starting Codex login." >&2
      exit 1
    }
    compose exec backend codex login --device-auth
    ;;
  down)
    compose down
    ;;
  admin)
    compose --profile tools run --rm admin-bootstrap
    ;;
  backup)
    if ! command -v tar >/dev/null 2>&1 ||
      { ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; }; then
      echo "Backup requires tar and sha256sum or shasum." >&2
      exit 1
    fi
    umask 077
    mkdir -p "$ROOT/deploy/backups"
    BACKUP_STEM="nous-$(date -u +%Y%m%dT%H%M%SZ)"
    BACKUP_PATH="$ROOT/deploy/backups/$BACKUP_STEM.dump"
    STORAGE_BACKUP_PATH="$ROOT/deploy/backups/$BACKUP_STEM.project-sources.tar"
    DATABASE_PART="$BACKUP_PATH.partial"
    STORAGE_PART="$STORAGE_BACKUP_PATH.partial"
    if [ -e "$BACKUP_PATH" ] || [ -e "$STORAGE_BACKUP_PATH" ] ||
      [ -e "$DATABASE_PART" ] || [ -e "$STORAGE_PART" ]; then
      echo "A backup with this timestamp already exists; retry in one second." >&2
      exit 1
    fi
    STORAGE_WORK_DIRECTORY=$(mktemp -d "$ROOT/deploy/backups/.$BACKUP_STEM.storage.XXXXXX")
    STORAGE_DIRECTORY="$STORAGE_WORK_DIRECTORY/artifact"
    VERIFY_DIRECTORY=$(mktemp -d "$ROOT/deploy/backups/.$BACKUP_STEM.verify.XXXXXX")
    cleanup_backup() {
      rm -rf "$DATABASE_PART" "$STORAGE_PART" "$STORAGE_WORK_DIRECTORY" "$VERIFY_DIRECTORY"
    }
    trap cleanup_backup 0 1 2 15

    compose --profile tools run --rm -T db-tools sh -c \
      'pg_dump "$DATABASE_URL" --format=custom --exclude-schema=storage' > "$DATABASE_PART"
    compose --profile tools run --rm -T db-tools pg_restore --list < "$DATABASE_PART" >/dev/null
    DATABASE_SHA256=$(sha256_file "$DATABASE_PART")
    project_storage_tool bun run scripts/evidence/project-source-storage-artifact.ts \
      backup "/backups/$(basename "$STORAGE_WORK_DIRECTORY")/artifact" "$DATABASE_SHA256"
    tar -C "$STORAGE_DIRECTORY" -cf "$STORAGE_PART" .
    tar -xf "$STORAGE_PART" -C "$VERIFY_DIRECTORY"
    project_storage_tool bun run scripts/evidence/project-source-storage-artifact.ts \
      verify "/backups/$(basename "$VERIFY_DIRECTORY")" "$DATABASE_SHA256"

    mv "$STORAGE_PART" "$STORAGE_BACKUP_PATH"
    mv "$DATABASE_PART" "$BACKUP_PATH"
    cleanup_backup
    trap - 0 1 2 15
    printf '%s\n%s\n' "$BACKUP_PATH" "$STORAGE_BACKUP_PATH"
    ;;
  restore)
    BACKUP_PATH=${1:-}
    STORAGE_BACKUP_PATH=${2:-}
    if ! command -v tar >/dev/null 2>&1 ||
      { ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; }; then
      echo "Restore requires tar and sha256sum or shasum." >&2
      exit 1
    fi
    if [ ! -f "$BACKUP_PATH" ] || [ ! -f "$STORAGE_BACKUP_PATH" ] ||
      [ "${CONFIRM_RESTORE:-}" != "nous-reader" ]; then
      echo "Set CONFIRM_RESTORE=nous-reader and pass the matching dump and project Storage archive." >&2
      exit 1
    fi
    umask 077
    mkdir -p "$ROOT/deploy/backups"
    RESTORE_DIRECTORY=$(mktemp -d "$ROOT/deploy/backups/.restore-project-storage.XXXXXX")
    cleanup_restore() {
      rm -rf "$RESTORE_DIRECTORY"
    }
    trap cleanup_restore 0 1 2 15

    compose --profile tools run --rm -T db-tools pg_restore --list < "$BACKUP_PATH" >/dev/null
    DATABASE_SHA256=$(sha256_file "$BACKUP_PATH")
    tar -xf "$STORAGE_BACKUP_PATH" -C "$RESTORE_DIRECTORY"
    project_storage_tool bun run scripts/evidence/project-source-storage-artifact.ts \
      verify "/backups/$(basename "$RESTORE_DIRECTORY")" "$DATABASE_SHA256"
    compose --profile tools run --rm -T db-tools sh -c \
      'pg_restore --dbname="$DATABASE_URL" --clean --if-exists --no-owner --exit-on-error --single-transaction' \
      < "$BACKUP_PATH"
    project_storage_tool bun run scripts/evidence/project-source-storage-artifact.ts \
      restore "/backups/$(basename "$RESTORE_DIRECTORY")" "$DATABASE_SHA256"

    cleanup_restore
    trap - 0 1 2 15
    ;;
  *)
    echo "Usage: sh deploy/nous.sh config|setup|up|status|logs [service]|redeploy|smoke|contract|codex-login|down|admin|backup|restore <dump> <storage-archive.tar>" >&2
    exit 1
    ;;
esac
