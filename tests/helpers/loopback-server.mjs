// Bind test servers where both Chromium and Node fetch accept the port.
// Ephemeral port 0 can land on a blocked port and make a healthy fixture
// intermittently unreachable in the full parallel suite.
import { randomInt } from 'node:crypto';

export async function listenOnSafePort(server, { attempts = 20 } = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const port = 30000 + randomInt(0, 15000);
    try {
      await new Promise((resolve, reject) => {
        const onError = error => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, '127.0.0.1');
      });
      return port;
    } catch (error) {
      if (error?.code !== 'EADDRINUSE') throw error;
    }
  }
  throw new Error('Could not bind a browser-safe loopback port for the test server.');
}
