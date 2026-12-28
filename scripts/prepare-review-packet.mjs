#!/usr/bin/env node
/**
 * 零 Token 跨池審查證據打包器（Review Packet Generator）
 * - 純 Node.js ESM，零外部依賴，100% 零 Token（不呼叫任何 LLM API）
 * - 彙整分支變更總覽、不變量守衛狀態、精簡關鍵 Diff 與可選即時驗證摘要
 * - 輸出前強制遮罩疑似密鑰／Token／私鑰／.env 賦值（替換為 [REDACTED]）
 * - 預設寫入 logs/review-packet.md，並在 macOS 透過 pbcopy 自動複製到剪貼簿
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkInvariantGuard } from './lib/invariant-guard.mjs';

export const DEFAULT_MAX_LINES = 600;
export const DEFAULT_OUTPUT_REL = path.join('logs', 'review-packet.md');

const EXCLUDED_BASENAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'bun.lock',
  'cargo.lock',
  'poetry.lock',
  'composer.lock',
  'gemfile.lock',
  'uv.lock',
]);

const EXCLUDED_DIR_PREFIXES = [
  'dist/',
  'build/',
  '.next/',
  'coverage/',
  'node_modules/',
  '.dist.last_good/',
];

const EXCLUDED_BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif', '.tiff', '.heic',
  '.pdf', '.zip', '.tar', '.gz', '.tgz', '.7z', '.rar',
  '.woff', '.woff2', '.ttf', '.eot', '.otf',
  '.mp4', '.mov', '.webm', '.mp3', '.wav', '.ogg', '.m4a',
  '.sqlite', '.sqlite3', '.db', '.wasm', '.bin', '.exe', '.dmg', '.pkg',
]);

/**
 * 解析 CLI 參數
 */
export function parseCliArgs(argv = []) {
  const opts = {
    base: '',
    head: '',
    maxLines: DEFAULT_MAX_LINES,
    output: '',
    repo: process.cwd(),
    runChecks: false,
    noCopy: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--run-checks') {
      opts.runChecks = true;
    } else if (arg === '--no-copy') {
      opts.noCopy = true;
    } else if (arg === '--base' && argv[i + 1]) {
      opts.base = argv[++i];
    } else if (arg.startsWith('--base=')) {
      opts.base = arg.slice('--base='.length);
    } else if (arg === '--head' && argv[i + 1]) {
      opts.head = argv[++i];
    } else if (arg.startsWith('--head=')) {
      opts.head = arg.slice('--head='.length);
    } else if (arg === '--max-lines' && argv[i + 1]) {
      opts.maxLines = parsePositiveInt(argv[++i], DEFAULT_MAX_LINES);
    } else if (arg.startsWith('--max-lines=')) {
      opts.maxLines = parsePositiveInt(arg.slice('--max-lines='.length), DEFAULT_MAX_LINES);
    } else if (arg === '--output' && argv[i + 1]) {
      opts.output = argv[++i];
    } else if (arg.startsWith('--output=')) {
      opts.output = arg.slice('--output='.length);
    } else if (arg === '--repo' && argv[i + 1]) {
      opts.repo = path.resolve(argv[++i]);
    } else if (arg.startsWith('--repo=')) {
      opts.repo = path.resolve(arg.slice('--repo='.length));
    }
  }

  return opts;
}

function parsePositiveInt(raw, fallback) {
  const n = Number.parseInt(String(raw), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function runGit(repoDir, args) {
  try {
    return {
      ok: true,
      stdout: execFileSync('git', args, {
        cwd: repoDir,
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    };
  } catch (err) {
    return {
      ok: false,
      stdout: err?.stdout ? String(err.stdout) : '',
      stderr: err?.stderr ? String(err.stderr) : err?.message || '',
    };
  }
}

function gitRefExists(repoDir, ref) {
  if (!ref) return false;
  return runGit(repoDir, ['rev-parse', '--verify', '--quiet', ref]).ok;
}

/**
 * 決定比對區間 base..head：
 * - 預設 base 為 main，head 為 HEAD
 * - 若未指定 --head 且 staging 分支存在並領先 base，自動以 staging 為目標
 */
export function resolveDiffRange(repoDir, { base = '', head = '' } = {}) {
  let resolvedBase = base || (gitRefExists(repoDir, 'main') ? 'main' : 'HEAD~1');
  if (!gitRefExists(repoDir, resolvedBase)) {
    resolvedBase = gitRefExists(repoDir, 'HEAD') ? 'HEAD' : '';
  }

  let resolvedHead = head;
  let autoSelectedStaging = false;

  if (!resolvedHead) {
    if (resolvedBase && gitRefExists(repoDir, 'staging')) {
      const aheadRes = runGit(repoDir, ['rev-list', '--count', `${resolvedBase}..staging`]);
      const aheadCount = Number.parseInt(aheadRes.stdout.trim(), 10);
      if (aheadRes.ok && Number.isFinite(aheadCount) && aheadCount > 0) {
        resolvedHead = 'staging';
        autoSelectedStaging = true;
      }
    }
    if (!resolvedHead) {
      resolvedHead = 'HEAD';
    }
  }

  const currentBranch = runGit(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim() || 'HEAD';
  const headSha = runGit(repoDir, ['rev-parse', '--short', resolvedHead]).stdout.trim() || 'unknown';
  const baseSha = resolvedBase
    ? runGit(repoDir, ['rev-parse', '--short', resolvedBase]).stdout.trim() || 'unknown'
    : 'none';
  const commitCountRaw = resolvedBase
    ? runGit(repoDir, ['rev-list', '--count', `${resolvedBase}..${resolvedHead}`]).stdout.trim()
    : '0';
  const commitCount = Number.parseInt(commitCountRaw, 10) || 0;

  return {
    baseRef: resolvedBase,
    headRef: resolvedHead,
    rangeExpr: resolvedBase ? `${resolvedBase}..${resolvedHead}` : resolvedHead,
    autoSelectedStaging,
    currentBranch,
    baseSha,
    headSha,
    commitCount,
  };
}

/**
 * 判斷檔案路徑是否屬於應排除的 lockfile、建置目錄或二進位／圖片檔
 */
export function shouldExcludeFile(filePath, isBinaryFromGit = false) {
  const normalized = String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const lower = normalized.toLowerCase();
  const base = path.posix.basename(lower);
  const ext = path.posix.extname(lower);

  if (isBinaryFromGit) return { excluded: true, reason: 'binary' };
  if (EXCLUDED_BASENAMES.has(base)) return { excluded: true, reason: 'lockfile' };
  for (const prefix of EXCLUDED_DIR_PREFIXES) {
    if (lower.startsWith(prefix) || lower.includes(`/${prefix}`)) {
      return { excluded: true, reason: 'build-artifact' };
    }
  }
  if (EXCLUDED_BINARY_EXTS.has(ext)) return { excluded: true, reason: 'binary/asset' };
  return { excluded: false, reason: '' };
}

/**
 * 收集並精簡關鍵 Diff，控制總行數不超過 maxLines
 */
export function buildFilteredDiff(repoDir, baseRef, headRef, maxLines = DEFAULT_MAX_LINES) {
  if (!baseRef) {
    return {
      diffText: '',
      includedFiles: [],
      excludedFiles: [],
      omittedFiles: [],
      totalDiffLines: 0,
      truncated: false,
      omittedLines: 0,
    };
  }

  const numstatRes = runGit(repoDir, ['diff', '--numstat', `${baseRef}..${headRef}`]);
  const entries = [];
  for (const rawLine of numstatRes.stdout.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const parts = rawLine.split('\t');
    if (parts.length < 3) continue;
    const added = parts[0];
    const deleted = parts[1];
    // 處理 rename 語法（如 a/{old => new} 或 old\tnew）
    const filePath = parts.slice(2).join('\t').trim();
    const isBinary = added === '-' && deleted === '-';
    entries.push({ filePath, isBinary });
  }

  const excludedFiles = [];
  const candidateFiles = [];
  for (const entry of entries) {
    const check = shouldExcludeFile(entry.filePath, entry.isBinary);
    if (check.excluded) {
      excludedFiles.push({ filePath: entry.filePath, reason: check.reason });
    } else {
      candidateFiles.push(entry.filePath);
    }
  }

  const outputLines = [];
  const includedFiles = [];
  const omittedFiles = [];
  let omittedLines = 0;
  let truncated = false;

  for (const filePath of candidateFiles) {
    const diffRes = runGit(repoDir, ['diff', `${baseRef}..${headRef}`, '--', filePath]);
    const fileDiff = diffRes.stdout.replace(/\r\n/g, '\n').trimEnd();
    if (!fileDiff) continue;
    const fileLines = fileDiff.split('\n');

    const remaining = maxLines - outputLines.length;
    if (remaining <= 0) {
      truncated = true;
      omittedLines += fileLines.length;
      omittedFiles.push({ filePath, omittedLines: fileLines.length, partial: false });
      continue;
    }

    if (fileLines.length <= remaining) {
      outputLines.push(...fileLines);
      includedFiles.push(filePath);
    } else {
      // 還有剩餘配額時保留前半段，並精確記錄被截斷行數
      truncated = true;
      const kept = fileLines.slice(0, remaining);
      const cutCount = fileLines.length - kept.length;
      outputLines.push(...kept);
      includedFiles.push(filePath);
      omittedLines += cutCount;
      omittedFiles.push({ filePath, omittedLines: cutCount, partial: true });
    }
  }

  return {
    diffText: outputLines.join('\n'),
    includedFiles,
    excludedFiles,
    omittedFiles,
    totalDiffLines: outputLines.length,
    truncated,
    omittedLines,
  };
}

/**
 * 敏感資訊遮罩：強制掃描並替換疑似 API Key、Token、Bearer、私鑰與 .env 賦值為 [REDACTED]
 */
export function redactSensitiveText(input) {
  let text = String(input || '');
  let redactedCount = 0;

  const replaceWithCount = (regex, replacer) => {
    text = text.replace(regex, (...args) => {
      const replacement = typeof replacer === 'function' ? replacer(...args) : replacer;
      if (replacement !== args[0]) {
        redactedCount += 1;
      }
      return replacement;
    });
  };

  // 1. PEM 私鑰完整區塊
  replaceWithCount(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '[REDACTED]'
  );

  // 2. Authorization Bearer Token
  replaceWithCount(
    /\b(Bearer\s+)([A-Za-z0-9\-._~+/]{12,}=*)/gi,
    (_m, prefix, token) => (token === '[REDACTED]' ? `${prefix}${token}` : `${prefix}[REDACTED]`)
  );

  // 3. 常見雲端／AI／版本控制平台密鑰前綴
  const knownTokenPatterns = [
    /\bAIza[0-9A-Za-z\-_]{20,}\b/g,
    /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9\-_]{16,}\b/g,
    /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    /\bxox[baprs]-[A-Za-z0-9\-]{10,}\b/g,
    /\bAKIA[0-9A-Z]{16}\b/g,
    /\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/g,
    /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  ];
  for (const pattern of knownTokenPatterns) {
    replaceWithCount(pattern, '[REDACTED]');
  }

  // 4. .env 賦值或設定檔中的敏感鍵值對（保留鍵名，僅遮罩值）
  const envKeyValueRegex =
    /(^|[\s"'`+\-,{])([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CLIENT_SECRET|ACCESS_KEY|AUTH_KEY|WEBHOOK_URL)[A-Z0-9_]*)(\s*[=:]\s*)(["']?)([^\s"'`,;)}\]]{6,})\4/gim;

  replaceWithCount(envKeyValueRegex, (full, lead, key, sep, quote, val) => {
    // 忽略已經遮罩、範本佔位符、環境變數參照或純程式碼識別字
    if (
      val === '[REDACTED]' ||
      val.startsWith('${') ||
      val.startsWith('$') ||
      val.startsWith('process.env.') ||
      /^<[^>]+>$/.test(val) ||
      /^(?:your_|replace_|example|placeholder|changeme|dummy|test_)/i.test(val)
    ) {
      return full;
    }
    return `${lead}${key}${sep}${quote}[REDACTED]${quote}`;
  });

  return { text, redactedCount };
}

/**
 * 可選即時驗證：依序執行 verify / test:invariants / test:workflow
 */
export function runOptionalChecks(repoDir) {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const checks = [
    { name: 'npm run verify', args: ['run', 'verify'] },
    { name: 'npm run test:invariants', args: ['run', 'test:invariants'] },
    { name: 'npm run test:workflow', args: ['run', 'test:workflow'] },
  ];

  const results = [];
  for (const check of checks) {
    const started = Date.now();
    const res = spawnSync(npmCmd, check.args, {
      cwd: repoDir,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    });
    const durationMs = Date.now() - started;
    const passed = res.status === 0;
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    const tailLines = combined ? combined.split(/\r?\n/).slice(-12).join('\n') : '';
    results.push({
      name: check.name,
      passed,
      exitCode: res.status ?? -1,
      durationMs,
      tail: passed ? '' : tailLines,
    });
  }
  return results;
}

/**
 * macOS 剪貼簿自動橋接（靜默降級，失敗不中斷）
 */
export function copyToClipboard(content, { noCopy = false, platform = process.platform } = {}) {
  if (noCopy || platform !== 'darwin') {
    return { copied: false, reason: noCopy ? 'disabled' : 'unsupported-platform' };
  }
  try {
    const res = spawnSync('pbcopy', [], {
      input: content,
      encoding: 'utf8',
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    if (res.error || res.status !== 0) {
      return { copied: false, reason: 'pbcopy-failed' };
    }
    return { copied: true, reason: 'ok' };
  } catch {
    return { copied: false, reason: 'pbcopy-exception' };
  }
}

/**
 * 產生完整審查證據包並寫入檔案（可選複製剪貼簿）
 */
export function generateReviewPacket(options = {}) {
  const repoDir = path.resolve(options.repo || process.cwd());
  const maxLines = parsePositiveInt(options.maxLines, DEFAULT_MAX_LINES);
  const outputPath = options.output
    ? path.resolve(repoDir, options.output)
    : path.join(repoDir, DEFAULT_OUTPUT_REL);
  const runChecks = Boolean(options.runChecks);
  const noCopy = Boolean(options.noCopy);

  const range = resolveDiffRange(repoDir, { base: options.base, head: options.head });

  // 1. 變更總覽
  const statusShort = runGit(repoDir, ['status', '-sb']).stdout.trim();
  const logStat = range.baseRef
    ? runGit(repoDir, ['log', '--stat', '--no-color', `${range.baseRef}..${range.headRef}`]).stdout.trim()
    : '';

  // 2. 不變量與守衛狀態
  const invariantResult = range.baseRef
    ? checkInvariantGuard({
        repoDir,
        mode: 'range',
        baseRef: range.baseRef,
        headRef: range.headRef,
      })
    : checkInvariantGuard({ repoDir, mode: 'worktree' });

  // 3. 精簡關鍵 Diff
  const diffInfo = buildFilteredDiff(repoDir, range.baseRef, range.headRef, maxLines);

  // 4. 可選即時驗證
  const checkResults = runChecks ? runOptionalChecks(repoDir) : null;

  // 組裝 Markdown
  const lines = [];
  lines.push(
    '> 請以資深架構師與資安審查視角檢視以下變更證據包，聚焦潛在 Bug、邊界條件、不變量合規性與架構風險，直接條列具體發現與修正建議。'
  );
  lines.push('');
  lines.push('# 跨池審查證據包（Review Packet）');
  lines.push('');
  lines.push(`- **比對區間**：\`${range.rangeExpr}\`（\`${range.baseSha}\` → \`${range.headSha}\`，共 ${range.commitCount} 筆提交${range.autoSelectedStaging ? '；自動偵測 `staging` 領先 `main`' : ''}）`);
  lines.push(`- **目前分支**：\`${range.currentBranch}\``);
  lines.push(`- **產生時間**：${new Date().toISOString()}`);
  lines.push('');

  // Section 1
  lines.push('## 1. 變更總覽');
  lines.push('');
  lines.push('### 分支狀態');
  lines.push('```text');
  lines.push(statusShort || '(無法取得 git status)');
  lines.push('```');
  lines.push('');
  lines.push(`### 提交清單（\`git log --stat ${range.rangeExpr}\`）`);
  if (logStat) {
    lines.push('```text');
    lines.push(logStat);
    lines.push('```');
  } else {
    lines.push(`_區間 \`${range.rangeExpr}\` 目前無領先提交。_`);
  }
  lines.push('');

  // Section 2
  lines.push('## 2. 不變量與守衛狀態');
  lines.push('');
  lines.push(`- **狀態**：${invariantResult.ok ? '✅ PASS' : '❌ BLOCKED'}`);
  lines.push(`- **授權來源**：\`${invariantResult.authSource || 'none'}\``);
  lines.push(`- **說明**：${invariantResult.reason}`);
  if (invariantResult.touchedFiles.length > 0) {
    lines.push('- **觸動之受保護檔案（`tests/invariants/`）**：');
    for (const f of invariantResult.touchedFiles) {
      lines.push(`  - \`[${f.status}]\` \`${f.filePath}\``);
    }
  } else {
    lines.push('- **觸動之受保護檔案**：無');
  }
  lines.push('');

  // Section 3
  lines.push('## 3. 精簡關鍵 Diff');
  lines.push('');
  lines.push(
    `- **納入檔案**：${diffInfo.includedFiles.length} 檔（顯示 ${diffInfo.totalDiffLines} 行／上限 ${maxLines} 行）`
  );
  if (diffInfo.excludedFiles.length > 0) {
    const summary = diffInfo.excludedFiles.map((f) => `\`${f.filePath}\` (${f.reason})`).join('、');
    lines.push(`- **已排除非關鍵檔（lockfile / 建置產物 / 二進位）**：${summary}`);
  }
  lines.push('');
  if (diffInfo.diffText) {
    lines.push('```diff');
    lines.push(diffInfo.diffText);
    lines.push('```');
  } else {
    lines.push('_此區間無可顯示之文字差異。_');
  }

  if (diffInfo.truncated) {
    lines.push('');
    lines.push(
      `> ⚠️ **Diff 已截斷**：已達上限 ${maxLines} 行，共省略 ${diffInfo.omittedFiles.length} 個檔案、合計 ${diffInfo.omittedLines} 行：`
    );
    for (const item of diffInfo.omittedFiles) {
      const label = item.partial ? '部分截斷' : '整檔省略';
      lines.push(`> - \`${item.filePath}\`（${label}，省略 ${item.omittedLines} 行）`);
    }
  }
  lines.push('');

  // Section 4
  lines.push('## 4. 即時驗證摘要');
  lines.push('');
  if (checkResults) {
    lines.push('| 驗證項目 | 結果 | 耗時 |');
    lines.push('| :--- | :--- | :--- |');
    for (const r of checkResults) {
      const badge = r.passed ? '✅ PASS' : `❌ FAIL (exit ${r.exitCode})`;
      lines.push(`| \`${r.name}\` | ${badge} | ${(r.durationMs / 1000).toFixed(2)}s |`);
    }
    const failed = checkResults.filter((r) => !r.passed && r.tail);
    for (const f of failed) {
      lines.push('');
      lines.push(`### 失敗摘要：\`${f.name}\``);
      lines.push('```text');
      lines.push(f.tail);
      lines.push('```');
    }
  } else {
    lines.push('_未執行即時驗證（預設秒速純打包；如需附帶驗證請加上 `--run-checks`）。_');
  }
  lines.push('');

  const rawMarkdown = lines.join('\n');
  const { text: safeMarkdown, redactedCount } = redactSensitiveText(rawMarkdown);

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, safeMarkdown, 'utf8');

  const clip = copyToClipboard(safeMarkdown, { noCopy });
  const totalLines = safeMarkdown.split('\n').length;
  const totalChars = safeMarkdown.length;

  return {
    outputPath,
    range,
    invariantResult,
    diffInfo,
    checkResults,
    redactedCount,
    copied: clip.copied,
    copyReason: clip.reason,
    totalLines,
    totalChars,
    content: safeMarkdown,
  };
}

function printHelp() {
  console.log(`用法：npm run review:packet -- [選項]

選項：
  --base <ref>         基準分支或 Commit（預設 main）
  --head <ref>         目標分支或 Commit（若 staging 領先 main 預設自動選 staging，否則 HEAD）
  --max-lines <n>      關鍵 Diff 最大行數上限（預設 ${DEFAULT_MAX_LINES}）
  --output <path>      輸出檔案路徑（預設 ${DEFAULT_OUTPUT_REL}）
  --repo <dir>         指定 Git 倉庫目錄（預設目前目錄）
  --run-checks         依序執行 verify、test:invariants、test:workflow 並附帶摘要
  --no-copy            停用 macOS pbcopy 自動複製剪貼簿
  -h, --help           顯示本說明`);
}

const isDirectEntry =
  process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

if (isDirectEntry) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  const result = generateReviewPacket(opts);
  const relOutput = path.relative(process.cwd(), result.outputPath) || result.outputPath;
  console.log(`[review:packet] 已產出審查證據包：${relOutput}`);
  console.log(
    `[review:packet] 區間：${result.range.rangeExpr}｜總行數：${result.totalLines} 行｜總字元：${result.totalChars} 字元｜敏感遮罩：${result.redactedCount} 處`
  );
  console.log(
    `[review:packet] 剪貼簿：${result.copied ? '已自動複製（Cmd+V 即可貼上）' : `未複製（${result.copyReason}）`}`
  );
}
