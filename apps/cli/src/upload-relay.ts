import { once } from "node:events";
import { existsSync, readdirSync, statSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { sleep } from "./util.js";

/**
 * Cloudflare refuses a request body over 100 MB, so a run's tunnel cannot take
 * a bigger app in one request. The runner's agent-device daemon does accept an
 * upload in ranges (`content-range`, answered with 308 and the next offset) and
 * the client resumes from that offset, but it always sends the whole rest of
 * the file. This relay sits between the two: it passes one piece on, then lets
 * the client resume with the next.
 */
export const PIECE_BYTES = 32 * 1024 * 1024;

/** Apps below this go straight to the tunnel. Bundles are measured before compression. */
const RELAY_FROM_BYTES = 90 * 1000 * 1000;

const UPLOAD_COMMANDS = new Set(["install", "reinstall", "install-from-source"]);
const APP_FILE = /\.(app|ipa|apk|aab|zip)\/?$/i;
const PIECE_ATTEMPTS = 3;

/** Whether this command uploads an app too big for one request through the tunnel. */
export function needsUploadRelay(args: string[], limit = RELAY_FROM_BYTES): boolean {
  if (!UPLOAD_COMMANDS.has(args[0] ?? "")) return false;
  return args.slice(1).some((arg) => APP_FILE.test(arg) && existsSync(arg) && sizeOf(arg) > limit);
}

function sizeOf(path: string): number {
  if (!statSync(path).isDirectory()) return statSync(path).size;
  return readdirSync(path, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .reduce((total, entry) => total + statSync(join(entry.parentPath, entry.name)).size, 0);
}

export interface UploadRelay {
  baseUrl: string;
  close: () => void;
}

/** Serve `target` (a run's agent-device URL) on loopback, splitting its uploads. */
export async function startUploadRelay(
  target: string,
  pieceBytes = PIECE_BYTES,
): Promise<UploadRelay> {
  const upstream = new URL(target);
  /** Upload sizes by id: the client's first request does not say how long it is. */
  const sizes = new Map<string, number>();

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = new URL(req.url ?? "/", upstream).pathname;
    if (path.endsWith("/upload/preflight")) return preflight(req, res);
    const size = sizes.get(path.split("/").at(-1)!);
    if (req.method === "PUT" && size !== undefined) return piece(req, res, size);
    const answer = await send(upstream, req, req);
    if (answer.statusCode === 413) {
      answer.resume();
      res.writeHead(413, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "The app is over the tunnel's 100 MB limit." }));
      return;
    }
    res.writeHead(answer.statusCode ?? 502, answer.headers);
    answer.pipe(res);
  };

  /** Point the upload ticket at this relay instead of the tunnel. */
  const preflight = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const asked = await readUpTo(req, Infinity);
    // The ticket is read here, so Cloudflare must not compress it.
    const answer = await send(upstream, req, asked, { "accept-encoding": "identity" });
    let body: Buffer = await readUpTo(answer, Infinity);
    try {
      const ticket = JSON.parse(body.toString()) as { uploadId: string; upload: { url: string } };
      const url = new URL(ticket.upload.url);
      if (url.host === upstream.host) {
        sizes.set(
          url.pathname.split("/").at(-1)!,
          (JSON.parse(asked.toString()) as { sizeBytes: number }).sizeBytes,
        );
        ticket.upload.url = origin() + url.pathname + url.search;
        body = Buffer.from(JSON.stringify(ticket));
      }
    } catch {
      // Not a ticket: an error or a cache hit, passed on as it is.
    }
    res.writeHead(answer.statusCode ?? 502, { "content-type": "application/json" });
    res.end(body);
  };

  /** Send the next piece on and answer with the runner's offset, which the client resumes from. */
  const piece = async (req: IncomingMessage, res: ServerResponse, size: number): Promise<void> => {
    const start = Number(/^bytes (\d+)-/.exec(req.headers["content-range"] ?? "")?.[1] ?? 0);
    const body = await readUpTo(req, Math.min(pieceBytes, size - start));
    const range = { "content-range": `bytes ${start}-${start + body.length - 1}/${size}` };
    let answer: IncomingMessage | undefined;
    for (let attempt = 1; !answer; attempt++) {
      try {
        const tried = await send(upstream, req, body, range);
        // A repeated piece is safe: the runner answers with the offset it already has.
        if ((tried.statusCode ?? 502) < 500 || attempt === PIECE_ATTEMPTS) answer = tried;
        else tried.resume();
      } catch (error) {
        if (attempt === PIECE_ATTEMPTS) throw error;
      }
      if (!answer) await sleep(attempt * 1_000);
    }
    res.writeHead(answer.statusCode ?? 502, { ...answer.headers, connection: "close" });
    answer.pipe(res);
    await once(res, "finish");
    // The client is still writing the rest of the file. Closing at once could
    // reset the connection before it has read the answer.
    if (!req.complete) setTimeout(() => req.destroy(), 1_000).unref();
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) return res.destroy();
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: `Tunnel request failed: ${String(error)}` }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    baseUrl: origin() + upstream.pathname,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

/** Repeat `req` against the tunnel, with its body streamed or replaced. */
function send(
  upstream: URL,
  req: IncomingMessage,
  body: IncomingMessage | Buffer,
  extra: OutgoingHttpHeaders = {},
): Promise<IncomingMessage> {
  const headers: OutgoingHttpHeaders = { ...req.headers, ...extra, host: upstream.host };
  delete headers.connection;
  if (Buffer.isBuffer(body)) {
    delete headers["transfer-encoding"];
    headers["content-length"] = body.length;
  }
  const request = upstream.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const out = request(new URL(req.url ?? "/", upstream), { method: req.method, headers });
    out.on("response", resolve).on("error", reject);
    if (Buffer.isBuffer(body)) out.end(body);
    else body.pipe(out);
  });
}

/** Read at most `limit` bytes, leaving the rest of the stream unread. */
function readUpTo(stream: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let length = 0;
    const done = () => {
      stream.pause();
      stream.off("data", take);
      resolve(Buffer.concat(chunks).subarray(0, limit));
    };
    const take = (chunk: Buffer) => {
      chunks.push(chunk);
      length += chunk.length;
      if (length >= limit) done();
    };
    stream.on("data", take).on("end", done).on("error", reject);
    stream.on("aborted", () => reject(new Error("the client went away")));
  });
}
