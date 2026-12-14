#!/usr/bin/env node
import { createServer } from 'node:http';
import { CONFIG, ensureHome } from './config.ts';
import { closeDb, initDb } from './db.ts';
import { initHarnesses, shutdownHarnesses } from './harness/index.ts';
import { handleRequest, startApiBoot } from './api.ts';
import { stopScheduler } from './routines.ts';
import { voice } from './voice.ts';
import { computer } from './computer.ts';
import { resolveMistralKey } from './mistral_api.ts';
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

  // Probe harnesses (Mistral API) before accepting traffic.
  const harnessReport = await initHarnesses();
  const recovery = startApiBoot();

  const ms = harnessReport.harnesses.find((h) => h.key === 'mistral');
  const key = resolveMistralKey();
  const lines = [
    `open-skydive-backend v${CONFIG.version}`,
    `  listening   http://${CONFIG.host}:${CONFIG.port}`,
    `  home        ${paths.home}`,
    `  database    ${paths.db}`,
    `  agent       ${ms?.ready ? `ready — ${ms.detail}` : `not ready — ${ms?.detail || 'unknown'}${ms?.hint ? ` · ${ms.hint}` : ''}`}`,
    `  key         ${key.key ? `Mistral key from ${key.source}` : 'Mistral key missing (MISTRAL_API_KEY or vault secret)'}`,
    `  openapi     http://${CONFIG.host}:${CONFIG.port}/openapi.json`,
  ];
  if (recovery.interrupted) lines.push(`  recovery    ${recovery.interrupted} stale run(s) marked interrupted`);
  if (recovery.resumedQueued) lines.push(`  recovery    ${recovery.resumedQueued} queued run(s) resumed`);
  if (recovery.skippedMissed) lines.push(`  recovery    ${recovery.skippedMissed} missed routine firing(s) skipped`);
  console.log(lines.join('\n'));

  // Warm the model catalog in the background (non-blocking).
  if (ms?.ready) {
    fetch(`http://${CONFIG.host}:${CONFIG.port}/v1/models`).catch(() => {});
  }

  // Live voice loop: as soon as the backend starts it listens to the microphone, transcribes
  // in real time with Mistral Voxtral Realtime, and sends final utterances to the Mistral agent.
  if (CONFIG.voiceAutostart) {
    if (key.key) {
      setTimeout(() => {
        voice.autostart().catch(() => {});
      }, 150);
    } else {
      console.log('  voice       autostart skipped — no Mistral key (set MISTRAL_API_KEY or PUT /v1/secrets/MISTRAL_API_KEY)');
    }
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[open-skydive] ${signal} received, shutting down…`);
    stopScheduler();
    try {
      await voice.stop();
    } catch {}
    computer.shutdown();
    await shutdownHarnesses();
    server.close(() => {
      closeDb();
      process.exit(0);
    });
    setTimeout(() => {
      try {
        closeDb();
      } catch {}
      process.exit(0);
    }, 1800).unref();
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[open-skydive] fatal:', err);
  process.exit(1);
});
