#!/usr/bin/env node
/**
 * 零 Token 一鍵開新專案腳手架 CLI
 *
 * 用法：
 *   npm run new:project -- <project-name> --port=<port>
 *   npm run new:project -- --dry-run demo-check --port=3099
 *   npm run new:project -- smoke-app --port=3999 --out-dir=/tmp/ag-scaffold-smoke --no-register
 *
 * 功能：
 * - 自動建立出生即符合 90 分資安、效能、錯誤邊界、限流、合規與技術 SEO 基線的 Next.js 15 專案骨架
 * - 自動登記至工作區 workspace-registry.json（預設 tier: "active-local", localReadyOnly: true；指定 --out-dir 或 --no-register 時略過註冊）
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKSPACE_ROOT = path.resolve(__dirname, '..');
const REGISTRY_PATH = path.join(WORKSPACE_ROOT, 'workspace-registry.json');

function printUsage() {
  console.log(`
用法：
  npm run new:project -- <project-name> --port=<port> [--dry-run] [--description="專案簡介"] [--out-dir=<path>] [--no-register]

參數說明：
  <project-name>   小寫英文、數字與連字號組成（例如 my-new-app）
  --port=<port>    本機開發伺服器 Port（1024–65535，預設 3020）
  --dry-run        僅預覽將建立的檔案與註冊項目，不寫入磁碟
  --description=   選填，寫入 workspace-registry.json 的專案說明
  --out-dir=<path> 選填，指定輸出目錄（若為工作區外部路徑，自動啟用 --no-register）
  --no-register    選填，不寫入 workspace-registry.json（供暫存測試或獨立目錄使用）
`);
}

function parseArgs(argv) {
  let projectName = '';
  let port = 3020;
  let dryRun = false;
  let description = '';
  let outDir = '';
  let noRegister = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--no-register') {
      noRegister = true;
    } else if (arg.startsWith('--port=')) {
      port = Number(arg.slice('--port='.length));
    } else if (arg === '--port' && argv[i + 1]) {
      port = Number(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--description=')) {
      description = arg.slice('--description='.length).trim();
    } else if (arg.startsWith('--out-dir=')) {
      outDir = arg.slice('--out-dir='.length).trim();
    } else if (arg === '--out-dir' && argv[i + 1]) {
      outDir = argv[i + 1].trim();
      i += 1;
    } else if (!arg.startsWith('-') && !projectName) {
      projectName = arg.trim();
    } else {
      console.error(`❌ 無法辨識的參數：${arg}`);
      printUsage();
      process.exit(1);
    }
  }

  return { projectName, port, dryRun, description, outDir, noRegister };
}

function toDisplayTitle(slug) {
  return slug
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function buildSkeletonFiles(projectName, port) {
  const title = toDisplayTitle(projectName);

  return {
    'package.json': `${JSON.stringify(
      {
        name: projectName,
        version: '0.1.0',
        private: true,
        engines: {
          node: '>=22.0.0 <26.0.0',
        },
        scripts: {
          dev: `next dev -p ${port}`,
          build: 'next build',
          start: `next start -p ${port}`,
          lint: 'next lint',
          verify: `node ../scripts/verify-layered.mjs --project=${projectName}`,
          'verify:full': `node ../scripts/verify-layered.mjs --full --project=${projectName}`,
        },
        dependencies: {
          next: '^15.3.0',
          react: '^19.0.0',
          'react-dom': '^19.0.0',
          zod: '^4.6.6',
        },
        devDependencies: {
          '@types/node': '^22.0.0',
          '@types/react': '^19.0.0',
          '@types/react-dom': '^19.0.0',
          eslint: '^9.0.0',
          'eslint-config-next': '^15.3.0',
          tailwindcss: '^3.4.17',
          typescript: '^5.7.0',
        },
      },
      null,
      2
    )}\n`,

    'tsconfig.json': `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          lib: ['dom', 'dom.iterable', 'esnext'],
          allowJs: true,
          skipLibCheck: true,
          strict: true,
          noEmit: true,
          esModuleInterop: true,
          module: 'esnext',
          moduleResolution: 'bundler',
          resolveJsonModule: true,
          isolatedModules: true,
          jsx: 'preserve',
          incremental: true,
          plugins: [{ name: 'next' }],
          paths: { '@/*': ['./src/*'] },
        },
        include: ['next-env.d.ts', '**/*.ts', '**/*.tsx', '.next/types/**/*.ts'],
        exclude: ['node_modules'],
      },
      null,
      2
    )}\n`,

    'next.config.ts': `import type { NextConfig } from 'next';

const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
  { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
  {
    key: 'Content-Security-Policy',
    value: "object-src 'none'; base-uri 'self'; frame-ancestors 'self'",
  },
];

const nextConfig: NextConfig = {
  output: 'standalone',
  reactStrictMode: true,
  compress: true,
  poweredByHeader: false,
  productionBrowserSourceMaps: false,
  outputFileTracingExcludes: {
    '*': ['node_modules/@swc/core-*', 'node_modules/esbuild/**', 'node_modules/webpack/**'],
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: securityHeaders,
      },
    ];
  },
};

export default nextConfig;
`,

    'Dockerfile': `FROM node:24-slim AS base

FROM base AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM base AS builder
WORKDIR /app
ENV DOCKER_BUILD=1
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM base AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=${port}
ENV HOSTNAME=0.0.0.0
# Cloud Run 掛載 Cloud Storage FUSE 時，需使用 DELETE 模式避免 WAL shared-memory 衝突
ENV SQLITE_JOURNAL_MODE=DELETE

RUN mkdir -p /app/data && chown -R node:node /app

COPY --chown=node:node --from=builder /app/public ./public
COPY --chown=node:node --from=builder /app/.next/standalone ./
COPY --chown=node:node --from=builder /app/.next/static ./.next/static

USER node
EXPOSE ${port}
CMD ["node", "server.js"]
`,

    'src/middleware.ts': `import { NextRequest, NextResponse } from 'next/server';

/**
 * 多層反爬蟲防扒站中介層（Anti-Scraping Middleware）
 *
 * 防護層級：
 * 1. 靜態資源、健康檢查與壓測白名單（x-smoke-test-key，常數時間比對）直接放行。
 * 2. TRUSTED_PROXY_HOPS（預設 1）最右側可信 Proxy IP 解析；正式環境停用可偽造的 x-real-ip fallback。
 * 3. 蜜罐陷阱路由（/api/internal/archive-export）：踩中即封鎖該 IP 1 小時。
 * 4. 7 大 AI 搜尋爬蟲與主流搜尋引擎白名單僅豁免非 /api/ 之 GET/HEAD 頁面路由（嚴守 !isApiPath && isReadMethod）。
 * 5. 攔截空 User-Agent 與已知批量扒站工具回傳 403。
 * 6. 單 IP 滑動視窗速率保護（600 req/min），記憶體 buckets 具備過期清理與 FIFO 驅逐上限。
 *    （註：寫入型敏感端點請改呼叫 src/lib/rateLimit.ts 之 checkPersistentRateLimit 落地 SQLite 持久化限流。）
 */
const HONEYPOT_PATH = '/api/internal/archive-export';
const HONEYPOT_BAN_MS = 60 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 600;
const MAX_HONEYPOT_BUCKETS = 1000;
const MAX_RATE_BUCKETS = 2000;

const ALLOWED_SEARCH_BOT_RE =
  /\\b(googlebot|bingbot|adsbot-google|mediapartners-google|oai-searchbot|gptbot|chatgpt-user|perplexitybot|google-extended|claudebot|applebot-extended)\\b/i;
const BLOCKED_SCRAPER_UA_RE =
  /(httrack|webcopier|offline explorer|scrapy|python-requests|go-http-client|teleport|sitesucker|wget|libwww-perl|masscan|sqlmap|nikto|zgrab)/i;

const honeypotBlockedIps = new Map<string, number>();
const buckets = new Map<string, number[]>();

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function getTrustedProxyHops(): number {
  const parsed = Number.parseInt(process.env.TRUSTED_PROXY_HOPS ?? '1', 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
}

function getClientIp(request: NextRequest): string {
  const xff = request.headers.get('x-forwarded-for');
  if (xff) {
    const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length > 0) {
      const hops = getTrustedProxyHops();
      const candidate = parts[Math.max(0, parts.length - hops)];
      if (candidate && candidate.length <= 64) return candidate;
    }
  }
  if (process.env.NODE_ENV !== 'production') {
    const realIp = request.headers.get('x-real-ip')?.trim();
    if (realIp && realIp.length <= 64) return realIp;
  }
  return '127.0.0.1';
}

function hasValidSmokeTestKey(request: NextRequest): boolean {
  const provided = request.headers.get('x-smoke-test-key')?.trim();
  const expected = process.env.SMOKE_TEST_SECRET?.trim();
  if (!provided || !expected || expected.length < 16) return false;
  return constantTimeEqual(provided, expected);
}

function pruneMemoryStores(now: number): void {
  if (honeypotBlockedIps.size > MAX_HONEYPOT_BUCKETS) {
    for (const [ip, expiresAt] of honeypotBlockedIps.entries()) {
      if (expiresAt <= now) honeypotBlockedIps.delete(ip);
    }
    while (honeypotBlockedIps.size > MAX_HONEYPOT_BUCKETS) {
      const oldestKey = honeypotBlockedIps.keys().next().value;
      if (oldestKey === undefined) break;
      honeypotBlockedIps.delete(oldestKey);
    }
  }
  if (buckets.size > MAX_RATE_BUCKETS) {
    const cutoff = now - RATE_LIMIT_WINDOW_MS;
    for (const [ip, timestamps] of buckets.entries()) {
      if (timestamps.length === 0 || timestamps[timestamps.length - 1] <= cutoff) {
        buckets.delete(ip);
      }
    }
    while (buckets.size > MAX_RATE_BUCKETS) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
  }
}

function isRateLimited(ip: string, now: number): boolean {
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  const active = (buckets.get(ip) ?? []).filter((ts) => ts > cutoff);
  if (active.length >= RATE_LIMIT_MAX_REQUESTS) {
    buckets.set(ip, active);
    return true;
  }
  active.push(now);
  buckets.set(ip, active);
  return false;
}

function forbiddenResponse(reason: string): NextResponse {
  return new NextResponse(JSON.stringify({ error: 'Forbidden', reason }), {
    status: 403,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

export function middleware(request: NextRequest): NextResponse {
  const { pathname } = request.nextUrl;
  if (
    pathname.startsWith('/_next/static') ||
    pathname.startsWith('/_next/image') ||
    pathname === '/favicon.ico' ||
    pathname === '/api/health'
  ) {
    return NextResponse.next();
  }
  if (hasValidSmokeTestKey(request)) {
    return NextResponse.next();
  }

  const now = Date.now();
  pruneMemoryStores(now);
  const clientIp = getClientIp(request);

  if (pathname === HONEYPOT_PATH || pathname.startsWith(\`\${HONEYPOT_PATH}/\`)) {
    honeypotBlockedIps.set(clientIp, now + HONEYPOT_BAN_MS);
    return forbiddenResponse('honeypot_triggered');
  }

  const bannedUntil = honeypotBlockedIps.get(clientIp);
  if (bannedUntil !== undefined) {
    if (bannedUntil > now) {
      return forbiddenResponse('ip_temporarily_blocked');
    }
    honeypotBlockedIps.delete(clientIp);
  }

  const userAgent = request.headers.get('user-agent')?.trim() ?? '';
  const isApiPath = pathname.startsWith('/api/');
  const isReadMethod = request.method === 'GET' || request.method === 'HEAD';

  // 搜尋引擎與 AI 爬蟲白名單嚴守 !isApiPath && isReadMethod，防止偽造 UA 繞過 API 限流
  if (!isApiPath && isReadMethod && ALLOWED_SEARCH_BOT_RE.test(userAgent)) {
    return NextResponse.next();
  }
  if (userAgent.length === 0 || BLOCKED_SCRAPER_UA_RE.test(userAgent)) {
    return forbiddenResponse('blocked_user_agent');
  }
  if (isRateLimited(clientIp, now)) {
    return new NextResponse(
      JSON.stringify({ error: 'Too Many Requests', retryAfterSeconds: 60 }),
      {
        status: 429,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Retry-After': '60',
          'Cache-Control': 'no-store',
        },
      }
    );
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
`,

    'src/lib/rateLimit.ts': `/**
 * API 速率限制器（依來源 IP / 識別鍵分組）
 *
 * 設計基線：
 * 1. getClientIp：依 TRUSTED_PROXY_HOPS（預設 1）解析 x-forwarded-for 最右側可信代理 IP；
 *    正式環境（NODE_ENV === 'production'）嚴禁回退讀取可偽造之 x-real-ip。
 * 2. checkRateLimit：輕量級記憶體滑動視窗限流器，buckets 內建過期清理與 FIFO 驅逐上限（防 OOM）。
 * 3. checkPersistentRateLimit：寫入型敏感端點（登入、表單送出、預約、AI 呼叫等）必須落地 SQLite 持久化限流，
 *    時間戳欄位採 BIGINT（64-bit 毫秒級 Epoch）、搭配 BEGIN IMMEDIATE 防競態，並於 DB 暫時不可用時
 *    Fail-Safe 降級至記憶體 checkRateLimit，避免單點故障引發整站 500。
 */

interface Bucket {
  timestamps: number[];
  expiresAt: number;
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

/**
 * 與 node:sqlite (DatabaseSync) 及 better-sqlite3 相容之最小同步資料庫介面
 */
export interface PersistentRateLimitDb {
  exec(sql: string): unknown;
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): unknown;
  };
}

const buckets = new Map<string, Bucket>();
const MAX_BUCKETS = 2000;
const SQLITE_CLEANUP_INTERVAL_MS = 60 * 1000;
let lastSqliteCleanupAt = 0;

/**
 * SQLite 持久化限流表（時間戳採用 BIGINT 儲存 64-bit 毫秒級 Epoch）
 */
export const PERSISTENT_RATE_LIMIT_SCHEMA_SQL = \`
  CREATE TABLE IF NOT EXISTS api_rate_limits (
    bucket_key TEXT PRIMARY KEY,
    window_start BIGINT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    expires_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_api_rate_limits_expires ON api_rate_limits(expires_at);
\`;

function getTrustedProxyHops(): number {
  const parsed = Number.parseInt(process.env.TRUSTED_PROXY_HOPS ?? '1', 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
}

export function getClientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    const parts = forwarded
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      const hops = getTrustedProxyHops();
      const candidate = parts[Math.max(0, parts.length - hops)];
      if (candidate && candidate.length <= 64) return candidate;
    }
  }
  if (process.env.NODE_ENV !== 'production') {
    const realIp = request.headers.get('x-real-ip')?.trim();
    if (realIp && realIp.length <= 64) return realIp;
  }
  return 'unknown';
}

export function checkRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number
): RateLimitResult {
  const now = Date.now();
  const cutoff = now - windowMs;

  if (buckets.size > MAX_BUCKETS) {
    for (const [k, b] of buckets.entries()) {
      if (b.expiresAt <= now) {
        buckets.delete(k);
      }
    }
    // 過期清理後若仍超過上限，執行 FIFO 驅逐最舊條目
    while (buckets.size > MAX_BUCKETS) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
  }

  const bucket = buckets.get(key) || { timestamps: [], expiresAt: now + windowMs };
  bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);
  bucket.expiresAt = now + windowMs;

  if (bucket.timestamps.length >= maxRequests) {
    const oldest = bucket.timestamps[0] || now;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    buckets.set(key, bucket);
    return { allowed: false, retryAfterSeconds };
  }

  bucket.timestamps.push(now);
  buckets.set(key, bucket);
  return { allowed: true, retryAfterSeconds: 0 };
}

/**
 * 寫入型敏感端點專用 SQLite 持久化限流器
 * - 請傳入專案之 SQLite 連線實例（如 getDb()）；若尚未接通 DB 或 DB 拋錯，自動 Fail-Safe 降級至記憶體限流
 */
export function checkPersistentRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number,
  db?: PersistentRateLimitDb | null
): RateLimitResult {
  if (!db) {
    return checkRateLimit(key, maxRequests, windowMs);
  }

  const now = Date.now();
  try {
    db.exec(PERSISTENT_RATE_LIMIT_SCHEMA_SQL);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (now - lastSqliteCleanupAt >= SQLITE_CLEANUP_INTERVAL_MS) {
        lastSqliteCleanupAt = now;
        db.prepare('DELETE FROM api_rate_limits WHERE expires_at <= ?').run(now);
      }

      const row = db
        .prepare('SELECT window_start, count, expires_at FROM api_rate_limits WHERE bucket_key = ?')
        .get(key) as { window_start: number; count: number; expires_at: number } | undefined;

      if (!row || row.expires_at <= now) {
        const nextExpires = now + windowMs;
        db.prepare(
          \`INSERT INTO api_rate_limits (bucket_key, window_start, count, expires_at, updated_at)
           VALUES (?, ?, 1, ?, ?)
           ON CONFLICT(bucket_key) DO UPDATE SET
             window_start = excluded.window_start,
             count = 1,
             expires_at = excluded.expires_at,
             updated_at = excluded.updated_at\`
        ).run(key, now, nextExpires, now);
        db.exec('COMMIT');
        return { allowed: true, retryAfterSeconds: 0 };
      }

      if (row.count >= maxRequests) {
        const retryAfterSeconds = Math.max(1, Math.ceil((row.expires_at - now) / 1000));
        db.exec('COMMIT');
        return { allowed: false, retryAfterSeconds };
      }

      db.prepare('UPDATE api_rate_limits SET count = count + 1, updated_at = ? WHERE bucket_key = ?').run(
        now,
        key
      );
      db.exec('COMMIT');
      return { allowed: true, retryAfterSeconds: 0 };
    } catch (innerErr) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // 忽略回滾失敗
      }
      throw innerErr;
    }
  } catch (err) {
    console.warn('[rateLimit] SQLite 持久化限流失敗，已 Fail-Safe 降級至記憶體限流:', err);
    return checkRateLimit(key, maxRequests, windowMs);
  }
}
`,

    'src/lib/validation.ts': `import { z } from 'zod';

/**
 * Zod v4（^4.6.6）請求驗證共用輔助函式
 * - 統一採用 Zod v4 的 result.error.issues 提取錯誤（嚴禁使用 Zod v3 舊式 flatten 寫法）
 */
export function parseWithSchema<T extends z.ZodType>(
  schema: T,
  input: unknown
): { ok: true; data: z.infer<T> } | { ok: false; message: string; issues: z.core.$ZodIssue[] } {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    return {
      ok: false,
      message: firstIssue?.message || '請求參數格式不正確',
      issues: parsed.error.issues,
    };
  }
  return { ok: true, data: parsed.data };
}
`,

    'src/app/globals.css': `@tailwind base;
@tailwind components;
@tailwind utilities;

:root {
  color-scheme: dark;
}

body {
  background-color: #0b1020;
  color: #e2e8f0;
  font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
}
`,

    'src/app/layout.tsx': `import type { Metadata, Viewport } from 'next';
import Link from 'next/link';
import './globals.css';

const DEFAULT_SITE_URL = 'http://localhost:${port}';

function resolveMetadataBase(rawUrl: string): URL {
  try {
    return new URL(rawUrl);
  } catch {
    return new URL(DEFAULT_SITE_URL);
  }
}

const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || DEFAULT_SITE_URL;

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#0b1020',
};

export const metadata: Metadata = {
  metadataBase: resolveMetadataBase(siteUrl),
  title: '${title}',
  description: '${title} 官方網站與服務入口',
  alternates: { canonical: '/' },
  openGraph: {
    title: '${title}',
    description: '${title} 官方網站與服務入口',
    type: 'website',
    locale: 'zh_TW',
    url: siteUrl,
  },
  twitter: {
    card: 'summary_large_image',
    title: '${title}',
    description: '${title} 官方網站與服務入口',
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-Hant">
      <body className="min-h-screen antialiased">
        <div className="flex min-h-screen flex-col">
          <div className="flex-1">{children}</div>
          <footer className="border-t border-white/10 py-6 text-center text-xs text-slate-400">
            <div className="mx-auto flex max-w-4xl items-center justify-center gap-4 px-4">
              <span>© {new Date().getFullYear()} ${title}</span>
              <Link href="/privacy" className="inline-flex min-h-[40px] items-center hover:text-slate-200">
                隱私權政策
              </Link>
              <Link href="/terms" className="inline-flex min-h-[40px] items-center hover:text-slate-200">
                服務條款
              </Link>
            </div>
          </footer>
        </div>
      </body>
    </html>
  );
}
`,

    'src/app/page.tsx': `export default function HomePage() {
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:${port}';
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: '${title}',
    url: siteUrl,
  };

  return (
    <main className="mx-auto flex max-w-4xl flex-col gap-6 px-6 py-16">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(jsonLd).replace(/</g, '\\\\u003c'),
        }}
      />
      <h1 className="text-3xl font-bold tracking-tight text-white">${title}</h1>
      <p className="text-sm leading-relaxed text-slate-300">
        本專案已自動整合 6 項安全標頭、反爬蟲與限流基線、ChunkLoadError 護欄、技術 SEO 與合規條款骨架，可直接開始開發核心業務。
      </p>
    </main>
  );
}
`,

    'src/app/api/health/route.ts': `import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

export async function GET() {
  return NextResponse.json(
    {
      ok: true,
      service: '${projectName}',
      timestamp: new Date().toISOString(),
    },
    { status: 200, headers: { 'Cache-Control': 'no-store' } }
  );
}
`,

    'src/app/error.tsx': `'use client';

import Link from 'next/link';

export default function ErrorPage({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main className="mx-auto flex min-h-[70vh] max-w-lg flex-col items-center justify-center px-6 text-center">
      <h1 className="text-xl font-bold text-slate-100">頁面暫時發生異常</h1>
      <p className="mt-2 text-sm text-slate-400">
        系統已攔截非預期錯誤，請嘗試重新整理或返回首頁。
      </p>
      <div className="mt-6 flex gap-3">
        <button
          type="button"
          onClick={() => reset()}
          className="inline-flex min-h-[40px] items-center rounded-lg bg-slate-200 px-4 py-2 text-xs font-semibold text-slate-900 hover:bg-white"
        >
          重新載入
        </button>
        <Link
          href="/"
          className="inline-flex min-h-[40px] items-center rounded-lg border border-white/15 px-4 py-2 text-xs font-semibold text-slate-200 hover:bg-white/5"
        >
          返回首頁
        </Link>
      </div>
    </main>
  );
}
`,

    'src/app/global-error.tsx': `'use client';

import { useEffect } from 'react';

const CHUNK_RELOAD_FLAG = '__ag_chunk_reload_once';

function isChunkLoadError(err: Error | null | undefined): boolean {
  const name = String(err?.name || '');
  const msg = String(err?.message || '');
  return (
    name === 'ChunkLoadError' ||
    /ChunkLoadError|Loading chunk [\\w-]+ failed|CSS_CHUNK_LOAD_FAILED/i.test(msg)
  );
}

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('[${projectName}] Global error boundary caught:', error?.digest || 'unknown');
    if (isChunkLoadError(error)) {
      try {
        if (!window.sessionStorage.getItem(CHUNK_RELOAD_FLAG)) {
          window.sessionStorage.setItem(CHUNK_RELOAD_FLAG, '1');
          window.location.reload();
        }
      } catch {
        // 隱私模式或禁用 sessionStorage 時安全略過
      }
    }
  }, [error]);

  return (
    <html lang="zh-Hant">
      <body
        style={{
          margin: 0,
          minHeight: '100dvh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: '#0b1020',
          color: '#f4f4f5',
          fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
          padding: '24px 16px',
        }}
      >
        <main style={{ maxWidth: '420px', width: '100%', textAlign: 'center' }}>
          <h1 style={{ margin: 0, fontSize: '18px', fontWeight: 700 }}>系統暫時無法回應</h1>
          <p style={{ margin: '10px 0 0', fontSize: '14px', lineHeight: 1.6, color: '#94a3b8' }}>
            請稍後重新載入頁面；我們不會對外顯示內部診斷資訊。
          </p>
          <div style={{ marginTop: '20px', display: 'flex', justifyContent: 'center', gap: '10px' }}>
            <button
              type="button"
              onClick={() => reset()}
              style={{
                minHeight: '40px',
                padding: '8px 16px',
                borderRadius: '8px',
                border: 'none',
                backgroundColor: '#e2e8f0',
                color: '#0f172a',
                fontSize: '13px',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              重新整理
            </button>
            <a
              href="/"
              style={{
                minHeight: '40px',
                padding: '8px 16px',
                borderRadius: '8px',
                border: '1px solid rgba(255,255,255,0.2)',
                color: '#e2e8f0',
                fontSize: '13px',
                fontWeight: 600,
                textDecoration: 'none',
                display: 'inline-flex',
                alignItems: 'center',
              }}
            >
              返回首頁
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}
`,

    'src/app/not-found.tsx': `import Link from 'next/link';

export default function NotFoundPage() {
  return (
    <main className="mx-auto flex min-h-[70vh] max-w-lg flex-col items-center justify-center px-6 text-center">
      <p className="font-mono text-xs text-slate-400">404</p>
      <h1 className="mt-2 text-xl font-bold text-slate-100">找不到此頁面</h1>
      <p className="mt-2 text-sm text-slate-400">您造訪的連結可能已移除或網址輸入有誤。</p>
      <Link
        href="/"
        className="mt-6 inline-flex min-h-[40px] items-center rounded-lg border border-white/15 px-4 py-2 text-xs font-semibold text-slate-200 hover:bg-white/5"
      >
        返回首頁
      </Link>
    </main>
  );
}
`,

    'src/app/robots.ts': `import type { MetadataRoute } from 'next';

export default function robots(): MetadataRoute.Robots {
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:${port}').replace(/\\/+$/, '');
  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: ['/admin', '/api/admin/', '/api/internal/'],
      },
    ],
    sitemap: \`\${siteUrl}/sitemap.xml\`,
  };
}
`,

    'src/app/sitemap.ts': `import type { MetadataRoute } from 'next';

export default function sitemap(): MetadataRoute.Sitemap {
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:${port}').replace(/\\/+$/, '');
  const now = new Date();
  return [
    { url: \`\${siteUrl}/\`, lastModified: now, changeFrequency: 'weekly', priority: 1 },
    { url: \`\${siteUrl}/privacy\`, lastModified: now, changeFrequency: 'monthly', priority: 0.3 },
    { url: \`\${siteUrl}/terms\`, lastModified: now, changeFrequency: 'monthly', priority: 0.3 },
  ];
}
`,

    'src/app/privacy/page.tsx': `import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: '隱私權政策 · ${title}',
  alternates: { canonical: '/privacy' },
};

export default function PrivacyPage() {
  return (
    <main className="mx-auto max-w-3xl space-y-4 px-6 py-12 text-sm leading-relaxed text-slate-300">
      <h1 className="text-2xl font-bold text-white">隱私權政策</h1>
      <p>
        本服務重視您的隱私與資料最小化原則，僅於提供核心功能所必要之範圍內處理資料，不會販售您的個人識別資訊。
      </p>
      <p>
        若本服務使用瀏覽器本機儲存（LocalStorage / Cookie）保存偏好設定，您隨時可於瀏覽器設定中清除。
      </p>
    </main>
  );
}
`,

    'src/app/terms/page.tsx': `import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: '服務條款 · ${title}',
  alternates: { canonical: '/terms' },
};

export default function TermsPage() {
  return (
    <main className="mx-auto max-w-3xl space-y-4 px-6 py-12 text-sm leading-relaxed text-slate-300">
      <h1 className="text-2xl font-bold text-white">服務條款</h1>
      <p>
        使用本網站服務即代表您同意遵守相關法令與合理使用規範，禁止以自動化爬蟲或異常流量干擾系統正常運作。
      </p>
      <p>本服務保留視營運需求調整功能與條款之權利，異動內容將於本頁公告。</p>
    </main>
  );
}
`,

    'docs/overview.md': `# ${title} 專案總覽

- **專案代碼**：\`${projectName}\`
- **本機埠號**：\`${port}\`
- **健康檢查**：\`GET /api/health\`
- **架構基線**：Next.js 15 + React 19 + TypeScript + Zod v4（\`^4.6.6\`）
`,

    'docs/spec.md': `# ${title} 開發規格書

> 本文件出生即受 Git 追蹤，嚴禁加入 \`.gitignore\`。

## 1. 專案目標
- 待填寫核心業務目標。

## 2. Out of Scope（不做什麼）
- 待界定本次範圍外之項目。

## 3. 驗證標準
- \`npm run verify\`（型別與建置全過）
- \`npm run verify:full\`（壓測與跨視口 RWD／A11y 全過）
`,

    '.env.example': `# ${projectName} 環境變數範本（嚴禁填入真實密鑰）
NEXT_PUBLIC_SITE_URL=http://localhost:${port}
TRUSTED_PROXY_HOPS=1
ADMIN_PASSWORD=

# 後台雙因素驗證（Telegram Bot OTP）
TELEGRAM_BOT_TOKEN=
ADMIN_TELEGRAM_CHAT_ID=

# 反爬蟲自動化壓測白名單金鑰（對應 x-smoke-test-key 標頭，至少 16 字元）
SMOKE_TEST_SECRET=

# 錯誤上報端點（選填）
INCIDENT_REPORT_URL=
INCIDENT_WEBHOOK_SECRET=
`,

    '.gitignore': `# 規範與總覽文件必須持續受 Git 追蹤，嚴禁列入忽略清單
node_modules/
.next/
out/
.env
.env.local
*.db
*.db-wal
*.db-shm
.DS_Store
`,

    '.dockerignore': `.git
.next/cache
node_modules
docs
*.md
.env
.env.local
*.db
`,
  };
}

function main() {
  const { projectName, port, dryRun, description, outDir, noRegister } = parseArgs(process.argv.slice(2));

  if (!projectName) {
    console.error('❌ 請提供專案名稱！');
    printUsage();
    process.exit(1);
  }
  if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(projectName)) {
    console.error('❌ 專案名稱必須為小寫英數字與連字號（kebab-case，長度 2–49 字元）。');
    process.exit(1);
  }
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    console.error(`❌ Port 不合法：${port}（請輸入 1024–65535 之間的整數）`);
    process.exit(1);
  }

  const baseDir = outDir ? path.resolve(outDir) : WORKSPACE_ROOT;
  const isExternalOutDir = path.resolve(baseDir) !== path.resolve(WORKSPACE_ROOT);
  const shouldRegister = !noRegister && !isExternalOutDir;
  const projectDir = isExternalOutDir ? baseDir : path.join(baseDir, projectName);

  if (fs.existsSync(projectDir)) {
    console.error(`❌ 目標目錄已存在：${projectDir}`);
    process.exit(1);
  }

  let registry = null;
  if (shouldRegister && fs.existsSync(REGISTRY_PATH)) {
    registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
    const existingName = registry.projects?.find((p) => p.name === projectName);
    if (existingName) {
      console.error(`❌ workspace-registry.json 已存在同名專案：${projectName}`);
      process.exit(1);
    }
    const existingPort = registry.projects?.find((p) => p.port === port);
    if (existingPort) {
      console.error(
        `❌ Port ${port} 已被專案「${existingPort.name}」佔用，請更換其他 Port。`
      );
      process.exit(1);
    }
  }

  const files = buildSkeletonFiles(projectName, port);
  const registryEntry = {
    name: projectName,
    tier: 'active-local',
    runtimeType: 'nextjs',
    port,
    healthPath: '/api/health',
    cloudRunService: null,
    localReadyOnly: true,
    checks: [
      { name: 'GET /', method: 'GET', path: '/', expectStatus: 200 },
      { name: 'GET /api/health', method: 'GET', path: '/api/health', expectStatus: 200, expectJsonOk: true },
    ],
    description: description || `${toDisplayTitle(projectName)}（Next.js 15 標準骨架）`,
  };

  if (dryRun) {
    console.log(`🧪 [DRY-RUN] 新專案預覽：${projectName} (port=${port})`);
    console.log(`📁 預計建立目錄：${projectDir}`);
    console.log(`📄 預計生成檔案（共 ${Object.keys(files).length} 個）：`);
    for (const relPath of Object.keys(files)) {
      console.log(`   - ${projectName}/${relPath}`);
    }
    if (shouldRegister) {
      console.log('🗂️  預計寫入 workspace-registry.json 條目：');
      console.log(JSON.stringify(registryEntry, null, 2));
    } else {
      console.log('🗂️  已略過 workspace-registry.json 寫入（--no-register 或外部 --out-dir）。');
    }
    console.log('✅ Dry-run 驗證通過（未對磁碟進行任何寫入）。');
    return;
  }

  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(projectDir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
  }

  if (shouldRegister && registry && Array.isArray(registry.projects)) {
    registry.projects.push(registryEntry);
    const tmpPath = `${REGISTRY_PATH}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(registry, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, REGISTRY_PATH);
  }

  console.log(`✅ 已建立標準 Next.js 15 專案骨架：${projectDir}`);
  if (shouldRegister) {
    console.log(`✅ 已自動註冊至 workspace-registry.json（tier: active-local, port: ${port}）`);
  } else {
    console.log('ℹ️  未修改 workspace-registry.json（--no-register 或外部 --out-dir 模式）。');
  }
  console.log(`\n下一步：\n  cd ${projectDir} && npm install && npm run dev`);
}

main();
