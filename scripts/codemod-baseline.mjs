#!/usr/bin/env node
/**
 * 確定性底層自動改寫腳本（Baseline AST Codemod — 通用範本版）
 * - 僅掃描 workspace-registry.json 中 tier === "active-cloud" 且非 archived 的專案
 * - 使用 TypeScript Compiler API 進行 100% 確定性 AST 分析與精準偏移量改寫（嚴禁全域文字盲替換）
 * - 內建 4 項安全基線改寫規則：
 *   1. health-force-dynamic：src/app/api/health/route.ts 缺少 export const dynamic = 'force-dynamic' 時自動補齊
 *   2. security-headers：next.config.ts / next.config.mjs 自動補齊完整 6 項基礎安全標頭
 *      （含 HSTS 與基礎 CSP；若已自訂 Content-Security-Policy 則保留原值、絕不覆蓋）
 *   3. jsonld-escape-lt：含 application/ld+json 的檔案中未逸出 `<` 的 JSON.stringify(...) 自動補齊 .replace(/</g, '\\u003c')
 *   4. anchor-rel-noopener：JSX 中帶 target="_blank" 但缺少 noopener 的 <a> 自動補上 rel
 *      （可於 workspace-registry.json 專案欄位 externalLinkRel 自訂，預設 "noopener noreferrer"）
 * - 支援：
 *   --dry-run（預設）：僅輸出預計修改的檔案與 diff 摘要，不改寫任何檔案
 *   --apply：實際寫入並執行該專案 npx tsc --noEmit 驗證；若型別檢查失敗則自動還原該專案已修改檔案
 *   --project=<name> / --project <name>：僅針對指定單一 active-cloud 專案執行
 *   --rule=<ruleId>：僅執行指定規則（可重複傳入或以逗號分隔）
 */

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { WORKSPACE_ROOT, hasWorkspaceRegistry, loadWorkspaceRegistry } from "./lib/workspace-registry.mjs";

const require = createRequire(import.meta.url);

const IGNORED_DIRS = new Set([
  "node_modules",
  ".next",
  ".git",
  "dist",
  "build",
  "coverage",
  "out",
  ".turbo",
]);

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx"]);
const JSX_EXTENSIONS = new Set([".tsx", ".jsx"]);

export const ALL_RULES = new Set([
  "health-force-dynamic",
  "jsonld-escape-lt",
  "anchor-rel-noopener",
  "security-headers",
]);

const BASE_SECURITY_HEADERS = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
  {
    key: "Content-Security-Policy",
    value: "object-src 'none'; base-uri 'self'; frame-ancestors 'self'",
  },
];

function formatSecurityHeaderEntry(header) {
  const formattedValue = header.value.includes("'")
    ? JSON.stringify(header.value)
    : `'${header.value}'`;
  return `          { key: '${header.key}', value: ${formattedValue} },`;
}

const DEFAULT_EXTERNAL_REL_TOKENS = ["noopener", "noreferrer"];

let cachedTs = null;

/**
 * 優先從目標專案載入 TypeScript Compiler API，若無則 fallback 至工作區根目錄或其他專案。
 */
function loadTypeScript(projectDir) {
  const candidates = [];
  if (projectDir) {
    candidates.push(path.join(projectDir, "node_modules", "typescript", "lib", "typescript.js"));
  }
  candidates.push(path.join(WORKSPACE_ROOT, "node_modules", "typescript", "lib", "typescript.js"));
  if (cachedTs) return cachedTs;

  const { projects } = loadWorkspaceRegistry({ optional: true });
  for (const p of projects) {
    if (p?.tier === "active-cloud" && typeof p.name === "string") {
      candidates.push(path.join(WORKSPACE_ROOT, p.name, "node_modules", "typescript", "lib", "typescript.js"));
    }
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      const ts = require(candidate);
      if (!cachedTs) cachedTs = ts;
      return ts;
    }
  }

  throw new Error("無法在工作區或目標專案中找到 TypeScript 編譯器（node_modules/typescript），無法執行 AST 改寫。");
}

function getScriptKind(ts, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".tsx") return ts.ScriptKind.TSX;
  if (ext === ".ts") return ts.ScriptKind.TS;
  if (ext === ".jsx") return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

function walkFiles(dirPath, extSet, out = []) {
  if (!fs.existsSync(dirPath)) return out;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, extSet, out);
    } else if (entry.isFile() && extSet.has(path.extname(entry.name).toLowerCase())) {
      out.push(fullPath);
    }
  }
  return out;
}

/**
 * 將不重疊的字元偏移量編輯套用至原始文字（由尾端往前套用，完整保留原格式與註解）。
 */
function applyTextEdits(content, edits) {
  if (edits.length === 0) return content;
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    if (curr.end > prev.start) {
      throw new Error(`AST 編輯區間重疊：[${curr.start}, ${curr.end}] 與 [${prev.start}, ${prev.end}]`);
    }
  }
  let updated = content;
  for (const edit of sorted) {
    updated = updated.slice(0, edit.start) + edit.replacement + updated.slice(edit.end);
  }
  return updated;
}

/**
 * 規則 A：Next.js 健康檢查契約補齊（export const dynamic = 'force-dynamic'）
 */
function planHealthForceDynamic(ts, filePath, content) {
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, getScriptKind(ts, filePath));

  let hasForceDynamic = false;
  let lastImportEnd = null;

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      lastImportEnd = stmt.getEnd();
    }
    if (ts.isVariableStatement(stmt)) {
      const hasExport = Boolean(stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
      if (!hasExport) continue;
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === "dynamic") {
          hasForceDynamic = true;
        }
      }
    }
  }

  if (hasForceDynamic) return [];

  if (lastImportEnd !== null) {
    return [
      {
        start: lastImportEnd,
        end: lastImportEnd,
        replacement: "\n\nexport const dynamic = 'force-dynamic';",
        rule: "health-force-dynamic",
        description: "補齊 export const dynamic = 'force-dynamic'",
      },
    ];
  }

  return [
    {
      start: 0,
      end: 0,
      replacement: "export const dynamic = 'force-dynamic';\n\n",
      rule: "health-force-dynamic",
      description: "於檔案開頭補齊 export const dynamic = 'force-dynamic'",
    },
  ];
}

/**
 * 檢查 JSX 屬性值是否為指定靜態字串（支援 attr="val" 與 attr={'val'} / attr={"val"}）
 */
function getStaticJsxStringValue(ts, attr) {
  if (!attr.initializer) return null;
  if (ts.isStringLiteral(attr.initializer)) {
    return { value: attr.initializer.text, node: attr.initializer, quote: attr.initializer.getText()[0] || '"' };
  }
  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    const expr = attr.initializer.expression;
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      return { value: expr.text, node: expr, quote: expr.getText()[0] || '"' };
    }
  }
  return null;
}

/**
 * 判斷節點是否位於 <script type="application/ld+json"> 元素內
 */
function isInsideJsonLdScript(ts, node) {
  let curr = node.parent;
  while (curr) {
    if (ts.isJsxElement(curr) || ts.isJsxSelfClosingElement(curr)) {
      const opening = ts.isJsxElement(curr) ? curr.openingElement : curr;
      if (ts.isIdentifier(opening.tagName) && opening.tagName.text === "script") {
        for (const prop of opening.attributes.properties) {
          if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === "type") {
            const val = getStaticJsxStringValue(ts, prop);
            if (val && val.value === "application/ld+json") return true;
          }
        }
      }
    }
    curr = curr.parent;
  }
  return false;
}

/**
 * 判斷 JSON.stringify(...) 是否已透過 .replace(...) 逸出 `<`
 */
function hasLtReplaceChain(ts, callNode) {
  let curr = callNode;
  while (curr.parent && ts.isParenthesizedExpression(curr.parent)) {
    curr = curr.parent;
  }

  while (
    curr.parent &&
    ts.isPropertyAccessExpression(curr.parent) &&
    curr.parent.expression === curr &&
    curr.parent.parent &&
    ts.isCallExpression(curr.parent.parent) &&
    curr.parent.parent.expression === curr.parent
  ) {
    const methodName = curr.parent.name.text;
    const outerCall = curr.parent.parent;
    if ((methodName === "replace" || methodName === "replaceAll") && outerCall.arguments.length >= 2) {
      const firstArgText = outerCall.arguments[0].getText();
      if (firstArgText.includes("<")) {
        return true;
      }
    }
    curr = outerCall;
  }

  return false;
}

/**
 * 判斷該 JSON.stringify(...) 是否明確屬於非 HTML 用途（如 console.log 或 fetch body）
 */
function isNonHtmlJsonStringify(ts, callNode) {
  const parent = callNode.parent;
  if (!parent) return false;
  if (ts.isPropertyAssignment(parent)) {
    const propName = ts.isIdentifier(parent.name)
      ? parent.name.text
      : ts.isStringLiteral(parent.name)
        ? parent.name.text
        : "";
    if (propName === "body") return true;
  }
  if (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression)) {
    if (ts.isIdentifier(parent.expression.expression) && parent.expression.expression.text === "console") {
      return true;
    }
  }
  return false;
}

/**
 * 規則 B：JSON-LD `<` 字元安全逸出
 */
function planJsonLdEscapeLt(ts, filePath, content) {
  if (!content.includes("application/ld+json") || !content.includes("JSON.stringify")) {
    return [];
  }

  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, getScriptKind(ts, filePath));
  const edits = [];

  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "JSON" &&
      node.expression.name.text === "stringify"
    ) {
      const inJsonLd = isInsideJsonLdScript(ts, node);
      const isDangerousHtmlProp =
        node.parent &&
        ts.isPropertyAssignment(node.parent) &&
        ts.isIdentifier(node.parent.name) &&
        node.parent.name.text === "__html";

      if ((inJsonLd || isDangerousHtmlProp || !isNonHtmlJsonStringify(ts, node)) && !hasLtReplaceChain(ts, node)) {
        edits.push({
          start: node.getEnd(),
          end: node.getEnd(),
          replacement: ".replace(/</g, '\\\\u003c')",
          rule: "jsonld-escape-lt",
          description: "為 JSON-LD 的 JSON.stringify(...) 補齊 .replace(/</g, '\\\\u003c')",
        });
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return edits;
}

/**
 * 解析專案的外連 rel 預設值（支援 workspace-registry.json 內 externalLinkRel 字串或陣列，預設 noopener noreferrer）
 */
function resolveExternalRelTokens(project) {
  const custom = project?.externalLinkRel;
  if (Array.isArray(custom)) {
    const tokens = custom.map((t) => String(t).trim()).filter(Boolean);
    if (tokens.length > 0) return tokens;
  } else if (typeof custom === "string" && custom.trim()) {
    const tokens = custom.trim().split(/\s+/).filter(Boolean);
    if (tokens.length > 0) return tokens;
  }
  return DEFAULT_EXTERNAL_REL_TOKENS;
}

/**
 * 規則 C：外部連結 `rel` 安全屬性補齊（JSX 中帶 target="_blank" 且缺少 noopener 的 <a>）
 */
function planAnchorRelNoopener(ts, project, filePath, content) {
  if (!content.includes("_blank")) return { edits: [], warnings: [] };

  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, getScriptKind(ts, filePath));
  const edits = [];
  const warnings = [];

  const requiredTokens = resolveExternalRelTokens(project);
  const defaultRelValue = requiredTokens.join(" ");

  function checkJsxTag(openingNode) {
    if (!ts.isIdentifier(openingNode.tagName) || openingNode.tagName.text !== "a") return;

    let targetAttr = null;
    let relAttr = null;

    for (const prop of openingNode.attributes.properties) {
      if (!ts.isJsxAttribute(prop) || !ts.isIdentifier(prop.name)) continue;
      if (prop.name.text === "target") targetAttr = prop;
      if (prop.name.text === "rel") relAttr = prop;
    }

    if (!targetAttr) return;
    const targetVal = getStaticJsxStringValue(ts, targetAttr);
    if (!targetVal || targetVal.value !== "_blank") return;

    if (!relAttr) {
      const targetStartPos = targetAttr.getStart(sf);
      const lineStart = content.lastIndexOf("\n", targetStartPos);
      const targetLinePrefix = lineStart >= 0 ? content.slice(lineStart + 1, targetStartPos) : "";
      const isMultilineTag = openingNode.getText(sf).includes("\n");
      const indent = /^[ \t]+$/.test(targetLinePrefix) ? targetLinePrefix : "";

      const insertText =
        isMultilineTag && indent
          ? `\n${indent}rel="${defaultRelValue}"`
          : ` rel="${defaultRelValue}"`;

      edits.push({
        start: targetAttr.getEnd(),
        end: targetAttr.getEnd(),
        replacement: insertText,
        rule: "anchor-rel-noopener",
        description: `為 <a target="_blank"> 補齊 rel="${defaultRelValue}"`,
      });
      return;
    }

    const relVal = getStaticJsxStringValue(ts, relAttr);
    if (!relVal) {
      const { line } = sf.getLineAndCharacterOfPosition(relAttr.getStart(sf));
      warnings.push(`${filePath}:${line + 1} — <a target="_blank"> 的 rel 為動態表達式，略過自動改寫`);
      return;
    }

    const existingTokens = relVal.value.split(/\s+/).filter(Boolean);
    const existingLower = new Set(existingTokens.map((t) => t.toLowerCase()));
    if (existingLower.has("noopener")) return;

    const merged = [...existingTokens];
    for (const token of requiredTokens) {
      if (!existingLower.has(token)) {
        merged.push(token);
      }
    }
    const nextRel = merged.join(" ");
    const quote = relVal.quote === "'" ? "'" : '"';

    edits.push({
      start: relVal.node.getStart(sf),
      end: relVal.node.getEnd(),
      replacement: `${quote}${nextRel}${quote}`,
      rule: "anchor-rel-noopener",
      description: `補齊 <a target="_blank"> 缺失的 noopener -> rel=${quote}${nextRel}${quote}`,
    });
  }

  function visit(node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      checkJsxTag(node);
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return { edits, warnings };
}

/**
 * 規則 D：Next.js 基礎安全標頭補齊（next.config.ts / next.config.mjs）
 * - 確保包含完整 6 項安全標頭：
 *   X-Content-Type-Options, X-Frame-Options, Referrer-Policy, Permissions-Policy,
 *   Strict-Transport-Security, Content-Security-Policy
 * - 若檔案已自訂 Content-Security-Policy（例如更嚴格之網站專屬策略），僅檢查其存在性、絕不覆蓋
 */
function planNextConfigSecurityHeaders(ts, filePath, content) {
  const missingHeaders = BASE_SECURITY_HEADERS.filter(
    (h) => !new RegExp(`['"]${h.key}['"]`, "i").test(content)
  );
  if (missingHeaders.length === 0) {
    return { edits: [], warnings: [] };
  }

  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, getScriptKind(ts, filePath));
  const warnings = [];

  let configObj = null;
  for (const stmt of sf.statements) {
    if (ts.isExportAssignment(stmt) && ts.isObjectLiteralExpression(stmt.expression)) {
      configObj = stmt.expression;
      break;
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          ts.isObjectLiteralExpression(decl.initializer) &&
          /config/i.test(decl.name.text)
        ) {
          configObj = decl.initializer;
        }
      }
    }
  }

  if (!configObj) {
    warnings.push(`${filePath} — 無法靜態解析 NextConfig 物件字面值，略過安全標頭自動補齊`);
    return { edits: [], warnings };
  }

  const getPropName = (prop) => {
    if (!prop?.name) return "";
    if (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) return prop.name.text;
    return "";
  };

  const headersProp = configObj.properties.find((p) => getPropName(p) === "headers");

  if (!headersProp) {
    const closeBracePos = configObj.getEnd() - 1;
    const beforeClose = content.slice(0, closeBracePos);
    const trimmedBefore = beforeClose.trimEnd();
    const needsComma = configObj.properties.length > 0 && !trimmedBefore.endsWith(",");
    const headerLines = BASE_SECURITY_HEADERS.map(formatSecurityHeaderEntry).join("\n");
    const block =
      `${needsComma ? "," : ""}\n  async headers() {\n` +
      `    return [\n` +
      `      {\n` +
      `        source: '/:path*',\n` +
      `        headers: [\n` +
      `${headerLines}\n` +
      `        ],\n` +
      `      },\n` +
      `    ];\n` +
      `  },\n`;

    return {
      edits: [
        {
          start: trimmedBefore.length,
          end: closeBracePos,
          replacement: block,
          rule: "security-headers",
          description: `於 next.config 補齊 6 項基礎安全標頭（${missingHeaders.map((h) => h.key).join(", ")}）`,
        },
      ],
      warnings,
    };
  }

  let returnArray = null;
  function findReturnArray(node) {
    if (returnArray) return;
    if (ts.isReturnStatement(node) && node.expression && ts.isArrayLiteralExpression(node.expression)) {
      returnArray = node.expression;
      return;
    }
    ts.forEachChild(node, findReturnArray);
  }
  findReturnArray(headersProp);

  if (!returnArray) {
    warnings.push(`${filePath} — headers() 非靜態陣列回傳，略過自動補齊（缺少：${missingHeaders.map((h) => h.key).join(", ")}）`);
    return { edits: [], warnings };
  }

  let catchAllHeadersArr = null;
  for (const el of returnArray.elements) {
    if (!ts.isObjectLiteralExpression(el)) continue;
    let isCatchAll = false;
    let hArr = null;
    for (const p of el.properties) {
      const name = getPropName(p);
      if (name === "source" && ts.isPropertyAssignment(p) && ts.isStringLiteral(p.initializer)) {
        if (p.initializer.text === "/:path*") isCatchAll = true;
      }
      if (name === "headers" && ts.isPropertyAssignment(p) && ts.isArrayLiteralExpression(p.initializer)) {
        hArr = p.initializer;
      }
    }
    if (isCatchAll && hArr) {
      catchAllHeadersArr = hArr;
      break;
    }
  }

  if (catchAllHeadersArr) {
    const closeBracketPos = catchAllHeadersArr.getEnd() - 1;
    const beforeClose = content.slice(0, closeBracketPos);
    const trimmedBefore = beforeClose.trimEnd();
    const needsComma = catchAllHeadersArr.elements.length > 0 && !trimmedBefore.endsWith(",");
    const insertLines = missingHeaders.map(formatSecurityHeaderEntry).join("\n");
    return {
      edits: [
        {
          start: trimmedBefore.length,
          end: closeBracketPos,
          replacement: `${needsComma ? "," : ""}\n${insertLines}\n        `,
          rule: "security-headers",
          description: `於 source='/:path*' 補齊缺少的安全標頭（${missingHeaders.map((h) => h.key).join(", ")}）`,
        },
      ],
      warnings,
    };
  }

  const closeBracketPos = returnArray.getEnd() - 1;
  const beforeClose = content.slice(0, closeBracketPos);
  const trimmedBefore = beforeClose.trimEnd();
  const needsComma = returnArray.elements.length > 0 && !trimmedBefore.endsWith(",");
  const insertLines = missingHeaders.map(formatSecurityHeaderEntry).join("\n");
  return {
    edits: [
      {
        start: trimmedBefore.length,
        end: closeBracketPos,
        replacement:
          `${needsComma ? "," : ""}\n      {\n` +
          `        source: '/:path*',\n` +
          `        headers: [\n` +
          `${insertLines}\n` +
          `        ],\n` +
          `      },\n    `,
        rule: "security-headers",
        description: `於 headers() 附加 '/:path*' 基礎安全標頭（${missingHeaders.map((h) => h.key).join(", ")}）`,
      },
    ],
    warnings,
  };
}

/**
 * 產生精簡的行級 diff 摘要供 --dry-run 檢視
 */
function buildDiffSummary(before, after, maxHunks = 12) {
  const beforeLines = before.split(/\r?\n/);
  const afterLines = after.split(/\r?\n/);
  const lines = [];
  const maxLen = Math.max(beforeLines.length, afterLines.length);

  let i = 0;
  let j = 0;
  while ((i < beforeLines.length || j < afterLines.length) && lines.length < maxHunks * 4) {
    if (i < beforeLines.length && j < afterLines.length && beforeLines[i] === afterLines[j]) {
      i += 1;
      j += 1;
      continue;
    }

    if (j + 1 < afterLines.length && i < beforeLines.length && beforeLines[i] === afterLines[j + 1]) {
      lines.push(`  +${j + 1}: ${afterLines[j]}`);
      j += 1;
      continue;
    }
    if (j + 2 < afterLines.length && i < beforeLines.length && beforeLines[i] === afterLines[j + 2]) {
      lines.push(`  +${j + 1}: ${afterLines[j]}`);
      lines.push(`  +${j + 2}: ${afterLines[j + 1]}`);
      j += 2;
      continue;
    }

    if (i < beforeLines.length) {
      lines.push(`  -${i + 1}: ${beforeLines[i]}`);
      i += 1;
    }
    if (j < afterLines.length) {
      lines.push(`  +${j + 1}: ${afterLines[j]}`);
      j += 1;
    }

    if (i > maxLen && j > maxLen) break;
  }

  return lines;
}

/**
 * 執行專案型別檢查（npx tsc --noEmit）
 */
function runProjectTsc(projectDir) {
  const tsconfigPath = path.join(projectDir, "tsconfig.json");
  if (!fs.existsSync(tsconfigPath)) {
    return { skipped: true, ok: true, output: "無 tsconfig.json，略過 tsc 驗證" };
  }

  const localTsc = path.join(projectDir, "node_modules", ".bin", "tsc");
  const cmd = fs.existsSync(localTsc) ? localTsc : "npx";
  const args = fs.existsSync(localTsc) ? ["--noEmit"] : ["tsc", "--noEmit"];

  try {
    execFileSync(cmd, args, {
      cwd: projectDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { skipped: false, ok: true, output: "" };
  } catch (err) {
    const combined = `${err.stdout || ""}\n${err.stderr || ""}`.trim();
    return {
      skipped: false,
      ok: false,
      output: combined.split(/\r?\n/).slice(0, 15).join("\n"),
    };
  }
}

/**
 * 核心入口（可供 CLI 直接執行，也可由 check-guardrails.mjs --fix 匯入調用）
 */
export function runBaselineCodemod(options = {}) {
  const {
    apply = false,
    projectFilter = null,
    rules = ALL_RULES,
    silent = false,
  } = options;

  const summary = {
    mode: apply ? "apply" : "dry-run",
    scannedProjects: 0,
    scannedFiles: 0,
    plannedFiles: 0,
    appliedFiles: 0,
    revertedProjects: [],
    warnings: [],
    changes: [],
  };

  if (!hasWorkspaceRegistry()) {
    if (!silent) {
      console.log("[codemod-baseline] 尚未建立 workspace-registry.json（可先執行 npm run setup），本次略過掃描。");
    }
    return summary;
  }

  const { projects } = loadWorkspaceRegistry({ optional: true });
  const targetProjects = projects.filter((p) => {
    if (!p || p.tier !== "active-cloud" || p.readOnly === true) return false;
    if (projectFilter && p.name !== projectFilter) return false;
    return true;
  });

  if (projectFilter && targetProjects.length === 0) {
    throw new Error(`找不到指定的 active-cloud 專案：${projectFilter}`);
  }

  summary.scannedProjects = targetProjects.length;

  for (const project of targetProjects) {
    const projectDir = path.join(WORKSPACE_ROOT, project.name);
    if (!fs.existsSync(projectDir)) continue;

    const ts = loadTypeScript(projectDir);
    const projectEditsByFile = new Map();

    // 1) health-force-dynamic
    if (rules.has("health-force-dynamic")) {
      const healthFile = path.join(projectDir, "src", "app", "api", "health", "route.ts");
      if (fs.existsSync(healthFile)) {
        summary.scannedFiles += 1;
        const content = fs.readFileSync(healthFile, "utf8");
        const edits = planHealthForceDynamic(ts, healthFile, content);
        if (edits.length > 0) {
          projectEditsByFile.set(healthFile, { content, edits });
        }
      }
    }

    // 1b) security-headers (next.config.ts / next.config.mjs)
    if (rules.has("security-headers")) {
      for (const cfgName of ["next.config.ts", "next.config.mjs"]) {
        const cfgFile = path.join(projectDir, cfgName);
        if (!fs.existsSync(cfgFile)) continue;
        summary.scannedFiles += 1;
        const content = fs.readFileSync(cfgFile, "utf8");
        const { edits, warnings } = planNextConfigSecurityHeaders(ts, cfgFile, content);
        summary.warnings.push(...warnings);
        if (edits.length > 0) {
          projectEditsByFile.set(cfgFile, { content, edits });
        }
        break;
      }
    }

    // 2) jsonld-escape-lt & 3) anchor-rel-noopener
    const needSrcWalk = rules.has("jsonld-escape-lt") || rules.has("anchor-rel-noopener");
    if (needSrcWalk) {
      const srcDir = path.join(projectDir, "src");
      const files = walkFiles(srcDir, SOURCE_EXTENSIONS);
      for (const filePath of files) {
        summary.scannedFiles += 1;
        const content = fs.readFileSync(filePath, "utf8");
        const fileEdits = [];

        if (rules.has("jsonld-escape-lt")) {
          fileEdits.push(...planJsonLdEscapeLt(ts, filePath, content));
        }
        if (rules.has("anchor-rel-noopener") && JSX_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
          const { edits, warnings } = planAnchorRelNoopener(ts, project, filePath, content);
          fileEdits.push(...edits);
          summary.warnings.push(...warnings);
        }

        if (fileEdits.length > 0) {
          const existing = projectEditsByFile.get(filePath);
          if (existing) {
            existing.edits.push(...fileEdits);
          } else {
            projectEditsByFile.set(filePath, { content, edits: fileEdits });
          }
        }
      }
    }

    if (projectEditsByFile.size === 0) continue;

    const projectBackups = new Map();
    const projectChangeRecords = [];

    for (const [filePath, { content, edits }] of projectEditsByFile.entries()) {
      const relPath = path.relative(WORKSPACE_ROOT, filePath);
      const updated = applyTextEdits(content, edits);
      if (updated === content) continue;

      summary.plannedFiles += 1;
      const diffLines = buildDiffSummary(content, updated);
      const record = {
        project: project.name,
        filePath: relPath,
        rules: [...new Set(edits.map((e) => e.rule))],
        descriptions: edits.map((e) => e.description),
        diffLines,
        status: apply ? "applied" : "planned",
      };
      projectChangeRecords.push(record);

      if (apply) {
        projectBackups.set(filePath, content);
        fs.writeFileSync(filePath, updated, "utf8");
      }
    }

    if (apply && projectBackups.size > 0) {
      const tscResult = runProjectTsc(projectDir);
      if (!tscResult.ok) {
        for (const [filePath, originalContent] of projectBackups.entries()) {
          fs.writeFileSync(filePath, originalContent, "utf8");
        }
        for (const record of projectChangeRecords) {
          record.status = "reverted";
        }
        summary.revertedProjects.push({
          project: project.name,
          reason: tscResult.output,
        });
      } else {
        summary.appliedFiles += projectBackups.size;
      }
    }

    summary.changes.push(...projectChangeRecords);
  }

  if (!silent) {
    printSummary(summary);
  }

  return summary;
}

function printSummary(summary) {
  const modeLabel = summary.mode === "apply" ? "APPLY" : "DRY-RUN";
  console.log(
    `[codemod-baseline] (${modeLabel}) 已掃描 ${summary.scannedProjects} 個 active-cloud 專案、${summary.scannedFiles} 個原始碼檔案`
  );

  if (summary.changes.length === 0) {
    console.log("[codemod-baseline] 結果：0 筆待修項目，所有受檢專案皆符合確定性基線規範。");
  } else {
    for (const change of summary.changes) {
      console.log(
        `\n- [${change.status.toUpperCase()}] ${change.filePath} (${change.rules.join(", ")})`
      );
      for (const desc of change.descriptions) {
        console.log(`  * ${desc}`);
      }
      for (const line of change.diffLines) {
        console.log(line);
      }
    }
  }

  if (summary.warnings.length > 0) {
    console.log("\n[codemod-baseline] 注意事項（略過動態寫法，請人工確認）：");
    for (const w of summary.warnings) {
      console.log(`  - ${w}`);
    }
  }

  if (summary.revertedProjects.length > 0) {
    console.error("\n[codemod-baseline] 以下專案因 npx tsc --noEmit 驗證失敗，已自動還原所有改動：");
    for (const item of summary.revertedProjects) {
      console.error(`  - ${item.project}:\n${item.reason}`);
    }
  } else if (summary.mode === "apply" && summary.appliedFiles > 0) {
    console.log(`\n[codemod-baseline] 已成功套用並通過 tsc 驗證：${summary.appliedFiles} 個檔案。`);
  }
}

function parseCliArgs(argv) {
  let apply = false;
  let projectFilter = null;
  let rules = ALL_RULES;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") {
      apply = true;
    } else if (arg === "--dry-run") {
      apply = false;
    } else if (arg.startsWith("--project=")) {
      projectFilter = arg.slice("--project=".length).trim() || null;
    } else if (arg === "--project" && argv[i + 1]) {
      projectFilter = argv[i + 1].trim() || null;
      i += 1;
    } else if (arg.startsWith("--rule=")) {
      const list = arg
        .slice("--rule=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      rules = new Set(list.filter((r) => ALL_RULES.has(r)));
    }
  }

  return { apply, projectFilter, rules };
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  try {
    const cliOptions = parseCliArgs(process.argv.slice(2));
    const result = runBaselineCodemod(cliOptions);
    if (result.revertedProjects.length > 0) {
      process.exit(1);
    }
  } catch (err) {
    console.error(`[codemod-baseline] ERROR: ${err.message}`);
    process.exit(1);
  }
}
