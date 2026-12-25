/** A small in-memory IMAP server for tests: enough of the protocol for ImapFlow to sync from. */
const net = require('net');

const quote = (value) =>
  value === null || value === undefined ? 'NIL' : `"${String(value).replace(/(["\\])/g, '\\$1')}"`;
const header = (source, name) => {
  const line = source
    .split('\r\n\r\n', 1)[0]
    .split('\r\n')
    .find((l) => l.toLowerCase().startsWith(`${name}: `));
  return line ? line.slice(name.length + 2) : null;
};
const address = (value) => {
  if (!value) return 'NIL';
  const [user, host] = value.replace(/^.*</, '').replace('>', '').split('@');
  return `((NIL NIL ${quote(user)} ${quote(host)}))`;
};

function envelope(source) {
  const h = (name) => header(source, name);
  const from = address(h('from'));
  return `(${quote(h('date'))} ${quote(h('subject'))} ${from} ${from} ${from} ${address(h('to'))} NIL NIL ${quote(h('in-reply-to'))} ${quote(h('message-id'))})`;
}

function inSet(set, value, max) {
  return set.split(',').some((part) => {
    const [a, b = a] = part.split(':').map((n) => (n === '*' ? max : Number(n)));
    return value >= Math.min(a, b) && value <= Math.max(a, b);
  });
}

class FakeImap {
  constructor() {
    this.boxes = new Map();
    this.log = [];
    this.failSearch = false; // answer SEARCH with NO
    this.dropOn = null; // close the connection when this UID is fetched
    this.omit = null; // leave this UID out of FETCH replies
    this.blank = null; // send this UID with an empty body
    this.refuseMove = false;
    this.sockets = new Set();
  }

  box(name, flags = '') {
    const box = { flags, uidValidity: 1, uidNext: 1, messages: new Map() };
    this.boxes.set(name, box);
    return box;
  }

  add(name, source, flags = []) {
    const box = this.boxes.get(name);
    box.messages.set(box.uidNext, { source, flags });
    return box.uidNext++;
  }

  count(command) {
    return this.log.filter((line) => line.startsWith(command)).length;
  }

  listen() {
    this.server = net.createServer((socket) => this.serve(socket));
    return new Promise((resolve) =>
      this.server.listen(0, '127.0.0.1', () => resolve(this.server.address().port)),
    );
  }

  close() {
    this.sockets.forEach((s) => s.destroy());
    return new Promise((resolve) => this.server.close(resolve));
  }

  serve(socket) {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
    let box = null;
    let buffer = '';
    const send = (line) => socket.write(`${line}\r\n`);
    send('* OK [CAPABILITY IMAP4rev1] ready');

    const run = (line) => {
      const [tag, ...rest] = line.split(' ');
      let command = rest.join(' ');
      this.log.push(command.replace(/^LOGIN .*/, 'LOGIN'));
      const uid = /^UID /i.test(command);
      if (uid) command = command.slice(4);
      const verb = command.split(' ', 1)[0].toUpperCase();
      const args = command.slice(verb.length + 1);
      const ok = (text = 'done') => send(`${tag} OK ${text}`);

      if (verb === 'CAPABILITY') send('* CAPABILITY IMAP4rev1');
      if (verb === 'LOGOUT') {
        send('* BYE');
        ok();
        socket.end();
        return;
      }
      if (verb === 'LIST') {
        if (/"" ""$|"" $/.test(args)) send('* LIST (\\Noselect) "/" ""');
        else for (const [name, b] of this.boxes) send(`* LIST (${b.flags}) "/" ${quote(name)}`);
      }
      if (verb === 'SELECT' || verb === 'EXAMINE') {
        box = this.boxes.get(args.replace(/^"|"$/g, ''));
        if (!box) return send(`${tag} NO no such mailbox`);
        send('* FLAGS (\\Seen \\Flagged \\Deleted)');
        send(`* ${box.messages.size} EXISTS`);
        send(`* OK [UIDVALIDITY ${box.uidValidity}] ok`);
        send(`* OK [UIDNEXT ${box.uidNext}] ok`);
        return ok(verb === 'EXAMINE' ? '[READ-ONLY] done' : '[READ-WRITE] done');
      }
      if (verb === 'SEARCH') {
        if (this.failSearch) return send(`${tag} NO search failed`);
        {
          const set = /UID (\S+)/.exec(args)?.[1] || '1:*';
          const found = [...box.messages.keys()].filter((id) => inSet(set, id, box.uidNext));
          send(`* SEARCH ${found.join(' ')}`);
        }
      }
      if (this.refuseMove && /^(MOVE|COPY)$/.test(verb)) return send(`${tag} NO refused`);
      if (verb === 'FETCH') {
        const set = args.split(' ', 1)[0];
        let seq = 0;
        for (const [id, message] of box.messages) {
          seq++;
          const max = uid ? box.uidNext - 1 : box.messages.size;
          if (!inSet(set, uid ? id : seq, max)) continue;
          if (id === this.dropOn && /BODY/.test(args)) return socket.destroy();
          if (id === this.omit && /BODY/.test(args)) continue;
          const items = [`UID ${id}`];
          if (/FLAGS/.test(args)) items.push(`FLAGS (${message.flags.join(' ')})`);
          if (/ENVELOPE/.test(args)) items.push(`ENVELOPE ${envelope(message.source)}`);
          const size = Buffer.byteLength(message.source);
          if (/RFC822\.SIZE/.test(args)) items.push(`RFC822.SIZE ${size}`);
          if (/BODYSTRUCTURE/.test(args)) {
            items.push('BODYSTRUCTURE ("TEXT" "PLAIN" NIL NIL NIL "7BIT" 1 1 NIL NIL NIL NIL)');
          }
          if (/BODY\.PEEK\[\]/.test(args)) {
            items.push(
              id === this.blank ? 'BODY[] {0}\r\n' : `BODY[] {${size}}\r\n${message.source}`,
            );
          }
          send(`* ${seq} FETCH (${items.join(' ')})`);
        }
      }
      return ok();
    };

    socket.on('data', (data) => {
      buffer += data;
      let end;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        run(line);
      }
    });
  }
}

module.exports = { FakeImap };
