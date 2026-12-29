#!/bin/sh
set -eu

if [ "$#" -gt 0 ]; then
  exec java -jar /app/app.jar "$@"
fi

release=${NF_DEPLOYMENT_SHA:-${RAILWAY_GIT_COMMIT_SHA:-${RELEASE_ID:-unknown}}}
case "$release" in
  *[!a-zA-Z0-9._-]*) printf 'Invalid release ID\n' >&2; exit 2 ;;
esac

sed "s|</head>|<meta name=\"snapflow-release\" content=\"$release\"></head>|" \
  /app/index.template.html > /app/public/index.html

exec java -jar /app/app.jar \
  "--server.port=${PORT:-8080}" \
  --spring.web.resources.static-locations=file:/app/public/
