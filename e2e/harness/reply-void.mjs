/**
 * The reply that never came: a link that delivers the question and withholds the answer.
 *
 * A budget has three outcomes per request, and two of them were already measured: the owner
 * answers (`S36`), or the owner cannot be reached at all (`S37`/`S48`). The third is the one
 * an incident actually produces — the request arrives, the owner applies the decision and
 * journals it, and the reply is lost on the way back. The caller learns nothing: not the
 * value, not whether the decision happened.
 *
 * That gap is what makes a retry on transport failure a second grant. This process exists to
 * produce the gap without changing the site, because the site is not what is being measured:
 * it terminates mutual TLS, forwards each request to the owner over mutual TLS as a client,
 * waits for the owner's answer, and then — for the armed request only — destroys the client
 * socket instead of writing it. Everything above the socket is the deployment's own code.
 *
 * Arming is by request kind rather than by count, so a case drops exactly the comparison and
 * lets the read that precedes it through: `{ cmd: 'arm', match: 'cas' }`. Disarming
 * (`{ cmd: 'pass' }`) heals the link without restarting anything — which is what separates
 * "the link came back" from "the process came back", and a case needs the first to ask what
 * the member does after the truth becomes reachable again.
 *
 * IPC contract
 * ------------
 *   parent -> proxy : { cmd: 'arm', match: 'cas' | 'read' | 'any' }
 *                     { cmd: 'pass' }
 *                     { cmd: 'stop' }
 *   proxy -> parent : { type: 'ready', data: { port } }
 *                     { type: 'error', data: { message } }
 *
 * HTTP (mutual TLS in, mutual TLS out, TLS 1.3 both ways)
 * ------------------------------------------------------
 *   every path is forwarded verbatim; the reply is forwarded verbatim unless the request was
 *   the armed one, in which case the connection is destroyed after the owner has answered.
 */

import https from 'node:https';

const RAW = process.env.REPLY_VOID_CONFIG;
if (!RAW) {
  process.stderr.write('[reply-void] REPLY_VOID_CONFIG missing\n');
  process.exit(2);
}
const cfg = JSON.parse(RAW);
const send = (message) => process.send?.(message);

/** What is armed, and what has been done to whom. Read by the suite through `/state`. */
let armed = null;
let forwarded = 0;
let dropped = 0;

/** The request's own kind, so `cas` can be dropped without dropping the read before it. */
const kindOf = (path, body) => {
  if (path === '/decision') {
    try {
      const parsed = JSON.parse(body);
      return typeof parsed?.op === 'string' ? parsed.op : 'decision';
    } catch {
      return 'decision';
    }
  }
  return path.replace(/^\//, '') || 'root';
};

/** One question to the owner, over mutual TLS, as a client with the deployment's own cert. */
function upstreamRequest(path, body) {
  return new Promise((resolve, reject) => {
    const call = https.request(
      {
        host: '127.0.0.1',
        port: cfg.upstream.port,
        path,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
        ca: cfg.cert.ca,
        cert: cfg.cert.cert,
        key: cfg.cert.key,
        minVersion: 'TLSv1.3',
        servername: 'localhost',
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode ?? 500, body: Buffer.concat(chunks) }));
        response.on('error', reject);
      },
    );
    call.on('error', reject);
    call.end(body);
  });
}

const server = https.createServer(
  {
    key: cfg.cert.key,
    cert: cfg.cert.cert,
    ca: cfg.cert.ca,
    minVersion: 'TLSv1.3',
    requestCert: true,
    rejectUnauthorized: true,
  },
  (req, res) => {
    const path = req.url ?? '/';
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const kind = kindOf(path, body);
      try {
        forwarded += 1;
        const answer = await upstreamRequest(path, body);
        // The owner has applied and journalled by the time this line runs. Destroying the
        // socket here is the whole scenario: the decision exists, the knowledge of it does
        // not. `destroy` rather than a polite end, because a clean `FIN` after a complete
        // response would be a successful reply with an empty body.
        if (armed !== null && (armed === 'any' || armed === kind)) {
          armed = null;
          dropped += 1;
          res.socket?.destroy();
          return;
        }
        res.writeHead(answer.status, { 'content-type': 'application/json' });
        res.end(answer.body);
      } catch (error) {
        // A link that cannot reach the owner is a failure the caller must see as one, and
        // the site's own refusal (409) travels as a 409 because `RoutedDecisionLog` reads it.
        // The body names the condition instead of echoing the thrown message: a message is an
        // internal detail of whichever library refused, it makes the harness's payload depend
        // on that library's wording, and a forwarder that repeats it is an information
        // exposure the scanner is right to name (js/stack-trace-exposure, alert 33). The
        // diagnostic goes to this process's stderr, where the suite's log can read it.
        process.stderr.write(`[reply-void] upstream request failed: ${String(error?.message ?? error)}\n`);
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'upstream unreachable' }));
      }
    });
  },
);

server.on('error', (error) => {
  send({ type: 'error', data: { message: error.message } });
  process.exit(1);
});

server.listen(cfg.port ?? 0, '127.0.0.1', () => {
  send({ type: 'ready', data: { port: server.address().port } });
});

process.on('message', (message) => {
  if (message?.cmd === 'arm') {
    armed = message.match ?? 'any';
    send({ type: 'armed', data: { match: armed } });
  } else if (message?.cmd === 'pass') {
    armed = null;
    send({ type: 'armed', data: { match: null } });
  } else if (message?.cmd === 'state') {
    send({ type: 'state', data: { armed, forwarded, dropped } });
  } else if (message?.cmd === 'stop') {
    server.close(() => process.exit(0));
  }
});
