#!/usr/bin/env node
/**
 * 工作區核心鐵律自動守門腳本（通用零依賴版）
 * 檢查項目（8 項自動守門 + --fix 自動修復）：
 * 1. 比對 workspace-registry.json 中 tier: "archived" / readOnly: true 的目錄，若 git status --porcelain 有異動則 fail。
 * 2. 掃描追蹤檔（以及尚未追蹤的新腳本/設定檔）是否誤用 `--set-env-vars`（排除檢查腳本本身與說明文件）。
 * 3. 若已建立 workspace-registry.json，檢查根目錄是否有未入冊的專案目錄。
 * 4. active-cloud 專案之 src/app/api/health/route.ts 強制包含 export const dynamic = 'force-dynamic'。
 * 5. active-cloud 專案之 src/middleware.ts 若有搜尋引擎 UA 白名單，強制限定於非 /api/ 之 GET/HEAD 路由。
 * 6. GEMINI.md 檔案大小嚴格 <= 3,500 bytes（確保極簡常駐憲法不膨脹）。
 * 7. .ai/HANDOFF.md 檔案大小嚴格 <= 4,096 bytes（防交接板無限膨脹）。
 * 8. 活躍專案的 docs/spec.md 不得被該專案 .gitignore 忽略。
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runBaselineCodemod } from "./codemod-baseline.mjs";
import { checkInvariantGuard, INVARIANT_AUTH_TAG } from "./lib/invariant-guard.mjs";

const ROOT = process.cwd();
const REGISTRY_PATH = path.join(ROOT, "workspace-registry.json");
const FORBIDDEN_FLAG = "--set-env-vars";
const GEMINI_MAX_BYTES = 3500;
const GEMINI_TARGETS = ["GEMINI.md"];
const HANDOFF_MAX_BYTES = 4096;
const HANDOFF_TARGET = ".ai/HANDOFF.md";

const SELF_RELATIVE_PATH = "scripts/check-guardrails.mjs";
const IGNORED_ENV_SCAN_FILES = new Set([
  SELF_RELATIVE_PATH,
  "scripts/release-with-audit.mjs",
  "scripts/auto-heal.mjs",
]);
const IGNORED_BG_DEPLOY_SCAN_FILES = new Set([
  SELF_RELATIVE_PATH,
  ".vscode/settings.json",
  "scripts/deploy-cloudrun-bg.mjs",
]);
const IGNORED_WALK_DIRS = new Set([
  ".git",
  ".next",
  ".venv",
  "node_modules",
  "dist",
  "build",
  "coverage",
  "backups",
  "logs",
  "__pycache__",
  ".dist.last-good",
  ".dist.last_good",
]);
const IGNORED_EXTENSIONS = new Set([
  ".md",
  ".mdx",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".ico",
  ".svg",
  ".woff",
  ".woff2",
  ".pdf",
  ".db",
  ".sqlite",
  ".sqlite3",
  ".zip",
]);
const SCANNABLE_NAME_PATTERN =
  /(^\.env|\.(sh|mjs|cjs|js|ts|tsx|jsx|json|ya?ml|toml|dockerfile)$|^Dockerfile$)/i;

const IGNORED_ROOT_DIRS = new Set([
  ".git",
  ".agents",
  ".ai",
  ".vscode",
  "backups",
  "docs",
  "logs",
  "node_modules",
  "scripts",
  "task-queue",
  "templates",
  "tests",
]);

function runGit(args, cwd = ROOT) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function hasRegistryFile() {
  return fs.existsSync(REGISTRY_PATH);
}

function loadRegistryProjects() {
  if (!hasRegistryFile()) return [];
  const registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, "utf8"));
  return Array.isArray(registry.projects) ? registry.projects : [];
}

function getArchivedProjects(projects = loadRegistryProjects()) {
  return projects
    .filter(
      (p) =>
        p &&
        (p.tier === "archived" || p.readOnly === true) &&
        typeof p.name === "string"
    )
    .map((p) => p.name);
}

function checkUnregisteredProjectDirs(projects) {
  if (!hasRegistryFile()) return [];
  const registered = new Set(projects.map((p) => p?.name).filter(Boolean));
  const unregistered = [];
  for (const entry of fs.readdirSync(ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith(".") || IGNORED_ROOT_DIRS.has(entry.name)) continue;
    if (!registered.has(entry.name)) {
      unregistered.push(entry.name);
    }
  }
  return unregistered;
}

function checkCloudHealthForceDynamic(projects) {
  const missing = [];
  for (const p of projects) {
    if (p?.tier !== "active-cloud") continue;
    const healthFile = path.join(ROOT, p.name, "src/app/api/health/route.ts");
    if (!fs.existsSync(healthFile)) continue;
    const content = fs.readFileSync(healthFile, "utf8");
    if (!/export\s+const\s+dynamic\s*=\s*['"]force-dynamic['"]/.test(content)) {
      missing.push(`${p.name}/src/app/api/health/route.ts`);
    }
  }
  return missing;
}

function checkMiddlewareBotBypass(projects) {
  const unsafe = [];
  for (const p of projects) {
    if (p?.tier !== "active-cloud") continue;
    const mwFile = path.join(ROOT, p.name, "src/middleware.ts");
    if (!fs.existsSync(mwFile)) continue;
    const content = fs.readFileSync(mwFile, "utf8");
    const hasBotWhitelist = /ALLOWED_SEARCH_BOT_RE\.test\(/.test(content);
    if (
      hasBotWhitelist &&
      !/!isApiPath\s*&&\s*isReadMethod\s*&&\s*ALLOWED_SEARCH_BOT_RE\.test\(/.test(
        content
      )
    ) {
      unsafe.push(`${p.name}/src/middleware.ts`);
    }
  }
  return unsafe;
}

function checkArchivedModifications(archivedNames, mockStatusOutput = null) {
  if (archivedNames.length === 0) return [];
  const output =
    mockStatusOutput !== null
      ? mockStatusOutput
      : runGit(["status", "--porcelain"]);
  const violations = [];

  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine) continue;
    const filePath = rawLine.slice(3).trim().replace(/^"(.*)"$/, "$1");
    if (filePath === SELF_RELATIVE_PATH || filePath.endsWith(".md")) continue;

    for (const name of archivedNames) {
      if (filePath === name || filePath.startsWith(`${name}/`)) {
        violations.push({
          filePath,
          project: name,
          status: rawLine.slice(0, 2).trim(),
        });
      }
    }
  }
  return violations;
}

export function shouldScanFile(relPath) {
  const normalized = relPath.replace(/\\/g, "/");
  if (IGNORED_ENV_SCAN_FILES.has(normalized)) return false;
  if (
    normalized.includes("node_modules/") ||
    normalized.includes(".next/") ||
    normalized.includes("dist/") ||
    normalized.includes(".venv/")
  ) {
    return false;
  }
  const ext = path.extname(normalized).toLowerCase();
  if (IGNORED_EXTENSIONS.has(ext)) return false;
  return SCANNABLE_NAME_PATTERN.test(path.basename(normalized));
}

function collectScannableFilesUnderDir(baseDir, rootDir, depth = 0, maxDepth = 5, results = []) {
  if (depth > maxDepth || !fs.existsSync(baseDir)) return results;
  let entries;
  try {
    entries = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_WALK_DIRS.has(entry.name)) continue;
      collectScannableFilesUnderDir(path.join(baseDir, entry.name), rootDir, depth + 1, maxDepth, results);
    } else if (entry.isFile()) {
      const absPath = path.join(baseDir, entry.name);
      const relPath = path.relative(rootDir, absPath).replace(/\\/g, "/");
      if (shouldScanFile(relPath)) {
        results.push(relPath);
      }
    }
  }
  return results;
}

export function checkForbiddenEnvFlag({ rootDir = ROOT, projects = null } = {}) {
  const activeProjects = Array.isArray(projects)
    ? projects
    : fs.existsSync(path.join(rootDir, "workspace-registry.json"))
      ? (JSON.parse(fs.readFileSync(path.join(rootDir, "workspace-registry.json"), "utf8")).projects || [])
      : [];

  const archivedSet = new Set(
    activeProjects
      .filter((p) => p && (p.tier === "archived" || p.readOnly === true) && typeof p.name === "string")
      .map((p) => p.name)
  );

  const candidates = new Set();

  if (fs.existsSync(path.join(rootDir, ".git"))) {
    try {
      const trackedRaw = runGit(["ls-files"], rootDir);
      const untrackedRaw = runGit(["ls-files", "--others", "--exclude-standard"], rootDir);
      for (const rel of [...trackedRaw.split(/\r?\n/), ...untrackedRaw.split(/\r?\n/)]) {
        if (rel) candidates.add(rel.replace(/\\/g, "/"));
      }
    } catch {
      for (const rel of collectScannableFilesUnderDir(rootDir, rootDir)) {
        candidates.add(rel);
      }
    }
  } else {
    for (const rel of collectScannableFilesUnderDir(rootDir, rootDir)) {
      candidates.add(rel);
    }
  }

  for (const p of activeProjects) {
    if (!p || typeof p.name !== "string") continue;
    if (p.tier === "archived" || p.readOnly === true || p.tier === "scratch") continue;
    const projDir = path.join(rootDir, p.name);
    if (!fs.existsSync(projDir)) continue;
    for (const rel of collectScannableFilesUnderDir(projDir, rootDir)) {
      candidates.add(rel);
    }
  }

  const violations = [];
  for (const relPath of candidates) {
    const topSegment = relPath.split("/")[0];
    if (archivedSet.has(topSegment)) continue;
    if (!shouldScanFile(relPath)) continue;

    const absPath = path.join(rootDir, relPath);
    if (!fs.existsSync(absPath)) continue;
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > 1024 * 1024) continue;

    const content = fs.readFileSync(absPath, "utf8");
    if (!content.includes(FORBIDDEN_FLAG)) continue;

    const lines = content.split(/\r?\n/);
    lines.forEach((line, index) => {
      if (line.includes(FORBIDDEN_FLAG)) {
        violations.push({
          filePath: relPath,
          line: index + 1,
          text: line.trim().slice(0, 120),
        });
      }
    });
  }
  return violations;
}

const DIRECT_GCLOUD_DEPLOY_RE = /(?:^|[\s"'`;&|(])(?:gcloud|\$\{?GCLOUD_BIN\}?)["']?\s+run\s+deploy\b/;

export function checkDirectCloudRunDeploy({ rootDir = ROOT, projects = null } = {}) {
  const activeProjects = Array.isArray(projects)
    ? projects
    : fs.existsSync(path.join(rootDir, "workspace-registry.json"))
      ? (JSON.parse(fs.readFileSync(path.join(rootDir, "workspace-registry.json"), "utf8")).projects || [])
      : [];

  const archivedSet = new Set(
    activeProjects
      .filter((p) => p && (p.tier === "archived" || p.readOnly === true) && typeof p.name === "string")
      .map((p) => p.name)
  );

  const candidates = new Set();
  if (fs.existsSync(path.join(rootDir, ".git"))) {
    try {
      const trackedRaw = runGit(["ls-files"], rootDir);
      const untrackedRaw = runGit(["ls-files", "--others", "--exclude-standard"], rootDir);
      for (const rel of [...trackedRaw.split(/\r?\n/), ...untrackedRaw.split(/\r?\n/)]) {
        if (rel) candidates.add(rel.replace(/\\/g, "/"));
      }
    } catch {
      for (const rel of collectScannableFilesUnderDir(rootDir, rootDir)) {
        candidates.add(rel);
      }
    }
  } else {
    for (const rel of collectScannableFilesUnderDir(rootDir, rootDir)) {
      candidates.add(rel);
    }
  }

  for (const p of activeProjects) {
    if (!p || typeof p.name !== "string") continue;
    if (p.tier === "archived" || p.readOnly === true || p.tier === "scratch") continue;
    const projDir = path.join(rootDir, p.name);
    if (!fs.existsSync(projDir)) continue;
    for (const rel of collectScannableFilesUnderDir(projDir, rootDir)) {
      candidates.add(rel);
    }
  }

  const violations = [];
  for (const relPath of candidates) {
    const normalized = relPath.replace(/\\/g, "/");
    if (IGNORED_BG_DEPLOY_SCAN_FILES.has(normalized)) continue;
    if (normalized.startsWith("tests/") || normalized.includes("/tests/")) continue;
    const topSegment = normalized.split("/")[0];
    if (archivedSet.has(topSegment)) continue;
    if (!shouldScanFile(normalized)) continue;

    const absPath = path.join(rootDir, normalized);
    if (!fs.existsSync(absPath)) continue;
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > 1024 * 1024) continue;

    const content = fs.readFileSync(absPath, "utf8");
    if (!/run\s+deploy\b/.test(content)) continue;

    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
      if (!DIRECT_GCLOUD_DEPLOY_RE.test(trimmed)) continue;

      let commandBlock = trimmed;
      let j = i;
      while (j < lines.length - 1 && /\\\s*$/.test(lines[j])) {
        j += 1;
        commandBlock += " " + lines[j].trim();
      }
      if (!/--no-traffic\b/.test(commandBlock)) {
        violations.push({
          filePath: normalized,
          line: i + 1,
          text: commandBlock.replace(/\s+/g, " ").slice(0, 140),
        });
      }
      i = j;
    }
  }
  return violations;
}

function checkGeminiByteLimit() {
  const oversized = [];
  for (const relPath of GEMINI_TARGETS) {
    const absPath = path.join(ROOT, relPath);
    if (!fs.existsSync(absPath)) continue;
    const size = fs.statSync(absPath).size;
    if (size > GEMINI_MAX_BYTES) {
      oversized.push({ filePath: relPath, size, limit: GEMINI_MAX_BYTES });
    }
  }
  return oversized;
}

function checkHandoffByteLimit() {
  const absPath = path.join(ROOT, HANDOFF_TARGET);
  if (!fs.existsSync(absPath)) return null;
  const size = fs.statSync(absPath).size;
  if (size > HANDOFF_MAX_BYTES) {
    return { filePath: HANDOFF_TARGET, size, limit: HANDOFF_MAX_BYTES };
  }
  return null;
}

function checkSpecIgnoredInActiveProjects(projects) {
  const ignored = [];
  for (const p of projects) {
    if (!p || typeof p.name !== "string") continue;
    if (p.tier === "archived" || p.readOnly === true || p.tier === "scratch") continue;
    const projDir = path.join(ROOT, p.name);
    const specFile = path.join(projDir, "docs", "spec.md");
    if (!fs.existsSync(specFile)) continue;

    if (fs.existsSync(path.join(projDir, ".git"))) {
      try {
        execFileSync("git", ["check-ignore", "-q", "docs/spec.md"], {
          cwd: projDir,
          stdio: ["ignore", "ignore", "ignore"],
        });
        ignored.push(`${p.name}/docs/spec.md`);
      } catch {
        // exit code 1 表示未被忽略（正常）
      }
      continue;
    }

    const gitignorePath = path.join(projDir, ".gitignore");
    if (fs.existsSync(gitignorePath)) {
      const lines = fs
        .readFileSync(gitignorePath, "utf8")
        .split(/\r?\n/)
        .map((l) => l.trim());
      if (lines.includes("docs/spec.md") || lines.includes("/docs/spec.md")) {
        ignored.push(`${p.name}/docs/spec.md`);
      }
    }
  }
  return ignored;
}

function main() {
  const isMockTest = process.argv.includes("--test-mock");
  const isFixMode = process.argv.includes("--fix") && !isMockTest;

  let codemodReverted = [];
  if (isFixMode) {
    console.log("[check-guardrails] --fix 已啟用：啟動確定性底層自動修復（codemod-baseline --apply）...");
    const fixResult = runBaselineCodemod({ apply: true });
    codemodReverted = fixResult.revertedProjects;
  }

  const projects = loadRegistryProjects();
  const registryArchivedNames = getArchivedProjects(projects);
  const archivedNames =
    isMockTest && registryArchivedNames.length === 0
      ? ["example-archived"]
      : registryArchivedNames;
  const mockStatus = isMockTest ? ` M ${archivedNames[0]}/index.js\n` : null;

  const archivedViolations = checkArchivedModifications(archivedNames, mockStatus);
  const envFlagViolations = isMockTest ? [] : checkForbiddenEnvFlag({ rootDir: ROOT, projects });
  const directDeployViolations = isMockTest ? [] : checkDirectCloudRunDeploy({ rootDir: ROOT, projects });
  const unregisteredDirs = isMockTest ? [] : checkUnregisteredProjectDirs(projects);
  const healthMissingDynamic = isMockTest ? [] : checkCloudHealthForceDynamic(projects);
  const middlewareBypassIssues = isMockTest ? [] : checkMiddlewareBotBypass(projects);
  const geminiOversized = isMockTest ? [] : checkGeminiByteLimit();
  const handoffOversized = isMockTest ? null : checkHandoffByteLimit();
  const ignoredSpecFiles = isMockTest ? [] : checkSpecIgnoredInActiveProjects(projects);
  const invariantGuardResult = checkInvariantGuard({
    repoDir: ROOT,
    mode: "worktree",
    mockDiffEntries: isMockTest ? [{ status: "M", filePath: "tests/invariants/workspace-invariants.test.mjs" }] : null,
  });

  const hasFailures =
    codemodReverted.length > 0 ||
    archivedViolations.length > 0 ||
    envFlagViolations.length > 0 ||
    directDeployViolations.length > 0 ||
    unregisteredDirs.length > 0 ||
    healthMissingDynamic.length > 0 ||
    middlewareBypassIssues.length > 0 ||
    geminiOversized.length > 0 ||
    Boolean(handoffOversized) ||
    ignoredSpecFiles.length > 0 ||
    !invariantGuardResult.ok;

  if (!hasFailures) {
    const registryState = hasRegistryFile()
      ? `登記專案: ${projects.length} 個`
      : "未建立 workspace-registry.json，已略過未入冊目錄檢查";
    console.log(
      `[check-guardrails] PASS (archived 受保護: ${archivedNames.length} 個，${registryState}，tests/invariants/ 守衛正常，未偵測到 ${FORBIDDEN_FLAG} / health 缺 force-dynamic / middleware UA 繞過 / GEMINI.md > ${GEMINI_MAX_BYTES}B / HANDOFF.md > ${HANDOFF_MAX_BYTES}B / 活躍專案 docs/spec.md 被忽略)`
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
  if (unregisteredDirs.length > 0) {
    console.error("\n3. 偵測到未登記於 workspace-registry.json 的專案目錄：");
    for (const d of unregisteredDirs) {
      console.error(`   - ${d}/`);
    }
  }
  if (healthMissingDynamic.length > 0) {
    console.error("\n4. active-cloud 健康檢查缺少 export const dynamic = 'force-dynamic'：");
    for (const f of healthMissingDynamic) {
      console.error(`   - ${f}`);
    }
  }
  if (middlewareBypassIssues.length > 0) {
    console.error("\n5. middleware.ts 搜尋引擎 UA 白名單未限定於非 /api/ 之 GET/HEAD 路由：");
    for (const f of middlewareBypassIssues) {
      console.error(`   - ${f}`);
    }
  }
  if (geminiOversized.length > 0) {
    console.error(`\n6. GEMINI.md 檔案大小超過 ${GEMINI_MAX_BYTES} bytes 上限：`);
    for (const item of geminiOversized) {
      console.error(`   - ${item.filePath} (${item.size} bytes > ${item.limit} bytes)`);
    }
  }
  if (codemodReverted.length > 0) {
    console.error("\n7. --fix 自動修復後型別檢查失敗並已自動還原的專案：");
    for (const item of codemodReverted) {
      console.error(`   - ${item.project}`);
    }
  }
  if (handoffOversized) {
    console.error(`\n8. ${HANDOFF_TARGET} 檔案大小超過 ${HANDOFF_MAX_BYTES} bytes 上限（請滾動歸檔至 .ai/archive/）：`);
    console.error(`   - ${handoffOversized.filePath} (${handoffOversized.size} bytes > ${handoffOversized.limit} bytes)`);
  }
  if (ignoredSpecFiles.length > 0) {
    console.error("\n9. 活躍專案的 docs/spec.md 被該專案 .gitignore 忽略（請移除忽略條目並納入版控）：");
    for (const f of ignoredSpecFiles) {
      console.error(`   - ${f}`);
    }
  }
  if (!invariantGuardResult.ok) {
    console.error(`\n10. 未授權觸動受保護目錄 tests/invariants/（規格變更須帶 ${INVARIANT_AUTH_TAG} 授權標記）：`);
    for (const f of invariantGuardResult.touchedFiles) {
      console.error(`   - [${f.status}] ${f.filePath}`);
    }
  }
  if (directDeployViolations.length > 0) {
    console.error("\n11. 偵測到未帶 --no-traffic 的直接 gcloud run deploy（請一律改走藍綠流程 --no-traffic 或 npm run deploy:bg）：");
    for (const v of directDeployViolations) {
      console.error(`   - ${v.filePath}:${v.line} -> ${v.text}`);
    }
  }
  process.exit(1);
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main();
}
