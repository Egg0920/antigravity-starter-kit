#!/usr/bin/env node
/**
 * Cloud Run 零停機一鍵秒回滾腳本（通用脫敏版，零外部依賴）
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORKSPACE_ROOT } from './lib/workspace-registry.mjs';
import {
  appendDeployAuditLog,
  appendNeedsHumanIncident,
  DEFAULT_PROBE_DELAY_MS,
  DEFAULT_PROBE_RETRIES,
  DEFAULT_PROBE_TIMEOUT_MS,
  defaultRunCmd,
  probeCandidateHealth,
  probeSmokePaths,
  resolveDeployTarget,
  updateReleaseStatusRecord,
} from './deploy-cloudrun-bg.mjs';

export function parseRollbackCliArgs(argv) {
  const opts = {
    service: '',
    toRevision: '',
    region: '',
    retries: DEFAULT_PROBE_RETRIES,
    retryDelayMs: DEFAULT_PROBE_DELAY_MS,
    probeTimeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
    dryRun: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--service' && argv[i + 1]) {
      opts.service = argv[i + 1].trim();
      i += 1;
    } else if (arg.startsWith('--service=')) opts.service = arg.slice('--service='.length).trim();
    else if (arg === '--to-revision' && argv[i + 1]) {
      opts.toRevision = argv[i + 1].trim();
      i += 1;
    } else if (arg.startsWith('--to-revision=')) opts.toRevision = arg.slice('--to-revision='.length).trim();
    else if (arg === '--region' && argv[i + 1]) {
      opts.region = argv[i + 1].trim();
      i += 1;
    } else if (arg.startsWith('--region=')) opts.region = arg.slice('--region='.length).trim();
    else throw new Error(`無法辨識的參數：${arg}`);
  }
  return opts;
}

export function pickPreviousReadyRevision(rawJson, currentRevision = '') {
  let list;
  try {
    list = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
  } catch {
    return null;
  }
  if (!Array.isArray(list)) return null;
  const ready = list
    .filter((rev) => {
      const name = String(rev?.metadata?.name || '').trim();
      if (!name) return false;
      const conds = Array.isArray(rev?.status?.conditions) ? rev.status.conditions : [];
      const readyCond = conds.find((c) => c?.type === 'Ready');
      return !readyCond || String(readyCond.status).toLowerCase() === 'true';
    })
    .map((rev) => ({ name: String(rev.metadata.name).trim(), createdAt: Date.parse(rev?.metadata?.creationTimestamp || '') || 0 }))
    .sort((a, b) => b.createdAt - a.createdAt);
  if (ready.length === 0) return null;
  const active = currentRevision || ready[0].name;
  return ready.find((r) => r.name !== active)?.name || null;
}

export async function runBlueGreenRollback(options = {}) {
  const workspaceRoot = path.resolve(options.workspaceRoot || WORKSPACE_ROOT);
  const registryPath = options.registryPath || path.join(workspaceRoot, 'workspace-registry.json');
  const releaseStatusPath = options.releaseStatusPath || path.join(workspaceRoot, 'release-status.json');
  const queuePath = options.queuePath || path.join(workspaceRoot, 'logs', 'incident-queue.jsonl');
  const auditLogPath = options.auditLogPath !== undefined ? options.auditLogPath : path.join(workspaceRoot, 'logs', 'deploy-audit.log');
  const dryRun = Boolean(options.dryRun);
  const retries = Number(options.retries ?? DEFAULT_PROBE_RETRIES);
  const retryDelayMs = Number(options.retryDelayMs ?? DEFAULT_PROBE_DELAY_MS);
  const probeTimeoutMs = Number(options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const gcloudBin = options.gcloudBin || 'gcloud';
  const cmdRunner = options.cmdRunner || defaultRunCmd;

  const target = resolveDeployTarget(options.service || '', {
    workspaceRoot,
    registryPath,
    regionOverride: options.region || '',
    pickDefaultForDryRun: dryRun,
  });

  let statusEntry = null;
  if (fs.existsSync(releaseStatusPath)) {
    try {
      statusEntry = JSON.parse(fs.readFileSync(releaseStatusPath, 'utf8'))?.services?.[target.projectId] || null;
    } catch {
      statusEntry = null;
    }
  }
  const currentRevision = statusEntry?.cloudRun?.currentRevision || statusEntry?.cloudRun?.latestReadyRevision || null;
  let serviceUrl = String(statusEntry?.cloudRun?.url || '').trim().replace(/\/+$/, '');

  let targetRevision = String(options.toRevision || '').trim();
  let revisionSource = targetRevision ? 'cli_arg' : '';
  if (!targetRevision && statusEntry?.cloudRun?.previousStableRevision && statusEntry.cloudRun.previousStableRevision !== currentRevision) {
    targetRevision = statusEntry.cloudRun.previousStableRevision;
    revisionSource = 'release_status_previousStableRevision';
  }

  const listArgs = ['run', 'revisions', 'list', '--service', target.cloudRunService, '--region', target.region, '--format=json'];
  if (!targetRevision && !dryRun) {
    const revRes = await cmdRunner(gcloudBin, listArgs, { cwd: target.projectDir, timeoutMs: 30_000 });
    if (revRes.ok && revRes.stdout) {
      const picked = pickPreviousReadyRevision(revRes.stdout, currentRevision || '');
      if (picked) {
        targetRevision = picked;
        revisionSource = 'gcloud_revisions_list';
      }
    }
  }

  const effectiveRev = targetRevision || '<previousStableRevision>';
  const rollbackArgs = ['run', 'services', 'update-traffic', target.cloudRunService, '--region', target.region, '--to-revisions', `${effectiveRev}=100`, '--quiet'];

  if (dryRun) {
    return {
      ok: true,
      action: 'dry_run',
      target,
      currentRevision,
      targetRevision: targetRevision || null,
      revisionSource: revisionSource || 'gcloud_revisions_list_on_execute',
      trafficSwitched: false,
      plannedCommands: [
        ...(!targetRevision ? [{ step: 'list_revisions', bin: gcloudBin, args: listArgs }] : []),
        { step: 'rollback_traffic', bin: gcloudBin, args: rollbackArgs },
        { step: 'verify_health', url: `${serviceUrl || '<service_url>'}${target.healthPath}` },
      ],
    };
  }

  const recordFailure = (reason) =>
    appendNeedsHumanIncident(queuePath, {
      project: target.projectId,
      errorType: 'CloudRunRollbackError',
      signature: crypto.createHash('sha256').update(`${target.projectId}|CloudRunRollbackError|${target.cloudRunService}`).digest('hex').slice(0, 16),
      message: `[ROLLBACK_BG][NEEDS_HUMAN] ${target.cloudRunService} -> ${targetRevision || 'unknown'}: ${reason}`,
      source: 'rollback-cloudrun-bg',
    });

  if (!targetRevision) {
    const reason = '找不到可回滾的上一穩定 Revision';
    return { ok: false, action: 'no_target_revision', target, trafficSwitched: false, reason, incident: recordFailure(reason) };
  }

  const updateRes = await cmdRunner(gcloudBin, rollbackArgs, { cwd: target.projectDir, timeoutMs: 60_000 });
  if (!updateRes.ok) {
    const reason = `update-traffic 回滾失敗：${(updateRes.stderr || 'unknown').slice(0, 300)}`;
    appendDeployAuditLog(auditLogPath, { event: 'rollback_bg_failed', service: target.cloudRunService, targetRevision, reason });
    return { ok: false, action: 'update_traffic_failed', target, targetRevision, trafficSwitched: false, reason, incident: recordFailure(reason) };
  }

  if (!serviceUrl) {
    const descRes = await cmdRunner(gcloudBin, ['run', 'services', 'describe', target.cloudRunService, '--region', target.region, '--format=json'], { cwd: target.projectDir, timeoutMs: 30_000 });
    if (descRes.ok && descRes.stdout) {
      try {
        serviceUrl = String(JSON.parse(descRes.stdout)?.status?.url || '').trim().replace(/\/+$/, '');
      } catch {
        // ignore
      }
    }
  }

  const healthProbe = await probeCandidateHealth(serviceUrl, target.healthPath, { retries, retryDelayMs, timeoutMs: probeTimeoutMs, fetchImpl });
  const smokeProbe =
    healthProbe.ok && target.smokePaths.length > 0
      ? await probeSmokePaths(serviceUrl, target.smokePaths, { retries: Math.min(retries, 3), retryDelayMs: Math.min(retryDelayMs, 1500), timeoutMs: probeTimeoutMs, fetchImpl })
      : { ok: true, results: [] };

  if (!healthProbe.ok || !smokeProbe.ok) {
    const reason = !healthProbe.ok ? `健康複驗失敗：${healthProbe.finalDetail}` : `冒煙複驗失敗：${smokeProbe.finalDetail}`;
    appendDeployAuditLog(auditLogPath, { event: 'rollback_bg_verify_failed', service: target.cloudRunService, targetRevision, reason });
    return { ok: false, action: 'rollback_verify_failed', target, targetRevision, trafficSwitched: true, reason, incident: recordFailure(reason) };
  }

  const rolledBackAt = new Date().toISOString();
  const updatedService = updateReleaseStatusRecord({
    releaseStatusPath,
    projectId: target.projectId,
    cloudRunService: target.cloudRunService,
    region: target.region,
    serviceUrl,
    revision: targetRevision,
    previousStableRevision: targetRevision,
    smokeVerified: true,
    smokePaths: target.smokePaths,
    deployStrategy: 'blue-green-rollback',
    deployedAt: rolledBackAt,
    extraCloudRunFields: { rolledBackAt, rolledBackFromRevision: currentRevision },
  });
  appendDeployAuditLog(auditLogPath, { event: 'rollback_bg_succeeded', service: target.cloudRunService, fromRevision: currentRevision, targetRevision, revisionSource });

  return { ok: true, action: 'rolled_back', target, fromRevision: currentRevision, targetRevision, revisionSource, serviceUrl, rolledBackAt, trafficSwitched: true, smokeVerified: true, releaseStatus: updatedService };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  try {
    const opts = parseRollbackCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log('用法: npm run rollback:bg -- --service <project-id> [--to-revision <rev>] [--dry-run]');
    } else {
      const res = await runBlueGreenRollback(opts);
      console.log(opts.json ? JSON.stringify(res, null, 2) : `[rollback-cloudrun-bg] ${res.action} (ok=${res.ok})`);
      if (!res.ok) process.exit(1);
    }
  } catch (err) {
    console.error(`[rollback-cloudrun-bg] ERROR: ${err?.message || err}`);
    process.exit(1);
  }
}
