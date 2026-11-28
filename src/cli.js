#!/usr/bin/env node
const path = require('node:path');
const { loadEnvFile } = require('./env');
const { createDatabase, upsertAdminUserPassword, bumpSessionVersion, setSetting, logAudit } = require('./db');
const { validateUsername, validatePassword, hashPassword } = require('./auth');

loadEnvFile();

const args = process.argv.slice(2);
const command = args[0];

if (command !== 'reset-admin') {
  console.log('Usage: node src/cli.js reset-admin <username> <new-password>');
  process.exit(1);
}

const username = args[1];
const password = args[2];

const uCheck = validateUsername(username);
if (!uCheck.ok) {
  console.error(`Error: ${uCheck.error}`);
  process.exit(1);
}

const pCheck = validatePassword(password);
if (!pCheck.ok) {
  console.error(`Error: ${pCheck.error}`);
  process.exit(1);
}

const dbPath = path.resolve(process.cwd(), process.env.DB_PATH || './data/fundraiser.db');
const db = createDatabase(dbPath);
try {
  const passwordHash = hashPassword(pCheck.value);
  const user = upsertAdminUserPassword(db, { username: uCheck.value, passwordHash });
  setSetting(db, 'admin_pin_hash', '');
  const ver = bumpSessionVersion(db);
  logAudit(db, {
    action: 'cli_reset_admin',
    actor: 'cli',
    details: { username: user.username, session_version: ver }
  });
  console.log(`Admin account "${user.username}" updated. Active sessions invalidated (v${ver}).`);
} finally {
  db.close();
}
