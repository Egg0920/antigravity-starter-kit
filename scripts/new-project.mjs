#!/usr/bin/env node
/**
 * 零 Token 一鍵開新專案腳手架 CLI
 *
 * 用法：
 *   npm run new:project -- <project-name> --port=<port>
 *   npm run new:project -- --dry-run demo-check --port=3099
 *
 * 功能：
 * - 自動建立符合效能、錯誤邊界、反爬蟲、合規與技術 SEO 基線的 Next.js 15 專案骨架
 * - 自動登記至工作區 workspace-registry.json（預設 tier: "active-local"）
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
  npm run new:project -- <project-name> --port=<port> [--dry-run] [--description="專案簡介"]

參數說明：
  <project-name>   小寫英文、數字與連字號組成（例如 my-new-app）
  --port=<port>    本機開發伺服器 Port（1024–65535，預設 3020）
  --dry-run        僅預覽將建立的檔案與註冊項目，不寫入磁碟
  --description=   選填，寫入 workspace-registry.json 的專案說明
`);
}

function parseArgs(argv) {
  let projectName = '';
  let port = 3020;
  let dryRun = false;
  let description = '';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg.startsWith('--port=')) {
      port = Number(arg.slice('--port='.length));
    } else if (arg === '--port' && argv[i + 1]) {
      port = Number(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--description=')) {
      description = arg.slice('--description='.length).trim();
    } else if (!arg.startsWith('-') && !projectName) {
      projectName = arg.trim();
    } else {
      console.error(`❌ 無法辨識的參數：${arg}`);
      printUsage();
      process.exit(1);
    }
  }

  return { projectName, port, dryRun, description };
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
          zod: '^3.24.0',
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
];

const nextConfig: NextConfig = {
  output: 'standalone',
  productionBrowserSourceMaps: false,
  poweredByHeader: false,
  outputFileTracingExcludes: {
    '*': ['node_modules/@swc/core-*', 'node_modules/esbuild/**', 'node_modules/webpack/**'],
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: securityHeaders,
      },
    ];
  },
};

export default nextConfig;
`,

    'src/middleware.ts': `import { NextRequest, NextResponse } from 'next/server';

/**
 * 基礎反爬蟲防扒站中介層
 * - 放行靜態資源、正規搜尋引擎與合法壓測標頭（x-smoke-test-key）
 * - 攔截空 User-Agent、已知批量扒站工具與蜜罐陷阱路由
 * - 單 IP 滑動視窗速率保護（600 req/min）
 */
const HONEYPOT_PATH = '/api/internal/archive-export';
const HONEYPOT_BAN_MS = 60 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 600;

const ALLOWED_SEARCH_BOT_RE = /\\b(googlebot|bingbot|adsbot-google|mediapartners-google)\\b/i;
const BLOCKED_SCRAPER_UA_RE =
  /(httrack|webcopier|offline explorer|scrapy|python-requests|go-http-client|teleport|sitesucker|wget|libwww-perl|masscan|sqlmap|nikto|zgrab)/i;

const honeypotBlockedIps = new Map<string, number>();
const ipRequestTimestamps = new Map<string, number[]>();

function getClientIp(request: NextRequest): string {
  const xff = request.headers.get('x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first;
  }
  return request.headers.get('x-real-ip')?.trim() || '127.0.0.1';
}

function hasValidSmokeTestKey(request: NextRequest): boolean {
  const expected = process.env.SMOKE_TEST_SECRET?.trim();
  if (!expected) return false;
  return request.headers.get('x-smoke-test-key')?.trim() === expected;
}

function isRateLimited(ip: string, now: number): boolean {
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  const active = (ipRequestTimestamps.get(ip) ?? []).filter((ts) => ts > cutoff);
  if (active.length >= RATE_LIMIT_MAX_REQUESTS) {
    ipRequestTimestamps.set(ip, active);
    return true;
  }
  active.push(now);
  ipRequestTimestamps.set(ip, active);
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
    pathname === '/favicon.ico'
  ) {
    return NextResponse.next();
  }
  if (hasValidSmokeTestKey(request)) {
    return NextResponse.next();
  }

  const now = Date.now();
  const clientIp = getClientIp(request);

  if (pathname === HONEYPOT_PATH || pathname.startsWith(\`\${HONEYPOT_PATH}/\`)) {
    honeypotBlockedIps.set(clientIp, now + HONEYPOT_BAN_MS);
    return forbiddenResponse('honeypot_triggered');
  }

  const bannedUntil = honeypotBlockedIps.get(clientIp);
  if (bannedUntil && bannedUntil > now) {
    return forbiddenResponse('ip_temporarily_blocked');
  }

  const ua = request.headers.get('user-agent')?.trim() ?? '';
  if (ALLOWED_SEARCH_BOT_RE.test(ua)) {
    return NextResponse.next();
  }
  if (ua.length === 0 || BLOCKED_SCRAPER_UA_RE.test(ua)) {
    return forbiddenResponse('blocked_user_agent');
  }
  if (isRateLimited(clientIp, now)) {
    return new NextResponse(JSON.stringify({ error: 'Too Many Requests' }), {
      status: 429,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': '60' },
    });
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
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

    'src/app/layout.tsx': `import type { Metadata } from 'next';
import Link from 'next/link';
import './globals.css';

const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:${port}';

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  title: '${title}',
  description: '${title} 官方網站與服務入口',
  alternates: { canonical: '/' },
  openGraph: {
    title: '${title}',
    description: '${title} 官方網站與服務入口',
    type: 'website',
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
              <Link href="/privacy" className="hover:text-slate-200">
                隱私權政策
              </Link>
              <Link href="/terms" className="hover:text-slate-200">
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
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      <h1 className="text-3xl font-bold tracking-tight text-white">${title}</h1>
      <p className="text-sm leading-relaxed text-slate-300">
        本專案已自動整合安全標頭、反爬蟲中介層、錯誤邊界、技術 SEO 與合規條款骨架，可直接開始開發核心業務。
      </p>
    </main>
  );
}
`,

    'src/app/api/health/route.ts': `import { NextResponse } from 'next/server';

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
          className="rounded-lg bg-slate-200 px-4 py-2 text-xs font-semibold text-slate-900 hover:bg-white"
        >
          重新載入
        </button>
        <Link
          href="/"
          className="rounded-lg border border-white/15 px-4 py-2 text-xs font-semibold text-slate-200 hover:bg-white/5"
        >
          返回首頁
        </Link>
      </div>
    </main>
  );
}
`,

    'src/app/global-error.tsx': `'use client';

export default function GlobalError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="zh-Hant">
      <body className="flex min-h-screen items-center justify-center bg-[#0b1020] px-6 text-center text-slate-100">
        <div className="max-w-md space-y-4">
          <h1 className="text-xl font-bold">系統暫時無法回應</h1>
          <p className="text-sm text-slate-400">
            請稍後重新載入頁面；我們不會對外顯示內部診斷資訊。
          </p>
          <button
            type="button"
            onClick={() => reset()}
            className="rounded-lg bg-slate-200 px-4 py-2 text-xs font-semibold text-slate-900"
          >
            重新整理
          </button>
        </div>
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
        className="mt-6 rounded-lg border border-white/15 px-4 py-2 text-xs font-semibold text-slate-200 hover:bg-white/5"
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

    '.env.example': `# ${projectName} 環境變數範本（嚴禁填入真實密鑰）
NEXT_PUBLIC_SITE_URL=http://localhost:${port}
ADMIN_PASSWORD=

# 後台雙因素驗證（Telegram Bot OTP）
TELEGRAM_BOT_TOKEN=
ADMIN_TELEGRAM_CHAT_ID=

# 反爬蟲自動化壓測白名單金鑰（對應 x-smoke-test-key 標頭）
SMOKE_TEST_SECRET=

# 錯誤上報端點（選填）
INCIDENT_REPORT_URL=
INCIDENT_WEBHOOK_SECRET=
`,

    '.gitignore': `node_modules/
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
  const { projectName, port, dryRun, description } = parseArgs(process.argv.slice(2));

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

  const projectDir = path.join(WORKSPACE_ROOT, projectName);
  if (fs.existsSync(projectDir)) {
    console.error(`❌ 目標目錄已存在：${projectDir}`);
    process.exit(1);
  }

  let registry = null;
  if (fs.existsSync(REGISTRY_PATH)) {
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
    console.log('🗂️  預計寫入 workspace-registry.json 條目：');
    console.log(JSON.stringify(registryEntry, null, 2));
    console.log('✅ Dry-run 驗證通過（未對磁碟進行任何寫入）。');
    return;
  }

  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(projectDir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
  }

  if (registry && Array.isArray(registry.projects)) {
    registry.projects.push(registryEntry);
    const tmpPath = `${REGISTRY_PATH}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(registry, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, REGISTRY_PATH);
  }

  console.log(`✅ 已建立標準 Next.js 15 專案骨架：${projectDir}`);
  console.log(`✅ 已自動註冊至 workspace-registry.json（tier: active-local, port: ${port}）`);
  console.log(`\n下一步：\n  cd ${projectName} && npm install && npm run dev`);
}

main();
