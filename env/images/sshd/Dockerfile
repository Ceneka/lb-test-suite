# SSH server used as a LazyBackup source/destination endpoint.
# Login as root with the generated test key, or as `lbt`/`lbtpass` for
# password-only scenarios. ships rsync/scp, database clients, git and a Docker
# CLI so the same image can back docker-volume / docker-exec tests.
FROM alpine:3.21

# ssh-a models a current Linux server with GNU findutils (the incremental
# deduplicated path source requires GNU find + GNU tar); the other SSH
# fixtures keep Alpine's BusyBox find so the fallback remains covered.
ARG INSTALL_FINDUTILS=0

RUN apk add --no-cache \
      openssh-server \
      openssh-client \
      rsync \
      bash \
      coreutils \
      tar \
      gzip \
      sqlite \
      python3 \
      postgresql-client \
      mariadb-client \
      git \
      docker-cli \
      nmap-ncat \
      acl \
      attr \
  && if [ "$INSTALL_FINDUTILS" = "1" ]; then apk add --no-cache findutils; fi

COPY entrypoint.sh /usr/local/bin/sshd-entrypoint.sh
RUN chmod +x /usr/local/bin/sshd-entrypoint.sh

EXPOSE 22

HEALTHCHECK --interval=3s --timeout=3s --start-period=3s --retries=20 \
  CMD nc -z 127.0.0.1 22 || exit 1

ENTRYPOINT ["/usr/local/bin/sshd-entrypoint.sh"]
