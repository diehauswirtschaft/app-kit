# Shared PostgreSQL pilot/test recipe. Official base retained by immutable digest;
# upgrade actual vulnerable libraries and REMOVE the unused root-switch helper.
FROM docker.io/library/postgres:19-alpine@sha256:6b82e2d3451fb17269ec8993e3aaad8e02f8d729c8c207a0a3cb83a3e938b6b8
RUN apk add --no-cache --upgrade krb5-libs=1.22.3-r0 libxslt=1.1.43-r4 \
    && rm -f /usr/local/bin/gosu
# PostgreSQL must never rely on a root entrypoint or gosu in this recipe.
USER 70:70
