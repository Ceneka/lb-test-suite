#!/bin/sh
# Prepare a throwaway SSH server for the test suite.
set -eu

ssh-keygen -A

# `ssh-norsync` mimics hosts without rsync (small VPS/web hosting), so
# LazyBackup takes its SCP fallback.
if [ "${LBT_NO_RSYNC:-}" = "1" ]; then
  rm -f /usr/bin/rsync /usr/local/bin/rsync /bin/rsync
fi

mkdir -p /root/.ssh /run/sshd
chmod 700 /root/.ssh

if [ -f /authorized_keys/id_ed25519.pub ]; then
  cp /authorized_keys/id_ed25519.pub /root/.ssh/authorized_keys
  chmod 600 /root/.ssh/authorized_keys
fi

if ! id lbt >/dev/null 2>&1; then
  adduser -D -s /bin/bash lbt
  echo 'lbt:lbtpass' | chpasswd
fi
mkdir -p /home/lbt/.ssh
chmod 700 /home/lbt/.ssh
if [ -f /authorized_keys/id_ed25519.pub ]; then
  cp /authorized_keys/id_ed25519.pub /home/lbt/.ssh/authorized_keys
  chown -R lbt:lbt /home/lbt/.ssh
  chmod 600 /home/lbt/.ssh/authorized_keys
fi

# Non-login `sh -c` commands from LazyBackup must see the in-network docker
# daemon. A wrapper in /usr/local/bin (first in the standard PATH) avoids
# needing PermitUserEnvironment or a login shell.
if [ -n "${DOCKER_HOST:-}" ]; then
  cat >/usr/local/bin/docker <<EOF
#!/bin/sh
export DOCKER_HOST='${DOCKER_HOST}'
exec /usr/bin/docker "\$@"
EOF
  chmod 755 /usr/local/bin/docker
fi

# Replace the stock config: first-obtained-value semantics make appending
# duplicates unreliable, and this image only ever serves the test suite.
cat >/etc/ssh/sshd_config <<'EOF'
Port 22
HostKey /etc/ssh/ssh_host_ed25519_key
HostKey /etc/ssh/ssh_host_rsa_key
PermitRootLogin prohibit-password
PubkeyAuthentication yes
PasswordAuthentication yes
KbdInteractiveAuthentication no
PermitEmptyPasswords no
UsePAM no
UseDNS no
AllowUsers root lbt
Subsystem sftp internal-sftp
EOF

exec /usr/sbin/sshd -D -e
