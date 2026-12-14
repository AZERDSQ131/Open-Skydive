#!/usr/bin/env node
import { createServer } from 'node:http';
import { CONFIG, ensureHome } from './config.ts';
import { closeDb, initDb } from './db.ts';
import { initHarnesses, shutdownHarnesses } from './harness/index.ts';
import { handleRequest, startApiBoot } from './api.ts';
import { stopScheduler } from './routines.ts';
import { errorMessage } from './util.ts';

async function main(): Promise<void> {
  const paths = ensureHome();
  initDb(paths.db);

  const server = createServer({ keepAlive: true }, (req, res) => {
    handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: errorMessage(err), code: 'internal_error' }));
      } else {
        try {
          res.end();
        } catch {}
      }
    });
  });
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.requestTimeout = 0;
  server.timeout = 0;
  server.on('connection', (socket) => {
    try {
      socket.setNoDelay(true);
    } catch {}
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(CONFIG.port, CONFIG.host, () => resolve());
  });

  // Connect harnesses (OpenCode multiplexed SSE) before accepting traffic.
  const harnessReport = await initHarnesses();
  const recovery = startApiBoot();

  const oc = harnessReport.harnesses.find((h) => h.key === 'opencode');
  const lines = [
    `open-skydive-backend v${CONFIG.version}`,
    `  listening   http://${CONFIG.host}:${CONFIG.port}`,
    `  home        ${paths.home}`,
    `  database    ${paths.db}`,
    `  opencode    ${oc?.ready ? `ready — ${oc.detail}` : `not connected — ${oc?.detail || 'unknown'}`}`,
    `  openapi     http://${CONFIG.host}:${CONFIG.port}/openapi.json`,
  ];
  if (recovery.interrupted) lines.push(`  recovery    ${recovery.interrupted} stale run(s) marked interrupted`);
  if (recovery.resumedQueued) lines.push(`  recovery    ${recovery.resumedQueued} queued run(s) resumed`);
  if (recovery.skippedMissed) lines.push(`  recovery    ${recovery.skippedMissed} missed routine firing(s) skipped`);
  console.log(lines.join('\n'));

  // Warm the model catalog in the background (non-blocking).
  if (oc?.ready) {
    fetch(`http://${CONFIG.host}:${CONFIG.port}/v1/models`).catch(() => {});
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[open-skydive] ${signal} received, shutting down…`);
    stopScheduler();
    await shutdownHarnesses();
    server.close(() => {
      closeDb();
      process.exit(0);
    });
    // Do not hang forever on open SSE connections.
    setTimeout(() => {
      try {
        closeDb();
      } catch {}
      process.exit(0);
    }, 1500).unref();
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[open-skydive] fatal:', err);
  process.exit(1);
});
