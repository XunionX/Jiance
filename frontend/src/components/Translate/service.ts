/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 译文图层服务：按层 status 与当前参数顺序比较，逐段跳过或重生成，自己把新层写回图片。
 *
 * 能力：
 * - 同步：每张图维护在跑 / 待跑两个任务槽位，新请求按参数比较丢弃、记为待跑或立即启动
 * - 生成：识别与翻译在后台进行，识别完成后立即落盘，翻译完成后写层
 * - 消息：每次识别与翻译任务持有一个消息对象，呈现进行中、完成、失败与放弃
 *
 * 契约：
 * - 同步发起即返回：参数比较、status 更新、生成与写层都在本服务内部，调用返回不代表生成完成
 * - 任务槽位只存参数，结果一律落进层 status；识别与翻译的实现选择不入参数、不参与比较
 * - 顺序判断、逐段跳过：参数完全相同不动、只有呈现参数变化只改 status、识别段在识别结果缺失时
 *   执行、翻译段用既有识别结果的原文按当前语言重翻译
 * - 识别完成先落盘（`RECOGNIZED`）再判断是否被取代；被取代只丢未完成的部分，接续由待跑任务完成
 * - 失败写 `FAILED` 与原因；放弃（图片释放）只在长操作边界判定并抛 `AbandonedError`，已落盘的识别结果
 *   保留、未完成的部分作废，消息置失败并带放弃原因
 * - 消息对象随任务申请、随任务结束：判定无需生成时不申请（不入队、不呈现）；每个结局路径只把
 *   消息收尾一次——完成（含被待跑任务取代）走 `end()`，异常与放弃走 `failed()`，收尾处（`finally`）
 *   只清理资源、不写消息；同一图的多次任务各自成条、不按图复用
 * - 异常分支只按异常类型区分：`AbandonedError` 按放弃收尾，其余一律按失败收尾
 * - 放弃标记只由图片释放设置：任务启动时登记释放回调，任务结束注销；放弃不中止在跑的识别与翻译请求
 */
import type { SmartImageHandle } from '@/components/SmartImage/SmartImage';
import { messageService } from '@/components/Reader/messageService';
import type { LayerService } from '@/components/Reader/layers';
import type { Language } from './language';
import { recognize, type Unit } from './recognition';
import { translate } from './translation';
import {
  TRANSLATION_LAYER_ID,
  TRANSLATION_LAYER_Z,
  type TranslationPhase,
  type TranslationStatus,
} from './layer';
import { renderTranslationLayer } from './render';
import { translateSettings } from './settings';

/** 消息内容（每次任务一条，文案不含页号）。 */
const MESSAGE_TEXT = '自动翻译';
/** 放弃原因（图片释放）。 */
const ABANDONED_REASON = '图片已释放';

/** 一次同步的任务参数：层 status 的目标语言与呈现参数。 */
interface LayerParams {
  lang: Language;
  show_coverage: boolean;
}

/** 在跑任务：启动参数与放弃标记（放弃只经 `abandon()` 标记，外部不直接改标记）。 */
class RunningTask {
  /** 启动时的参数 */
  readonly params: LayerParams;
  /** 是否已被放弃（图片释放） */
  private abandoned = false;

  constructor(params: LayerParams) {
    this.params = params;
  }

  /** 标记已放弃（图片释放触发）；不中止在跑的识别与翻译请求，放弃只在长操作边界判定。 */
  abandon(): void {
    this.abandoned = true;
  }

  /** 长操作边界判定：已放弃则抛 `AbandonedError`，未放弃什么都不做。 */
  ensureActive(): void {
    if (this.abandoned) throw new AbandonedError();
  }
}

/** 放弃错误：任务在长操作边界发现已放弃时抛出，由失败出口按放弃收尾。 */
class AbandonedError extends Error {
  constructor() {
    super(ABANDONED_REASON);
    this.name = 'AbandonedError';
  }
}

/** 一张图的任务槽位：在跑任务至多一个，待跑任务至多一个（新待跑覆盖已有待跑）。 */
interface ImageSlot {
  /** 在跑任务；null = 无 */
  running: RunningTask | null;
  /** 待跑任务的参数；null = 无 */
  pending: LayerParams | null;
}

/** 图片实例 → 任务槽位（槽位取图片实例对象本身，只存任务参数与在跑 / 待跑，不持有消息）。 */
const slots = new WeakMap<SmartImageHandle, ImageSlot>();

function slotOf(image: SmartImageHandle): ImageSlot {
  const known = slots.get(image);
  if (known) return known;
  const slot: ImageSlot = { running: null, pending: null };
  slots.set(image, slot);
  return slot;
}

/** 读本服务当前参数：目标语言与呈现参数。 */
function currentParams(): LayerParams {
  const showCoverage = translateSettings.get('show_coverage');
  return {
    lang: translateSettings.get('target_lang') as Language,
    show_coverage: showCoverage === 'true' || showCoverage === '1',
  };
}

/** 两份参数是否完全相同。 */
function sameParams(a: LayerParams, b: LayerParams): boolean {
  return a.lang === b.lang && a.show_coverage === b.show_coverage;
}

/** status 是否已有识别结果：失败层且识别结果为空表示识别尚未产出。 */
function hasRecognition(status: TranslationStatus): boolean {
  return status.phase !== 'FAILED' || status.source_units.length > 0;
}

/** 组装层 status：结果与呈现参数同持一份，失败原因只在给出时出现。 */
function buildStatus(
  params: LayerParams,
  sourceUnits: Unit[],
  translations: string[],
  phase: TranslationPhase,
  message?: string,
): TranslationStatus {
  const status: TranslationStatus = {
    ...params,
    source_units: sourceUnits,
    translations,
    phase,
  };
  if (message !== undefined) status.message = message;
  return status;
}

/** 取图片内容：已就绪直接取字节，未就绪先等加载落定。 */
async function readBytes(image: SmartImageHandle): Promise<Uint8Array> {
  const loaded = image.bytes;
  if (loaded !== null) return loaded;
  await image.waitLoaded();
  const bytes = image.bytes;
  if (bytes === null) throw new Error('图片内容不可用');
  return bytes;
}

/** 启动待跑任务（无在跑任务时）。 */
function startPending(image: SmartImageHandle, slot: ImageSlot): void {
  if (slot.running !== null) return;
  const params = slot.pending;
  if (params === null) return;
  slot.pending = null;
  void runTask(image, slot, params);
}

/**
 * 执行一次任务：顺序判断（结果与呈现参数均已达成或只有呈现参数变化即结束）→ 识别（按需）→ 识别结果落盘 →
 * 阶段边界检查 → 翻译 → 写层。
 *
 * 识别完成即落盘，不因随后被取代而撤销；被取代时未完成的部分丢弃，接续由待跑任务完成。
 * 读内容 / 识别 / 翻译等长操作之前经 `ensureActive()` 判定是否已放弃，已放弃即抛 `AbandonedError`；快速赋值之间不判定。
 * 无论走向，收尾处都注销释放回调、清在跑槽位，并按待跑任务接续（放弃时待跑任务已在 `catch` 里清空，收尾处自然不启动）。
 *
 * 消息对象在确定需要生成后才申请、随任务结束而结束：判定无需生成时不申请（不入队、不呈现）。
 * 每个结局路径只把消息收尾一次——完成在 `try` 末尾 `end()`，异常与放弃在 `catch` 里按异常类型分支 `failed()`；
 * 收尾处（`finally`）只清理资源、不写消息。
 */
async function runTask(image: SmartImageHandle, slot: ImageSlot, params: LayerParams): Promise<void> {
  // 图层对象：任务开头取一次并设置生成器，任务内所有写入复用它
  const layer =
    image.getLayer(TRANSLATION_LAYER_ID) ??
    image.addLayer(TRANSLATION_LAYER_ID, TRANSLATION_LAYER_Z);
  layer.setRender(renderTranslationLayer);
  const status = (layer.getStatus() ?? null) as TranslationStatus | null;

  // 既有 status：结果与呈现参数都与当前一致即不动，只有呈现参数变化只写回 `show_coverage`，均到此结束
  //（无需生成：本任务不申请消息）
  if (status !== null) {
    if (sameParams(status, params)) return;
    if (status.lang === params.lang) {
      layer.setStatus({ ...status, show_coverage: params.show_coverage });
      return;
    }
  }

  const task = new RunningTask(params);
  // 放弃登记：图片释放（卸载）时把本图在跑任务标记为已放弃，任务在下一个长操作边界退出。
  // 图片已释放时登记抛错——本次任务不启动：不写层、不改槽位运行态、不申请消息，直接返回
  let registration: number;
  try {
    registration = image.onRelease(() => task.abandon());
  } catch {
    return;
  }
  slot.running = task;

  // 需要生成：本任务的消息进入「进行中」，此后由各结局路径各自收尾一次（同一图的多次任务各自成条）
  const msg = messageService.open();
  msg.start(MESSAGE_TEXT);
  /** 本次任务已落定的识别结果（失败时按它决定 `source_units` 是否保留） */
  let units: Unit[] | null = null;

  try {
    // 识别段：status 已有识别结果就沿用，没有才执行识别；识别完成先落盘（清空译文），无论随后是否被取代
    units = status !== null && hasRecognition(status) ? status.source_units : null;
    if (units === null) {
      // 长操作前：已放弃则抛出，不再发起读内容与识别
      task.ensureActive();
      const bytes = await readBytes(image);
      task.ensureActive();
      const result = await recognize(bytes);
      units = result.units;
      layer.setStatus(buildStatus(params, units, [], 'RECOGNIZED'));
    }

    // 阶段边界：识别结果已落盘，存在参数不同的待跑任务即被取代——跳过翻译段，本任务按完成收尾，
    // 接续由待跑任务完成并由它自己的消息呈现
    if (slot.pending === null) {
      // 长操作前：已放弃则抛出，不再发起翻译
      task.ensureActive();
      // 翻译段：用识别结果的原文与当前语言翻译，完成写层
      const translations = await translate(
        units.map((unit) => unit.text),
        params.lang,
      );
      layer.setStatus(buildStatus(params, units, translations, 'READY'));
    }
    msg.end();
  } catch (e) {
    if (e instanceof AbandonedError) {
      // 放弃：未完成的部分作废、不再写层；待跑任务一并取消，消息按放弃收尾
      slot.pending = null;
      msg.failed(ABANDONED_REASON);
    } else {
      const reason = e instanceof Error && e.message !== '' ? e.message : '识别或翻译失败';
      layer.setStatus(buildStatus(params, units ?? [], [], 'FAILED', reason));
      msg.failed(reason);
    }
  } finally {
    // 收尾只做资源清理，不写消息；待跑任务为空时自然不启动
    image.unregister(registration);
    slot.running = null;
    startPending(image, slot);
  }
}

/** 同步一张图：有新请求时按在跑任务比较，丢弃、记为待跑或立即启动。 */
function sync(image: SmartImageHandle): void {
  const slot = slotOf(image);
  const params = currentParams();
  if (slot.running !== null) {
    // 与在跑任务参数相同：丢弃新请求；不同：记为待跑（覆盖已有待跑）
    if (sameParams(slot.running.params, params)) return;
    slot.pending = params;
    return;
  }
  void runTask(image, slot, params);
}

export const translationLayer: LayerService = {
  layer: TRANSLATION_LAYER_ID,
  sync,
};
