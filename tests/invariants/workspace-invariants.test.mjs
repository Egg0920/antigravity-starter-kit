/**
 * 核心治理不變量範例（Immutable Invariants Template）
 * 僅規格變更且附帶 [INVARIANT-UPDATE] 授權標記時允許修改。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

test('常駐治理憲法檔案大小守恆（GEMINI.md <= 3,500B，.ai/HANDOFF.md <= 4,096B）', () => {
  const geminiSize = fs.statSync(path.join(ROOT, 'GEMINI.md')).size;
  const handoffSize = fs.statSync(path.join(ROOT, '.ai', 'HANDOFF.md')).size;
  assert.ok(geminiSize <= 3500, `GEMINI.md (${geminiSize}B) 超過 3,500 bytes 上限`);
  assert.ok(handoffSize <= 4096, `.ai/HANDOFF.md (${handoffSize}B) 超過 4,096 bytes 上限`);
});
