// Tiny SMTP sink for the email-alert scenarios.
// Accepts any AUTH (never stores or logs credentials), collects messages and
// appends them as JSON lines to /tmp/smtp/messages.jsonl. Serves GET /health
// on port 8081 for the compose healthcheck.
const fs = require('node:fs');
const net = require('node:net');

const dir = '/tmp/smtp';
fs.mkdirSync(dir, { recursive: true });
const logPath = dir + '/messages.jsonl';
fs.writeFileSync(logPath, '');

const server = net.createServer((socket) => {
  socket.setEncoding('utf8');
  let buffer = '';
  let inData = false;
  let dataLines = [];
  let message = { from: '', to: [], data: '' };
  let authStep = 0;

  const send = (line) => socket.write(line + '\r\n');

  const handleLine = (line) => {
    if (inData) {
      if (line === '.') {
        inData = false;
        message.data = dataLines.join('\r\n');
        fs.appendFileSync(
          logPath,
          JSON.stringify({
            from: message.from,
            to: message.to,
            data: message.data,
          }) + '\n'
        );
        dataLines = [];
        message = { from: '', to: [], data: '' };
        send('250 OK');
      } else {
        dataLines.push(line.startsWith('..') ? line.slice(1) : line);
      }
      return;
    }
    if (authStep === 1) {
      authStep = 2;
      send('334 UGFzc3dvcmQ6');
      return;
    }
    if (authStep === 2) {
      authStep = 0;
      send('235 Authentication successful');
      return;
    }
    const upper = line.toUpperCase();
    if (upper.startsWith('EHLO')) {
      socket.write('250-localhost\r\n250-AUTH PLAIN LOGIN\r\n250 OK\r\n');
    } else if (upper.startsWith('HELO')) {
      send('250 localhost');
    } else if (upper.startsWith('AUTH LOGIN')) {
      authStep = 1;
      send('334 VXNlcm5hbWU6');
    } else if (upper.startsWith('AUTH PLAIN')) {
      send('235 Authentication successful');
    } else if (upper.startsWith('MAIL FROM:')) {
      message.from = line.slice(10).trim();
      send('250 OK');
    } else if (upper.startsWith('RCPT TO:')) {
      message.to.push(line.slice(8).trim());
      send('250 OK');
    } else if (upper === 'DATA') {
      inData = true;
      dataLines = [];
      send('354 End data with <CR><LF>.<CR><LF>');
    } else if (upper === 'RSET') {
      message = { from: '', to: [], data: '' };
      dataLines = [];
      send('250 OK');
    } else if (upper === 'NOOP') {
      send('250 OK');
    } else if (upper === 'QUIT') {
      send('221 Bye');
      socket.end();
    } else {
      send('250 OK');
    }
  };

  socket.on('data', (chunk) => {
    buffer += chunk;
    let idx = buffer.indexOf('\r\n');
    while (idx !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      handleLine(line);
      idx = buffer.indexOf('\r\n');
    }
  });
  socket.on('error', () => {});
  send('220 localhost ESMTP sink');
});

server.listen(2525, '0.0.0.0', () => {
  console.log('smtp sink listening on 2525');
});

Bun.serve({
  port: 8081,
  hostname: '0.0.0.0',
  fetch() {
    return new Response('ok');
  },
});
