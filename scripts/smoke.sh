#!/bin/sh
set -eu
image=${1:-camberdock:review}
export COOLIFY_API_URL=http://127.0.0.1:3999 COOLIFY_TOKEN=test-only PANEL_PASSWORD=camberdock-test-only
docker compose -f docker-compose.yaml config --quiet
docker compose -f docker-compose.yaml -f compose.database.yml config --quiet
docker compose -f compose.standalone.yml config --quiet
docker compose -f compose.coolify-database.yaml config --quiet
CAMBERDOCK_IMAGE="$image" CAMBERDOCK_HOST=panel.example.com docker compose -f docker-compose.yaml -f compose.install.yaml config --quiet
bash -n install.sh
# The Coolify variant must stay docker-compose.yaml plus the override's proxy rules.
plain() { grep -v -e '^#' -e '^  #' -e '-allowGET=' -e '-allowPOST=' "$1"; }
test "$(plain docker-compose.yaml)" = "$(plain compose.coolify-database.yaml)"
test "$(grep -e '-allowGET=' -e '-allowPOST=' compose.database.yml)" = "$(grep -e '-allowGET=' -e '-allowPOST=' compose.coolify-database.yaml)"
id=$(docker run -d --network none -e COOLIFY_API_URL -e COOLIFY_TOKEN -e PANEL_PASSWORD "$image")
trap 'docker rm -fv "$id" >/dev/null' EXIT
docker exec "$id" sh -ec '
  test "$(id -u)" != 0
  test -w /data
  convex --version
  test -s /app/docker-compose.yaml
  test -s /app/compose.install.yaml
  test -s /app/install.sh
  generate_key check "$(printf "%064d" 0)" >/dev/null
  curl --retry 8 --retry-connrefused --retry-delay 1 -fsS http://localhost:3000/health
  test "$(curl -so /dev/null -w "%{http_code}" http://localhost:3000/api/state)" = 401
  curl -fsS -H "Authorization: Bearer $PANEL_PASSWORD" http://localhost:3000/api/state | grep -q "\"storage\":\"local\""
  curl -fsS http://localhost:3000/ | grep -q Camberdock
'

# Exercise both pre-interval settings and a subsequent restart on the same disposable volume.
for intervals in '{}' '{"sample":1}'; do
  docker exec "$id" bun -e '
    const previous = { quietHour: 17, soakHours: 37, sizing: "off", autoUpgrade: false }
    const backupEvery = JSON.parse(process.argv[1])
    if (Object.keys(backupEvery).length) previous.backupEvery = backupEvery
    await Bun.write("/data/policy.json", JSON.stringify(previous))
  ' "$intervals"
  docker restart "$id" >/dev/null
  docker exec "$id" curl --retry 8 --retry-connrefused --retry-delay 1 -fsS http://127.0.0.1:3000/health >/dev/null
  docker exec "$id" bun -e '
    const response = await fetch("http://127.0.0.1:3000/api/policy", {
      headers: { Authorization: "Bearer " + process.env.PANEL_PASSWORD }
    })
    if (!response.ok) throw Error("Policy unavailable after upgrade: " + response.status)
    const { policy } = await response.json()
    const assert = require("node:assert/strict")
    assert.equal(policy.quietHour, 17)
    assert.equal(policy.soakHours, 37)
    assert.equal(policy.sizing, "off")
    assert.equal(policy.autoUpgrade, false)
    assert.deepEqual(policy.backupEvery, JSON.parse(process.argv[1]))
  ' "$intervals"
done
