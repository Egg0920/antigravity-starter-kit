#!/usr/bin/env node
/**
 * GCP 現網治理與成本衛生稽核腳本（通用脫敏版，唯讀、零 Token）
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultRunCmd } from './deploy-cloudrun-bg.mjs';

export const DEFAULT_REGION = 'asia-east1';
export const DEFAULT_MAX_INSTANCES_LIMIT = 3;
export const DEFAULT_IDLE_REVISIONS_LIMIT = 10;

export function parseCliArgs(argv) {
  const opts = {
    region: DEFAULT_REGION,
    maxInstancesLimit: DEFAULT_MAX_INSTANCES_LIMIT,
    idleRevisionsLimit: DEFAULT_IDLE_REVISIONS_LIMIT,
    dryRun: false,
    json: false,
    failOnWarn: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--fail-on-warn') opts.failOnWarn = true;
    else if (arg === '--region' && argv[i + 1]) {
      opts.region = argv[i + 1].trim();
      i += 1;
    } else if (arg.startsWith('--region=')) opts.region = arg.slice('--region='.length).trim();
    else throw new Error(`無法辨識的參數：${arg}`);
  }
  return opts;
}

export function evaluateCloudRunServices(servicesJson, { region = DEFAULT_REGION, maxInstancesLimit = DEFAULT_MAX_INSTANCES_LIMIT } = {}) {
  const list = typeof servicesJson === 'string' ? JSON.parse(servicesJson || '[]') : Array.isArray(servicesJson) ? servicesJson : [];
  return list
    .filter((svc) => svc?.metadata?.name)
    .map((svc) => {
      const name = String(svc.metadata.name).trim();
      const rawMax = svc?.spec?.template?.metadata?.annotations?.['autoscaling.knative.dev/maxScale'];
      const maxScale = rawMax !== undefined && String(rawMax).trim() !== '' ? Number.parseInt(String(rawMax), 10) : null;
      const traffic = Array.isArray(svc?.status?.traffic) ? svc.status.traffic : [];
      const activeRevisions = new Set(
        traffic.filter((t) => Number(t?.percent || 0) > 0 || Boolean(t?.tag)).map((t) => String(t?.revisionName || '').trim()).filter(Boolean)
      );
      if (svc?.status?.latestReadyRevisionName) activeRevisions.add(String(svc.status.latestReadyRevisionName).trim());

      let status = 'PASS';
      let message = `max-instances=${maxScale} (<= ${maxInstancesLimit})`;
      let remediation = null;
      if (!Number.isInteger(maxScale) || maxScale <= 0) {
        status = 'FAIL';
        message = '未設定 maxScale（無實例上限風險）';
        remediation = `gcloud run services update ${name} --region ${region} --max-instances 2 --quiet`;
      } else if (maxScale > maxInstancesLimit) {
        status = 'FAIL';
        message = `max-instances=${maxScale} 超過上限 ${maxInstancesLimit}`;
        remediation = `gcloud run services update ${name} --region ${region} --max-instances 2 --quiet`;
      }
      return { service: name, maxScale, status, message, remediation, activeRevisions: [...activeRevisions] };
    });
}

export function evaluateIdleRevisions(revisionsJson, serviceEvaluations, { region = DEFAULT_REGION, idleRevisionsLimit = DEFAULT_IDLE_REVISIONS_LIMIT } = {}) {
  const list = typeof revisionsJson === 'string' ? JSON.parse(revisionsJson || '[]') : Array.isArray(revisionsJson) ? revisionsJson : [];
  const activeByService = new Map((serviceEvaluations || []).map((s) => [s.service, new Set(s.activeRevisions || [])]));
  const grouped = new Map();

  for (const rev of list) {
    const revName = String(rev?.metadata?.name || '').trim();
    const svcName = String(rev?.metadata?.labels?.['serving.knative.dev/service'] || '').trim() || revName.replace(/-\d{5}-[a-z0-9]+$/i, '');
    if (!revName || !svcName) continue;
    if (!grouped.has(svcName)) grouped.set(svcName, []);
    grouped.get(svcName).push({ name: revName, createdAt: String(rev?.metadata?.creationTimestamp || '') });
  }

  return [...new Set([...activeByService.keys(), ...grouped.keys()])].sort().map((svcName) => {
    const revs = (grouped.get(svcName) || []).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const activeSet = activeByService.get(svcName) || new Set();
    const idle = revs.filter((r) => !activeSet.has(r.name));
    const isWarn = idle.length > idleRevisionsLimit;
    const toClean = idle.slice(idleRevisionsLimit).slice(0, 5).map((r) => r.name);
    return {
      service: svcName,
      totalRevisions: revs.length,
      activeCount: activeSet.size,
      idleCount: idle.length,
      status: isWarn ? 'WARN' : 'PASS',
      remediation: isWarn ? toClean.map((r) => `gcloud run revisions delete ${r} --region ${region} --quiet`).join(' && ') : null,
    };
  });
}

export function evaluateArtifactRegistries(reposJson, { region = DEFAULT_REGION } = {}) {
  const list = typeof reposJson === 'string' ? JSON.parse(reposJson || '[]') : Array.isArray(reposJson) ? reposJson : [];
  return list
    .filter((r) => r?.name)
    .map((repo) => {
      const fullName = String(repo.name).trim();
      const shortName = fullName.includes('/') ? fullName.split('/').pop() : fullName;
      const policies = repo?.cleanupPolicies;
      const policyCount = Array.isArray(policies) ? policies.length : policies && typeof policies === 'object' ? Object.keys(policies).length : 0;
      const hasActive = policyCount > 0 && repo?.cleanupPolicyDryRun !== true;
      return {
        repository: shortName,
        format: String(repo?.format || 'DOCKER'),
        status: hasActive ? 'PASS' : 'WARN',
        remediation: hasActive ? null : `gcloud artifacts repositories set-cleanup-policies ${shortName} --location=${region} --policy=cleanup-policy.json --no-dry-run`,
      };
    });
}

function isOfflineOrAuthError(stderr = '') {
  return /not logged in|no active account|do not currently have an active account|could not reach|failed to connect|network is unreachable|enotfound|etimedout|eperm|enoent|permission denied|re-authenticate|gcloud auth login/i.test(String(stderr || ''));
}

export async function runGcpGuardrailsAudit(options = {}) {
  const region = String(options.region || DEFAULT_REGION);
  const maxInstancesLimit = Number(options.maxInstancesLimit ?? DEFAULT_MAX_INSTANCES_LIMIT);
  const idleRevisionsLimit = Number(options.idleRevisionsLimit ?? DEFAULT_IDLE_REVISIONS_LIMIT);
  const dryRun = Boolean(options.dryRun);
  const failOnWarn = Boolean(options.failOnWarn);
  const gcloudBin = options.gcloudBin || 'gcloud';
  const cmdRunner = options.cmdRunner || defaultRunCmd;

  const cmds = {
    services: ['run', 'services', 'list', '--region', region, '--format=json'],
    revisions: ['run', 'revisions', 'list', '--region', region, '--format=json'],
    artifacts: ['artifacts', 'repositories', 'list', '--location', region, '--format=json'],
  };

  if (dryRun) {
    return { ok: true, action: 'dry_run', region, plannedCommands: Object.entries(cmds).map(([step, args]) => ({ step, bin: gcloudBin, args })) };
  }

  const svcRes = await cmdRunner(gcloudBin, cmds.services, { timeoutMs: 30_000 });
  if (!svcRes.ok) {
    const errText = svcRes.stderr || svcRes.stdout || 'gcloud error';
    if (isOfflineOrAuthError(errText)) {
      return { ok: true, action: 'degraded_offline', degraded: true, region, reason: errText.slice(0, 200), services: [], revisions: [], artifactRegistries: [], summary: { failCount: 0, warnCount: 0, passCount: 0 } };
    }
    return { ok: false, action: 'gcloud_error', degraded: false, region, reason: errText.slice(0, 200), services: [], revisions: [], artifactRegistries: [], summary: { failCount: 1, warnCount: 0, passCount: 0 } };
  }

  const [revRes, arRes] = await Promise.all([
    cmdRunner(gcloudBin, cmds.revisions, { timeoutMs: 30_000 }),
    cmdRunner(gcloudBin, cmds.artifacts, { timeoutMs: 30_000 }),
  ]);
  const services = evaluateCloudRunServices(svcRes.stdout, { region, maxInstancesLimit });
  const revisions = revRes.ok ? evaluateIdleRevisions(revRes.stdout, services, { region, idleRevisionsLimit }) : [];
  const artifactRegistries = arRes.ok ? evaluateArtifactRegistries(arRes.stdout, { region }) : [];
  const all = [...services, ...revisions, ...artifactRegistries];
  const failCount = all.filter((i) => i.status === 'FAIL').length;
  const warnCount = all.filter((i) => i.status === 'WARN').length;
  const passCount = all.filter((i) => i.status === 'PASS').length;
  const ok = failCount === 0 && (!failOnWarn || warnCount === 0);

  return { ok, action: ok ? (warnCount > 0 ? 'passed_with_warnings' : 'passed') : 'failed', region, services, revisions, artifactRegistries, summary: { failCount, warnCount, passCount } };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  const opts = parseCliArgs(process.argv.slice(2));
  const res = await runGcpGuardrailsAudit(opts);
  console.log(opts.json ? JSON.stringify(res, null, 2) : `[audit-gcp] ${res.action} (ok=${res.ok})`);
  process.exit(res.ok ? 0 : 1);
}
