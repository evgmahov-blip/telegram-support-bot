/*
 * Real MongoDB stand for the Mongo-only suite.
 * - TASK_MONGO_URL (preferred, e.g. a dispatcher-provided isolated mongod): a uniquely named throwaway
 *   database on that server is used and dropped by the suite.
 * - Otherwise MONGOD_BIN + MONGO_TEST_ROOT: a disposable mongod bound to 127.0.0.1 on a free port with a
 *   private 0700 Unix socket and a temporary dbpath under MONGO_TEST_ROOT.
 * Never point this at a production or shared database.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
function ready(sock, deadline) {
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.connect(sock);
      socket.once('connect', () => { socket.destroy(); resolve(); });
      socket.once('error', () => { socket.destroy(); Date.now() > deadline ? reject(new Error('mongod not ready')) : setTimeout(attempt, 200); });
    };
    attempt();
  });
}
function withDatabase(url, name) {
  const u = new URL(url);
  if (!/^mongodb(\+srv)?:$/.test(u.protocol)) throw new Error('TASK_MONGO_URL must be a mongodb URL');
  u.pathname = '/' + name;
  return u.toString();
}
module.exports = async () => {
  const root = process.env.MONGO_TEST_ROOT;
  if (root && !path.isAbsolute(root)) throw new Error('MONGO_TEST_ROOT must be absolute');
  const base = root || os.tmpdir();
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(base, 'it-'));
  const name = `ainok_support_it_${process.pid}_${Date.now()}`;
  process.env.AINOK_IT_DIR = dir;
  globalThis.__MONGOD__ = { child: null, dir };
  if (process.env.TASK_MONGO_URL) {
    process.env.MONGO_URI = withDatabase(process.env.TASK_MONGO_URL, name);
    return;
  }
  const bin = process.env.MONGOD_BIN;
  if (!bin || !path.isAbsolute(bin) || !root) throw new Error('Set TASK_MONGO_URL, or MONGOD_BIN and MONGO_TEST_ROOT (absolute)');
  const port = await freePort();
  const child = spawn(bin, ['--dbpath', dir, '--bind_ip', '127.0.0.1', '--port', String(port),
    '--unixSocketPrefix', dir, '--filePermissions', '0700', '--quiet', '--logpath', path.join(dir, 'mongod.log')],
  { stdio: 'ignore' });
  globalThis.__MONGOD__.child = child;
  const sock = path.join(dir, `mongodb-${port}.sock`);
  await ready(sock, Date.now() + 60000);
  process.env.MONGO_URI = `mongodb://${encodeURIComponent(sock)}/${name}`;
};
