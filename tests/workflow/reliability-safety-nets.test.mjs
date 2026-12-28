/**
 * 通用脫敏版四道安全網單元測試（antigravity-starter-kit）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { parseCliArgs as parseBgArgs, runBlueGreenDeploy } from '../../scripts/deploy-cloudrun-bg.mjs';
import { checkForbiddenEnvFlag } from '../../scripts/check-guardrails.mjs';
import { runUptimeProbe } from '../../scripts/uptime-probe.mjs';
import { cleanupExpiredBackupFiles, verifySqliteIntegrity } from '../../scripts/backup-sqlite.mjs';

const FORBIDDEN_FLAG = ['--set', 'env', 'vars'].join('-');

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('deploy-cloudrun-bg.mjs：candidate 失敗保留藍版不切流量，成功才切 --to-latest=100', async () => {
  const dir = createTempDir('starter-bg-test-');
  try {
    fs.mkdirSync(path.join(dir, 'sample-web'), { recursive: true });
    const registryPath = path.join(dir, 'workspace-registry.json');
    fs.writeFileSync(
      registryPath,
      JSON.stringify({
        defaultRegion: 'asia-east1',
        projects: [{ name: 'sample-web', tier: 'active-cloud', cloudRunService: 'sample-web', region: 'asia-east1', healthPath: '/api/health' }],
      }),
      'utf8'
    );
    const queuePath = path.join(dir, 'logs', 'incident-queue.jsonl');
    const releaseStatusPath = path.join(dir, 'release-status.json');

    const failCalls = [];
    const failRes = await runBlueGreenDeploy({
      service: 'sample-web',
      workspaceRoot: dir,
      registryPath,
      releaseStatusPath,
      queuePath,
      retries: 2,
      retryDelayMs: 0,
      cmdRunner: async (_bin, args) => {
        failCalls.push(args.join(' '));
        if (args.includes('deploy')) return { ok: true, stdout: 'ok', stderr: '' };
        if (args.includes('describe')) {
          return {
            ok: true,
            stdout: JSON.stringify({
              status: {
                url: 'https://sample-web.example.run.app',
                traffic: [{ tag: 'candidate', revisionName: 'sample-web-00002', url: 'https://candidate---sample-web.example.run.app' }],
              },
            }),
            stderr: '',
          };
        }
        return { ok: true, stdout: '', stderr: '' };
      },
      fetchImpl: async () => ({ status: 500, ok: false, text: async () => '{}' }),
    });

    assert.equal(failRes.ok, false);
    assert.equal(failRes.trafficSwitched, false);
    assert.equal(failCalls.some((c) => c.includes('update-traffic')), false);
    assert.equal(fs.existsSync(queuePath), true);

    const passCalls = [];
    const passRes = await runBlueGreenDeploy({
      service: 'sample-web',
      workspaceRoot: dir,
      registryPath,
      releaseStatusPath,
      queuePath,
      retries: 2,
      retryDelayMs: 0,
      cmdRunner: async (_bin, args) => {
        passCalls.push(args.join(' '));
        if (args.includes('deploy')) return { ok: true, stdout: 'ok', stderr: '' };
        if (args.includes('describe')) {
          return {
            ok: true,
            stdout: JSON.stringify({
              status: {
                url: 'https://sample-web.example.run.app',
                traffic: [{ tag: 'candidate', revisionName: 'sample-web-00003', url: 'https://candidate---sample-web.example.run.app' }],
              },
            }),
            stderr: '',
          };
        }
        if (args.includes('update-traffic')) return { ok: true, stdout: 'ok', stderr: '' };
        return { ok: true, stdout: '', stderr: '' };
      },
      fetchImpl: async () => ({ status: 200, ok: true, text: async () => JSON.stringify({ ok: true }) }),
    });

    assert.equal(passRes.ok, true);
    assert.equal(passRes.trafficSwitched, true);
    assert.equal(passCalls.some((c) => c.includes('--to-latest=100')), true);
    assert.throws(() => parseBgArgs(['--service', 'sample-web', FORBIDDEN_FLAG]), /嚴禁傳入/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('check-guardrails.mjs：攔截活躍子專案禁用環境變數參數', () => {
  const dir = createTempDir('starter-guard-');
  try {
    fs.mkdirSync(path.join(dir, 'sample-app'), { recursive: true });
    const projects = [{ name: 'sample-app', tier: 'active-cloud' }];
    fs.writeFileSync(path.join(dir, 'sample-app', 'deploy.sh'), `gcloud run deploy x ${FORBIDDEN_FLAG} A=1\n`, 'utf8');
    const violations = checkForbiddenEnvFlag({ rootDir: dir, projects });
    assert.equal(violations.length, 1);
    assert.equal(violations[0].filePath, 'sample-app/deploy.sh');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('uptime-probe.mjs：單次失敗不告警、連續 2 次告警、恢復通知並歸零', async () => {
  const dir = createTempDir('starter-uptime-');
  try {
    const targets = [{ id: 'sample-web', project: 'sample-web', baseUrl: 'https://sample.example.com', healthPath: '/api/health', url: 'https://sample.example.com/api/health', kind: 'cloud-run' }];
    const tg = [];
    let isUp = false;
    const opts = {
      repoDir: dir,
      targets,
      logPath: path.join(dir, 'logs', 'uptime.log'),
      queuePath: path.join(dir, 'logs', 'incident-queue.jsonl'),
      lockPath: path.join(dir, 'uptime.lock'),
      statePath: path.join(dir, 'uptime-state.json'),
      env: { TELEGRAM_BOT_TOKEN: 'dummy', ADMIN_TELEGRAM_CHAT_ID: '123' },
      fetchImpl: async (url, init) => {
        if (String(url).startsWith('https://api.telegram.org/')) {
          tg.push(JSON.parse(init.body).text);
          return { ok: true, status: 200 };
        }
        return { ok: isUp, status: isUp ? 200 : 503 };
      },
    };

    const r1 = await runUptimeProbe(opts);
    assert.equal(r1.alertsSent.length, 0);
    assert.equal(tg.length, 0);

    const r2 = await runUptimeProbe(opts);
    assert.equal(r2.alertsSent.length, 1);
    assert.equal(tg.length, 1);

    isUp = true;
    const r3 = await runUptimeProbe(opts);
    assert.equal(r3.recoveriesSent.length, 1);
    assert.equal(tg.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('backup-sqlite.mjs：PRAGMA integrity_check 與 30 天過期清理', () => {
  const dir = createTempDir('starter-backup-');
  try {
    const dbPath = path.join(dir, 'ok.db');
    execFileSync('sqlite3', [dbPath, 'CREATE TABLE t (id INTEGER);'], { stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(verifySqliteIntegrity(dbPath).ok, true);

    const badPath = path.join(dir, 'bad.db');
    fs.writeFileSync(badPath, 'corrupt-content', 'utf8');
    assert.equal(verifySqliteIntegrity(badPath).ok, false);

    const nowMs = Date.parse('2026-12-28T00:00:00Z');
    const oldTime = new Date(nowMs - 35 * 86400 * 1000);
    fs.utimesSync(badPath, oldTime, oldTime);
    const cleaned = cleanupExpiredBackupFiles(dir, { maxAgeDays: 30, nowMs, logger: { log: () => {}, error: () => {} } });
    assert.equal(cleaned.removedFiles.length, 1);
    assert.equal(fs.existsSync(badPath), false);
    assert.equal(fs.existsSync(dbPath), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
