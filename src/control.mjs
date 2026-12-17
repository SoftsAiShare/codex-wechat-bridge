import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { unlink } from 'node:fs/promises';
import { BridgeError } from './wechat.mjs';

export async function createControl({ store, snapshot, stop, operate }) {
  const token = randomBytes(32).toString('hex');
  const server = createServer(async (request, response) => {
    const expected = Buffer.from(`Bearer ${token}`);
    const supplied = Buffer.from(request.headers.authorization || '');
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
      response.writeHead(403); response.end(); return;
    }
    response.setHeader('Content-Type', 'application/json');
    response.setHeader('Cache-Control', 'no-store');
    try {
    if (request.method === 'GET' && request.url === '/status') {
      response.end(JSON.stringify({ running: true, pid: process.pid, ...await snapshot() }));
    } else if (request.method === 'POST' && request.url === '/stop') {
      const current = await snapshot();
      if (current.taskRunning || current.pendingMessages > 0) throw new BridgeError('bridge-task-running-wait-before-stop');
      response.writeHead(202); response.end(JSON.stringify({ stopping: true }));
      setImmediate(stop);
    } else if (request.method === 'POST' && ['/settings', '/desktop', '/switch', '/new', '/tasks', '/interrupt', '/background', '/account', '/connection', '/model-test', '/repair', '/cli-check'].includes(request.url) && operate) {
      let body = ''; request.setEncoding('utf8');
      for await (const data of request) { body += data; if (body.length > 8192) throw new BridgeError('request-too-large'); }
      const result = await operate(request.url.slice(1), body ? JSON.parse(body) : {});
      response.end(JSON.stringify(result));
    } else { response.writeHead(404); response.end(); }
    } catch (error) { response.writeHead(409); response.end(JSON.stringify({ error: error instanceof BridgeError ? error.code : 'control-operation-failed' })); }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject); server.listen(0, '127.0.0.1', resolve);
  });
  try {
    await store.save('control.json', { pid: process.pid, port: server.address().port, token });
  } catch (error) { server.close(); throw error; }
  return async () => {
    server.close(); server.closeAllConnections();
    const latest = await store.load('control.json', null);
    if (latest?.token === token) await unlink(join(store.dir, 'control.json')).catch(() => {});
  };
}

export async function controlRequest(store, action = 'status', payload) {
  const descriptor = await store.load('control.json', null);
  if (!descriptor) return null;
  if (!Number.isInteger(descriptor.port) || descriptor.port < 1 || descriptor.port > 65535
    || !/^[a-f0-9]{64}$/.test(descriptor.token ?? '')) throw new BridgeError('invalid-control-descriptor');
  try {
    const response = await fetch(`http://127.0.0.1:${descriptor.port}/${action}`, {
      method: action === 'status' ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${descriptor.token}`, 'Content-Type': 'application/json' },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      redirect: 'error', signal: AbortSignal.timeout(action === 'status' ? 2000 : ['model-test','repair','cli-check'].includes(action) ? 100000 : ['connection','account'].includes(action) ? 45000 : 15000),
    });
    const data = await response.json();
    if (!response.ok) throw new BridgeError(/^[a-z0-9-]+$/.test(data.error) ? data.error : 'control-request-rejected');
    if (action === 'status' && data.pid !== descriptor.pid) throw new BridgeError('control-pid-mismatch');
    return data;
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    return null;
  }
}
