#!/usr/bin/env node
/**
 * 零 Token 審計前處理腳本 (0 Token)
 * 功能：
 *   1. 針對本次 Git 異動（含未追蹤純文字檔）執行敏感字與多餘 console.log 掃描
 *   2. 剔除 lockfile、圖片／媒體與 build 產物，輸出精簡 diff 至 .tmp/review-diff.patch
 *
 * 用法：
 *   node scripts/review-prep.mjs                   # 預設掃描 HEAD 至今全部異動（含 untracked）
 *   node scripts/review-prep.mjs --staged          # 僅掃描已 git add 的暫存變更
 *   node scripts/review-prep.mjs --base=main       # 與指定基準分支／commit 比對
 *   node scripts/review-prep.mjs --out=.tmp/a.diff # 自訂輸出檔案路徑
 *   node scripts/review-prep.mjs --no-fail         # 偵測到高風險敏感字時仍回傳 exit 0
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const DEFAULT_OUT = path.join('.tmp', 'review-diff.patch');
const MAX_DIFF_BUFFER = 20 * 1024 * 1024; // 20MB
const MAX_UNTRACKED_FILE_BYTES = 512 * 1024; // 單檔超過 512KB 跳過內文展開

// Lockfiles、圖片／媒體、建置與暫存產物排除清單
const EXCLUDED_FILENAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'npm-shrinkwrap.json',
  'cargo.lock',
  'poetry.lock',
]);

const EXCLUDED_DIRS = new Set([
  'node_modules',
  '.next',
  'dist',
  'build',
  'out',
  'coverage',
  '.tmp',
  'logs',
  'backups',
  '.git',
]);

const EXCLUDED_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.svg', '.bmp', '.avif', '.tiff',
  '.mp4', '.webm', '.mov', '.mp3', '.wav', '.ogg', '.pdf',
  '.woff', '.woff2', '.ttf', '.eot', '.zip', '.gz', '.tar',
  '.map', '.db', '.db-shm', '.db-wal', '.sqlite', '.sqlite3',
]);

const CODE_EXTS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs']);

// Git pathspec 排除參數（根目錄與任意子目錄皆適用）
const GIT_EXCLUDE_PATHSPECS = [
  ':(exclude)package-lock.json',
  ':(exclude)**/package-lock.json',
  ':(exclude)pnpm-lock.yaml',
  ':(exclude)**/pnpm-lock.yaml',
  ':(exclude)yarn.lock',
  ':(exclude)**/yarn.lock',
  ':(exclude)bun.lock',
  ':(exclude)**/bun.lock',
  ':(exclude)bun.lockb',
  ':(exclude)**/bun.lockb',
  ':(exclude)npm-shrinkwrap.json',
  ':(exclude)**/npm-shrinkwrap.json',
  ':(exclude).next/**',
  ':(exclude)**/.next/**',
  ':(exclude)dist/**',
  ':(exclude)**/dist/**',
  ':(exclude)build/**',
  ':(exclude)**/build/**',
  ':(exclude)out/**',
  ':(exclude)**/out/**',
  ':(exclude)coverage/**',
  ':(exclude)**/coverage/**',
  ':(exclude)node_modules/**',
  ':(exclude)**/node_modules/**',
  ':(exclude).tmp/**',
  ':(exclude)logs/**',
  ':(exclude)backups/**',
  ':(exclude)*.min.js',
  ':(exclude)*.min.css',
  ':(exclude)*.map',
  ...Array.from(EXCLUDED_EXTS).map((ext) => `:(exclude)*${ext}`),
];

// 敏感字掃描規則（採片段拼接避免本檔案被自我誤報）
const PLACEHOLDER_RE = /(?:example|placeholder|your[_-]|dummy|sample|xxxx|0000)/i;
const HIGH_RULES = [
  {
    id: 'SECRET_SK',
    label: '疑似 API Secret Key (sk-*)',
    regex: new RegExp('\\b' + 'sk' + '-(?:proj-|live-|test-)?[A-Za-z0-9_-]{8,}\\b'),
    ignorePlaceholder: true,
    codeOnly: false,
  },
  {
    id: 'SECRET_AIZA',
    label: '疑似 Google / Gemini API Key (AIza*)',
    regex: new RegExp('AI' + 'za[0-9A-Za-z_-]{8,}'),
    ignorePlaceholder: true,
    codeOnly: false,
  },
  {
    id: 'PRIVATE_KEY_PEM',
    label: '疑似私鑰 PEM 區塊',
    regex: new RegExp('-----' + 'BEGIN (?:[A-Z0-9 ]+ )?' + 'PRIVATE KEY' + '-----'),
    ignorePlaceholder: false,
    codeOnly: false,
  },
  {
    id: 'PRIVATE_KEY_TEXT',
    label: '疑似私鑰關鍵字',
    regex: new RegExp('BEGIN (?:[A-Z0-9 ]+ )?' + 'PRIVATE KEY'),
    ignorePlaceholder: false,
    codeOnly: true,
  },
];

const WARN_RULES = [
  {
    id: 'DEBUG_CONSOLE_LOG',
    label: '殘留 console.log 輸出（請確認是否為必要 CLI 輸出）',
    regex: /\bconsole\.log\s*\(/,
    codeOnly: true,
  },
];

function parseArgs(argv) {
  const opts = {
    staged: false,
    base: null,
    out: DEFAULT_OUT,
    noFail: false,
    help: false,
  };
  for (const arg of argv) {
    if (arg === '--staged') opts.staged = true;
    else if (arg === '--no-fail') opts.noFail = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg.startsWith('--base=')) opts.base = arg.slice('--base='.length).trim();
    else if (arg.startsWith('--out=')) opts.out = arg.slice('--out='.length).trim() || DEFAULT_OUT;
  }
  return opts;
}

function runGit(args, allowFail = false) {
  try {
    return execFileSync('git', args, {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: MAX_DIFF_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    if (allowFail) return null;
    const msg = (err.stderr || err.message || '').toString().trim();
    throw new Error(`git ${args.slice(0, 3).join(' ')} 失敗: ${msg}`);
  }
}

function isExcludedPath(relPath) {
  const normalized = relPath.replace(/\\/g, '/');
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (EXCLUDED_DIRS.has(seg)) return true;
  }
  const base = path.basename(normalized).toLowerCase();
  if (EXCLUDED_FILENAMES.has(base)) return true;
  if (base.endsWith('.min.js') || base.endsWith('.min.css')) return true;
  const ext = path.extname(base);
  if (EXCLUDED_EXTS.has(ext)) return true;
  return false;
}

function isLikelyBinary(buf) {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function formatUntrackedAsDiff(relPath) {
  const absPath = path.join(ROOT, relPath);
  let stat;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return '';
  }
  if (!stat.isFile() || stat.size > MAX_UNTRACKED_FILE_BYTES) return '';

  const buf = fs.readFileSync(absPath);
  if (isLikelyBinary(buf)) return '';

  const content = buf.toString('utf8');
  const lines = content.length === 0 ? [] : content.replace(/\r\n/g, '\n').split('\n');
  // 處理檔尾換行，避免多出空行
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const header = [
    `diff --git a/${relPath} b/${relPath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relPath}`,
    `@@ -0,0 +1,${lines.length} @@`,
  ];
  const body = lines.map((line) => `+${line}`);
  return `${header.join('\n')}\n${body.join('\n')}\n`;
}

function collectDiff(opts) {
  const hasHead = runGit(['rev-parse', '--verify', 'HEAD'], true) !== null;
  let scopeLabel = 'HEAD 至今全部異動（含未追蹤檔）';
  let diffText = '';

  if (opts.staged) {
    scopeLabel = '暫存區 (--staged)';
    diffText = runGit(['diff', '--cached', '--', '.', ...GIT_EXCLUDE_PATHSPECS]);
  } else if (opts.base) {
    scopeLabel = `基準比對 (--base=${opts.base})`;
    diffText = runGit(['diff', opts.base, '--', '.', ...GIT_EXCLUDE_PATHSPECS]);
  } else if (hasHead) {
    diffText = runGit(['diff', 'HEAD', '--', '.', ...GIT_EXCLUDE_PATHSPECS]);
  } else {
    scopeLabel = '初始倉庫未提交異動（無 HEAD）';
    const cached = runGit(['diff', '--cached', '--', '.', ...GIT_EXCLUDE_PATHSPECS]);
    const unstaged = runGit(['diff', '--', '.', ...GIT_EXCLUDE_PATHSPECS]);
    diffText = [cached, unstaged].filter(Boolean).join('\n');
  }

  // 非 --staged 模式一併納入尚未 git add 的純文字新檔
  let untrackedIncluded = 0;
  if (!opts.staged) {
    const rawUntracked = runGit(['ls-files', '--others', '--exclude-standard'], true) || '';
    const untrackedFiles = rawUntracked
      .split('\n')
      .map((f) => f.trim())
      .filter((f) => f && !isExcludedPath(f));

    const extraDiffs = [];
    for (const rel of untrackedFiles) {
      const patch = formatUntrackedAsDiff(rel);
      if (patch) {
        extraDiffs.push(patch);
        untrackedIncluded++;
      }
    }
    if (extraDiffs.length > 0) {
      diffText = diffText ? `${diffText.trimEnd()}\n${extraDiffs.join('')}` : extraDiffs.join('');
    }
  }

  return { scopeLabel, diffText, untrackedIncluded };
}

function scanDiff(diffText) {
  const highFindings = [];
  const warnFindings = [];
  const touchedFiles = new Set();

  let currentFile = '';
  let currentLine = 0;

  for (const rawLine of diffText.split('\n')) {
    if (rawLine.startsWith('+++ b/')) {
      currentFile = rawLine.slice(6).trim();
      touchedFiles.add(currentFile);
      continue;
    }
    if (rawLine.startsWith('@@ ')) {
      const m = rawLine.match(/\+(\d+)(?:,\d+)?/);
      if (m) currentLine = Number(m[1]) - 1;
      continue;
    }
    if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      currentLine++;
      const addedText = rawLine.slice(1);
      const ext = path.extname(currentFile).toLowerCase();
      const isCodeFile = CODE_EXTS.has(ext);
      const isMarkdown = ext === '.md';
      const isCliScript = currentFile.startsWith('scripts/') || currentFile.includes('/scripts/');

      for (const rule of HIGH_RULES) {
        if (rule.codeOnly && isMarkdown) continue;
        const match = addedText.match(rule.regex);
        if (!match) continue;
        if (rule.ignorePlaceholder && PLACEHOLDER_RE.test(match[0])) continue;
        highFindings.push({
          file: currentFile,
          line: currentLine,
          ruleId: rule.id,
          label: rule.label,
          preview: addedText.trim().slice(0, 80),
        });
      }

      if (isCodeFile && !isCliScript) {
        for (const rule of WARN_RULES) {
          if (rule.regex.test(addedText)) {
            warnFindings.push({
              file: currentFile,
              line: currentLine,
              ruleId: rule.id,
              label: rule.label,
              preview: addedText.trim().slice(0, 80),
            });
          }
        }
      }
    } else if (!rawLine.startsWith('-')) {
      currentLine++;
    }
  }

  return {
    touchedFiles: Array.from(touchedFiles),
    highFindings,
    warnFindings,
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('用法：node scripts/review-prep.mjs [--staged] [--base=<ref>] [--out=<path>] [--no-fail]');
    console.log('說明：掃描異動中的敏感字與多餘 console.log，並輸出精簡 git diff 至 .tmp/review-diff.patch');
    process.exit(0);
  }

  const insideGit = runGit(['rev-parse', '--is-inside-work-tree'], true);
  if (!insideGit || insideGit.trim() !== 'true') {
    console.error('❌ 目前目錄不是 Git 倉庫，無法產出審計 Diff。');
    process.exit(1);
  }

  const { scopeLabel, diffText, untrackedIncluded } = collectDiff(opts);
  const outAbs = path.resolve(ROOT, opts.out);
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  fs.writeFileSync(outAbs, diffText, 'utf8');

  const { touchedFiles, highFindings, warnFindings } = scanDiff(diffText);
  const lineCount = diffText ? diffText.split('\n').length : 0;
  const bytes = Buffer.byteLength(diffText, 'utf8');
  const approxTokens = Math.ceil(diffText.length / 4);

  console.log('=== 零 Token 審計前處理報告 (review:prep) ===');
  console.log(`- 掃描範圍：${scopeLabel}`);
  console.log(`- 異動檔案：${touchedFiles.length} 個（含未追蹤純文字檔 ${untrackedIncluded} 個）`);
  console.log(`- 精簡補丁：${path.relative(ROOT, outAbs)}（${lineCount} 行 / ${(bytes / 1024).toFixed(1)} KB / 約 ${approxTokens} tokens）`);

  if (highFindings.length === 0) {
    console.log('- 敏感字檢查：🟢 通過（未偵測到 sk-* / AIza* / PRIVATE KEY）');
  } else {
    console.log(`- 敏感字檢查：🚨 發現 ${highFindings.length} 筆高風險項目！`);
    for (const item of highFindings.slice(0, 20)) {
      console.log(`    [HIGH:${item.ruleId}] ${item.file}:${item.line} → ${item.preview}`);
    }
    if (highFindings.length > 20) {
      console.log(`    ... 另有 ${highFindings.length - 20} 筆未展開`);
    }
  }

  if (warnFindings.length === 0) {
    console.log('- 除錯輸出檢查：🟢 未發現新增 console.log');
  } else {
    console.log(`- 除錯輸出檢查：🟡 發現 ${warnFindings.length} 處新增 console.log（請確認是否需移除）`);
    for (const item of warnFindings.slice(0, 15)) {
      console.log(`    [WARN] ${item.file}:${item.line} → ${item.preview}`);
    }
    if (warnFindings.length > 15) {
      console.log(`    ... 另有 ${warnFindings.length - 15} 處未展開`);
    }
  }

  if (touchedFiles.length === 0) {
    console.log('\nℹ️ 目前無納入審計的程式碼異動。');
  } else {
    console.log(`\n💡 下一步：可開啟全新對話並提供 ${path.relative(ROOT, outAbs)} 進行獨立 Diff 審計。`);
  }

  if (highFindings.length > 0 && !opts.noFail) {
    process.exit(1);
  }
}

main();
