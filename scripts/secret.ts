#!/usr/bin/env node
// Manage Open-Skydive vault secrets from the terminal.
// Usage:
//   node scripts/secret.ts set MISTRAL_API_KEY --stdin < key.txt
//   node scripts/secret.ts set MISTRAL_API_KEY sk-...        (or omit value to be prompted via stdin)
//   node scripts/secret.ts set MISTRAL_API_KEY sk-... --agent agt_123
//   node scripts/secret.ts list
//   node scripts/secret.ts delete MISTRAL_API_KEY
import { readFileSync } from 'node:fs';
import { CONFIG, ensureHome } from '../src/config.ts';
import { closeDb, initDb } from '../src/db.ts';
import { deleteSecret, listSecretNames, setSecret } from '../src/secrets.ts';
import { resolveMistralKey } from '../src/mistral_api.ts';
import { errorMessage } from '../src/util.ts';

function usage(): void {
  console.log(`Usage:
  node scripts/secret.ts set <NAME> [VALUE] [--stdin] [--agent <agentId>]
  node scripts/secret.ts list [--agent <agentId>]
  node scripts/secret.ts delete <NAME> [--agent <agentId>]
  node scripts/secret.ts status

Vault location: ${CONFIG.home}/open-skydive.db (encrypted with ${CONFIG.home}/master.key)`);
}

function main(): void {
  const args = process.argv.slice(2);
  const cmd = args[0];
  if (!cmd || cmd === '--help' || cmd === '-h') {
    usage();
    return;
  }
  let agentId = '';
  let useStdin = false;
  const rest: string[] = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--agent') {
      agentId = args[++i] || '';
    } else if (args[i] === '--stdin') {
      useStdin = true;
    } else {
      rest.push(args[i]);
    }
  }
  ensureHome();
  initDb(CONFIG.home + '/open-skydive.db');
  try {
    const scope: 'agent' | 'global' = agentId ? 'agent' : 'global';
    const scopeId = agentId || 'default';
    if (cmd === 'set') {
      const name = rest[0];
      if (!name) throw new Error('secret name is required');
      let value = rest[1];
      if (useStdin || value === undefined) {
        if (process.stdin.isTTY && value === undefined) throw new Error('provide VALUE or pipe it with --stdin');
        value = readFileSync(0, 'utf8');
      }
      value = value.replace(/\r?\n$/, '');
      if (!value) throw new Error('secret value is empty');
      const out = setSecret(scope, scopeId, name, value);
      console.log(`✓ ${name} stored in the ${scope === 'global' ? 'global' : `agent ${agentId}`} vault (${value.length} chars, encrypted).`);
      void out;
    } else if (cmd === 'list') {
      const names = listSecretNames(scope, scopeId);
      if (!names.length) console.log('(no secrets)');
      for (const n of names) console.log(`${n.name}  (updated ${new Date(n.updatedAt).toISOString()})`);
    } else if (cmd === 'delete') {
      const name = rest[0];
      if (!name) throw new Error('secret name is required');
      const ok = deleteSecret(scope, scopeId, name);
      console.log(ok ? `✓ ${name} deleted` : `(no secret named ${name})`);
    } else if (cmd === 'status') {
      const info = resolveMistralKey();
      const envKey = !!CONFIG.mistralApiKey;
      const vaultKey = info.source === 'vault';
      console.log(`Mistral key: ${info.key ? `configured (source: ${info.source})` : 'not configured'}`);
      console.log(`  env:   ${envKey ? 'set' : 'unset'}`);
      console.log(`  vault: ${vaultKey ? 'set' : 'unset'}`);
    } else {
      usage();
      process.exitCode = 2;
    }
  } catch (err) {
    console.error('error:', errorMessage(err));
    process.exitCode = 1;
  } finally {
    closeDb();
  }
}

main();
