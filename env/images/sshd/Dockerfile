# SSH server used as a LazyBackup source/destination endpoint.
# Login as root with the generated test key, or as `lbt`/`lbtpass` for
# password-only scenarios. ships rsync/scp, database clients, git and a Docker
# CLI so the same image can back docker-volume / docker-exec tests.
FROM alpine:3.21

RUN apk add --no-cache \
      openssh-server \
      openssh-client \
      rsync \
      bash \
      coreutils \
      tar \
      gzip \
      sqlite \
      postgresql-client \
      mariadb-client \
      git \
      docker-cli \
      nmap-ncat

COPY entrypoint.sh /usr/local/bin/sshd-entrypoint.sh
RUN chmod +x /usr/local/bin/sshd-entrypoint.sh

EXPOSE 22

HEALTHCHECK --interval=3s --timeout=3s --start-period=3s --retries=20 \
  CMD nc -z 127.0.0.1 22 || exit 1

ENTRYPOINT ["/usr/local/bin/sshd-entrypoint.sh"]
