#!/usr/bin/env bash
# Applies D1 migrations, then deploys the Worker (docs/decisions.md D-028).
#
# Migrations go first so that new code never runs against an old schema. On the
# very first deploy the database does not exist yet, so the migration step
# fails with wrangler's "database not found" error. Only that error switches
# to the old order (deploy creates the database, then migrate). Any other
# migration failure stops the script before deploying.
set -euo pipefail

# The binding name, not the database name, so forks that rename the database
# still migrate the right one.
DB=DB
# Wrangler 4.151.1: "Couldn't find a D1 DB named '<name>' (bound as '<binding>') in the API."
MISSING="Couldn't find a D1 DB named '"

status=0
out=$(npx wrangler d1 migrations apply "$DB" --remote 2>&1) || status=$?
printf '%s\n' "$out"

if [ "$status" -eq 0 ]; then
  exec npx wrangler deploy
fi

if printf '%s' "$out" | grep -qF "$MISSING"; then
  echo "deploy.sh: database not found, first deploy: deploying before migrating" >&2
  npx wrangler deploy
  exec npx wrangler d1 migrations apply "$DB" --remote
fi

echo "deploy.sh: migration failed, not deploying" >&2
exit 1
