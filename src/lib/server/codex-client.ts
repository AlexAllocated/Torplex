import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createConnection, type Socket } from 'node:net';

export type CodexNotification = { method: string; params?: any };
type Pending = { resolve: (value: any) => void; reject: (reason: Error) => void; timer: ReturnType<typeof setTimeout> };
export type CodexClientOptions = { socket?: string; command?: string[]; cwd?: string };

/** Private JSONL transport. It exposes no generic RPC route to the browser. */
export class CodexClient {
  private process?: ChildProcessWithoutNullStreams;
  private socket?: Socket;
  private write?: (line: string) => void;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private buffer = '';
  private listeners = new Set<(event: CodexNotification) => void>();
  private failed?: Error;
  private closing = false;
  private resolveClosed!: (error: Error) => void;
  readonly closed = new Promise<Error>(resolve => { this.resolveClosed = resolve; });

  static async connect(options: CodexClientOptions = {}) {
    const client = new CodexClient();
    await client.open(options);
    try {
      await client.request('initialize', {
        clientInfo: { name: 'torplex', title: 'COMPUTER', version: '1.0.0' },
        capabilities: { experimentalApi: true },
      });
      client.notify('initialized');
      return client;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  private async open(options: CodexClientOptions) {
    const socketPath = options.socket ?? process.env.TORPLEX_CODEX_SOCKET;
    if (socketPath) {
      const socket = this.socket = createConnection(socketPath);
      socket.setEncoding('utf8');
      socket.on('data', chunk => this.receive(String(chunk)));
      socket.on('error', error => this.fail(error));
      socket.on('close', () => this.fail(new Error('COMPUTER connection closed. Progress is saved.')));
      this.write = line => { socket.write(line); };
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { socket.destroy(); reject(new Error('COMPUTER connection timed out')); }, 10_000);
        socket.once('connect', () => { clearTimeout(timer); resolve(); });
        socket.once('error', error => { clearTimeout(timer); reject(error); });
      });
      return;
    }
    let command = options.command;
    if (!command && process.env.CODEX_APP_SERVER_COMMAND) {
      try { command = JSON.parse(process.env.CODEX_APP_SERVER_COMMAND); }
      catch { throw new Error('CODEX_APP_SERVER_COMMAND must be a JSON command array'); }
    }
    if (!Array.isArray(command) || !command.length || command.some(value => typeof value !== 'string' || !value)) {
      throw new Error('The private COMPUTER worker is not configured; API billing will not be used as a fallback.');
    }
    // A subprocess must never inherit the web service's Plex, torrent, or API secrets.
    const env: NodeJS.ProcessEnv = {};
    for (const name of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'TEMP', 'TMP', 'CODEX_HOME']) {
      if (process.env[name]) env[name] = process.env[name];
    }
    const child = this.process = spawn(command[0], command.slice(1), {
      cwd: options.cwd, env, stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => this.receive(String(chunk)));
    // Never copy worker diagnostics into conversation messages: they may include credentials.
    child.stderr.resume();
    child.on('error', error => this.fail(error));
    child.on('exit', code => this.fail(new Error(`COMPUTER worker exited${code === null ? '' : ` (${code})`}. Progress is saved.`)));
    child.stdin.on('error', error => this.fail(error));
    this.write = line => { child.stdin.write(line); };
  }

  onNotification(listener: (event: CodexNotification) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  request(method: string, params: unknown = {}, timeoutMs = 30_000): Promise<any> {
    if (this.failed) return Promise.reject(this.failed);
    if (!this.write || this.closing) return Promise.reject(new Error('COMPUTER connection is not open'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(new Error(`COMPUTER did not acknowledge ${method}. Progress is saved.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write!(JSON.stringify({ id, method, params }) + '\n'); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }

  notify(method: string, params?: unknown) {
    if (this.failed) throw this.failed;
    this.write?.(JSON.stringify({ method, ...(params === undefined ? {} : { params }) }) + '\n');
  }

  private receive(chunk: string) {
    if (this.failed) return;
    this.buffer += chunk;
    if (this.buffer.length > 16 * 1024 * 1024) { this.fail(new Error('COMPUTER sent an oversized protocol message')); return; }
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let message: any;
      try { message = JSON.parse(line); }
      catch { this.fail(new Error('COMPUTER sent an invalid protocol message')); return; }
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        this.fail(new Error('COMPUTER sent an invalid protocol message')); return;
      }
      if ('id' in message && !message.method) {
        const pending = this.pending.get(message.id);
        if (!pending) continue;
        clearTimeout(pending.timer); this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message || 'COMPUTER request failed'));
        else pending.resolve(message.result);
      } else if (message.method && 'id' in message) {
        // There are no dynamic tools or approval escalations in this integration.
        // Every permitted operation is a CLI call through the scoped Torplex broker.
        this.write?.(JSON.stringify({ id: message.id, error: { code: -32601, message: 'This COMPUTER client does not permit interactive approval or extra client tools.' } }) + '\n');
      } else if (typeof message.method === 'string') {
        try { for (const listener of this.listeners) listener(message); }
        catch { this.fail(new Error('COMPUTER sent an unexpected notification')); return; }
      }
    }
  }

  private fail(error: Error) {
    if (this.failed) return;
    this.failed = error;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
    this.resolveClosed(error);
    this.socket?.destroy();
    if (this.process?.exitCode === null) this.process.kill('SIGTERM');
  }

  async close() {
    if (this.closing) return;
    this.closing = true;
    this.socket?.end();
    this.socket?.destroy();
    if (this.process && this.process.exitCode === null) {
      const child = this.process;
      child.stdin.end();
      child.kill('SIGTERM');
      await Promise.race([
        new Promise<void>(resolve => { child.once('exit', () => resolve()); }),
        new Promise<void>(resolve => { const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2_000); timer.unref(); }),
      ]);
    }
    this.fail(new Error('COMPUTER connection closed'));
  }
}
