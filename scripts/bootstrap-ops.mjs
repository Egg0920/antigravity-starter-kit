#!/usr/bin/env node
/**
 * 整機災難復原（DR）一鍵環境校驗與冪等重建腳本（通用脫敏版，零外部依賴）
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WORKSPACE_ROOT } from './lib/workspace-registry.mjs';

function probeBinary(bin, args = ['--version'], execImpl = execFileSync) {
  try {
    const out = execImpl(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });
    return { ok: true, bin, version: String(out || '').split(/\r?\n/)[0].trim().slice(0, 120) };
  } catch (err) {
    return { ok: false, bin, error: String(err?.message || err).slice(0, 160) };
  }
}

export function discoverLaunchAgentTemplates(repoDir = WORKSPACE_ROOT) {
  const templates = [];
  const seen = new Set();
  const centralDir = path.join(repoDir, 'scripts', 'launchd');
  if (fs.existsSync(centralDir)) {
    for (const fileName of fs.readdirSync(centralDir).sort()) {
      if (!fileName.endsWith('.plist') || seen.has(fileName)) continue;
      seen.add(fileName);
      templates.push({ fileName, templatePath: path.join(centralDir, fileName), relativePath: `scripts/launchd/${fileName}` });
    }
  }
  return templates;
}

export function parseEnvExampleKeys(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const keys = [];
  let pendingComment = '';
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      pendingComment = '';
      continue;
    }
    if (trimmed.startsWith('#')) {
      pendingComment += ` ${trimmed}`;
      continue;
    }
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim().replace(/^export\s+/, '');
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) continue;
    const required = /(?:必填|REQUIRED|Fail-Closed)/i.test(pendingComment) && !/選填|optional/i.test(pendingComment);
    keys.push({ key, required });
  }
  return keys;
}

function readPresentEnvKeySet(envPaths) {
  const present = new Set();
  for (const p of envPaths) {
    if (!fs.existsSync(p)) continue;
    for (const rawLine of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim().replace(/^export\s+/, '');
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
      if (key && val.trim().length > 0) present.add(key);
    }
  }
  return present;
}

export function runBootstrapOps(options = {}) {
  const repoDir = path.resolve(options.repoDir || WORKSPACE_ROOT);
  const apply = Boolean(options.apply);
  const launchAgentsDir = path.resolve(options.launchAgentsDir || path.join(os.homedir(), 'Library', 'LaunchAgents'));
  const execImpl = options.execFileSyncImpl || execFileSync;

  const nodeCheck = { ok: Number(process.versions.node.split('.')[0]) >= 22, bin: process.execPath, version: process.version };
  const gcloudCheck = probeBinary(options.gcloudBin || 'gcloud', ['--version'], execImpl);
  const sqliteCheck = probeBinary('sqlite3', ['--version'], execImpl);

  let hooksPath = '';
  let hooksOk = true;
  if (fs.existsSync(path.join(repoDir, '.git'))) {
    try {
      hooksPath = String(execImpl('git', ['config', '--get', 'core.hooksPath'], { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) || '').trim();
    } catch {
      hooksPath = '';
    }
    if (hooksPath !== '.githooks' && apply && fs.existsSync(path.join(repoDir, '.githooks'))) {
      execImpl('git', ['config', 'core.hooksPath', '.githooks'], { cwd: repoDir, stdio: 'ignore' });
      hooksPath = '.githooks';
    }
    hooksOk = hooksPath === '.githooks';
  }

  const templates = discoverLaunchAgentTemplates(repoDir);
  if (apply) fs.mkdirSync(launchAgentsDir, { recursive: true });
  const items = templates.map((tpl) => {
    const dest = path.join(launchAgentsDir, tpl.fileName);
    const expected = fs.readFileSync(tpl.templatePath, 'utf8').replace(/\r\n/g, '\n').trim();
    let status = 'missing';
    try {
      if (fs.existsSync(dest)) {
        status = fs.readFileSync(dest, 'utf8').replace(/\r\n/g, '\n').trim() === expected ? 'synced' : 'drifted';
      } else if (apply) {
        fs.copyFileSync(tpl.templatePath, dest);
        status = 'installed';
      }
    } catch {
      status = 'unreadable';
    }
    return { fileName: tpl.fileName, template: tpl.relativePath, status };
  });

  const envExample = path.join(repoDir, '.env.example');
  const keys = parseEnvExampleKeys(envExample);
  const present = readPresentEnvKeySet([path.join(repoDir, '.env'), path.join(repoDir, '.env.local')]);
  const missingRequiredKeys = keys.filter((k) => k.required && !present.has(k.key)).map((k) => k.key);

  return {
    ok: nodeCheck.ok && sqliteCheck.ok && hooksOk,
    mode: apply ? 'apply' : 'check',
    toolchain: { node: nodeCheck, gcloud: gcloudCheck, sqlite3: sqliteCheck },
    gitHooks: { ok: hooksOk, configuredPath: hooksPath || '(unset)' },
    launchAgents: {
      total: items.length,
      syncedCount: items.filter((i) => i.status === 'synced' || i.status === 'installed').length,
      missingCount: items.filter((i) => i.status === 'missing').length,
      items,
    },
    envCoverage: { missingRequiredKeys, ok: missingRequiredKeys.length === 0 },
  };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  const argv = process.argv.slice(2);
  const res = runBootstrapOps({ apply: argv.includes('--apply') });
  console.log(argv.includes('--json') ? JSON.stringify(res, null, 2) : `[ops:bootstrap] mode=${res.mode} ok=${res.ok} hooks=${res.gitHooks.configuredPath}`);
  process.exit(res.ok ? 0 : 1);
}
