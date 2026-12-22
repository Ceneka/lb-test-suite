# Adds the Docker CLI (plus local DB dump clients) to LazyBackup's published
# runner for local Docker/database scenarios. mariadb-connector-c carries the
# caching_sha2_password plugin MySQL 8 users need by default. The app itself shells out to
# `docker` (src/lib/docker/volumes.ts), so a CLI plus DOCKER_HOST is enough.
ARG BASE_IMAGE=lbt-lazybackup:dev-base
FROM ${BASE_IMAGE}

USER root
RUN apk add --no-cache docker-cli postgresql-client mariadb-client mariadb-connector-c openssl
