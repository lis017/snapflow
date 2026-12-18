ARG BASE_IMAGE=snapflow-operations:local
FROM ${BASE_IMAGE} AS compiled-variants
USER 0
RUN set -eu; \
    entry="$(sed -n 's|.*src="/assets/\([^"]*\.js\)".*|\1|p' /app/index.template.html)"; \
    test -n "$entry"; \
    mkdir -p /artifacts; \
    cp "/app/public/assets/$entry" "/artifacts/candidate-$entry"; \
    printf '\n/* candidate release bundle */\n' >> "/artifacts/candidate-$entry"; \
    sed "s|/assets/$entry|/assets/candidate-$entry|" /app/index.template.html > /candidate.html

FROM ${BASE_IMAGE} AS blue
COPY --from=compiled-variants --chown=10001:10001 /artifacts/ /app/public/assets/

FROM blue AS green
COPY --from=compiled-variants /candidate.html /app/index.template.html

FROM green AS green-fault
USER 0
RUN sed -i 's|"start_url":[[:space:]]*"/"|"start_url": "/fault"|' /app/public/manifest.webmanifest \
    && grep -q '"start_url": "/fault"' /app/public/manifest.webmanifest
USER 10001:10001
