#!/usr/bin/env node
/**
 * 每月零 Token 唯讀健檢執行器（Pure Read-Only / 0 LLM / No Deploy）
 * 依序執行 5 項自動化檢查並輸出精簡 Markdown 報告（控管於 3,500 字元內，供 Telegram 直接閱讀）：
 *   1. node scripts/check-guardrails.mjs
 *   2. node scripts/codemod-baseline.mjs --dry-run
 *   3. node scripts/audit-projects.mjs --local-tsc
 *   4. node scripts/verify-release.mjs
 *   5. 活躍專案生產依賴掃描：npm audit --omit=dev --audit-level=high --json
 *      比對各專案 docs/audit-allowlist.json（含 expiresAt 到期強制重審）：
 *      - 未過期且在白名單內之已知不可無痛修補高危漏洞 → 歸類為「已審查豁免」（顯示筆數與最近到期日），不觸發 FAIL
 *      - 任何新出現的 High/Critical 漏洞或已超過 expiresAt 的到期豁免 → 立即觸發 FAIL 並附上 red-team-gate 喚起詞
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const REGISTRY_PATH = path.join(ROOT, 'workspace-registry.json');
const MAX_REPORT_CHARS = 3500;
const RED_TEAM_PROMPT =
  '請依 .agents/skills/red-team-gate/SKILL.md 對當前工作區執行本月唯讀紅隊與底層治理健檢';
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 格式化台北時間 YYYY-MM-DD HH:mm */
function formatTaipeiNow(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const map = new Map(parts.map((p) => [p.type, p.value]));
  const hour = String(parseInt(map.get('hour') || '00', 10) % 24).padStart(2, '0');
  return `${map.get('year')}-${map.get('month')}-${map.get('day')} ${hour}:${map.get('minute')}`;
}

/** 格式化台北日期 YYYY-MM-DD（供比對 allowlist expiresAt） */
export function formatTaipeiDate(now = new Date()) {
  return formatTaipeiNow(now).slice(0, 10);
}

/** 嚴格使用 execFile（shell: false）執行唯讀外部命令 */
function runExecFile(cmd, args, options = {}) {
  const { cwd = ROOT, timeout = 90_000, maxBuffer = 4 * 1024 * 1024 } = options;
  const startedAt = Date.now();
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        cwd,
        timeout,
        maxBuffer,
        shell: false,
        env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
      },
      (error, stdout, stderr) => {
        const durationMs = Date.now() - startedAt;
        const exitCode =
          error && typeof error.code === 'number'
            ? error.code
            : error
              ? 1
              : 0;
        resolve({
          ok: !error,
          exitCode,
          timedOut: Boolean(error && error.killed),
          errorMessage: error ? error.message : '',
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          durationMs,
        });
      }
    );
  });
}

/** 擷取非空關鍵錯誤行 */
function extractKeyLines(text, maxLines = 4) {
  return String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, maxLines);
}

/** 讀取並驗證專案層級 docs/audit-allowlist.json */
export function loadProjectAllowlist(projDir, todayStr = formatTaipeiDate()) {
  const allowlistPath = path.join(projDir, 'docs', 'audit-allowlist.json');
  if (!fs.existsSync(allowlistPath)) {
    return { exists: false, validMap: new Map(), expiredEntries: [], invalidEntries: [], error: null };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(allowlistPath, 'utf8'));
  } catch (err) {
    return {
      exists: true,
      validMap: new Map(),
      expiredEntries: [],
      invalidEntries: [],
      error: `docs/audit-allowlist.json 解析失敗: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const rawEntries = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : null;
  if (!rawEntries) {
    return {
      exists: true,
      validMap: new Map(),
      expiredEntries: [],
      invalidEntries: [],
      error: 'docs/audit-allowlist.json 缺少 entries 陣列',
    };
  }

  const validMap = new Map();
  const expiredEntries = [];
  const invalidEntries = [];

  for (const entry of rawEntries) {
    const advisoryId = typeof entry?.advisoryId === 'string' ? entry.advisoryId.trim() : '';
    const pkg = typeof entry?.package === 'string' ? entry.package.trim() : '';
    const reason = typeof entry?.reason === 'string' ? entry.reason.trim() : '';
    const reviewedAt = typeof entry?.reviewedAt === 'string' ? entry.reviewedAt.trim() : '';
    const expiresAt = typeof entry?.expiresAt === 'string' ? entry.expiresAt.trim() : '';

    if (
      !advisoryId ||
      !pkg ||
      !reason ||
      !ISO_DATE_RE.test(reviewedAt) ||
      !ISO_DATE_RE.test(expiresAt)
    ) {
      invalidEntries.push({ advisoryId: advisoryId || '(missing)', package: pkg || '(missing)' });
      continue;
    }

    const normalized = { advisoryId, package: pkg, reason, reviewedAt, expiresAt };
    const key = `${pkg}::${advisoryId}`;

    if (expiresAt < todayStr) {
      expiredEntries.push(normalized);
    } else {
      validMap.set(key, normalized);
    }
  }

  return { exists: true, validMap, expiredEntries, invalidEntries, error: null };
}

/** 由單一 advisory 物件萃取 GHSA 編號或 source ID */
function extractAdvisoryId(viaObj) {
  const url = typeof viaObj?.url === 'string' ? viaObj.url : '';
  const ghsaMatch = url.match(/GHSA-[a-z0-9-]+/i);
  if (ghsaMatch) return ghsaMatch[0];
  if (viaObj?.source !== undefined && viaObj?.source !== null) {
    return String(viaObj.source);
  }
  return '';
}

/** 遞迴展開某高危套件節點所追溯到的全部 High/Critical 根因 advisory */
function resolveRootHighAdvisories(pkgName, vulnMap, visited = new Set()) {
  if (visited.has(pkgName)) return [];
  visited.add(pkgName);

  const node = vulnMap?.[pkgName];
  if (!node || !Array.isArray(node.via)) return [];

  const found = [];
  for (const viaItem of node.via) {
    if (typeof viaItem === 'string') {
      found.push(...resolveRootHighAdvisories(viaItem, vulnMap, visited));
    } else if (viaItem && typeof viaItem === 'object') {
      const sev = String(viaItem.severity || '').toLowerCase();
      if (sev === 'high' || sev === 'critical') {
        const advisoryId = extractAdvisoryId(viaItem);
        const rootPackage = typeof viaItem.name === 'string' && viaItem.name.trim() ? viaItem.name.trim() : pkgName;
        found.push({ advisoryId, rootPackage, severity: sev });
      }
    }
  }
  return found;
}

/**
 * 評估單一專案的 npm audit JSON 與白名單比對結果（純函式，方便驗證與重用）
 */
export function evaluateProjectAudit(projectName, parsedAudit, allowlistState) {
  if (allowlistState.error) {
    return { project: projectName, status: 'error', reason: allowlistState.error.slice(0, 80) };
  }
  if (allowlistState.invalidEntries.length > 0) {
    return {
      project: projectName,
      status: 'error',
      reason: `audit-allowlist.json 含 ${allowlistState.invalidEntries.length} 筆缺欄或日期格式異常條目`,
    };
  }

  const expiredKeySet = new Set(allowlistState.expiredEntries.map((e) => `${e.package}::${e.advisoryId}`));
  const vulnMap = parsedAudit?.vulnerabilities && typeof parsedAudit.vulnerabilities === 'object'
    ? parsedAudit.vulnerabilities
    : {};

  let unexemptedHigh = 0;
  let unexemptedCritical = 0;
  let exemptedCount = 0;
  let nearestExpiry = null;
  const unexemptedPackages = [];
  const expiredMatchedEntries = new Map();

  for (const [pkgName, info] of Object.entries(vulnMap)) {
    const sev = String(info?.severity || '').toLowerCase();
    if (sev !== 'high' && sev !== 'critical') continue;

    const rootAdvisories = resolveRootHighAdvisories(pkgName, vulnMap, new Set());
    if (rootAdvisories.length === 0) {
      // 無法追溯根因 advisory 時絕不放行
      if (sev === 'critical') unexemptedCritical += 1;
      else unexemptedHigh += 1;
      unexemptedPackages.push(`${pkgName}(unknown)`);
      continue;
    }

    let hasUnexempted = false;
    let hasExpired = false;
    let pkgNearestExpiry = null;

    for (const adv of rootAdvisories) {
      const key = `${adv.rootPackage}::${adv.advisoryId}`;
      if (allowlistState.validMap.has(key)) {
        const exp = allowlistState.validMap.get(key).expiresAt;
        if (!pkgNearestExpiry || exp < pkgNearestExpiry) {
          pkgNearestExpiry = exp;
        }
      } else if (expiredKeySet.has(key)) {
        hasExpired = true;
        const expEntry = allowlistState.expiredEntries.find((e) => `${e.package}::${e.advisoryId}` === key);
        if (expEntry) expiredMatchedEntries.set(key, expEntry);
      } else {
        hasUnexempted = true;
      }
    }

    if (hasUnexempted || hasExpired) {
      if (hasUnexempted) {
        if (sev === 'critical') unexemptedCritical += 1;
        else unexemptedHigh += 1;
        unexemptedPackages.push(pkgName);
      }
    } else {
      exemptedCount += 1;
      if (pkgNearestExpiry && (!nearestExpiry || pkgNearestExpiry < nearestExpiry)) {
        nearestExpiry = pkgNearestExpiry;
      }
    }
  }

  // 即使漏洞已消失，白名單內若殘留過期條目亦觸發到期重審
  for (const expEntry of allowlistState.expiredEntries) {
    const key = `${expEntry.package}::${expEntry.advisoryId}`;
    if (!expiredMatchedEntries.has(key)) {
      expiredMatchedEntries.set(key, expEntry);
    }
  }

  const expiredCount = expiredMatchedEntries.size;
  const totalUnexempted = unexemptedHigh + unexemptedCritical;

  if (totalUnexempted > 0 || expiredCount > 0) {
    return {
      project: projectName,
      status: 'vulnerable',
      high: unexemptedHigh,
      critical: unexemptedCritical,
      totalHigh: totalUnexempted,
      expiredCount,
      expiredList: Array.from(expiredMatchedEntries.values()).map((e) => `${e.package}/${e.advisoryId}(${e.expiresAt})`),
      exemptedCount,
      nearestExpiry,
      unexemptedPackages,
    };
  }

  if (exemptedCount > 0) {
    return {
      project: projectName,
      status: 'exempted',
      high: 0,
      critical: 0,
      totalHigh: 0,
      expiredCount: 0,
      exemptedCount,
      nearestExpiry,
    };
  }

  return {
    project: projectName,
    status: 'clean',
    high: 0,
    critical: 0,
    totalHigh: 0,
    expiredCount: 0,
    exemptedCount: 0,
    nearestExpiry: null,
  };
}

/** 檢查 1：工作區核心護欄 */
async function checkGuardrails() {
  const res = await runExecFile(process.execPath, [path.join(ROOT, 'scripts', 'check-guardrails.mjs')], {
    timeout: 45_000,
  });
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  if (res.ok) {
    const firstLine = extractKeyLines(res.stdout, 1)[0] || 'PASS';
    const archivedMatch = firstLine.match(/archived 受保護:\s*(\d+)/);
    const totalMatch = firstLine.match(/登記專案:\s*(\d+)/);
    const compactSummary =
      archivedMatch && totalMatch
        ? `PASS（archived 受保護 ${archivedMatch[1]} 個、登記專案 ${totalMatch[1]} 個，0 項違規）`
        : firstLine.replace(/^\[check-guardrails\]\s*/, '').slice(0, 140);
    return {
      id: 'guardrails',
      title: '核心護欄守門',
      status: 'PASS',
      summary: compactSummary,
      details: [],
      durationMs: res.durationMs,
    };
  }
  const failLines = combined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('[check-guardrails] FAIL'))
    .slice(0, 4);
  return {
    id: 'guardrails',
    title: '核心護欄守門',
    status: 'FAIL',
    summary: res.timedOut ? '執行逾時' : `偵測到鐵律違規 (exit ${res.exitCode})`,
    details: failLines,
    durationMs: res.durationMs,
  };
}

/** 檢查 2：確定性基線 Codemod 乾跑 */
async function checkCodemodDryRun() {
  const res = await runExecFile(
    process.execPath,
    [path.join(ROOT, 'scripts', 'codemod-baseline.mjs'), '--dry-run'],
    { timeout: 60_000 }
  );
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  if (!res.ok) {
    return {
      id: 'codemod',
      title: '基線 Codemod 乾跑',
      status: 'FAIL',
      summary: res.timedOut ? '執行逾時' : `乾跑異常 (exit ${res.exitCode})`,
      details: extractKeyLines(combined, 3),
      durationMs: res.durationMs,
    };
  }

  const plannedLines = res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('- [PLANNED]'));

  const scanLine = res.stdout
    .split(/\r?\n/)
    .find((l) => l.includes('已掃描'))
    ?.replace(/^\[codemod-baseline\]\s*/, '')
    .trim();

  if (plannedLines.length > 0) {
    return {
      id: 'codemod',
      title: '基線 Codemod 乾跑',
      status: 'WARN',
      summary: `檢出 ${plannedLines.length} 個待修基線檔`,
      details: plannedLines.slice(0, 4),
      durationMs: res.durationMs,
    };
  }

  return {
    id: 'codemod',
    title: '基線 Codemod 乾跑',
    status: 'PASS',
    summary: scanLine ? `${scanLine}，0 待修` : '0 筆待修項目',
    details: [],
    durationMs: res.durationMs,
  };
}

/** 檢查 3：localReadyOnly 專案批次型別巡檢 */
async function checkLocalTsc() {
  const res = await runExecFile(
    process.execPath,
    [path.join(ROOT, 'scripts', 'audit-projects.mjs'), '--local-tsc'],
    { timeout: 120_000 }
  );
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  const summaryLine = combined
    .split(/\r?\n/)
    .find((l) => l.includes('摘要：'))
    ?.trim();

  if (res.ok) {
    const passLine = combined
      .split(/\r?\n/)
      .find((l) => l.includes('全數通過'))
      ?.trim();
    return {
      id: 'local-tsc',
      title: 'LocalReady 型別巡檢',
      status: 'PASS',
      summary: (passLine || summaryLine || '全數通過').replace(/^✅\s*/, ''),
      details: [],
      durationMs: res.durationMs,
    };
  }

  const failLines = combined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('❌'))
    .slice(0, 4);
  return {
    id: 'local-tsc',
    title: 'LocalReady 型別巡檢',
    status: 'FAIL',
    summary: summaryLine || (res.timedOut ? '執行逾時' : `型別檢查失敗 (exit ${res.exitCode})`),
    details: failLines.length > 0 ? failLines : extractKeyLines(combined, 3),
    durationMs: res.durationMs,
  };
}

/** 檢查 4：全工作區上線版本與常駐程序驗收 */
async function checkVerifyRelease() {
  const verifyScript = path.join(ROOT, 'scripts', 'verify-release.mjs');
  if (!fs.existsSync(verifyScript)) {
    return {
      id: 'verify-release',
      title: '全線服務與版本驗收',
      status: 'PASS',
      summary: '略過（此工作區未配置 verify-release.mjs）',
      details: [],
      durationMs: 0,
    };
  }

  const res = await runExecFile(process.execPath, [verifyScript], {
    timeout: 90_000,
  });
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  const overallLine = combined
    .split(/\r?\n/)
    .find((l) => l.includes('overallReady'))
    ?.trim();

  if (res.ok && combined.includes('READY (exit 0)')) {
    const passCount = (res.stdout.match(/\|\s*PASS\s*$/gm) || []).length;
    return {
      id: 'verify-release',
      title: '全線服務與版本驗收',
      status: 'PASS',
      summary: `overallReady: READY (${passCount} 項服務全綠)`,
      details: [],
      durationMs: res.durationMs,
    };
  }

  const issueLines = [];
  let inIssues = false;
  for (const rawLine of combined.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '[異常明細]') {
      inIssues = true;
      continue;
    }
    if (inIssues) {
      if (line.startsWith('整體上線就緒狀態')) break;
      if (line.startsWith('- ')) issueLines.push(line);
    }
  }

  return {
    id: 'verify-release',
    title: '全線服務與版本驗收',
    status: 'FAIL',
    summary: overallLine
      ? overallLine.replace(/^整體上線就緒狀態\s*\(overallReady\):\s*/, 'overallReady: ')
      : res.timedOut
        ? '驗收執行逾時'
        : `驗收未就緒 (exit ${res.exitCode})`,
    details: issueLines.length > 0 ? issueLines.slice(0, 5) : extractKeyLines(combined, 3),
    durationMs: res.durationMs,
  };
}

/** 判斷 npm audit 輸出是否屬離線／網路異常 */
function isOfflineAuditError(text) {
  return /(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EPERM|EACCES|network|fetch failed|getaddrinfo|socket hang up|request to .* failed)/i.test(
    text
  );
}

/** 對單一活躍 Node 專案執行唯讀 npm audit 並比對專案到期豁免清單 */
async function auditSingleProject(projectName, todayStr) {
  const projDir = path.join(ROOT, projectName);
  const pkgPath = path.join(projDir, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    return { project: projectName, status: 'non-node' };
  }

  const lockPath = path.join(projDir, 'package-lock.json');
  const shrinkwrapPath = path.join(projDir, 'npm-shrinkwrap.json');
  if (!fs.existsSync(lockPath) && !fs.existsSync(shrinkwrapPath)) {
    return { project: projectName, status: 'error', reason: '缺少 package-lock.json' };
  }

  const allowlistState = loadProjectAllowlist(projDir, todayStr);

  const res = await runExecFile('npm', ['audit', '--omit=dev', '--audit-level=high', '--json'], {
    cwd: projDir,
    timeout: 35_000,
    maxBuffer: 4 * 1024 * 1024,
  });

  if (res.timedOut) {
    return { project: projectName, status: 'offline', reason: 'audit 逾時' };
  }

  const rawOut = res.stdout.trim();
  let parsed = null;
  if (rawOut) {
    try {
      parsed = JSON.parse(rawOut);
    } catch {
      parsed = null;
    }
  }

  if (parsed && parsed.error) {
    const errText = `${parsed.error.code || ''} ${parsed.error.summary || ''} ${parsed.error.detail || ''}`.trim();
    if (isOfflineAuditError(errText)) {
      return { project: projectName, status: 'offline', reason: parsed.error.code || '離線無法連線' };
    }
    return { project: projectName, status: 'error', reason: (parsed.error.code || parsed.error.summary || 'audit error').slice(0, 60) };
  }

  const vulns = parsed?.metadata?.vulnerabilities;
  if (vulns && typeof vulns === 'object') {
    return evaluateProjectAudit(projectName, parsed, allowlistState);
  }

  const combined = `${res.stderr}\n${res.stdout}\n${res.errorMessage}`.trim();
  if (isOfflineAuditError(combined)) {
    return { project: projectName, status: 'offline', reason: '離線無法連線至 npm registry' };
  }

  return {
    project: projectName,
    status: 'error',
    reason: extractKeyLines(combined, 1)[0]?.slice(0, 80) || `audit 回傳非預期格式 (exit ${res.exitCode})`,
  };
}

/** 檢查 5：活躍專案生產依賴高危漏洞掃描（支援到期日豁免清單、限流並發 4、禁止假綠燈） */
async function checkNpmAuditActiveProjects() {
  const startedAt = Date.now();
  const todayStr = formatTaipeiDate();

  if (!fs.existsSync(REGISTRY_PATH)) {
    return {
      id: 'npm-audit',
      title: '生產依賴高危漏洞掃描',
      status: 'FAIL',
      summary: '找不到 workspace-registry.json',
      details: [],
      durationMs: Date.now() - startedAt,
    };
  }

  const registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
  const activeProjects = (registry.projects || []).filter(
    (p) => p && typeof p.name === 'string' && p.tier !== 'archived' && p.tier !== 'scratch' && p.readOnly !== true
  );

  // 控制最大並發數為 4，兼顧速度與本機資源穩定
  const CONCURRENCY = 4;
  const results = [];
  let cursor = 0;
  async function worker() {
    while (cursor < activeProjects.length) {
      const current = activeProjects[cursor];
      cursor += 1;
      const item = await auditSingleProject(current.name, todayStr);
      if (item.status !== 'non-node') {
        results.push(item);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, activeProjects.length) }, () => worker()));

  const clean = results.filter((r) => r.status === 'clean');
  const exempted = results.filter((r) => r.status === 'exempted');
  const vulnerable = results
    .filter((r) => r.status === 'vulnerable')
    .sort((a, b) => (b.totalHigh + b.expiredCount) - (a.totalHigh + a.expiredCount) || a.project.localeCompare(b.project));
  const offline = results.filter((r) => r.status === 'offline');
  const errors = results.filter((r) => r.status === 'error');

  const totalHighCount = vulnerable.reduce((acc, r) => acc + r.high, 0);
  const totalCriticalCount = vulnerable.reduce((acc, r) => acc + r.critical, 0);
  const totalUnexempted = totalHighCount + totalCriticalCount;
  const totalExpiredCount = vulnerable.reduce((acc, r) => acc + (r.expiredCount || 0), 0);
  const totalExemptedVulns = results.reduce((acc, r) => acc + (r.exemptedCount || 0), 0);

  let nearestExpiry = null;
  for (const r of results) {
    if (r.nearestExpiry && (!nearestExpiry || r.nearestExpiry < nearestExpiry)) {
      nearestExpiry = r.nearestExpiry;
    }
  }

  const details = [];
  const maxVulnLines = 5;
  for (const v of vulnerable.slice(0, maxVulnLines)) {
    const parts = [];
    if (v.totalHigh > 0) parts.push(`新增/未豁免 C:${v.critical}/H:${v.high}`);
    if (v.expiredCount > 0) parts.push(`到期豁免 ${v.expiredCount} 筆 (${v.expiredList.slice(0, 2).join(', ')})`);
    details.push(`- ${v.project}: ${parts.join('｜')}`);
  }
  if (vulnerable.length > maxVulnLines) {
    details.push(`- …及其他 ${vulnerable.length - maxVulnLines} 站（共 ${vulnerable.length} 站異常）`);
  }
  if (offline.length > 0) {
    details.push(`- 離線略過 (${offline.length}): ${offline.map((o) => o.project).join(', ')}`);
  }
  for (const e of errors.slice(0, 3)) {
    details.push(`- 掃描錯誤 ${e.project}: ${e.reason}`);
  }

  let status = 'PASS';
  if (totalUnexempted > 0 || totalExpiredCount > 0 || errors.length > 0) {
    status = 'FAIL';
  } else if (offline.length > 0) {
    // 嚴禁假綠燈：有任何離線略過皆標為 WARN
    status = 'WARN';
  }

  const exemptedSegment =
    totalExemptedVulns > 0
      ? `已審查豁免 ${exempted.length} 站（${totalExemptedVulns} 筆，最近到期 ${nearestExpiry || '未定'}）`
      : '已審查豁免 0 筆';

  const summaryParts = [
    `受檢 ${results.length} 站`,
    `潔淨 ${clean.length}`,
    exemptedSegment,
    `未處理高危 ${totalUnexempted} (C:${totalCriticalCount}/H:${totalHighCount})`,
  ];
  if (totalExpiredCount > 0) summaryParts.push(`到期豁免 ${totalExpiredCount}`);
  if (offline.length > 0) summaryParts.push(`離線略過 ${offline.length}`);
  if (errors.length > 0) summaryParts.push(`異常 ${errors.length}`);

  return {
    id: 'npm-audit',
    title: '生產依賴高危漏洞掃描',
    status,
    summary: summaryParts.join('｜'),
    details: details.slice(0, 6),
    durationMs: Date.now() - startedAt,
  };
}

function statusIcon(status) {
  if (status === 'PASS') return '✅';
  if (status === 'WARN') return '⚠️';
  return '❌';
}

/** 組裝精簡 Markdown 報告，嚴格控管總長 <= 3,500 字元並保留喚起詞 */
export function buildMarkdownReport(checks, totalDurationMs) {
  const taipeiNow = formatTaipeiNow();
  const failCount = checks.filter((c) => c.status === 'FAIL').length;
  const warnCount = checks.filter((c) => c.status === 'WARN').length;
  const passCount = checks.filter((c) => c.status === 'PASS').length;
  const needsAttention = failCount > 0 || warnCount > 0;

  const overallBadge = failCount > 0 ? '❌ 發現異常' : warnCount > 0 ? '⚠️ 需人工關注' : '✅ 全項通過';
  const durationSec = (totalDurationMs / 1000).toFixed(1);

  const headerLines = [
    `🛡️ *每月零 Token 唯讀健檢報告*`,
    `時間：\`${taipeiNow}\` (台北時間)｜耗時：\`${durationSec}s\``,
    `總結：*${overallBadge}*（通過 ${passCount} / 警示 ${warnCount} / 失敗 ${failCount}）`,
    `━━━━━━━━━━━━━━━`,
  ];

  const footerLines = needsAttention
    ? [
        `━━━━━━━━━━━━━━━`,
        `📋 *建議於 Antigravity App 執行本月深度紅隊審計（可直接複製）：*`,
        `\`${RED_TEAM_PROMPT}\``,
      ]
    : [`━━━━━━━━━━━━━━━`, `✨ 本月 5 項底層健檢全數綠燈，無需額外處置（純唯讀、0 Token）。`];

  const itemBlocks = checks.map((c, idx) => {
    const sec = (c.durationMs / 1000).toFixed(1);
    const lines = [`${idx + 1}. ${statusIcon(c.status)} *${c.title}* [${c.status}] (${sec}s)`, `   ${c.summary}`];
    for (const d of c.details) {
      lines.push(`   ${d.slice(0, 140)}`);
    }
    return lines.join('\n');
  });

  let report = [...headerLines, ...itemBlocks, ...footerLines].join('\n');
  if (report.length <= MAX_REPORT_CHARS) {
    return report;
  }

  // 若超長，優先縮減明細行並完整保留頭部、摘要與底部喚起詞
  const compactBlocks = checks.map((c, idx) => {
    const sec = (c.durationMs / 1000).toFixed(1);
    const firstDetail = c.details[0] ? `\n   ${c.details[0].slice(0, 110)}` : '';
    return `${idx + 1}. ${statusIcon(c.status)} *${c.title}* [${c.status}] (${sec}s)\n   ${c.summary.slice(0, 110)}${firstDetail}`;
  });
  report = [...headerLines, ...compactBlocks, ...footerLines].join('\n');

  if (report.length <= MAX_REPORT_CHARS) {
    return report;
  }

  // 最終保護：截斷中段，確保底部喚起詞絕對完整保留
  const footerText = '\n' + footerLines.join('\n');
  const maxHeadBodyLen = Math.max(200, MAX_REPORT_CHARS - footerText.length - 20);
  const headAndBody = [...headerLines, ...compactBlocks].join('\n').slice(0, maxHeadBodyLen);
  return `${headAndBody}\n...(已精簡)${footerText}`;
}

async function main() {
  const startedAt = Date.now();
  const checks = [];

  checks.push(await checkGuardrails());
  checks.push(await checkCodemodDryRun());
  checks.push(await checkLocalTsc());
  checks.push(await checkVerifyRelease());
  checks.push(await checkNpmAuditActiveProjects());

  const report = buildMarkdownReport(checks, Date.now() - startedAt);
  process.stdout.write(`${report}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(`[monthly-audit-runner] 執行失敗: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
