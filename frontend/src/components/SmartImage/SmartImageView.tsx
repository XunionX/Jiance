/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 图片视图：图片本体的 React 呈现——静态图走 `<img>`、动图走 canvas，图层叠加与手动播放交互。
 *
 * 能力：
 * - 挂载取本体：按标签过滤取本体（无命中才建），订阅本体状态驱动重渲染
 * - 呈现路径：静态图渲染 `<img>`（取本体交出的字节地址），动图渲染 canvas 并把 canvas 挂接到本体
 * - 图层呈现：只在图片已加载且未冻结时呈现——按本体给出的叠放顺序逐层求值；外部图层各自包进
 *   按原图自然尺寸建盒、随显示尺寸整体缩放的宿主，内部图层（调试层、播放层、工具栏）按显示
 *   坐标呈现
 * - 加载事件：加载完成时把自然尺寸交给宿主（受控 size 属性回传），加载失败时通知宿主
 * - 手动播放：允许时点击播放层或图片内容切换播放 / 暂停；播放层是常驻命中层（已就绪动图即
 *   存在，不随播放状态消失、不受开关影响），层内播放按钮只在暂停且允许时呈现，点击能力同由
 *   开关绑定——不允许时点击由本层消费且无动作
 * - 进度呈现：播放层内进度条常显——帧推进经挂接落点直写填充宽度（不触发重渲染），进度元素
 *   挂载时补写一次当前值（冻结 → 解冻使层卸载重挂，补写覆盖）
 * - 工具栏：订阅图片模块全局运行态，写入本体的工具栏开关（与调试图层同类）；层随统一呈现门
 *   只在图片已加载且未冻结时呈现，下载按钮始终可用
 * - 卸载：只摘视图并去引用（解除 canvas 挂接、取消订阅、去一次引用），不释放本体
 *
 * 契约：
 * - 视图是本体的一次呈现：按标签过滤取到的本体在视图间共用，卸载不释放
 * - labels 与 src 生命周期内恒定：变化由宿主以 key 重挂载（新视图取新标签组或新地址的本体）
 * - ref 交出本体（`SmartImageHandle`）：播放命令、图层命令与事实读取都作用在本体上
 * - size / onLoad：图片自然大小经这对属性暴露——size 为宿主持有并回传的当前自然大小
 *   （未出图 = null，是外部图层像素坐标宿主取数的唯一真源）；onLoad 为加载完成事件
 *   （与 onError 的加载失败配对），视图挂载时若本体已就绪即当场通知一次，随事件携带自然尺寸：
 *   静态 = 图片元素自然宽高，动图 = 首帧绘制完成时的 canvas 位图尺寸
 * - 盒 = 图：图片元素恒 100% 填充宿主盒子，内部 object-fit: contain 仅作宽高比不匹配时的兜底
 * - 状态呈现一律取本体状态：加载与帧推进全由本体完成，视图只负责呈现
 * - 命中：呈现中的图层即命中层，铺满整图、按叠放顺序堆叠；点击命中最上层图层并由该层消费，
 *   不向下传递——视图根节点不承担点击，图片内容元素自行接收手动播放点击
 */
import { Fragment, forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { DownloadIcon, PlayFilledIcon } from '@/components/icons';
import { detectImageFormat } from '@/lib/animatedImage';
import { useSmartImageDebugEnabled, useSmartImageToolbarEnabled } from './service';
import {
  INTERNAL_LAYER_IDS,
  type ImageSize,
  type Labels,
  type SmartImage,
  type SmartImageHandle,
} from './SmartImage';
import { acquireImage, releaseView } from './imageManager';
import styles from './SmartImage.module.css';

/** 图片地址的稳定短哈希：定长小写十六进制，用作下载文件名的主体 */
const shortHash = (text: string): string => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
};

/** 调试层的呈现文本：调试层信息框的唯一写入格式，唯一输入为本体——身份与状态、尺寸与字节
 *  恒显，动画指标与单轮进度只对动图追加（指标取自本体的 debugMetrics，行标签、取值格式与
 *  相对顺序沿用既有五行） */
const formatDebugMetrics = (image: SmartImage): string => {
  const lines = [
    `labels: ${
      image.labels.length === 0
        ? '-'
        : image.labels.map((label) => `${label.key}=${String(label.value)}`).join(', ')
    }`,
    `kind: ${image.kind ?? '-'}`,
    `load: ${image.loadState}`,
    `size: ${
      image.naturalSize === null ? '-' : `${image.naturalSize.width} x ${image.naturalSize.height}`
    }`,
    `bytes: ${image.bytes === null ? '-' : image.bytes.byteLength}`,
  ];
  if (image.kind === 'animated') {
    const metrics = image.debugMetrics;
    lines.push(
      `decode: ${metrics.decodeMs.toFixed(1)} ms`,
      `interval: ${metrics.intervalMs.toFixed(1)} ms`,
      `frame: ${metrics.frameIndex}/${metrics.frameCount}`,
      `duration: ${metrics.durationMs.toFixed(1)} ms`,
      `state: ${metrics.playing ? 'playing' : 'paused'}`,
      `progress: ${image.playProgress.toFixed(2)}`,
    );
  }
  return lines.join('\n');
};

export interface SmartImageProps {
  /** 保管元数据：通用标签组，与 src 一起在生命周期内应保持不变，
   *  变化时宿主应重挂载（key 变化） */
  labels: Labels;
  /** 图片字节地址（经 fetch 获取字节后做动画检测）；生命周期内应保持不变，
   *  变化时宿主应重挂载（key 变化） */
  src: string;
  alt?: string;
  className?: string;
  style?: CSSProperties;
  /** 允许手动播放开关，默认 false（不传即不允许）。允许时：点击播放层或图片内容切换播放 /
   *  暂停——复用本体的播放状态驱动（首次从首帧开始、暂停后从暂停帧继续、播放 → 暂停停在
   *  当前帧），层内播放按钮只在暂停时呈现。不允许时：播放按钮不显示、点击无动作，播放层照常
   *  呈现与命中（进度条常显），点击由该层消费。仅动图响应，静态图与加载中/失败不受影响 */
  allowManualPlay?: boolean;
  /** 加载完成事件（与 onError 的加载失败配对）：静态 = 图片元素加载完成，动图 = 首帧绘制
   *  完成；视图挂载时本体已就绪则当场通知一次。加载完成时尺寸已定，随事件携带——静态 =
   *  naturalWidth/Height，动图 = 首帧绘制完成时的 canvas 位图尺寸 */
  onLoad?: (size: ImageSize) => void;
  /** 图片自然大小（受控属性）：宿主持有并回传的当前自然大小，未出图为 null。外部图层像素坐标
   *  宿主以此 prop 为取数真源；加载完成时视图经 onLoad 事件携带新大小，由宿主更新后回传 */
  size?: ImageSize | null;
  /** 与 <img> onError 语义一致：加载/解码失败 */
  onError?: () => void;
}

export const SmartImageView = forwardRef<SmartImageHandle, SmartImageProps>(function SmartImageView(
  { labels, src, alt, className, style, allowManualPlay, onLoad, size, onError },
  ref,
) {
  // 本体：按标签过滤取（无命中才建），视图只是它的一次呈现；labels 与 src 生命周期内恒定（见顶部契约）
  const [image] = useState(() => acquireImage(labels, src));
  // 订阅驱动的重渲染计数：本体状态变化时递增
  const [, setRevision] = useState(0);

  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const debugElRef = useRef<HTMLDivElement | null>(null);
  const playProgressFillRef = useRef<HTMLDivElement | null>(null);
  // 加载事件回调的当前值：事件处理器与挂接流程里按需取用，不必把回调写进各流程的依赖
  const onLoadRef = useRef(onLoad);
  const onErrorRef = useRef(onError);

  // 调试开关：取自本模块设置声明里的调试层字段（默认关闭）
  const debugEnabled = useSmartImageDebugEnabled();
  // 工具栏开关：订阅本模块的全局运行态（默认关闭）
  const toolbarEnabled = useSmartImageToolbarEnabled();

  const kind = image.kind;
  const loadState = image.loadState;
  const frozen = image.frozen;

  // 回调引用先同步：其后本轮的挂接流程即可取到最新回调
  useEffect(() => {
    onLoadRef.current = onLoad;
    onErrorRef.current = onError;
  });

  // ref 交出本体：播放命令、图层命令与事实读取都直接作用在本体上
  useImperativeHandle(ref, () => image, [image]);

  // 订阅本体状态：加载态 / 种类 / 播放 / 冻结 / 图层变化时重渲染。订阅放在布局阶段装好，
  // 保证提交后到首次绘制前发生的状态变化（静态图元素加载完成等）也能收到通知
  useLayoutEffect(
    () =>
      image.subscribe(() => {
        setRevision((value) => value + 1);
      }),
    [image],
  );

  // 引用与去引用：挂载取本体时已记一次引用，卸载时去一次引用——只摘视图，不释放本体
  // （本体的释放由图片管理器在超限时触发）
  useEffect(() => () => releaseView(image), [image]);

  // 加载事件：就绪时把自然尺寸交给宿主、失败时通知宿主；本视图只通知一次（挂载时本体已就绪
  // 则当场补一次，宿主据此重新布置盒子）。加载落定的流程本身就在同一处调用它，故就绪与盒子
  // 更新属同一批提交
  const loadEventReportedRef = useRef(false);
  const reportLoadEvent = useCallback(() => {
    if (loadEventReportedRef.current) return;
    if (image.loadState === 'ready') {
      const naturalSize = image.naturalSize;
      if (naturalSize === null) return;
      loadEventReportedRef.current = true;
      onLoadRef.current?.(naturalSize);
    } else if (image.loadState === 'failed') {
      loadEventReportedRef.current = true;
      onErrorRef.current?.();
    }
  }, [image]);
  useEffect(() => {
    reportLoadEvent();
  });

  // 调试开关：参与调试层的求值，写入本体后由其通知重渲染
  useEffect(() => {
    image.setDebugEnabled(debugEnabled);
  }, [image, debugEnabled]);
  // 手动播放开关：只绑定播放层内播放按钮的显示与点击能力（不参与层的求值），写入本体后由其
  // 通知重渲染、呈现侧经 getter 读取新值
  useEffect(() => {
    image.setManualPlayAllowed(allowManualPlay === true);
  }, [image, allowManualPlay]);
  // 工具栏开关：把全局运行态写入本体的工具栏开关。本体的写命令在冻结期间不生效，故冻结时
  // 不写、解冻后补写（依赖含冻结位）
  useEffect(() => {
    if (frozen) return;
    image.setToolbarEnabled(toolbarEnabled);
  }, [image, toolbarEnabled, frozen]);

  // 手动播放：点击图片内容或播放层切换播放/暂停——复用本体的播放状态驱动（首次从首帧
  // 开始、暂停后从暂停帧继续、播放 → 暂停停在当前帧），无第二条播放路径。非动图直接无操作
  const handleManualToggle = useCallback(() => {
    if (image.kind !== 'animated') return;
    if (image.playerState === 'paused') image.play();
    else image.pause();
  }, [image]);

  // 下载当前图片：取原图原始字节经浏览器下载，文件名 = 图片地址短哈希 + 按字节检测的扩展名。
  // 工具栏层只在图片已加载且未冻结时呈现，故按钮始终可用；触发下载异常不产生界面提示
  const handleDownload = useCallback(() => {
    const bytes = image.bytes;
    if (bytes === null) return;
    try {
      const format = detectImageFormat(bytes);
      const extension = format === 'jpeg' ? 'jpg' : format === 'unknown' ? 'bin' : format;
      const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)]));
      const link = document.createElement('a');
      link.href = url;
      link.download = `${shortHash(image.src)}.${extension}`;
      link.click();
      URL.revokeObjectURL(url);
    } catch {
      // 触发下载异常：不产生界面提示
    }
  }, [image]);

  // 调试指标呈现：帧推进在播放链里采集，经本回调取本体当前事实生成文本并直写调试层 DOM
  // （不触发重渲染）
  const flushDebugMetrics = useCallback(() => {
    const element = debugElRef.current;
    if (element === null) return;
    element.textContent = formatDebugMetrics(image);
  }, [image]);

  // 调试信息节点的挂载点：节点挂上时按本体当前事实补写一次文本——调试层因开关打开而挂上时，
  // 此前的写入还没有节点可落，不在此补写则暂停中的图片要等到下一次帧推进才有文本
  const attachDebugOverlay = useCallback(
    (element: HTMLDivElement | null) => {
      debugElRef.current = element;
      if (element === null) return;
      element.textContent = formatDebugMetrics(image);
    },
    [image],
  );

  // 播放进度呈现：帧推进在本体的播放链里算好进度，经本回调直写进度条填充 DOM（不触发重渲染）
  const flushPlayProgress = useCallback((progress: number) => {
    const element = playProgressFillRef.current;
    if (element === null) return;
    element.style.width = `${progress * 100}%`;
  }, []);

  // 进度填充节点的挂载点：节点挂上时补写一次当前进度——播放层因冻结 / 解冻卸载重挂时，此前
  // 的直写还没有节点可落，不在此补写则暂停中的图片要等下一次帧推进进度条才展开
  const attachPlayProgress = useCallback(
    (element: HTMLDivElement | null) => {
      playProgressFillRef.current = element;
      if (element === null) return;
      element.style.width = `${image.playProgress * 100}%`;
    },
    [image],
  );

  // 内部图层的节点生成与调试指标、播放进度落点：挂载时交给本体，卸载时收回（布局阶段挂好，
  // 内部图层在首次绘制时即可呈现）。各层都是铺满整图的命中层，点击命中最上层并由该层消费
  useLayoutEffect(() => {
    image.bindView({
      renderDebugLayer: () => (
        <div className={styles.debugLayer} data-testid="smart-image-debug">
          <div ref={attachDebugOverlay} className={styles.debugOverlay} />
        </div>
      ),
      // 播放层是常驻命中层：已就绪动图（未冻结）即存在，不受「允许手动播放」影响——点击按
      // 开关绑定（允许时切换播放 / 暂停、复用本体的播放状态驱动；不允许时由本层消费且无
      // 动作）；层内播放按钮只在暂停且允许时呈现，进度条常显（暂停停在当前帧进度，回绕归 0）
      renderPlayLayer: () => (
        <div
          className={styles.playLayer}
          data-testid="smart-image-play-layer"
          aria-hidden="true"
          onClick={image.manualPlayAllowed ? handleManualToggle : undefined}
        >
          {image.playerState === 'paused' && image.manualPlayAllowed && (
            <div className={styles.playButton} data-testid="smart-image-play-badge">
              <PlayFilledIcon />
            </div>
          )}
          <div className={styles.playProgress} data-testid="smart-image-play-progress">
            <div ref={attachPlayProgress} className={styles.playProgressFill} />
          </div>
        </div>
      ),
      renderToolbarLayer: () => (
        <div className={styles.toolbarLayer} data-testid="smart-image-toolbar">
          <div className={styles.toolbarControls}>
            <button
              type="button"
              className={styles.toolbarButton}
              aria-label="下载当前图片"
              onClick={handleDownload}
              data-testid="smart-image-download"
            >
              <DownloadIcon />
            </button>
          </div>
        </div>
      ),
      flushDebugMetrics,
      flushPlayProgress,
    });
    return () => image.bindView(null);
  }, [
    image,
    flushDebugMetrics,
    flushPlayProgress,
    attachDebugOverlay,
    attachPlayProgress,
    handleManualToggle,
    handleDownload,
  ]);

  // 动图：canvas 挂接本体（首帧由本体在挂接时绘制，就绪与加载事件在同一处产生）；卸载只解除
  // 挂接，不动本体
  useEffect(() => {
    if (kind !== 'animated') return;
    const canvas = canvasRef.current;
    if (canvas === null) return;
    image.attachCanvas(canvas);
    reportLoadEvent();
    return () => image.detachCanvas(canvas);
  }, [image, kind, reportLoadEvent]);

  // 外部图层的像素坐标宿主：宽高 = 图片自然尺寸、原点左上，再按「显示尺寸 / 自然尺寸」整体缩放
  // ——提供方按原图像素坐标绘制即可。显示尺寸取根节点布局尺寸（ResizeObserver 回调的
  // contentRect），不要求调用方换算；不使用 getBoundingClientRect()——其返回值包含祖先
  // transform，布局过渡动画期间会读到动画中间值，导致缩放比例错位。自然尺寸（size prop）与
  // 显示尺寸都就绪时才有比例，否则外部图层不呈现
  const [displaySize, setDisplaySize] = useState<ImageSize | null>(null);
  useEffect(() => {
    const element = rootRef.current;
    if (element === null) return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry === undefined) return;
      const { width, height } = entry.contentRect;
      setDisplaySize((prev) =>
        prev && prev.width === width && prev.height === height ? prev : { width, height },
      );
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const naturalWidth = size?.width ?? 0;
  const naturalHeight = size?.height ?? 0;
  const pixelScale =
    naturalWidth > 0 &&
    naturalHeight > 0 &&
    displaySize !== null &&
    displaySize.width > 0 &&
    displaySize.height > 0
      ? { x: displaySize.width / naturalWidth, y: displaySize.height / naturalHeight }
      : null;

  // 图层呈现门：图片已加载且未冻结时才求值呈现——加载中、加载失败与冻结期间不呈现任何图层
  // （工具栏、调试、播放层、译文同一规则）。门内每次呈现对每个图层求值一次（求值函数由本体
  // 维护：外部图层 = 开关声明且未冻结，内部图层 = 自身状态条件且未冻结），只决定本次是否绘制。
  // 顺序沿用本体的排序结果（z 升序、同 z 按标识）。外部图层与内部图层的区分只按内部图层标识
  // ——前者包进像素坐标宿主，后者按显示坐标直接呈现；两类图层同一套命中规则
  const activeLayers =
    loadState === 'ready' && !frozen ? image.orderedLayers().filter((layer) => layer.enabled()) : [];

  // 手动播放点击只挂在图片内容元素上——就绪动图的点击由常驻的播放层消费，内容元素只在播放层
  // 不存在时收到点击（静态图、加载中与失败）；各图层自行消费落在自己身上的点击（呈现中的图层
  // 即命中层）
  const manualToggleClick = allowManualPlay === true ? handleManualToggle : undefined;

  return (
    <div
      ref={rootRef}
      className={className ? `${styles.root} ${className}` : styles.root}
      style={style}
      data-testid="smart-image"
      data-kind={kind ?? undefined}
      data-load-state={loadState}
      data-frozen={frozen ? 'true' : 'false'}
    >
      {kind === 'static' && image.objectUrl !== null && (
        <img
          className={styles.img}
          src={image.objectUrl}
          alt={alt}
          onClick={manualToggleClick}
          onLoad={(event) => {
            image.reportStaticLoaded({
              width: event.currentTarget.naturalWidth,
              height: event.currentTarget.naturalHeight,
            });
            reportLoadEvent();
          }}
          onError={() => {
            image.reportStaticFailed();
            reportLoadEvent();
          }}
        />
      )}
      {kind === 'animated' && (
        <canvas
          ref={canvasRef}
          className={styles.canvas}
          data-state={image.playerState}
          onClick={manualToggleClick}
        />
      )}
      {/* 图层：只有图片已加载且未冻结时才输出（呈现门已在 activeLayers 筛好）。按本体排序结果的
            单一顺序逐层输出（z 升序、同 z 按标识，跨组次序由这一份兄弟节点顺序保证）——内部
            图层按显示坐标原样呈现；外部图层各自包一个像素坐标宿主（宽高 = 原图自然尺寸、原点
            左上，按显示尺寸 / 自然尺寸整体缩放），比例未就绪时不输出该层（内部图层不受此限制）。
            两类图层都铺满整图参与命中：点击命中最上层图层并由该层消费，不向下传递 */}
      {activeLayers.map((layer) =>
        INTERNAL_LAYER_IDS.has(layer.id) ? (
          <Fragment key={layer.id}>{layer.getRender()}</Fragment>
        ) : pixelScale === null ? null : (
          <div
            key={layer.id}
            className={styles.pixelLayerHost}
            data-testid="smart-image-layer-host"
            style={{
              width: naturalWidth,
              height: naturalHeight,
              transform: `scale(${pixelScale.x}, ${pixelScale.y})`,
            }}
          >
            {layer.getRender()}
          </div>
        ),
      )}
    </div>
  );
});
