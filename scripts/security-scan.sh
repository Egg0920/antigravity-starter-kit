#!/usr/bin/env bash
# ==============================================================================
# Antigravity 本地零額度靜態安全掃描腳本
# 用途：在丟給 AI 判斷前，先以本地 Regex 機械化掃描金鑰外洩、注入風險、
#       寬鬆 CORS、未受保護的寫入 API、AI 提示詞邊界與套件漏洞。
# 支援：自動偵測 ripgrep (rg)，若未安裝則自動退回使用 grep -rnIE。
# ==============================================================================
set -u

TARGET_DIR="${1:-.}"
USE_RG=0
if command -v rg >/dev/null 2>&1; then
  USE_RG=1
fi

RG_EXCLUDES=(
  --glob '!node_modules'
  --glob '!.next'
  --glob '!dist'
  --glob '!.dist*'
  --glob '!build'
  --glob '!.git'
  --glob '!.venv'
  --glob '!venv'
  --glob '!__pycache__'
  --glob '!archived'
  --glob '!logs'
  --glob '!*.lock'
  --glob '!package-lock.json'
  --glob '!.env*'
  --glob '!scripts/security-scan.sh'
)

GREP_EXCLUDES=(
  --exclude-dir=node_modules
  --exclude-dir=.next
  --exclude-dir=dist
  --exclude-dir='.dist*'
  --exclude-dir=build
  --exclude-dir=.git
  --exclude-dir=.venv
  --exclude-dir=venv
  --exclude-dir=__pycache__
  --exclude-dir=archived
  --exclude-dir=logs
  --exclude='*.lock'
  --exclude='package-lock.json'
  --exclude='.env*'
  --exclude='security-scan.sh'
)

run_scan() {
  local pattern="$1"
  if [ "$USE_RG" -eq 1 ]; then
    rg -n "${RG_EXCLUDES[@]}" "$pattern" "$TARGET_DIR" || echo "OK"
  else
    grep -rnIE "${GREP_EXCLUDES[@]}" "$pattern" "$TARGET_DIR" || echo "OK"
  fi
}

echo "掃描目標：$TARGET_DIR"
if [ "$USE_RG" -eq 1 ]; then
  echo "掃描引擎：ripgrep (rg)"
else
  echo "掃描引擎：grep -rnIE（未偵測到 rg，可選裝：brew install ripgrep）"
fi
echo ""

echo "=== [1] 硬編碼金鑰與前端敏感變數 ==="
# 注意：字元類別中將 - 置於最末端（[0-9A-Za-z_-]），以相容 macOS BSD grep
# 第 [1] 關額外排除 *.md，避免 README 範例觸發 NEXT_PUBLIC_* 誤報
PATTERN_SECRETS='(AIza[0-9A-Za-z_-]{35}|sk-[a-zA-Z0-9]{20,}|ghp_[a-zA-Z0-9]{36}|github_pat_[a-zA-Z0-9_]{22,}|AKIA[0-9A-Z]{16}|sk_live_[0-9a-zA-Z]{24}|pk_live_[0-9a-zA-Z]{24}|xox[baprs]-[0-9a-zA-Z-]+|BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY|NEXT_PUBLIC_.*(SECRET|KEY|TOKEN|PASSWORD|PRIVATE)|VITE_.*(SECRET|KEY|TOKEN|PASSWORD|PRIVATE))'
if [ "$USE_RG" -eq 1 ]; then
  rg -n "${RG_EXCLUDES[@]}" --glob '!*.md' "$PATTERN_SECRETS" "$TARGET_DIR" || echo "OK"
else
  grep -rnIE "${GREP_EXCLUDES[@]}" --exclude='*.md' "$PATTERN_SECRETS" "$TARGET_DIR" || echo "OK"
fi

echo ""
echo "=== [1b] .gitignore 版控保護檢查 ==="
if [ -f "$TARGET_DIR/.gitignore" ]; then
  HAS_ENV_WILDCARD=0
  if grep -qF '.env*' "$TARGET_DIR/.gitignore"; then
    HAS_ENV_WILDCARD=1
  fi
  for item in '.env' '.env.local' '.env.production' '*.pem' '*.key'; do
    if [ "$HAS_ENV_WILDCARD" -eq 1 ] && [ "$item" != '*.pem' ] && [ "$item" != '*.key' ]; then
      continue
    fi
    if ! grep -qF "$item" "$TARGET_DIR/.gitignore"; then
      echo "WARN (.gitignore 缺少項目): $item"
    fi
  done
  echo "檢查完成"
else
  echo "SKIP (找不到 .gitignore)"
fi

echo ""
echo "=== [2] 危險渲染 / 注入 / 指令執行 ==="
PATTERN_INJECTION='(dangerouslySetInnerHTML|v-html|innerHTML[[:space:]]*=|outerHTML[[:space:]]*=|document\.write\(|insertAdjacentHTML|eval\(|new Function\(|queryRawUnsafe|executeRawUnsafe|rejectUnauthorized:[[:space:]]*false|NODE_TLS_REJECT_UNAUTHORIZED|shell:[[:space:]]*true)'
run_scan "$PATTERN_INJECTION"

echo ""
echo "=== [3] 寬鬆 CORS 與敏感 Log ==="
PATTERN_CORS_LOG='(Access-Control-Allow-Origin.*\*|console\.log\(.*\b(token|password|passwd|secret|apiKey|api_key|cookie)\b)'
run_scan "$PATTERN_CORS_LOG"

echo ""
echo "=== [4] API POST/PUT/PATCH/DELETE 缺少驗證或限流關鍵字 ==="
list_api_files() {
  local pat='export async function (POST|PUT|PATCH|DELETE)|app\.(post|put|patch|delete)\('
  if [ "$USE_RG" -eq 1 ]; then
    rg -l "${RG_EXCLUDES[@]}" "$pat" "$TARGET_DIR" 2>/dev/null || true
  else
    grep -rlIE "${GREP_EXCLUDES[@]}" "$pat" "$TARGET_DIR" 2>/dev/null || true
  fi
}

list_api_files | while IFS= read -r file; do
  [ -z "$file" ] && continue
  if ! grep -qE '(rateLimit|limiter|throttle|turnstile|captcha|verifySession|getServerSession|isAuthorizedAdmin|timingSafeEqual|auth|session|verify|middleware)' "$file"; then
    echo "WARN (未偵測到驗證/限流關鍵字): $file"
  fi
done
echo "檢查完成"

echo ""
echo "=== [5] AI 功能邊界（間接提示詞注入關鍵字） ==="
PATTERN_AI='(systemInstruction|system_prompt|tool_choice|dangerouslyAllowBrowser)'
run_scan "$PATTERN_AI"

echo ""
echo "=== [6] 套件已知漏洞 ==="
LOCK_FOUND=0
AUDIT_FAIL_COUNT=0
AUDIT_OFFLINE_COUNT=0
AUDIT_PASS_COUNT=0

while IFS= read -r lockfile; do
  [ -z "$lockfile" ] && continue
  LOCK_FOUND=$((LOCK_FOUND + 1))
  proj_dir="$(dirname "$lockfile")"
  echo "--- 檢查套件漏洞：$proj_dir ---"

  tmp_out="$(mktemp)"
  tmp_err="$(mktemp)"
  (cd "$proj_dir" && npm audit --omit=dev --audit-level=high --json >"$tmp_out" 2>"$tmp_err")
  audit_rc=$?

  if [ "$audit_rc" -eq 0 ]; then
    AUDIT_PASS_COUNT=$((AUDIT_PASS_COUNT + 1))
    echo "PASS: $proj_dir 無 High/Critical 生產依賴漏洞"
  else
    audit_verdict="$(node --input-type=module -e '
      import fs from "node:fs";
      import path from "node:path";
      import { pathToFileURL } from "node:url";

      const outRaw = fs.readFileSync(process.argv[1], "utf8").trim();
      const errRaw = fs.readFileSync(process.argv[2], "utf8").trim();
      const projDir = path.resolve(process.argv[3]);
      const runnerPath = path.resolve("scripts/monthly-audit-runner.mjs");
      const combined = `${outRaw}\n${errRaw}`;
      const offlineRe = /(ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|fetch failed|audit endpoint returned an error|network|socket hang up)/i;
      try {
        const parsed = outRaw ? JSON.parse(outRaw) : null;
        if (parsed && parsed.error) {
          const code = String(parsed.error.code || "");
          const summary = String(parsed.error.summary || "");
          console.log(`OFFLINE|${code || "AUDIT_ERROR"}: ${summary.slice(0, 120)}`);
          process.exit(0);
        }
        if (parsed && fs.existsSync(runnerPath)) {
          const mod = await import(pathToFileURL(runnerPath).href);
          if (typeof mod.loadProjectAllowlist === "function" && typeof mod.evaluateProjectAudit === "function") {
            const allowlist = mod.loadProjectAllowlist(projDir);
            const evalRes = mod.evaluateProjectAudit(path.basename(projDir), parsed, allowlist);
            if (evalRes.status === "pass") {
              console.log("ALLOW|無未豁免生產依賴漏洞");
              process.exit(0);
            }
            if (evalRes.status === "exempted") {
              console.log(`ALLOW|已審查限期豁免 ${evalRes.exemptedCount || 0} 筆（最近到期 ${evalRes.nearestExpiry || "N/A"}）`);
              process.exit(0);
            }
            console.log(`VULN|${evalRes.reason || "存在未豁免 High/Critical 漏洞"}`);
            process.exit(0);
          }
        }
        const meta = parsed?.metadata?.vulnerabilities;
        if (meta && typeof meta === "object") {
          const high = Number(meta.high || 0);
          const critical = Number(meta.critical || 0);
          if (high > 0 || critical > 0) {
            console.log(`VULN|critical=${critical}, high=${high}`);
            process.exit(0);
          }
        }
      } catch {}
      if (offlineRe.test(combined) || !outRaw) {
        console.log(`OFFLINE|${(errRaw || outRaw || "無法連線 npm Registry").split("\n")[0].slice(0, 120)}`);
      } else {
        console.log("VULN|npm audit 非 0 退出且存在未解析漏洞輸出");
      }
    ' "$tmp_out" "$tmp_err" "$proj_dir")"

    case "$audit_verdict" in
      ALLOW\|*)
        AUDIT_PASS_COUNT=$((AUDIT_PASS_COUNT + 1))
        echo "PASS: $proj_dir (${audit_verdict#ALLOW|})"
        ;;
      VULN\|*)
        AUDIT_FAIL_COUNT=$((AUDIT_FAIL_COUNT + 1))
        echo "FAIL: $proj_dir 檢出未豁免 High/Critical 漏洞 (${audit_verdict#VULN|})"
        ;;
      *)
        AUDIT_OFFLINE_COUNT=$((AUDIT_OFFLINE_COUNT + 1))
        echo "WARN_OFFLINE: AUDIT_SKIPPED ($proj_dir — ${audit_verdict#OFFLINE|})"
        ;;
    esac
  fi

  rm -f "$tmp_out" "$tmp_err"
done < <(
  find "$TARGET_DIR" -maxdepth 3 -name 'package-lock.json' \
    -not -path '*/node_modules/*' \
    -not -path '*/archived/*' \
    -not -path '*/.next/*' \
    -not -path '*/.dist*/*' 2>/dev/null | sort
)

echo ""
if [ "$LOCK_FOUND" -eq 0 ]; then
  echo "SKIP: 未找到可掃描的 package-lock.json"
elif [ "$AUDIT_FAIL_COUNT" -gt 0 ]; then
  echo "FAIL: 套件漏洞掃描發現 ${AUDIT_FAIL_COUNT} 個專案存在 High/Critical 漏洞（通過 ${AUDIT_PASS_COUNT}、離線略過 ${AUDIT_OFFLINE_COUNT}）"
  exit 1
elif [ "$AUDIT_OFFLINE_COUNT" -gt 0 ]; then
  echo "WARN_OFFLINE: AUDIT_SKIPPED（共 ${AUDIT_OFFLINE_COUNT}/${LOCK_FOUND} 個專案因無外網或 Registry 連線失敗略過掃描，不視為全綠 PASS）"
else
  echo "PASS: 共 ${AUDIT_PASS_COUNT}/${LOCK_FOUND} 個專案無 High/Critical 已知漏洞"
fi
