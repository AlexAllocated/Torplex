// Offline protocol fixture. It makes no model or network calls.
let buffer = '';
let approvalCaller: number | undefined;
const send = (message: unknown) => process.stdout.write(JSON.stringify(message) + '\n');
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += String(chunk);
  let newline: number;
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.id === 'approval') { send({ id: approvalCaller, result: { denied: Boolean(message.error) } }); continue; }
    if (!('id' in message)) continue;
    if (message.method === 'silence') continue;
    if (message.method === 'malformed') { process.stdout.write('not-json\n'); continue; }
    if (message.method === 'requestApproval') {
      approvalCaller = message.id;
      send({ id: 'approval', method: 'item/commandExecution/requestApproval', params: { command: 'not executed' } });
      continue;
    }
    if (message.method === 'stream') {
      const notification = JSON.stringify({ method: 'item/agentMessage/delta', params: { itemId: 'one', delta: 'Hello COMPUTER' } }) + '\n';
      process.stdout.write(notification.slice(0, 20));
      process.stdout.write(notification.slice(20));
    }
    const result = message.method === 'environment'
      ? { credentialsInherited: ['OPENAI_API_KEY', 'PLEX_TOKEN', 'CODEX_API_KEY', 'SSH_AUTH_SOCK', 'UNRELATED_SECRET'].some(name => Boolean(process.env[name])) }
      : { method: message.method, params: message.params };
    send({ id: message.id, result });
  }
});
