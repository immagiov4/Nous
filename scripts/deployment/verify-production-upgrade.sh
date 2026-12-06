#!/usr/bin/env bash
set -euo pipefail

if [[ ${GITHUB_ACTIONS:-} != true ]]; then
  echo 'The upgrade check resets the disposable GitHub Actions Supabase database.' >&2
  exit 1
fi

baseline=${NOUS_PRODUCTION_BASELINE:-apps/backend/tests/workflows/fixtures/production-1462887.json}
release=$(node -p 'require(process.argv[1]).commit' "$(realpath "$baseline")")
candidate=$(git rev-parse HEAD)
previous=$(mktemp -d "$RUNNER_TEMP/nous-release-upgrade.XXXXXX")
git worktree add --detach "$previous" "$release"

stop_backend() {
  if [[ -n ${backend_pid:-} ]]; then
    kill "$backend_pid" 2>/dev/null || true
    wait "$backend_pid" || true
    backend_pid=
  fi
}
trap 'stop_backend; git worktree remove --force "$previous"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

(cd "$previous" && bun install --frozen-lockfile --ignore-scripts)
# This is the last check against this stack. Reset using the old release's migrations,
# then keep its database and registry intact through the candidate migration and startup.
echo "Initializing database from release $release"
sed -i -E "s/^major_version = [0-9]+$/major_version = ${NOUS_CI_POSTGRES_MAJOR:?}/" "$previous/supabase/config.toml"
bunx supabase --workdir "$previous" db reset --local
supabase_env=$(bunx supabase status -o env)
eval "$supabase_env"
export DATABASE_URL="$DB_URL" SUPABASE_URL="$API_URL"
export SUPABASE_JWT_SECRET="$JWT_SECRET" SUPABASE_SERVICE_ROLE_KEY="$SERVICE_ROLE_KEY"
export NODE_ENV=production AUTH_MODE=supabase BACKEND_HOST=127.0.0.1 BACKEND_PORT=3301
export LIBRARY_EXPORT_ROOT="$RUNNER_TEMP/nous-upgrade-library-exports"

bun -e '
  import assert from "node:assert/strict";
  import postgres from "postgres";

  const sql = postgres(process.env.DATABASE_URL);
  try {
    const [{ server_version_num }] = await sql`show server_version_num`;
    console.log(`Upgrade database server_version_num=${server_version_num}`);
    assert.equal(
      Math.trunc(Number(server_version_num) / 10_000),
      Number(process.env.NOUS_CI_POSTGRES_MAJOR),
      "Unexpected upgrade database major version",
    );
  } finally {
    await sql.end();
  }
'

start_and_check_backend() {
  local checkout=$1 commit=$2
  local health
  if curl --silent --max-time 5 "http://$BACKEND_HOST:$BACKEND_PORT/health" >/dev/null; then
    echo '::error::The upgrade check requires a free backend port.'
    return 1
  fi
  echo "Starting backend $commit"
  (cd "$checkout" && export NOUS_RELEASE_COMMIT="$commit" && exec bun apps/backend/src/server.ts) &
  backend_pid=$!
  while kill -0 "$backend_pid" 2>/dev/null; do
    if health=$(curl --fail --silent --max-time 5 "http://$BACKEND_HOST:$BACKEND_PORT/health"); then
      printf '%s' "$health" | node -e '
        const { status, commit } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
        const [expected, allowMissingCommit] = process.argv.slice(1);
        if (status !== "ok") throw new Error("Unexpected backend health status");
        if (commit === undefined && allowMissingCommit === "allow-missing-commit") {
          console.log(`::warning::Committed fallback backend ${expected} reached /health without reporting a commit.`);
        } else if (commit !== expected) {
          throw new Error(`Backend /health did not report the expected commit ${expected}`);
        }
      ' "$commit" "${3:-}"
      echo "Backend $commit reached HTTP readiness."
      stop_backend
      return
    fi
    sleep 1
  done
  local exit_status=0
  wait "$backend_pid" || exit_status=$?
  backend_pid=
  echo "::error::Backend $commit exited before HTTP readiness (status $exit_status). See startup output above."
  return 1
}

check_persisted_registry() {
  bun --tsconfig-override apps/backend/tsconfig.json -e '
    import assert from "node:assert/strict";
    import postgres from "postgres";
    import { createProductionRegistry, WORKFLOW_SET_VERSION } from "./apps/backend/src/workflows/runtime/workflowRuntimeComposition.ts";

    const expected = process.argv[1] ? await Bun.file(process.argv[1]).json() : {
      workflowSetVersion: WORKFLOW_SET_VERSION,
      deployments: createProductionRegistry().listDefinitionDeployments(),
    };
    const definitions = Object.fromEntries(expected.deployments.map(deployment => [deployment.current.workflowId, deployment]));
    const sql = postgres(process.env.DATABASE_URL);
    try {
      const [registry] = await sql`select current_workflow_set_version::integer as version, current_manifest as manifest
        from public.workflow_definition_registry_deployments where registry_scope = ${"nous-reader"}`;
      assert.equal(registry?.version, expected.workflowSetVersion, "Unexpected persisted workflow set version");
      assert.deepEqual(registry.manifest, expected.deployments);
      const rows = await sql`select workflow_id, current_deployment from public.workflow_definition_deployments
        where workflow_id in ${sql(Object.keys(definitions))}`;
      assert.deepEqual(Object.fromEntries(rows.map(row => [row.workflow_id, row.current_deployment])), definitions);
      console.log(`Verified persisted workflow set ${registry.version} (${rows.length} workflows).`);
    } finally {
      await sql.end();
    }
  ' "$@"
}

previous_health_mode=
if [[ -z ${NOUS_PRODUCTION_BASELINE:-} ]]; then
  previous_health_mode=allow-missing-commit
fi
start_and_check_backend "$previous" "$release" "$previous_health_mode"
echo "Applying migrations for candidate $candidate to the release database"
bun run supabase:repair-research-reasoning-migration
bunx supabase db push --db-url "$DATABASE_URL" --yes
check_persisted_registry "$baseline"
start_and_check_backend "$PWD" "$candidate"
check_persisted_registry
