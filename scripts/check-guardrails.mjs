#!/usr/bin/env node
/**
 * 工作區核心鐵律自動守門腳本（通用零依賴版）
 * 檢查項目：
 * 1. 比對 workspace-registry.json 中 tier: "archived" / readOnly: true 的目錄，若 git status --porcelain 有異動則 fail。
 * 2. 掃描追蹤檔（以及尚未追蹤的新腳本/設定檔）是否誤用 `--set-env-vars`（排除檢查腳本本身與說明文件）。
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = process.cwd();
const REGISTRY_PATH = path.join(ROOT, "workspace-registry.json");
const FORBIDDEN_FLAG = "--set-env-vars";

const SELF_RELATIVE_PATH = "scripts/check-guardrails.mjs";
const IGNORED_ENV_SCAN_FILES = new Set([SELF_RELATIVE_PATH]);
const IGNORED_EXTENSIONS = new Set([".md", ".mdx", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".ico", ".svg", ".woff", ".woff2", ".pdf", ".db", ".sqlite", ".sqlite3", ".zip"]);
const SCANNABLE_NAME_PATTERN = /(^\.env|\.(sh|mjs|cjs|js|ts|tsx|jsx|json|ya?ml|toml|dockerfile)$|^Dockerfile$)/i;

function runGit(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function getArchivedProjects() {
  if (!fs.existsSync(REGISTRY_PATH)) return [];
  const registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, "utf8"));
  if (!Array.isArray(registry.projects)) return [];
  return registry.projects
    .filter((p) => p && (p.tier === "archived" || p.readOnly === true) && typeof p.name === "string")
    .map((p) => p.name);
}

function checkArchivedModifications(archivedNames, mockStatusOutput = null) {
  if (archivedNames.length === 0) return [];
  const output = mockStatusOutput !== null ? mockStatusOutput : runGit(["status", "--porcelain"]);
  const violations = [];

  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine) continue;
    const filePath = rawLine.slice(3).trim().replace(/^"(.*)"$/, "$1");
    if (filePath === SELF_RELATIVE_PATH || filePath.endsWith(".md")) continue;

    for (const name of archivedNames) {
      if (filePath === name || filePath.startsWith(`${name}/`)) {
        violations.push({ filePath, project: name, status: rawLine.slice(0, 2).trim() });
      }
    }
  }
  return violations;
}

function shouldScanFile(relPath) {
  if (IGNORED_ENV_SCAN_FILES.has(relPath)) return false;
  if (relPath.includes("node_modules/") || relPath.includes(".next/") || relPath.includes("dist/")) return false;
  const ext = path.extname(relPath).toLowerCase();
  if (IGNORED_EXTENSIONS.has(ext)) return false;
  return SCANNABLE_NAME_PATTERN.test(path.basename(relPath));
}

function checkForbiddenEnvFlag() {
  const trackedRaw = runGit(["ls-files"]);
  const untrackedRaw = runGit(["ls-files", "--others", "--exclude-standard"]);
  const candidates = new Set([
    ...trackedRaw.split(/\r?\n/).filter(Boolean),
    ...untrackedRaw.split(/\r?\n/).filter(Boolean),
  ]);

  const violations = [];
  for (const relPath of candidates) {
    if (!shouldScanFile(relPath)) continue;
    const absPath = path.join(ROOT, relPath);
    if (!fs.existsSync(absPath)) continue;
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > 1024 * 1024) continue;

    const content = fs.readFileSync(absPath, "utf8");
    if (!content.includes(FORBIDDEN_FLAG)) continue;

    const lines = content.split(/\r?\n/);
    lines.forEach((line, index) => {
      if (line.includes(FORBIDDEN_FLAG)) {
        violations.push({ filePath: relPath, line: index + 1, text: line.trim().slice(0, 120) });
      }
    });
  }
  return violations;
}

function main() {
  const isMockTest = process.argv.includes("--test-mock");
  const registryArchivedNames = getArchivedProjects();
  const archivedNames =
    isMockTest && registryArchivedNames.length === 0 ? ["example-archived"] : registryArchivedNames;
  const mockStatus = isMockTest ? ` M ${archivedNames[0]}/index.js\n` : null;
  const archivedViolations = checkArchivedModifications(archivedNames, mockStatus);
  const envFlagViolations = isMockTest ? [] : checkForbiddenEnvFlag();

  if (archivedViolations.length === 0 && envFlagViolations.length === 0) {
    console.log(
      `[check-guardrails] PASS (archived 目錄受保護: ${archivedNames.length} 個，未偵測到 ${FORBIDDEN_FLAG})`
    );
    return;
  }

  console.error("[check-guardrails] FAIL — 偵測到違反工作區鐵律的異動：");
  if (archivedViolations.length > 0) {
    console.error("\n1. 封存專案（archived）被異動：");
    for (const v of archivedViolations) {
      console.error(`   - [${v.status}] ${v.filePath} (專案: ${v.project})`);
    }
  }
  if (envFlagViolations.length > 0) {
    console.error(`\n2. 偵測到禁用參數 ${FORBIDDEN_FLAG}（請改用 --update-env-vars）：`);
    for (const v of envFlagViolations) {
      console.error(`   - ${v.filePath}:${v.line} -> ${v.text}`);
    }
  }
  process.exit(1);
}

main();
