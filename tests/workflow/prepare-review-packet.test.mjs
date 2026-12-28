/**
 * 零 Token 跨池審查證據打包器單元測試（prepare-review-packet.mjs）
 * 驗證：
 * 1. 隔離倉庫中正確產出 main..staging 提交清單、不變量接觸報告與關鍵 Diff
 * 2. 疑似密鑰／Token／私鑰／.env 賦值被正確替換為 [REDACTED]
 * 3. 超出 --max-lines 時正確截斷並標註省略檔案與行數統計
 * 4. 加上 --no-copy 與輸出至 logs/ 時不影響 git status（維持乾淨）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  generateReviewPacket,
  redactSensitiveText,
} from '../../scripts/prepare-review-packet.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT_PATH = path.join(WORKSPACE_ROOT, 'scripts', 'prepare-review-packet.mjs');

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createIsolatedRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-review-packet-test-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@antigravity.local']);
  git(dir, ['config', 'user.name', 'Antigravity Test']);

  fs.writeFileSync(path.join(dir, '.gitignore'), 'logs/\n', 'utf8');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests', 'invariants'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'export const version = 1;\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'tests', 'invariants', 'core.test.mjs'),
    'export const ok = true;\n',
    'utf8'
  );
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'chore: init repo [INVARIANT-UPDATE]']);
  git(dir, ['branch', 'staging']);
  return dir;
}

test('隔離倉庫中能正確自動偵測 main..staging 提交清單、不變量接觸報告與關鍵 Diff（並排除 lockfile）', () => {
  const repoDir = createIsolatedRepo();
  try {
    git(repoDir, ['checkout', 'staging']);
    fs.writeFileSync(
      path.join(repoDir, 'src', 'app.js'),
      'export const version = 2;\nexport function greet(name) {\n  return `hello ${name}`;\n}\n',
      'utf8'
    );
    // 新增 lockfile 應被自動排除於關鍵 Diff
    fs.writeFileSync(path.join(repoDir, 'package-lock.json'), '{"lockfileVersion": 3}\n', 'utf8');
    // 新增不變量異動（刻意不帶授權標記，確認守衛能如實標記 BLOCKED）
    fs.writeFileSync(
      path.join(repoDir, 'tests', 'invariants', 'core.test.mjs'),
      'export const ok = false;\n',
      'utf8'
    );
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'feat: update app and touch invariant']);
    // 切回 main，測試未指定 --head 時是否仍自動選取領先的 staging
    git(repoDir, ['checkout', 'main']);

    const outPath = path.join(repoDir, 'logs', 'review-packet.md');
    const result = generateReviewPacket({
      repo: repoDir,
      output: outPath,
      noCopy: true,
    });

    assert.equal(result.range.baseRef, 'main');
    assert.equal(result.range.headRef, 'staging');
    assert.equal(result.range.autoSelectedStaging, true);
    assert.equal(result.copied, false);
    assert.ok(fs.existsSync(outPath), '應成功寫出 review-packet.md');

    const md = fs.readFileSync(outPath, 'utf8');
    assert.ok(md.includes('feat: update app and touch invariant'), '應包含提交清單');
    assert.ok(md.includes('BLOCKED'), '未授權接觸 tests/invariants/ 應標示 BLOCKED');
    assert.ok(md.includes('tests/invariants/core.test.mjs'), '應列出受影響不變量檔案');
    assert.ok(md.includes('export function greet(name)'), '應包含關鍵程式碼 Diff');
    assert.ok(md.includes('package-lock.json') && md.includes('lockfile'), '應標註已排除 lockfile');
    assert.ok(!md.includes('"lockfileVersion": 3'), '不應在關鍵 Diff 中輸出 lockfile 內容');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('疑似密鑰、Token、Bearer、私鑰與 .env 賦值均正確替換為 [REDACTED]', () => {
  // 以拼接方式組裝測試用假憑證，避免被靜態秘密掃描器誤判為真實密鑰
  const fakeGoogleKey = 'AIza' + 'SyDummyKeyValueForTesting1234567890';
  const fakeOpenAiKey = 'sk-' + 'proj-TestSecretToken1234567890abcdef';
  const fakeGithubToken = 'ghp_' + '1234567890abcdef1234567890abcdef1234';
  const fakeTgToken = '123456789:' + 'AAH_abcdefghijklmnopqrstuvwxyz12345';
  const fakeJwt =
    'eyJ' + 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.' + 'eyJ' + 'zdWIiOiIxMjM0NTY3ODkwIn0.' + 'abcDEF1234567890';
  const fakeDbPass = 'super_secret_password_99';

  const sample = [
    `Authorization: Bearer ${fakeJwt}`,
    `GEMINI_API_KEY=${fakeGoogleKey}`,
    `OPENAI_API_KEY="${fakeOpenAiKey}"`,
    `GITHUB_TOKEN=${fakeGithubToken}`,
    `TELEGRAM_BOT_TOKEN=${fakeTgToken}`,
    `DB_PASSWORD=${fakeDbPass}`,
    '-----BEGIN RSA ' + 'PRIVATE KEY-----',
    'MIIEowIBAAKCAQEAtestprivatekeybody',
    '-----END RSA ' + 'PRIVATE KEY-----',
  ].join('\n');

  const { text, redactedCount } = redactSensitiveText(sample);
  assert.ok(redactedCount >= 7, `遮罩次數應 >= 7，實際為 ${redactedCount}`);
  assert.ok(!text.includes(fakeGoogleKey));
  assert.ok(!text.includes(fakeOpenAiKey));
  assert.ok(!text.includes(fakeGithubToken));
  assert.ok(!text.includes(fakeTgToken));
  assert.ok(!text.includes(fakeDbPass));
  assert.ok(!text.includes('MIIEowIBAAKCAQEAtestprivatekeybody'));
  assert.ok(text.includes('[REDACTED]'));
});

test('超出 --max-lines 時正確截斷並標註省略檔案與行數統計', () => {
  const repoDir = createIsolatedRepo();
  try {
    git(repoDir, ['checkout', 'staging']);
    const manyLinesA = Array.from({ length: 40 }, (_, i) => `export const a_${i} = ${i};`).join('\n') + '\n';
    const manyLinesB = Array.from({ length: 40 }, (_, i) => `export const b_${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(repoDir, 'src', 'file-a.js'), manyLinesA, 'utf8');
    fs.writeFileSync(path.join(repoDir, 'src', 'file-b.js'), manyLinesB, 'utf8');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'feat: add two large files']);

    const result = generateReviewPacket({
      repo: repoDir,
      maxLines: 25,
      output: path.join(repoDir, 'logs', 'truncated.md'),
      noCopy: true,
    });

    assert.equal(result.diffInfo.truncated, true);
    assert.ok(result.diffInfo.totalDiffLines <= 25, '輸出 Diff 行數不可超過 maxLines');
    assert.ok(result.diffInfo.omittedLines > 0, '應記錄省略行數');
    assert.ok(result.diffInfo.omittedFiles.length >= 1, '應記錄被省略或截斷的檔案');
    assert.ok(result.content.includes('Diff 已截斷'), 'Markdown 應明確標註 Diff 已截斷');
    assert.ok(result.content.includes('src/file-b.js'), '應列出被省略的檔案名稱');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('透過 CLI 執行 --no-copy 並輸出至 logs/ 不影響 git status（維持乾淨）', () => {
  const repoDir = createIsolatedRepo();
  try {
    git(repoDir, ['checkout', 'staging']);
    fs.writeFileSync(path.join(repoDir, 'src', 'app.js'), 'export const version = 3;\n', 'utf8');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'feat: bump version']);

    const run = spawnSync(process.execPath, [SCRIPT_PATH, '--repo', repoDir, '--no-copy'], {
      cwd: repoDir,
      encoding: 'utf8',
    });

    assert.equal(run.status, 0, `CLI 應以 0 退出，stderr=${run.stderr}`);
    assert.ok(fs.existsSync(path.join(repoDir, 'logs', 'review-packet.md')));
    assert.ok(run.stdout.includes('敏感遮罩：'), '終端機應輸出遮罩統計');
    assert.ok(run.stdout.includes('未複製'), '帶 --no-copy 時應顯示未複製');

    const status = git(repoDir, ['status', '--porcelain']);
    assert.equal(status, '', '輸出至 logs/ 不應觸發 dirty_worktree');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
