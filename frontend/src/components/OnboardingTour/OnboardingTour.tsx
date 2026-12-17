/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 新手引导：Spotlight Tour（非强制使用引导）。
 *
 * 能力：
 * - 全屏半透明遮罩 + 目标元素高亮框 + 步骤气泡，三步引导用户了解核心操作
 * - 按目标元素固有 id 定位高亮，不复制功能
 * - 每步可手动「下一步」推进，也可因用户自行完成操作而自动推进（顺滑衔接）
 * - 任意步可「跳过引导」关闭；遮罩不强制拦截用户操作
 *
 * 契约：
 * - 首次使用判定由调用方完成，本组件仅负责渲染与交互
 * - 完成/跳过均经 onClose 回调通知调用方写入已引导标记并卸载
 * - 无 API 请求，不引入 AbortController 场景
 * - 全程监听 useUIStore（overlay）与 useLibraryStore（roots、scanning）推进状态，
 *   进入 Step 2 时若设置未打开则自动 openOverlay('settings')
 */
import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useUIStore } from '@/stores/ui';
import { useLibraryStore } from '@/stores/library';
import styles from './OnboardingTour.module.css';

interface OnboardingTourProps {
  onClose: () => void;
}

/** 步骤目标元素固有 id（集中声明，调用方各模块声明 id、本组件按 id 定位） */
const TARGET_IDS = {
  settings: 'sidebar-settings',
  addRoot: 'settings-add-root',
  scan: 'sidebar-scan',
} as const;

/** 气泡步骤定义 */
interface StepDef {
  targetId: string;
  title: string;
  description: string;
  primaryLabel: string;
}

const STEPS: StepDef[] = [
  {
    targetId: TARGET_IDS.settings,
    title: '第 1 步 · 设置',
    description:
      '点击左侧「设置」图标可打开设置页面，在这里管理你的漫画目录',
    primaryLabel: '下一步',
  },
  {
    targetId: TARGET_IDS.addRoot,
    title: '第 2 步 · 添加目录',
    description:
      '点击「+」按钮添加书库目录，选择你的漫画文件夹；添加完成后点右上角 ✕ 关闭设置',
    primaryLabel: '下一步',
  },
  {
    targetId: TARGET_IDS.scan,
    title: '第 3 步 · 扫描书库',
    description:
      '点击「扫描书库」，让简册扫描并找到你的漫画',
    primaryLabel: '完成引导',
  },
];

/** 高亮框相对目标元素的外扩边距 */
const HIGHLIGHT_PADDING = 6;

/**
 * 按目标元素固有 id 查询并返回其视口矩形（含 padding）。
 * 未找到时返回 null。
 */
function getHighlightRect(targetId: string): DOMRect | null {
  const el = document.getElementById(targetId);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return new DOMRect(
    r.left - HIGHLIGHT_PADDING,
    r.top - HIGHLIGHT_PADDING,
    r.width + HIGHLIGHT_PADDING * 2,
    r.height + HIGHLIGHT_PADDING * 2,
  );
}

/**
 * 根据高亮区域矩形计算气泡的 CSS 定位。
 * 优先放在高亮区右侧；空间不足则左侧；再不足则下方。
 */
function computeBubblePosition(
  rect: DOMRect,
  bubbleW: number,
): { left: number; top: number } {
  const GAP = 16;
  const vw = window.innerWidth;

  // 右侧
  if (rect.right + GAP + bubbleW <= vw) {
    return { left: rect.right + GAP, top: rect.top };
  }
  // 左侧
  if (rect.left - GAP - bubbleW >= 0) {
    return { left: rect.left - GAP - bubbleW, top: rect.top };
  }
  // 下方居中
  return {
    left: Math.max(8, Math.min(rect.left, vw - bubbleW - 8)),
    top: rect.bottom + GAP,
  };
}

export function OnboardingTour({ onClose }: OnboardingTourProps) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const overlay = useUIStore((s) => s.overlay);
  const openOverlay = useUIStore((s) => s.openOverlay);
  const closeOverlay = useUIStore((s) => s.closeOverlay);
  const scanning = useLibraryStore((s) => s.scanning);

  // 用 ref 追踪 roots 长度变化（用于 Step 2 自动推进）
  const rootsLenRef = useRef(useLibraryStore.getState().roots.length);
  const stepRef = useRef(step);
  const initialRootsRef = useRef(useLibraryStore.getState().roots.length);

  // 同步 stepRef（供 zustand 订阅回调读取最新步骤）
  useEffect(() => {
    stepRef.current = step;
  }, [step]);

  // 订阅 zustand：roots 与 overlay 变化时更新 ref 并触发自动推进
  useEffect(() => {
    const unsubLibrary = useLibraryStore.subscribe((state) => {
      rootsLenRef.current = state.roots.length;
    });

    const unsubUI = useUIStore.subscribe((state) => {
      const s = stepRef.current;

      // Step 1 → 2：用户自行打开设置
      if (s === 1 && state.overlay === 'settings') {
        setStep(2);
      }

      // Step 2 → 3：设置关闭且有新增目录
      if (
        s === 2 &&
        state.overlay === null &&
        rootsLenRef.current > initialRootsRef.current
      ) {
        setStep(3);
      }
    });

    return () => {
      unsubLibrary();
      unsubUI();
    };
  }, []);

  // Step 3 自动完成：用户点了扫描
  useEffect(() => {
    if (step === 3 && scanning) {
      onClose();
    }
  }, [step, scanning, onClose]);

  // 进入 Step 2 时，若设置未打开则自动打开
  useEffect(() => {
    if (step === 2 && overlay !== 'settings') {
      openOverlay('settings');
    }
  }, [step, overlay, openOverlay]);

  // 进入 Step 3 时，若设置仍打开则关闭
  useEffect(() => {
    if (step === 3 && overlay !== null) {
      closeOverlay();
    }
  }, [step, overlay, closeOverlay]);

  /** 下一步 / 完成引导 */
  const handlePrimary = useCallback(() => {
    if (step === 1) setStep(2);
    else if (step === 2) setStep(3);
    else onClose();
  }, [step, onClose]);

  /** 跳过引导 */
  const handleSkip = useCallback(() => {
    onClose();
  }, [onClose]);

  const current = STEPS[step - 1]!;

  return (
    <div className={styles.overlay} data-testid="onboarding-tour">
      <StepContent
        step={step}
        current={current}
        onPrimary={handlePrimary}
        onSkip={handleSkip}
      />
    </div>
  );
}

/* ---------- 内部：步骤内容（包含高亮定位逻辑） ---------- */

interface StepContentProps {
  step: 1 | 2 | 3;
  current: StepDef;
  onPrimary: () => void;
  onSkip: () => void;
}

function StepContent({ step, current, onPrimary, onSkip }: StepContentProps) {
  const [rect, setRect] = useState<DOMRect | null>(null);
  const [bubbleSize, setBubbleSize] = useState({ w: 300, h: 200 });
  const bubbleRef = useRef<HTMLDivElement>(null);

  // 测量 / 重算高亮矩形
  const recalc = useCallback(() => {
    setRect(getHighlightRect(current.targetId));
  }, [current.targetId]);

  useEffect(() => {
    // 延迟两帧确保 DOM 已更新（进入 Step 2 时设置 overlay 在本帧渲染，目标按钮需等其出现）
    let raf1 = 0;
    let raf2 = 0;
    const schedule = () => {
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(recalc);
      });
    };
    schedule();
    window.addEventListener('resize', schedule);
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      window.removeEventListener('resize', schedule);
    };
  }, [recalc]);

  // 气泡测量
  useEffect(() => {
    if (bubbleRef.current) {
      const { width, height } = bubbleRef.current.getBoundingClientRect();
      if (width > 0 && height > 0) {
        setBubbleSize({ w: width, h: height });
      }
    }
  }, [current.targetId, step]);

  const bubblePos = useMemo(() => {
    if (!rect) return { left: 0, top: 0 };
    return computeBubblePosition(rect, bubbleSize.w);
  }, [rect, bubbleSize]);

  // 未找到目标元素时的回退定位（居中）
  const fallback = !rect;

  return (
    <>
      {/* 高亮框 */}
      {rect && (
        <div
          className={styles.highlight}
          style={{
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
          }}
          data-testid="highlight-box"
        />
      )}

      {/* 步骤气泡 */}
      <div
        ref={bubbleRef}
        className={`${styles.bubble}${fallback ? ` ${styles.bubbleCenter}` : ''}`}
        style={fallback ? {} : { left: bubblePos.left, top: bubblePos.top }}
        role="dialog"
        aria-label={`引导步骤 ${step}：${current.title}`}
        data-testid="tour-bubble"
      >
        <p className={styles.description}>{current.description}</p>
        <div className={styles.actions}>
          <button
            className={styles.primaryBtn}
            onClick={onPrimary}
            data-testid="tour-primary-btn"
          >
            {current.primaryLabel}
          </button>
          <button
            className={styles.skipBtn}
            onClick={onSkip}
            data-testid="tour-skip-btn"
          >
            跳过引导
          </button>
        </div>
        <div className={styles.progress}>
          {STEPS.map((_, i) => (
            <span
              key={i}
              className={`${styles.dot}${i + 1 === step ? ` ${styles.dotActive}` : ''}`}
            />
          ))}
        </div>
      </div>
    </>
  );
}
