#!/usr/bin/env node
/**
 * Telegram 告警通道實測腳本（通用脫敏版，零外部依賴）
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORKSPACE_ROOT } from './lib/workspace-registry.mjs';

export const REQUIRED_ALERT_ENV_KEYS = ['TELEGRAM_BOT_TOKEN', 'ADMIN_TELEGRAM_CHAT_ID'];
const WHITELIST = new Set(REQUIRED_ALERT_ENV_KEYS);

export function loadAlertWhitelistEnv(repoDir = WORKSPACE_ROOT, baseEnv = process.env) {
  const merged = {};
  for (const key of REQUIRED_ALERT_ENV_KEYS) {
    if (baseEnv && baseEnv[key] !== undefined && String(baseEnv[key]).trim() !== '') {
      merged[key] = String(baseEnv[key]).trim();
    }
  }
  const envPath = path.join(repoDir, '.env');
  const rootEnvExists = fs.existsSync(envPath);
  if (rootEnvExists) {
    for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim().replace(/^export\s+/, '');
      if (!WHITELIST.has(key) || merged[key]) continue;
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
      if (val.trim()) merged[key] = val.trim();
    }
  }
  return { values: merged, rootEnvPath: envPath, rootEnvExists };
}

export async function runAlertChannelTest(options = {}) {
  const repoDir = path.resolve(options.repoDir || WORKSPACE_ROOT);
  const dryRun = Boolean(options.dryRun);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const baseEnv = options.env !== undefined ? options.env : process.env;
  const { values } = loadAlertWhitelistEnv(repoDir, baseEnv);

  const missingKeys = REQUIRED_ALERT_ENV_KEYS.filter((k) => !values[k]);
  if (missingKeys.length > 0) {
    return {
      ok: false,
      action: dryRun ? 'dry_run_missing_config' : 'missing_config',
      missingKeys,
      sent: false,
      error: `根目錄 .env 或環境變數缺少必填告警鍵名：${missingKeys.join(', ')}`,
    };
  }
  if (dryRun) {
    return { ok: true, action: 'dry_run_ready', missingKeys: [], sent: false, message: '告警鍵名齊備（--dry-run 未發送）' };
  }

  try {
    const res = await fetchImpl(`https://api.telegram.org/bot${values.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: values.ADMIN_TELEGRAM_CHAT_ID,
        text: `[ANTIGRAVITY ALERT SELF-TEST] host=${os.hostname()} (${new Date().toISOString()})`,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    let json = null;
    try {
      const txt = typeof res.text === 'function' ? await res.text() : '';
      json = txt ? JSON.parse(txt) : null;
    } catch {
      json = null;
    }
    if (!res?.ok || !json || json.ok !== true) {
      return { ok: false, action: 'api_failed', sent: false, error: `Telegram API 失敗：${json?.description || `HTTP ${res?.status}`}` };
    }
    return { ok: true, action: 'sent', sent: true, messageId: json?.result?.message_id ?? null };
  } catch (err) {
    const safeErr = String(err?.message || err).replace(values.TELEGRAM_BOT_TOKEN, '[REDACTED]');
    return { ok: false, action: 'network_error', sent: false, error: safeErr };
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const json = argv.includes('--json');
  const repoArg = argv.find((a) => a.startsWith('--repo='));
  const res = await runAlertChannelTest({ dryRun, repoDir: repoArg ? path.resolve(repoArg.slice('--repo='.length)) : WORKSPACE_ROOT });
  if (json) console.log(JSON.stringify(res, null, 2));
  else if (res.ok) console.log(`✅ [ops:test-alert] PASS (${res.action})`);
  else console.error(`❌ [ops:test-alert] FAIL (${res.action}) | ${res.error}`);
  process.exit(res.ok ? 0 : 1);
}
