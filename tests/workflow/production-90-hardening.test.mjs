/**
 * 通用脫敏版 90 分架構終局補完回歸測試（antigravity-starter-kit）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runBlueGreenDeploy } from '../../scripts/deploy-cloudrun-bg.mjs';
import { runBlueGreenRollback } from '../../scripts/rollback-cloudrun-bg.mjs';
import { checkDirectCloudRunDeploy } from '../../scripts/check-guardrails.mjs';
import { runGcpGuardrailsAudit } from '../../scripts/audit-gcp-guardrails.mjs';
import { runAlertChannelTest } from '../../scripts/test-alert-channel.mjs';
import { runBootstrapOps } from '../../scripts/bootstrap-ops.mjs';
import { verifySqliteIntegrity } from '../../scripts/backup-sqlite.mjs';

const STARTER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('deploy:bg + rollback:bg：smokePaths 失敗不切流量，成功記錄 previousStableRevision 並可一鍵回滾', async () => {
  const dir = createTempDir('starter-bg-rb-');
  try {
    fs.mkdirSync(path.join(dir, 'sample-web'), { recursive: true });
    const registryPath = path.join(dir, 'workspace-registry.json');
    fs.writeFileSync(
      registryPath,
      JSON.stringify({
        defaultRegion: 'asia-east1',
        projects: [
          {
            name: 'sample-web',
            tier: 'active-cloud',
            cloudRunService: 'sample-web',
            region: 'asia-east1',
            healthPath: '/api/health',
            smokePaths: ['/'],
            maxInstances: 2,
            autoDeploy: false,
          },
        ],
      }),
      'utf8'
    );
    const releaseStatusPath = path.join(dir, 'release-status.json');
    const queuePath = path.join(dir, 'logs', 'incident-queue.jsonl');
    const auditLogPath = path.join(dir, 'logs', 'deploy-audit.log');
    const desc = JSON.stringify({
      status: {
        url: 'https://sample-web.example.run.app',
        latestCreatedRevisionName: 'sample-web-00002',
        traffic: [
          { revisionName: 'sample-web-00001', percent: 100 },
          { tag: 'candidate', revisionName: 'sample-web-00002', url: 'https://candidate---sample-web.example.run.app' },
        ],
      },
    });

    const failCalls = [];
    const failRes = await runBlueGreenDeploy({
      service: 'sample-web',
      workspaceRoot: dir,
      registryPath,
      releaseStatusPath,
      queuePath,
      auditLogPath,
      retries: 1,
      retryDelayMs: 0,
      cmdRunner: async (_b, args) => {
        failCalls.push(args.join(' '));
        if (args.includes('describe')) return { ok: true, stdout: desc, stderr: '' };
        return { ok: true, stdout: 'ok', stderr: '' };
      },
      fetchImpl: async (url) =>
        url.endsWith('/api/health')
          ? { status: 200, ok: true, text: async () => JSON.stringify({ ok: true }) }
          : { status: 500, ok: false, text: async () => 'err' },
    });
    assert.equal(failRes.ok, false);
    assert.equal(failCalls.some((c) => c.includes('update-traffic')), false);

    const passRes = await runBlueGreenDeploy({
      service: 'sample-web',
      workspaceRoot: dir,
      registryPath,
      releaseStatusPath,
      queuePath,
      auditLogPath,
      retries: 1,
      retryDelayMs: 0,
      cmdRunner: async (_b, args) => ({ ok: true, stdout: args.includes('describe') ? desc : 'ok', stderr: '' }),
      fetchImpl: async (url) =>
        url.endsWith('/api/health')
          ? { status: 200, ok: true, text: async () => JSON.stringify({ ok: true }) }
          : { status: 200, ok: true, text: async () => '<html>ok</html>' },
    });
    assert.equal(passRes.ok, true);
    assert.equal(passRes.previousStableRevision, 'sample-web-00001');

    const rbCalls = [];
    const rbRes = await runBlueGreenRollback({
      service: 'sample-web',
      workspaceRoot: dir,
      registryPath,
      releaseStatusPath,
      queuePath,
      auditLogPath,
      retries: 1,
      retryDelayMs: 0,
      cmdRunner: async (_b, args) => {
        rbCalls.push(args.join(' '));
        return { ok: true, stdout: 'ok', stderr: '' };
      },
      fetchImpl: async (url) =>
        url.endsWith('/api/health')
          ? { status: 200, ok: true, text: async () => JSON.stringify({ ok: true }) }
          : { status: 200, ok: true, text: async () => '<html>ok</html>' },
    });
    assert.equal(rbRes.ok, true);
    assert.equal(rbCalls.some((c) => c.includes('--to-revisions sample-web-00001=100')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('check-guardrails.mjs：攔截未帶 --no-traffic 的 gcloud run deploy', () => {
  const dir = createTempDir('starter-direct-deploy-');
  try {
    fs.mkdirSync(path.join(dir, 'sample-web'), { recursive: true });
    const projects = [{ name: 'sample-web', tier: 'active-cloud' }];
    fs.writeFileSync(path.join(dir, 'sample-web', 'deploy.sh'), 'gcloud run deploy sample-web --region asia-east1\n', 'utf8');
    const violations = checkDirectCloudRunDeploy({ rootDir: dir, projects });
    assert.equal(violations.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('audit-gcp-guardrails.mjs：抓出未封頂 max-instances 與超量舊 Revision', async () => {
  const svcs = [{ metadata: { name: 'sample-svc' }, spec: { template: { metadata: { annotations: {} } } }, status: { latestReadyRevisionName: 'sample-svc-00015', traffic: [{ revisionName: 'sample-svc-00015', percent: 100 }] } }];
  const revs = [
    { metadata: { name: 'sample-svc-00015', labels: { 'serving.knative.dev/service': 'sample-svc' }, creationTimestamp: '2026-12-28T00:00:00Z' } },
    ...Array.from({ length: 11 }, (_, i) => ({ metadata: { name: `sample-svc-0000${i}`, labels: { 'serving.knative.dev/service': 'sample-svc' }, creationTimestamp: `2026-12-0${(i % 9) + 1}T00:00:00Z` } })),
  ];
  const res = await runGcpGuardrailsAudit({
    cmdRunner: async (_b, args) => {
      if (args[1] === 'services') return { ok: true, stdout: JSON.stringify(svcs), stderr: '' };
      if (args[1] === 'revisions') return { ok: true, stdout: JSON.stringify(revs), stderr: '' };
      return { ok: true, stdout: JSON.stringify([{ name: 'projects/p/locations/asia-east1/repositories/repo', format: 'DOCKER' }]), stderr: '' };
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.services[0].status, 'FAIL');
  assert.equal(res.revisions[0].status, 'WARN');
  assert.equal(res.artifactRegistries[0].status, 'WARN');
});

test('ops:test-alert、ops:bootstrap 與 SQLite 查詢級備份驗證', async () => {
  const dir = createTempDir('starter-alert-dr-');
  try {
    const cli = spawnSync(process.execPath, [path.join(STARTER_ROOT, 'scripts', 'test-alert-channel.mjs'), '--dry-run', `--repo=${dir}`], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH || '' },
    });
    assert.notEqual(cli.status, 0);

    const okAlert = await runAlertChannelTest({
      repoDir: dir,
      env: { TELEGRAM_BOT_TOKEN: 'dummy', ADMIN_TELEGRAM_CHAT_ID: '123' },
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, result: { message_id: 1 } }) }),
    });
    assert.equal(okAlert.ok, true);

    fs.mkdirSync(path.join(dir, 'scripts', 'launchd'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'scripts', 'launchd', 'com.example.job.plist'), '<plist/>\n', 'utf8');
    const dr = runBootstrapOps({ repoDir: dir, apply: true, launchAgentsDir: path.join(dir, 'la'), execFileSyncImpl: () => 'v1' });
    assert.equal(dr.ok, true);
    assert.equal(dr.launchAgents.syncedCount, 1);

    const dbPath = path.join(dir, 'app.db');
    execFileSync('sqlite3', [dbPath, 'CREATE TABLE items (id INTEGER); INSERT INTO items VALUES (1),(2);'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const v = verifySqliteIntegrity(dbPath);
    assert.equal(v.ok, true);
    assert.equal(v.queriedTable, 'items');
    assert.equal(v.rowCount, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
