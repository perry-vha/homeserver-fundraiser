const fs = require('node:fs');
const path = require('node:path');
const { loadEnvFile } = require('./env');
const { createDatabase, countAdminUsers, getAllSettings, backupDatabase } = require('./db');
const { hasLegacyPinConfigured } = require('./auth');
const { createApp } = require('./app');

loadEnvFile();

const PORT = Number.parseInt(process.env.PORT || '3080', 10);
const HOST = String(process.env.HOST || '0.0.0.0').trim();
const DB_PATH = path.resolve(process.cwd(), process.env.DB_PATH || './data/fundraiser.db');

const db = createDatabase(DB_PATH);
const app = createApp({ db, enableDiscordBot: true });

// Optional automated daily SQLite backup (keeps last 7 snapshots)
let backupTimer = null;
function scheduleDailyBackup() {
  if (String(process.env.AUTO_BACKUP || '1') === '0' || DB_PATH === ':memory:') return;
  const backupDir = path.resolve(process.cwd(), process.env.BACKUP_DIR || './data/backups');
  const runBackup = () => {
    try {
      const dateStamp = new Date().toISOString().slice(0, 10);
      const dest = path.join(backupDir, `fundraiser-${dateStamp}.db`);
      backupDatabase(db, dest);
      const files = fs
        .readdirSync(backupDir)
        .filter((f) => f.startsWith('fundraiser-') && f.endsWith('.db'))
        .sort()
        .reverse();
      for (const oldFile of files.slice(7)) {
        try {
          fs.unlinkSync(path.join(backupDir, oldFile));
        } catch {
          // Ignore prune errors
        }
      }
    } catch (err) {
      console.error('[backup]', err?.message || err);
    }
  };
  backupTimer = setInterval(runBackup, 24 * 60 * 60 * 1000);
  backupTimer.unref?.();
}

const server = app.listen(PORT, HOST, () => {
  console.log(`Homeserver Fundraiser listening on http://${HOST}:${PORT}`);
  console.log(`SQLite database: ${DB_PATH}`);

  if (countAdminUsers(db) === 0) {
    const settings = getAllSettings(db);
    if (hasLegacyPinConfigured(settings)) {
      console.log('[auth] Legacy PIN detected. Open Admin in the browser to upgrade to an Admin Account (or use the setup token below).');
    } else {
      console.log('[auth] First-run setup required! Open Admin in the browser and enter this one-time setup token:');
    }
    console.log(`[setup] SETUP_TOKEN=${app.setupToken}`);
  }

  app.discordBot.start();
  scheduleDailyBackup();
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down gracefully...`);
  if (backupTimer) clearInterval(backupTimer);
  app.discordBot.stop();

  const forceTimer = setTimeout(() => {
    console.error('Forced shutdown after 5s timeout.');
    try {
      db.close();
    } catch {
      // Ignore close errors
    }
    process.exit(1);
  }, 5000);
  forceTimer.unref?.();

  server.close(() => {
    clearTimeout(forceTimer);
    try {
      db.close();
    } catch {
      // Ignore close errors
    }
    process.exit(0);
  });
  // Close idle HTTP keep-alive sockets immediately so Docker stop doesn't wait for SIGKILL (B14)
  server.closeIdleConnections?.();
  setTimeout(() => server.closeAllConnections?.(), 1500).unref?.();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
