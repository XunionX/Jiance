/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Routes, Route } from 'react-router-dom';
import { useEffect, useRef, useState } from 'react';
import { Sidebar } from './components/Layout/Sidebar';
import { GalleryHost } from './components/Gallery/GalleryHost';
import { ReaderView } from './components/Reader/ReaderView';
import { SettingsPage } from './components/Settings/SettingsPage';
import type { SettingsPageHandle } from './components/Settings/SettingsPage';
import { ProgressPage } from './components/Progress/ProgressPage';
import { ResetData } from './components/ResetData/ResetData';
import { MonitorBar } from './components/Monitor/MonitorBar';
import { OnboardingTour } from './components/OnboardingTour/OnboardingTour';
import './components/Monitor/registrations';
import { Overlay } from './components/Overlay/Overlay';
import { Toast } from './components/Toast/Toast';
import { ScanOverlay } from './components/ScanOverlay/ScanOverlay';
import { LabelPicker } from './components/LabelPicker/LabelPicker';
import type { LabelPickerHandle } from './components/LabelPicker/LabelPicker';
import { LabelManager } from './components/LabelManager/LabelManager';
import { FailedVolumes } from './components/FailedVolumes/FailedVolumes';
import { KeyboardHelp } from './components/KeyboardHelp';
import { CapabilityGate } from './components/CapabilityGate/CapabilityGate';
import { useLibraryStore } from './stores/library';
import { useLabelTypesStore } from './stores/labelTypes';
import { useVolumeKindsStore } from './stores/volumeKinds';
import { useScanModesStore } from './stores/scanModes';
import { useUIStore } from './stores/ui';
import { STORAGE_KEYS } from './constants';
import { HoverPanelProvider } from '@/lib/hoverVisibility';
import styles from './App.module.css';
// 应用装配：登记各显示模式的实现声明（引入即完成注册）
import '@/displayModes/reader';
import '@/displayModes/gallery';

/**
 * 能力门槛检测：动图显示依赖 WebCodecs ImageDecoder。
 * 模块级常量（浏览器能力不会在运行期变化），画廊/阅读器所有入口
 * 均经此单入口检测——不支持时整页硬拦截，不渲染任何应用内容。
 */
const IMAGE_DECODER_SUPPORTED = typeof window !== 'undefined' && 'ImageDecoder' in window;

export default function App() {
  if (!IMAGE_DECODER_SUPPORTED) {
    return <CapabilityGate />;
  }
  return <AppShell />;
}

function AppShell() {
  const fetchRoots = useLibraryStore((s) => s.fetchRoots);
  const loadLabelTypes = useLabelTypesStore((s) => s.load);
  const loadVolumeKinds = useVolumeKindsStore((s) => s.load);
  const loadScanModes = useScanModesStore((s) => s.load);
  const overlay = useUIStore((s) => s.overlay);
  const closeOverlay = useUIStore((s) => s.closeOverlay);
  const settingsRef = useRef<SettingsPageHandle>(null);
  const labelPickerRef = useRef<LabelPickerHandle>(null);
  const [showOnboarding, setShowOnboarding] = useState(false);

  // 首次使用检测：无已引导标记（STORAGE_KEYS.onboarded !== '1'）时显示新手引导，
  // 与书库根有无无关。微任务内设置，避免首帧闪现。
  useEffect(() => {
    const ac = new AbortController();
    fetchRoots(ac.signal);
    // 三个固定可选项清单（取值与显示名的唯一来源）启动逐个拉取；各接口失败独立静默降级
    loadLabelTypes(ac.signal);
    loadVolumeKinds(ac.signal);
    loadScanModes(ac.signal);
    queueMicrotask(() => {
      if (ac.signal.aborted) return;
      const onboarded = localStorage.getItem(STORAGE_KEYS.onboarded) === '1';
      setShowOnboarding(!onboarded);
    });
    return () => ac.abort();
  }, [fetchRoots, loadLabelTypes, loadVolumeKinds, loadScanModes]);

  return (
    <HoverPanelProvider>
      <div className={styles.app}>
        <MonitorBar />
        <Toast />
        <ScanOverlay />
        <Sidebar />
        <main className={styles.main}>
          <Routes>
            <Route path="/" element={<GalleryHost />} />
            <Route path="/read/:volumeId" element={<ReaderView />} />
            <Route path="/read/:volumeId/:page" element={<ReaderView />} />
          </Routes>
        </main>

        <Overlay
          open={overlay === 'settings'}
          onClose={closeOverlay}
          title="设置"
          footer={
            <button
              className={styles.saveBtn}
              onClick={() => settingsRef.current?.save()}
            >
              保存
            </button>
          }
        >
          <SettingsPage ref={settingsRef} />
        </Overlay>
        <Overlay open={overlay === 'progress'} onClose={closeOverlay} title="阅读进度">
          <ProgressPage />
        </Overlay>
        <Overlay open={overlay === 'resetData'} onClose={closeOverlay} title="重置数据">
          <ResetData />
        </Overlay>
        <Overlay
          open={overlay === 'labelPicker'}
          onClose={closeOverlay}
          title="选择标签"
          footer={
            <button
              className={styles.saveBtn}
              onClick={async () => {
                await labelPickerRef.current?.save();
                closeOverlay();
              }}
            >
              保存
            </button>
          }
        >
          <LabelPicker ref={labelPickerRef} />
        </Overlay>
        <Overlay open={overlay === 'labelManager'} onClose={closeOverlay} title="标签管理">
          <LabelManager />
        </Overlay>
        <Overlay open={overlay === 'failedVolumes'} onClose={closeOverlay} title="失败卷">
          <FailedVolumes />
        </Overlay>
        <Overlay open={overlay === 'help'} onClose={closeOverlay} title="快捷键帮助" wide>
          <KeyboardHelp />
        </Overlay>

        {showOnboarding && (
          <OnboardingTour
            onClose={() => {
              localStorage.setItem(STORAGE_KEYS.onboarded, '1');
              setShowOnboarding(false);
            }}
          />
        )}
      </div>
    </HoverPanelProvider>
  );
}
