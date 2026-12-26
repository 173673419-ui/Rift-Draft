#!/usr/bin/env node
/**
 * 独立盲中继服务（v0.15.0）：node scripts/relay-server.mjs [--host 0.0.0.0] [--port 8787]
 * 零外部依赖，仅转发签名与端到端加密信封，不存储任何账号私钥或战绩数据。
 */

import { parseArgs } from 'node:util';
import { createSquadRelayServer } from '../src/lib/squad-relay.mjs';

const { values } = parseArgs({
  options: {
    host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '8787' },
  },
  strict: true,
});

const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`Invalid port: ${values.port}`);
  process.exit(1);
}

const relay = createSquadRelayServer({ host: values.host, port });
const { url } = await relay.start();
console.log(`RiftDraft blind squad relay listening at ${url}`);

const shutdown = async () => {
  await relay.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
