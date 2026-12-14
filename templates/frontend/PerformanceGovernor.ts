'use client';

/**
 * 裝置效能分級與動態 FPS 自適應降級控制器（PerformanceGovernor）
 * 遵守 docs/rules/FRONTEND_PERF_BUDGET.md：
 * - 三檔品質分級：high / balanced / lite（lite 等同規範中的 low 檔位）
 * - 初始硬體偵測：deviceMemory <= 4GB 或 prefers-reduced-motion 自動啟用 lite
 * - 動態 FPS 監控：連續兩個視窗低於 45 FPS（或嚴重掉幀 < 30 FPS）自動平滑降檔
 * - DPR 上限嚴格鎖定：Math.min(window.devicePixelRatio || 1, profile.maxDpr)，最高不超過 2
 */

import { useEffect, useState } from 'react';

export type QualityTier = 'high' | 'balanced' | 'lite';

export interface QualityProfile {
  tier: QualityTier;
  /** Canvas / WebGL 像素比上限（絕對不超過 2） */
  maxDpr: number;
  /** 粒子數與生成速率縮放倍率（lite 減半以下） */
  particleScale: number;
  /** Canvas shadowBlur 縮放倍率（lite 為 0 完全停用） */
  shadowBlurScale: number;
  /** 是否啟用 SVG 動態模糊濾鏡 */
  enableMotionBlur: boolean;
  /** 是否啟用全螢幕 backdrop-blur */
  enableBackdropBlur: boolean;
  /** 是否啟用大獎旋轉放射光芒（Sunburst ADD 混合） */
  enableSunburst: boolean;
  /** 是否啟用高頻折線電弧特效 */
  enableElectricArcs: boolean;
  /** 是否啟用 3D 場景即時陰影與反鋸齒 */
  enable3DShadows: boolean;
  /** 粒子是否使用徑向漸層（lite 改純色避免每幀建立 Gradient） */
  enableCoinGradient: boolean;
}

export const QUALITY_PROFILES: Record<QualityTier, QualityProfile> = {
  high: {
    tier: 'high',
    maxDpr: 2,
    particleScale: 1,
    shadowBlurScale: 1,
    enableMotionBlur: true,
    enableBackdropBlur: true,
    enableSunburst: true,
    enableElectricArcs: true,
    enable3DShadows: true,
    enableCoinGradient: true,
  },
  balanced: {
    tier: 'balanced',
    maxDpr: 1.5,
    particleScale: 0.65,
    shadowBlurScale: 0.5,
    enableMotionBlur: true,
    enableBackdropBlur: true,
    enableSunburst: true,
    enableElectricArcs: true,
    enable3DShadows: true,
    enableCoinGradient: true,
  },
  lite: {
    tier: 'lite',
    maxDpr: 1.25,
    particleScale: 0.45,
    shadowBlurScale: 0,
    enableMotionBlur: false,
    enableBackdropBlur: false,
    enableSunburst: false,
    enableElectricArcs: false,
    enable3DShadows: false,
    enableCoinGradient: false,
  },
};

type QualityListener = (profile: QualityProfile) => void;

const TIER_ORDER: readonly QualityTier[] = ['lite', 'balanced', 'high'];

interface NavigatorWithMemory extends Navigator {
  deviceMemory?: number;
}

function detectHardwareCeiling(): QualityTier {
  if (typeof window === 'undefined') return 'high';

  try {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      return 'lite';
    }
  } catch {
    // ignore
  }

  const nav = navigator as NavigatorWithMemory;
  const mem = typeof nav.deviceMemory === 'number' ? nav.deviceMemory : undefined;
  const cores = typeof nav.hardwareConcurrency === 'number' ? nav.hardwareConcurrency : undefined;

  // 裝置記憶體 <= 4GB 直接鎖定 lite 檔位（2021 年後入門／中階機記憶體保護）
  if (mem !== undefined && mem <= 4) {
    return 'lite';
  }
  if (cores !== undefined && cores <= 2) {
    return 'lite';
  }
  if (cores !== undefined && cores <= 4) {
    return 'balanced';
  }
  return 'high';
}

class AdaptivePerformanceGovernor {
  private ceilingTier: QualityTier = 'high';
  private currentTier: QualityTier = 'high';
  private manualTier: QualityTier | null = null;
  private initialized = false;

  private listeners = new Set<QualityListener>();

  // 滑動視窗 FPS 採樣狀態（零陣列分配、零 GC）
  private windowStartMs = 0;
  private lastFrameMs = 0;
  private frameCount = 0;
  private lowFpsStreak = 0;
  private highFpsStreak = 0;
  private latestFps = 60;

  // 即時渲染 Draw Call / 2D 批次繪製監測數據（供 ?debug=perf 疊層與自動化驗收讀取）
  private latestDrawCalls = 0;
  private latestTriangles = 0;
  private latestRendererLabel = '2D/DOM';
  private lastMetricsUpdatedAt = 0;

  private ensureInit(): void {
    if (this.initialized || typeof window === 'undefined') return;
    this.initialized = true;
    this.ceilingTier = detectHardwareCeiling();
    this.currentTier = this.manualTier ?? this.ceilingTier;
  }

  public getTier(): QualityTier {
    this.ensureInit();
    return this.manualTier ?? this.currentTier;
  }

  public getProfile(): QualityProfile {
    return QUALITY_PROFILES[this.getTier()];
  }

  public getEffectiveDpr(): number {
    if (typeof window === 'undefined') return 1;
    const raw = window.devicePixelRatio || 1;
    return Math.min(raw, this.getProfile().maxDpr, 2);
  }

  public getLatestFps(): number {
    return this.latestFps;
  }

  public reportRenderMetrics(metrics: {
    drawCalls: number;
    triangles?: number;
    rendererLabel?: string;
  }): void {
    this.latestDrawCalls = Math.max(0, Math.round(metrics.drawCalls));
    if (typeof metrics.triangles === 'number') {
      this.latestTriangles = Math.max(0, Math.round(metrics.triangles));
    }
    if (metrics.rendererLabel) {
      this.latestRendererLabel = metrics.rendererLabel;
    }
    this.lastMetricsUpdatedAt = Date.now();
  }

  public getRenderMetrics(): {
    fps: number;
    tier: QualityTier;
    dpr: number;
    drawCalls: number;
    triangles: number;
    rendererLabel: string;
    updatedAt: number;
  } {
    return {
      fps: this.latestFps,
      tier: this.getTier(),
      dpr: Number(this.getEffectiveDpr().toFixed(2)),
      drawCalls: this.latestDrawCalls,
      triangles: this.latestTriangles,
      rendererLabel: this.latestRendererLabel,
      updatedAt: this.lastMetricsUpdatedAt,
    };
  }

  public setManualTier(tier: QualityTier | null): void {
    this.ensureInit();
    this.manualTier = tier;
    this.lowFpsStreak = 0;
    this.highFpsStreak = 0;
    this.notify();
  }

  public subscribe(listener: QualityListener): () => void {
    this.ensureInit();
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * 由 Canvas / WebGL 主動畫迴圈每幀呼叫，統計真實 FPS 並在連續低於 45 FPS 時自動平滑降級
   */
  public recordFrame(nowMs: number): void {
    this.ensureInit();
    if (this.manualTier !== null) return;

    if (this.lastFrameMs > 0) {
      const delta = nowMs - this.lastFrameMs;
      // 略過背景切回或長暫停造成的異常單幀尖峰，避免誤判降級
      if (delta > 250 || delta <= 0) {
        this.windowStartMs = nowMs;
        this.lastFrameMs = nowMs;
        this.frameCount = 0;
        return;
      }
    }

    if (this.windowStartMs === 0) {
      this.windowStartMs = nowMs;
    }
    this.lastFrameMs = nowMs;
    this.frameCount += 1;

    const elapsed = nowMs - this.windowStartMs;
    if (elapsed < 1000 || this.frameCount < 12) {
      return;
    }

    const fps = (this.frameCount * 1000) / elapsed;
    this.latestFps = Math.round(fps);
    this.windowStartMs = nowMs;
    this.frameCount = 0;

    if (fps < 45) {
      this.lowFpsStreak += 1;
      this.highFpsStreak = 0;
      // 連續 2 個視窗 < 45 FPS，或單次嚴重掉幀 < 30 FPS 立即降一檔
      if (this.lowFpsStreak >= 2 || fps < 30) {
        this.lowFpsStreak = 0;
        this.stepDown();
      }
    } else if (fps >= 55) {
      this.highFpsStreak += 1;
      this.lowFpsStreak = 0;
      // 連續 6 秒穩定 >= 55 FPS 才嘗試緩慢回升一檔（不超過硬體上限）
      if (this.highFpsStreak >= 6) {
        this.highFpsStreak = 0;
        this.stepUp();
      }
    } else {
      this.lowFpsStreak = 0;
      this.highFpsStreak = 0;
    }
  }

  private stepDown(): void {
    const idx = TIER_ORDER.indexOf(this.currentTier);
    if (idx > 0) {
      this.currentTier = TIER_ORDER[idx - 1];
      this.notify();
    }
  }

  private stepUp(): void {
    const curIdx = TIER_ORDER.indexOf(this.currentTier);
    const maxIdx = TIER_ORDER.indexOf(this.ceilingTier);
    if (curIdx < maxIdx) {
      this.currentTier = TIER_ORDER[curIdx + 1];
      this.notify();
    }
  }

  private notify(): void {
    const profile = this.getProfile();
    this.listeners.forEach((fn) => {
      try {
        fn(profile);
      } catch {
        // 避免單一訂閱者錯誤中斷其他渲染器同步
      }
    });
  }
}

export const performanceGovernor = new AdaptivePerformanceGovernor();

/**
 * 供 React 視覺特效覆蓋層訂閱當前自適應品質檔位
 */
export function useQualityProfile(): QualityProfile {
  const [profile, setProfile] = useState<QualityProfile>(() => QUALITY_PROFILES.high);

  useEffect(() => {
    setProfile(performanceGovernor.getProfile());
    return performanceGovernor.subscribe((next) => {
      setProfile(next);
    });
  }, []);

  return profile;
}
