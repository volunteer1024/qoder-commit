const { SharedQoderWorkerClient } = require('../../dist/qoderIpc.js');
const { releaseEmptyCwd } = require('../../dist/process.js');

const target = { executable: process.argv[2], model: 'test-model' };
const client = new SharedQoderWorkerClient();
const running = new Map();
let closing;

function close() {
  closing ??= client.dispose().finally(releaseEmptyCwd);
  return closing;
}

process.on('message', async ({ id, operation, prompt, request, keepWarm }) => {
  let value;
  try {
    switch (operation) {
      case 'prewarm':
        await client.prewarm(target);
        break;
      case 'ready':
        value = await client.waitWarmReady(target, 6_000);
        break;
      case 'state':
        value = client.getState();
        break;
      case 'clear':
        await client.disposeWorker();
        break;
      case 'generate': {
        const controller = new AbortController();
        running.set(id, controller);
        value = await client.generate(target, prompt, {
          keepWarm,
          timeoutMs: 12_000,
          signal: controller.signal,
          onStatus: message => process.send?.({ id, status: message }),
        });
        break;
      }
      case 'cancel':
        running.get(request)?.abort();
        break;
      case 'close':
        await close();
        break;
    }
    if (process.connected) process.send({ id, value });
  } catch (error) {
    if (process.connected) process.send({ id, error: String(error.message), name: error.name });
  } finally {
    running.delete(id);
    if (operation === 'close' && process.connected) process.disconnect();
  }
});

process.on('disconnect', () => { void close(); });
