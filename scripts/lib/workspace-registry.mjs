/**
 * 全工作區單一事實來源 (workspace-registry.json) 共用載入器（通用範本版）
 * - 純 Node.js ESM，零外部依賴
 * - 自動以目前工作目錄（process.cwd()）為工作區根目錄，無任何本機絕對路徑硬編碼
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const WORKSPACE_ROOT = process.cwd();
export const REGISTRY_PATH = join(WORKSPACE_ROOT, 'workspace-registry.json');

export function hasWorkspaceRegistry() {
  return existsSync(REGISTRY_PATH);
}

export function loadWorkspaceRegistry({ optional = false } = {}) {
  if (!existsSync(REGISTRY_PATH)) {
    if (optional) {
      return { projects: [] };
    }
    throw new Error(`找不到工作區註冊表: ${REGISTRY_PATH}（請先執行 npm run setup）`);
  }
  const parsed = JSON.parse(readFileSync(REGISTRY_PATH, 'utf8'));
  if (!parsed || !Array.isArray(parsed.projects)) {
    throw new Error(`工作區註冊表格式無效: ${REGISTRY_PATH}`);
  }
  return parsed;
}

export function getProjectsByTier(...tiers) {
  const { projects } = loadWorkspaceRegistry({ optional: true });
  const tierSet = new Set(tiers);
  return projects.filter((p) => tierSet.has(p.tier));
}

export function getDeployableProjects() {
  const { projects } = loadWorkspaceRegistry({ optional: true });
  return projects.filter((p) => p.tier === 'active-cloud' && !p.localReadyOnly);
}

export function getArchivedProjectNames() {
  const { projects } = loadWorkspaceRegistry({ optional: true });
  return projects.filter((p) => p.tier === 'archived' || p.readOnly === true).map((p) => p.name);
}
