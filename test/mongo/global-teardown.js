const fs = require('fs');
module.exports = async () => {
  const m = globalThis.__MONGOD__;
  if (!m) return;
  if (m.child) await new Promise((resolve) => { m.child.once('exit', resolve); m.child.kill('SIGTERM'); setTimeout(resolve, 15000).unref(); });
  fs.rmSync(m.dir, { recursive: true, force: true });
};
