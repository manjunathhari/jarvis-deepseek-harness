#!/bin/sh
# Alfred's DSH, as the alfred user: install the worker shipped in this image and run
# the profile. The admin screen stays on loopback inside this container (nothing is published).
set -eu
PROFILE_DIR="$DSH_HOME/profiles/alfred"
mkdir -p "$PROFILE_DIR"
printf '# dsh profile root. Edit cordis.patch.yml, not this file.\n[]\n' > "$PROFILE_DIR/cordis.yml"
cp /opt/alfred/profile/cordis.patch.yml "$PROFILE_DIR/cordis.patch.yml"
dsh plugin --profile alfred add /opt/alfred/jarvis-alfred-worker.tgz >/dev/null
node -e '
  const f = process.argv[1]; const fs = require("fs");
  const p = JSON.parse(fs.readFileSync(f, "utf8"));
  p.dsh = { ...(p.dsh ?? {}), profile: { ...(p.dsh?.profile ?? {}),
    bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "jarvis-alfred-worker"] } };
  fs.writeFileSync(f, JSON.stringify(p, null, 2));
' "$PROFILE_DIR/package.json"
echo "alfred: worker $(node -p "require('$PROFILE_DIR/node_modules/jarvis-alfred-worker/package.json').version"), model ${ALFRED_MODEL:-claude-sonnet-5-5}"
exec dsh --profile alfred --no-open --host 127.0.0.1 --port 3081
