import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createConnection, type Socket } from 'node:net';
import { chmod, lstat, unlink } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { acquisitionTools, validateToolArguments } from './acquisition-tool-specs';

const maximumBodyBytes = 1024 * 1024;
let activeSession: symbol | undefined;

type SessionOptions = {
  requestId: string;
  call: (name: string, args: any, id: string) => Promise<unknown>;
};

class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function send(response: ServerResponse, status: number, body: unknown) {
  if (response.destroyed) return;
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage) {
  const length = Number(request.headers['content-length']);
  if (Number.isFinite(length) && length > maximumBodyBytes) throw new RequestError(413, 'Tool request exceeds 1 MiB; use smaller batches');
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maximumBodyBytes) throw new RequestError(413, 'Tool request exceeds 1 MiB; use smaller batches');
    chunks.push(bytes);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new RequestError(400, 'Request body must be JSON'); }
}

// A crashed process can leave a socket inode. Never remove a file, symlink,
// another user's socket, or a socket with a live listener.
async function removeStaleSocket(path: string) {
  const previous = await lstat(path).catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!previous) return;
  if (!previous.isSocket() || (process.getuid && previous.uid !== process.getuid())) throw new Error('Refusing to replace an unexpected broker socket path');
  const stale = await new Promise<boolean>((resolve, reject) => {
    const probe = createConnection(path);
    probe.setTimeout(1000);
    probe.once('connect', () => { probe.destroy(); resolve(false); });
    probe.once('error', (error: NodeJS.ErrnoException) => {
      probe.destroy();
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') resolve(true);
      else reject(error);
    });
    probe.once('timeout', () => { probe.destroy(); resolve(false); });
  });
  if (!stale) throw new Error('A Codex tool broker is already listening');
  const current = await lstat(path).catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!current) return;
  if (current.ino !== previous.ino || current.dev !== previous.dev || !current.isSocket()) throw new Error('Broker socket changed while checking it');
  await unlink(path);
}

/** The caller owns tool execution, journal persistence, and idempotent replay. */
export async function openCodexToolSession(options: SessionOptions): Promise<{ close: () => Promise<void> }> {
  if (!options.requestId.trim()) throw new Error('A request is required for the Codex tool session');
  if (activeSession) throw new Error('A Codex tool session is already active');
  const token = Symbol(options.requestId);
  activeSession = token;
  const path = process.env.TORPLEX_CODEX_BROKER_SOCKET || '/run/torplex-ai/broker.sock';
  if (!isAbsolute(path)) { activeSession = undefined; throw new Error('Codex broker socket must be an absolute path'); }
  let open = false;
  let closing: Promise<void> | undefined;
  let socketIdentity: { ino: number; dev: number } | undefined;
  const connections = new Set<Socket>();
  const server = createServer(async (request, response) => {
    let id: string | undefined;
    try {
      if (!open) throw new RequestError(410, 'The acquisition tool session has ended');
      // Unix transport is the authority boundary. Do not accept proxy URLs or
      // request IDs that could change the server-selected acquisition context.
      if (!request.url?.startsWith('/') || request.url.startsWith('//')) throw new RequestError(400, 'Expected a local broker path');
      const url = new URL(request.url, 'http://localhost');
      if (url.pathname === '/tools') {
        if (request.method !== 'GET') throw new RequestError(405, 'Use GET for tool descriptions');
        if ([...url.searchParams.keys()].some(key => key !== 'name') || url.searchParams.getAll('name').length > 1) throw new RequestError(400, 'Only one optional tool name is accepted');
        const name = url.searchParams.get('name');
        const tools = name === null ? acquisitionTools : acquisitionTools.filter(tool => tool.name === name);
        if (!tools.length) throw new RequestError(404, 'Unknown tool');
        send(response, 200, { tools });
        return;
      }
      if (url.pathname !== '/call') throw new RequestError(404, 'Unknown broker endpoint');
      if (request.method !== 'POST') throw new RequestError(405, 'Use POST to call a tool');
      if (url.search) throw new RequestError(400, 'Tool calls do not accept query parameters');
      if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') throw new RequestError(415, 'Tool calls require application/json');
      const body = await readBody(request);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RequestError(400, 'Expected a tool call object');
      if (Object.keys(body).some(key => !['name', 'arguments', 'id'].includes(key))) throw new RequestError(400, 'Unexpected tool call field');
      if (typeof body.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(body.id)) throw new RequestError(400, 'A stable call id of 1–160 letters, numbers, dots, underscores, colons or hyphens is required');
      id = body.id;
      if (typeof body.name !== 'string') throw new RequestError(400, 'Tool name is required');
      try { validateToolArguments(body.name, body.arguments); }
      catch (error) { throw new RequestError(400, error instanceof Error ? error.message : 'Invalid tool arguments'); }
      if (!open) throw new RequestError(410, 'The acquisition tool session has ended');
      const result = await options.call(body.name, body.arguments, body.id);
      send(response, 200, { ok: true, id, result: result ?? null });
    } catch (error) {
      send(response, error instanceof RequestError ? error.status : 500, { ok: false, ...(id ? { id } : {}), error: error instanceof Error ? error.message : 'Tool call failed' });
    }
  });
  server.on('connection', connection => {
    connections.add(connection);
    connection.once('close', () => connections.delete(connection));
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 1000;
  const removeOwnedSocket = async () => {
    if (!socketIdentity) return;
    const current = await lstat(path).catch(error => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (current?.isSocket() && current.ino === socketIdentity.ino && current.dev === socketIdentity.dev) await unlink(path).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  };
  const close = () => closing ||= (async () => {
    open = false;
    const stopped = new Promise<void>((resolve, reject) => server.close(error => error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve()));
    for (const connection of connections) connection.destroy();
    try { await stopped; await removeOwnedSocket(); }
    finally { if (activeSession === token) activeSession = undefined; }
  })();
  try {
    await removeStaleSocket(path);
    await new Promise<void>((resolve, reject) => {
      const failed = (error: Error) => reject(error);
      server.once('error', failed);
      server.listen(path, () => { server.off('error', failed); resolve(); });
    });
    const info = await lstat(path);
    socketIdentity = { ino: info.ino, dev: info.dev };
    await chmod(path, 0o660);
    open = true;
    return { close };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
