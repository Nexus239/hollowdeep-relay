// HOLLOWDEEP relay server: HTTP (/healthz) plus WebSockets on /ws, run by one relay Hub.
//   node index.mjs [--port N] [--host H] [--lag MS] [--jitter MS] [--fixed-codes]
// PORT / HOST env work too (default 127.0.0.1:4181; a host like Render sets HOST=0.0.0.0).
// TRUST_PROXY=1 behind a proxy: the visitor's address is the last X-Forwarded-For entry.
// --lag / --jitter delay every forwarded message (tests); --fixed-codes lets a host pick its code (tests).
import { createServer } from 'node:http';
import { randomInt } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { Hub, MAX_CONNECTIONS, MAX_PAYLOAD, MAX_PER_ADDRESS } from './relay.mjs';

const KEEPALIVE_MS = 20_000;

function addressOf(req, trustProxy) {
  const fwd = req.headers['x-forwarded-for'];
  if (trustProxy && fwd) {
    const list = (Array.isArray(fwd) ? fwd.join(',') : fwd).split(',');
    const last = list[list.length - 1].trim();
    if (last) return last;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

/**
 * Builds the server (not listening yet). opts: { lagMs, jitterMs, fixedCodes, trustProxy, log,
 * extraHttp(req, res) -> boolean } (extraHttp lets another module, e.g. feedback.mjs, answer
 * its own routes first; return true when it handled the request).
 */
export function createRelayServer(opts = {}) {
  const log = opts.log ?? (() => {});
  const hub = new Hub({
    random: () => randomInt(0, 2 ** 31) / 2 ** 31,
    lagMs: opts.lagMs ?? 0,
    jitterMs: opts.jitterMs ?? 0,
    fixedCodes: !!opts.fixedCodes,
  });
  const server = createServer((req, res) => {
    if (opts.extraHttp && opts.extraHttp(req, res)) return;
    const path = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && path === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok');
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
  });
  const perAddress = new Map();
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });
  const alive = new WeakSet();

  server.on('upgrade', (req, socket, head) => {
    const path = (req.url ?? '').split('?')[0];
    const refuse = (code, text) => { socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`); socket.destroy(); };
    if (path !== '/ws') { refuse(404, 'Not Found'); return; }
    // Only the game connects here. Browsers always send an Origin header; the game does not,
    // so any web page trying to use this relay is turned away.
    if (req.headers.origin) { refuse(403, 'Forbidden'); return; }
    const ip = addressOf(req, !!opts.trustProxy);
    if (wss.clients.size >= MAX_CONNECTIONS || (perAddress.get(ip) ?? 0) >= MAX_PER_ADDRESS) { refuse(429, 'Too Many Requests'); return; }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req, ip));
  });

  wss.on('connection', (ws, _req, ip) => {
    alive.add(ws);
    perAddress.set(ip, (perAddress.get(ip) ?? 0) + 1);
    const session = hub.connect({
      sendText: (s) => { if (ws.readyState === WebSocket.OPEN) ws.send(s); },
      sendBinary: (b) => { if (ws.readyState === WebSocket.OPEN) ws.send(b, { binary: true }); },
      close: (code, reason) => {
        // Polite close first (the client hears why), cut off if it does not finish.
        try { ws.close(code, reason); } catch { ws.terminate(); }
        setTimeout(() => { if (ws.readyState !== WebSocket.CLOSED) ws.terminate(); }, 2000).unref();
      },
    }, ip);
    ws.on('message', (data, isBinary) => {
      try {
        // ws hands binary frames over as one Buffer (binaryType 'nodebuffer', the default).
        if (isBinary) session.onBinary(data);
        else session.onText(data.toString());
      } catch (err) {
        log(`message error: ${err instanceof Error ? err.stack : String(err)}`);
        ws.terminate();
      }
    });
    ws.on('pong', () => alive.add(ws));
    ws.on('close', () => {
      const n = (perAddress.get(ip) ?? 1) - 1;
      if (n > 0) perAddress.set(ip, n); else perAddress.delete(ip);
      const code = session.room?.code;
      session.close();
      if (code) log(`left room ${code} (${hub.rooms.size} rooms open)`);
    });
    ws.on('error', () => ws.terminate());
  });

  const clock = setInterval(() => {
    try { hub.tick(); } catch (err) { log(`tick error: ${err instanceof Error ? err.stack : String(err)}`); }
  }, 250);
  const keepalive = setInterval(() => {
    for (const ws of wss.clients) {
      if (!alive.has(ws)) { ws.terminate(); continue; }
      alive.delete(ws);
      ws.ping();
    }
  }, KEEPALIVE_MS);

  return {
    server,
    hub,
    wss,
    /** Starts listening; resolves with the real port (0 picks a free one). */
    listen(port, host) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => resolve(server.address().port));
      });
    },
    close() {
      clearInterval(clock);
      clearInterval(keepalive);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function flag(argv, name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
}

const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const argv = process.argv.slice(2);
  const port = Number(flag(argv, '--port', process.env.PORT ?? 4181));
  const host = flag(argv, '--host', process.env.HOST ?? '127.0.0.1');
  const lagMs = Number(flag(argv, '--lag', 0)) || 0;
  const jitterMs = Number(flag(argv, '--jitter', 0)) || 0;
  const log = (msg) => console.log(`[relay] ${new Date().toTimeString().slice(0, 8)} ${msg}`);
  const relay = createRelayServer({ lagMs, jitterMs, fixedCodes: argv.includes('--fixed-codes'), trustProxy: process.env.TRUST_PROXY === '1', log });
  process.on('uncaughtException', (err) => log(`uncaught: ${err.stack ?? err}`));
  relay.listen(port, host).then((p) => log(`listening on http://${host}:${p} (ws on /ws, lag ${lagMs} ms, jitter ${jitterMs} ms)`));
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      log(`stopping (${relay.hub.stats.forwarded} messages, ${relay.hub.stats.forwardedBytes} bytes forwarded)`);
      relay.close().then(() => process.exit(0));
      setTimeout(() => process.exit(0), 1000).unref();
    });
  }
}
