import crypto from 'node:crypto';

export const DEFAULT_MAX_ERROR_CHARS = 1500;

/** 判斷是否為框架／套件內部冗餘堆疊行 */
const FRAMEWORK_STACK_LINE_RE =
  /(?:node_modules[/\\]|node:internal[/\\]|webpack-internal:\/\/|next[/\\]dist[/\\]|\.next[/\\](?:server|static)[/\\]|internal[/\\]process[/\\]task_queues)/i;

/** 判斷是否為專案原始碼堆疊行（src/ 或 scripts/） */
const APP_STACK_LINE_RE = /(?:^|[\s(/\\])(?:src|scripts)[/\\][^\s):]+(?::\d+(?::\d+)?)?/i;

/** 純網路瞬斷或外部暫時性錯誤特徵 */
const TRANSIENT_NOISE_RE =
  /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|HTTP\s*(?:502|503|504)|status\s*(?:code\s*)?(?:502|503|504)|Bad\s+Gateway|Service\s+Unavailable|Gateway\s+Time-?out)\b/i;

/**
 * 環境雜訊過濾（Noise Filter）
 * 若錯誤訊息僅為純網路瞬斷或外部暫時性錯誤（符合 ECONNRESET、ETIMEDOUT、EAI_AGAIN、HTTP 502/503/504 且無專案 src/ 堆疊），
 * 回傳 true，代表應略過寫入 incident-queue.jsonl，僅留本機輕量日誌並交由自動重試處理。
 */
export function isTransientNoiseError({ message = '', stackTrace = '', errorType = '' } = {}) {
  const combined = `${message || ''}\n${stackTrace || ''}`.trim();
  if (!combined) return false;
  if (!TRANSIENT_NOISE_RE.test(combined)) return false;

  // 若堆疊中明確包含專案 src/ 程式碼，代表可能是應用程式內部呼叫邏輯問題，不視為純環境雜訊
  const hasAppSrcStack = /(?:^|[\s(/\\])src[/\\][^\s):]+/i.test(combined);
  if (hasAppSrcStack) return false;

  // 若包含程式執行期或資料庫錯誤，不過濾
  if (/\b(?:TypeError|ReferenceError|SyntaxError|SqliteError|SQLITE_)\b/i.test(combined)) {
    return false;
  }

  return true;
}

/**
 * 將動態數值正規化（時間戳、動態 Port、請求 ID、UUID、URL query string、舊疾復發與狀態前綴等），
 * 用於產生穩定的 SHA-256 指紋，避免同根因事件因動態參數或狀態字眼拆成多筆
 */
export function normalizeForFingerprint(text = '') {
  return String(text || '')
    // 剝離 [舊疾復發 #<NUM>] 重複復發標籤
    .replace(/\[舊疾復發\s*#(?:\d+|<NUM>)\]\s*/gi, '')
    // 剝離 URL query string（含動態參數），僅保留 scheme://host/path
    .replace(/(https?:\/\/[^\s?)"'<>]+)\?[^\s)"'<>]*/gi, '$1')
    // 剝離 failed / degraded 狀態前綴（例如 "(failed, " / "(degraded, " / "failed: "）
    .replace(/\b(?:failed|degraded)\s*(?:[:,]\s*)?/gi, '')
    .replace(/\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, '<TS>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<UUID>')
    .replace(/\b(?:req|request|trace|span|corr|correlation)[_-]?id\s*[:=]\s*[\w-]+/gi, '<REQ_ID>')
    .replace(/:\d{2,5}(?=[/\s?]|$)/g, ':<PORT>')
    .replace(/\b\d+\b/g, '<NUM>')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 擷取第一個專案應用程式堆疊行（src/ 或 scripts/）
 */
export function extractFirstAppStackFrame(stackTrace = '') {
  const lines = String(stackTrace || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (FRAMEWORK_STACK_LINE_RE.test(line)) continue;
    if (APP_STACK_LINE_RE.test(line)) {
      return normalizeForFingerprint(line);
    }
  }
  return '';
}

/**
 * 以 SHA-256(serviceName + normalizedErrorMessage + firstAppStackFrame) 產生穩定指紋
 */
export function computeSha256Fingerprint({ serviceName = 'unknown', message = '', stackTrace = '' } = {}) {
  const normalizedService = String(serviceName || 'unknown').trim().toLowerCase();
  const normalizedMsg = normalizeForFingerprint(message);
  const firstAppFrame = extractFirstAppStackFrame(stackTrace);
  const raw = `${normalizedService}|${normalizedMsg}|${firstAppFrame}`;
  return crypto.createHash('sha256').update(raw).digest('hex');
}

/**
 * Error Log 自動裁切器（Context Trimmer）
 * 1. 過濾掉所有 node_modules/、node:internal、Next.js / 框架內部冗餘堆疊行，完整保留專案程式碼（src/、scripts/）堆疊
 * 2. 將連續重複出現的相同日誌行折疊為 [Repeated N times]
 * 3. 單筆錯誤摘要上限控制在 maxChars（預設 1,500 字元）以內（保留頭部錯誤訊息 + 核心 src/ 堆疊 + 尾部關鍵狀態）
 */
export function trimErrorContext(rawText = '', maxChars = DEFAULT_MAX_ERROR_CHARS) {
  const input = String(rawText || '').trim();
  if (!input) return '';

  const rawLines = input.split('\n');
  const filteredLines = [];

  for (const rawLine of rawLines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    // 過濾框架／套件內部冗餘堆疊行（但若該行同時明確指向專案 src/ 或 scripts/ 則保留）
    if (FRAMEWORK_STACK_LINE_RE.test(line) && !APP_STACK_LINE_RE.test(line)) {
      continue;
    }
    filteredLines.push(line);
  }

  // 將連續重複出現的相同日誌行折疊為 [Repeated N times]
  const collapsedLines = [];
  let prevLine = null;
  let repeatCount = 0;

  const flushRepeats = () => {
    if (repeatCount > 1) {
      collapsedLines.push(`[Repeated ${repeatCount} times]`);
    }
  };

  for (const line of filteredLines) {
    if (line === prevLine) {
      repeatCount += 1;
    } else {
      flushRepeats();
      collapsedLines.push(line);
      prevLine = line;
      repeatCount = 1;
    }
  }
  flushRepeats();

  const joined = collapsedLines.join('\n').trim();
  if (joined.length <= maxChars) {
    return joined;
  }

  // 超過上限時：保留頭部錯誤類型/訊息 + 核心 src/ 堆疊 + 尾部關鍵狀態
  const headBudget = Math.floor(maxChars * 0.45);
  const tailBudget = Math.floor(maxChars * 0.25);
  const appBudget = maxChars - headBudget - tailBudget - 40;

  const head = joined.slice(0, headBudget).trimEnd();
  const tail = joined.slice(-tailBudget).trimStart();
  const appLines = collapsedLines
    .filter((l) => APP_STACK_LINE_RE.test(l))
    .join('\n')
    .slice(0, Math.max(0, appBudget))
    .trim();

  const middle = appLines ? `\n... [trimmed] ...\n${appLines}\n... [tail] ...\n` : '\n... [trimmed] ...\n';
  return `${head}${middle}${tail}`.slice(0, maxChars);
}
