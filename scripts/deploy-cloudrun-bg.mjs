#!/usr/bin/env node
/**
 * Cloud Run 零停機藍綠切換部署包裝腳本（通用脫敏版，零外部依賴）
 * - 部署綠版（--no-traffic --tag candidate --max-instances <n>），線上維持舊版藍版 100% 流量
 * - 對 candidate 預覽 URL 進行重試健康探測（預設最多 5 次、間隔 3 秒，要求 HTTP 200）
 * - 探測綠燈才執行 update-traffic --to-latest=100 並原子更新 release-status.json
 * - 探測紅燈立即中止、嚴禁執行 update-traffic，將失敗摘要去重寫入 logs/incident-queue.jsonl（needs_human）
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { WORKSPACE_ROOT } from './lib/workspace-registry.mjs';

const execFileAsync = promisify(execFile);

export const DEFAULT_REGION = 'asia-east1';
export const DEFAULT_MAX_INSTANCES = 2;
export const DEFAULT_TAG = 'candidate';
export const DEFAULT_PROBE_RETRIES = 5;
export const DEFAULT_PROBE_DELAY_MS = 3000;
export const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
const FORBIDDEN_ENV_FLAG = ['--set', 'env', 'vars'].join('-');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

async function defaultRunCmd(bin, args, { cwd, timeoutMs = 60_000 } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    return {
      ok: false,
      stdout: typeof err.stdout === 'string' ? err.stdout.trim() : '',
      stderr: typeof err.stderr === 'string' ? err.stderr.trim() : err.message,
      code: err.code ?? 1,
    };
  }
}

export function parseCliArgs(argv) {
  const opts = {
    service: '',
    region: '',
    maxInstances: DEFAULT_MAX_INSTANCES,
    tag: DEFAULT_TAG,
    retries: DEFAULT_PROBE_RETRIES,
    retryDelayMs: DEFAULT_PROBE_DELAY_MS,
    probeTimeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
    dryRun: false,
    json: false,
    allowLocalReady: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === FORBIDDEN_ENV_FLAG || arg.startsWith(`${FORBIDDEN_ENV_FLAG}=`)) {
      throw new Error(`嚴禁傳入 ${FORBIDDEN_ENV_FLAG}（請一律使用 --update-env-vars）`);
    }
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--allow-local-ready') opts.allowLocalReady = true;
    else if (arg === '--service' && argv[i + 1]) {
      opts.service = argv[i + 1].trim();
      i += 1;
    } else if (arg.startsWith('--service=')) opts.service = arg.slice('--service='.length).trim();
    else if (arg === '--region' && argv[i + 1]) {
      opts.region = argv[i + 1].trim();
      i += 1;
    } else if (arg.startsWith('--region=')) opts.region = arg.slice('--region='.length).trim();
    else if (arg === '--tag' && argv[i + 1]) {
      opts.tag = argv[i + 1].trim();
      i += 1;
    } else if (arg.startsWith('--tag=')) opts.tag = arg.slice('--tag='.length).trim();
    else if (arg === '--max-instances' && argv[i + 1]) {
      opts.maxInstances = Number.parseInt(argv[i + 1], 10);
      i += 1;
    } else if (arg.startsWith('--max-instances=')) {
      opts.maxInstances = Number.parseInt(arg.slice('--max-instances='.length), 10);
    } else if (arg === '--retries' && argv[i + 1]) {
      opts.retries = Number.parseInt(argv[i + 1], 10);
      i += 1;
    } else if (arg.startsWith('--retries=')) {
      opts.retries = Number.parseInt(arg.slice('--retries='.length), 10);
    } else if (arg === '--retry-delay-ms' && argv[i + 1]) {
      opts.retryDelayMs = Number.parseInt(argv[i + 1], 10);
      i += 1;
    } else if (arg.startsWith('--retry-delay-ms=')) {
      opts.retryDelayMs = Number.parseInt(arg.slice('--retry-delay-ms='.length), 10);
    } else {
      throw new Error(`無法辨識的參數：${arg}`);
    }
  }

  if (!Number.isInteger(opts.maxInstances) || opts.maxInstances < 1 || opts.maxInstances > 100) {
    throw new Error(`--max-instances 必須為 1~100 的正整數（收到：${opts.maxInstances}）`);
  }
  if (!Number.isInteger(opts.retries) || opts.retries < 1 || opts.retries > 30) {
    throw new Error(`--retries 必須為 1~30 的正整數（收到：${opts.retries}）`);
  }
  return opts;
}

export function resolveDeployTarget(
  serviceId,
  {
    workspaceRoot = WORKSPACE_ROOT,
    registryPath = path.join(workspaceRoot, 'workspace-registry.json'),
    regionOverride = '',
    allowLocalReady = false,
    pickDefaultForDryRun = false,
  } = {}
) {
  if (!fs.existsSync(registryPath)) {
    throw new Error(`找不到工作區註冊表：${registryPath}`);
  }
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  const projects = Array.isArray(registry.projects) ? registry.projects : [];
  const deployableCloud = projects.filter((p) => p?.tier === 'active-cloud' && !p.localReadyOnly);

  let entry = null;
  if (serviceId) {
    entry = projects.find((p) => p?.name === serviceId || p?.cloudRunService === serviceId) || null;
    if (!entry) {
      throw new Error(`workspace-registry.json 找不到服務 "${serviceId}"`);
    }
  } else if (pickDefaultForDryRun && deployableCloud.length > 0) {
    entry = deployableCloud[0];
  } else {
    throw new Error('請以 --service <project-id> 指定要部署的服務');
  }

  if (entry.tier === 'archived' || entry.readOnly === true) {
    throw new Error(`拒絕部署封存唯讀專案（archived）：${entry.name}`);
  }
  if (entry.tier !== 'active-cloud' || !entry.cloudRunService) {
    throw new Error(`專案 "${entry.name}" 非 Cloud Run 服務（tier=${entry.tier}）`);
  }
  if (entry.localReadyOnly && !allowLocalReady && !pickDefaultForDryRun) {
    throw new Error(`專案 "${entry.name}" 標記為 localReadyOnly: true`);
  }

  const projectDir = path.join(workspaceRoot, entry.name);
  if (!fs.existsSync(projectDir)) {
    throw new Error(`找不到專案目錄：${projectDir}`);
  }

  const healthPath = entry.healthPath
    ? (entry.healthPath.startsWith('/') ? entry.healthPath : `/${entry.healthPath}`)
    : '/api/health';

  return {
    projectId: entry.name,
    cloudRunService: entry.cloudRunService,
    region: regionOverride || entry.region || registry.defaultRegion || DEFAULT_REGION,
    projectDir,
    healthPath,
  };
}

export function parseCandidateDescribeOutput(rawJson, tag = DEFAULT_TAG) {
  const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
  const traffic = Array.isArray(parsed?.status?.traffic) ? parsed.status.traffic : [];
  const taggedEntry = traffic.find((t) => t?.tag === tag && typeof t?.url === 'string' && t.url.trim());
  return {
    candidateUrl: taggedEntry ? taggedEntry.url.trim().replace(/\/+$/, '') : '',
    candidateRevision:
      taggedEntry?.revisionName ||
      parsed?.status?.latestCreatedRevisionName ||
      parsed?.status?.latestReadyRevisionName ||
      '',
    serviceUrl: String(parsed?.status?.url || '').trim().replace(/\/+$/, ''),
    latestReadyRevision: String(parsed?.status?.latestReadyRevisionName || '').trim(),
  };
}

export async function probeCandidateHealth(
  candidateUrl,
  healthPath,
  {
    retries = DEFAULT_PROBE_RETRIES,
    retryDelayMs = DEFAULT_PROBE_DELAY_MS,
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
    sleepFn = sleep,
  } = {}
) {
  const targetUrl = `${String(candidateUrl || '').replace(/\/+$/, '')}${healthPath.startsWith('/') ? healthPath : `/${healthPath}`}`;
  const attempts = [];

  for (let attempt = 1; attempt <= retries; attempt += 1) {
    const startedAt = Date.now();
    try {
      const res = await fetchImpl(targetUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      let jsonOk = true;
      try {
        const text = typeof res.text === 'function' ? await res.text() : '';
        if (text) {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === 'object' && 'ok' in parsed && parsed.ok === false) jsonOk = false;
        }
      } catch {
        // ignore non-json
      }
      const passed = res.status === 200 && jsonOk;
      attempts.push({
        attempt,
        status: res.status,
        passed,
        latencyMs: Date.now() - startedAt,
        detail: passed ? 'HTTP 200 OK' : `HTTP ${res.status}${jsonOk ? '' : ' (ok=false)'}`,
      });
      if (passed) return { ok: true, url: targetUrl, attempts, finalDetail: 'HTTP 200 OK' };
    } catch (err) {
      attempts.push({
        attempt,
        status: null,
        passed: false,
        latencyMs: Date.now() - startedAt,
        detail: err?.message || String(err),
      });
    }
    if (attempt < retries && retryDelayMs > 0) await sleepFn(retryDelayMs);
  }

  const last = attempts[attempts.length - 1];
  return {
    ok: false,
    url: targetUrl,
    attempts,
    finalDetail: last ? `${last.detail}（已重試 ${attempts.length} 次）` : '探測失敗',
  };
}

function appendNeedsHumanIncident(queuePath, record) {
  fs.mkdirSync(path.dirname(queuePath), { recursive: true });
  const existing = fs.existsSync(queuePath)
    ? fs
        .readFileSync(queuePath, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter(Boolean)
    : [];

  const nowIso = new Date().toISOString();
  const idx = existing.findIndex(
    (item) => item.project === record.project && item.signature === record.signature && item.status !== 'fixed'
  );
  let saved;
  if (idx !== -1) {
    saved = {
      ...existing[idx],
      count: Number(existing[idx].count || 1) + 1,
      lastSeen: nowIso,
      message: record.message,
      status: 'needs_human',
      autoFixDisabled: true,
    };
    existing[idx] = saved;
  } else {
    saved = {
      id: `INC-${nowIso.replace(/[-:T.]/g, '').slice(0, 8)}-${record.signature.slice(0, 6)}-${String(existing.length + 1).padStart(3, '0')}`,
      ...record,
      firstSeen: nowIso,
      lastSeen: nowIso,
      count: 1,
      status: 'needs_human',
      autoFixDisabled: true,
    };
    existing.push(saved);
  }

  const tmpPath = `${queuePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${existing.map((i) => JSON.stringify(i)).join('\n')}\n`, 'utf8');
  fs.renameSync(tmpPath, queuePath);
  return saved;
}

export function updateReleaseStatusRecord({
  releaseStatusPath,
  projectId,
  cloudRunService,
  region,
  serviceUrl,
  revision,
  deployedAt = new Date().toISOString(),
}) {
  let doc = { lastVerifiedAt: deployedAt, overallReady: true, services: {} };
  if (fs.existsSync(releaseStatusPath)) {
    try {
      doc = JSON.parse(fs.readFileSync(releaseStatusPath, 'utf8'));
    } catch {
      // ignore
    }
  }
  if (!doc.services || typeof doc.services !== 'object') doc.services = {};

  const prev = doc.services[projectId] || { id: projectId, type: 'cloud-run', ready: true, cloudRun: {}, history: [] };
  const previousRevision = prev.cloudRun?.latestReadyRevision || null;
  const revisionStatus = previousRevision && previousRevision === revision ? 'unchanged' : 'updated';

  prev.ready = true;
  prev.cloudRun = {
    ...(prev.cloudRun || {}),
    ok: true,
    service: cloudRunService,
    region,
    ...(serviceUrl ? { url: serviceUrl } : {}),
    latestReadyRevision: revision || prev.cloudRun?.latestReadyRevision || null,
    previousRevision,
    revisionStatus,
    deployedAt,
    deployStrategy: 'blue-green-candidate',
    error: null,
  };
  doc.services[projectId] = prev;
  doc.lastVerifiedAt = deployedAt;

  fs.mkdirSync(path.dirname(releaseStatusPath), { recursive: true });
  const tmpPath = `${releaseStatusPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, releaseStatusPath);
  return doc.services[projectId];
}

export async function runBlueGreenDeploy(options = {}) {
  const workspaceRoot = path.resolve(options.workspaceRoot || WORKSPACE_ROOT);
  const registryPath = options.registryPath || path.join(workspaceRoot, 'workspace-registry.json');
  const releaseStatusPath = options.releaseStatusPath || path.join(workspaceRoot, 'release-status.json');
  const queuePath = options.queuePath || path.join(workspaceRoot, 'logs', 'incident-queue.jsonl');
  const dryRun = Boolean(options.dryRun);
  const maxInstances = Number(options.maxInstances ?? DEFAULT_MAX_INSTANCES);
  const tag = String(options.tag || DEFAULT_TAG);
  const retries = Number(options.retries ?? DEFAULT_PROBE_RETRIES);
  const retryDelayMs = Number(options.retryDelayMs ?? DEFAULT_PROBE_DELAY_MS);
  const probeTimeoutMs = Number(options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const sleepFn = options.sleepFn || sleep;
  const gcloudBin = options.gcloudBin || 'gcloud';
  const cmdRunner = options.cmdRunner || defaultRunCmd;

  const target = resolveDeployTarget(options.service || '', {
    workspaceRoot,
    registryPath,
    regionOverride: options.region || '',
    allowLocalReady: Boolean(options.allowLocalReady),
    pickDefaultForDryRun: dryRun,
  });

  const deployArgs = [
    'run',
    'deploy',
    target.cloudRunService,
    '--source',
    '.',
    '--region',
    target.region,
    '--no-traffic',
    '--tag',
    tag,
    '--max-instances',
    String(maxInstances),
    '--quiet',
  ];
  const describeArgs = ['run', 'services', 'describe', target.cloudRunService, '--region', target.region, '--format=json'];
  const promoteArgs = ['run', 'services', 'update-traffic', target.cloudRunService, '--region', target.region, '--to-latest=100', '--quiet'];

  if (dryRun) {
    return {
      ok: true,
      action: 'dry_run',
      target,
      maxInstances,
      tag,
      retries,
      retryDelayMs,
      trafficSwitched: false,
      plannedCommands: [
        { step: 'deploy_candidate', bin: gcloudBin, args: deployArgs, cwd: target.projectDir },
        { step: 'describe_candidate', bin: gcloudBin, args: describeArgs, cwd: target.projectDir },
        { step: 'probe_health', url: `<candidate_url>${target.healthPath}`, retries, retryDelayMs },
        { step: 'promote_traffic', bin: gcloudBin, args: promoteArgs, cwd: target.projectDir },
      ],
    };
  }

  const recordFailure = (revision, reason) =>
    appendNeedsHumanIncident(queuePath, {
      project: target.projectId,
      errorType: 'CloudRunBlueGreenProbeError',
      signature: crypto.createHash('sha256').update(`${target.projectId}|CloudRunBlueGreenProbeError|${target.cloudRunService}`).digest('hex').slice(0, 16),
      message: `[DEPLOY_BG][NEEDS_HUMAN] ${target.cloudRunService} (${revision || 'unknown'}): ${reason}`,
      source: 'deploy-cloudrun-bg',
      trafficSwitched: false,
    });

  const deployRes = await cmdRunner(gcloudBin, deployArgs, { cwd: target.projectDir, timeoutMs: 10 * 60 * 1000 });
  if (!deployRes.ok) {
    const reason = `gcloud run deploy 失敗：${(deployRes.stderr || deployRes.stdout || 'unknown').slice(0, 300)}`;
    return { ok: false, action: 'deploy_failed', target, trafficSwitched: false, reason, incident: recordFailure('', reason) };
  }

  const describeRes = await cmdRunner(gcloudBin, describeArgs, { cwd: target.projectDir, timeoutMs: 30_000 });
  if (!describeRes.ok) {
    const reason = `gcloud run services describe 失敗：${(describeRes.stderr || 'unknown').slice(0, 300)}`;
    return { ok: false, action: 'describe_failed', target, trafficSwitched: false, reason, incident: recordFailure('', reason) };
  }

  const described = parseCandidateDescribeOutput(describeRes.stdout, tag);
  if (!described.candidateUrl) {
    const reason = `找不到 tag=${tag} 的 candidate URL，保留舊版藍版流量`;
    return { ok: false, action: 'candidate_url_missing', target, trafficSwitched: false, reason, incident: recordFailure(described.candidateRevision, reason) };
  }

  const probe = await probeCandidateHealth(described.candidateUrl, target.healthPath, {
    retries,
    retryDelayMs,
    timeoutMs: probeTimeoutMs,
    fetchImpl,
    sleepFn,
  });

  if (!probe.ok) {
    const reason = `candidate 健康探測失敗 (${probe.url}): ${probe.finalDetail}`;
    return {
      ok: false,
      action: 'aborted_keep_blue',
      target,
      candidateUrl: described.candidateUrl,
      revision: described.candidateRevision,
      trafficSwitched: false,
      probe,
      reason,
      incident: recordFailure(described.candidateRevision, reason),
    };
  }

  const promoteRes = await cmdRunner(gcloudBin, promoteArgs, { cwd: target.projectDir, timeoutMs: 60_000 });
  if (!promoteRes.ok) {
    const reason = `update-traffic 切換失敗：${(promoteRes.stderr || 'unknown').slice(0, 300)}`;
    return { ok: false, action: 'promote_failed', target, trafficSwitched: false, reason, incident: recordFailure(described.candidateRevision, reason) };
  }

  const deployedAt = new Date().toISOString();
  const updatedService = updateReleaseStatusRecord({
    releaseStatusPath,
    projectId: target.projectId,
    cloudRunService: target.cloudRunService,
    region: target.region,
    serviceUrl: described.serviceUrl,
    revision: described.candidateRevision || described.latestReadyRevision,
    deployedAt,
  });

  return {
    ok: true,
    action: 'promoted',
    target,
    candidateUrl: described.candidateUrl,
    serviceUrl: described.serviceUrl,
    revision: described.candidateRevision || described.latestReadyRevision,
    deployedAt,
    trafficSwitched: true,
    probe,
    releaseStatus: updatedService,
  };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log('用法: npm run deploy:bg -- --service <project-id> [--max-instances 2] [--dry-run]');
    } else {
      const res = await runBlueGreenDeploy(opts);
      console.log(opts.json ? JSON.stringify(res, null, 2) : `[deploy-cloudrun-bg] ${res.action} (ok=${res.ok})`);
      if (!res.ok) process.exit(1);
    }
  } catch (err) {
    console.error(`[deploy-cloudrun-bg] ERROR: ${err?.message || err}`);
    process.exit(1);
  }
}
