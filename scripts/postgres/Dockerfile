# Shared PostgreSQL pilot/test recipe. Official base retained by immutable digest;
# upgrade actual vulnerable libraries and REMOVE the unused root-switch helper.
FROM docker.io/library/postgres:19-alpine@sha256:cac45fb483caee3668946088a1c0532db89d5285c28dbfeac889b4068296e06f
RUN apk add --no-cache --upgrade krb5-libs=1.22.3-r0 libxslt=1.1.43-r4 \
    && rm -f /usr/local/bin/gosu
# PostgreSQL must never rely on a root entrypoint or gosu in this recipe.
USER 70:70
