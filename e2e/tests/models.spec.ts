/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 自动翻译模型管理（后端）e2e
 *
 * 覆盖功能域：内置模型清单与状态查询、固定模型目录的就绪判定与删除、未知模型的错误面、
 * 模型下载（假清单 + 本地假文件服务器下的真实 HTTP 下载 / 校验 / 落盘 / 删除）、
 * 模型下载任务记录（`model_download` + `model_name` 标签）、下载未结束窗口的 409 与任务总大小、删除清除失败呈现、
 * 确定性失败的重复触发拦截（删除模型不解除）、可重试失败后重新触发下载
 *
 * 关键点：
 * - 列表返回全部内置模型（模型名 / 用途 / 状态），模型目录为空时全部未就绪
 * - 固定文件集合齐备即视为已就绪（手动放置不校验），大小取各文件字节数之和
 * - 多文件模型缺任一固定文件即视为未就绪
 * - 删除把固定文件从模型目录移除，模型回到未就绪
 * - 下载 / 删除未知模型返回 404；不触发真实下载、不连外网
 * - 模型文件写在隔离数据目录（`DATA_DIR/models`）下，用例自建自清理
 * - 下载用例只在设置 `JIANCE_MODEL_MANIFEST`（假清单）时运行：本地假服务器只提供模型文件
 *   字节，下载走后端真实 HTTP 下载与哈希校验链路
 * - 下载经任务系统执行：任务 `details.total_bytes` 为清单声明的文件大小之和；成功后任务 `succeeded` 且进度为 1；失败后任务 `failed` 且 `failure_reason` 非空
 * - 下载未结束时重复触发下载 / 删除返回 409，列表呈 `downloading` 且任务 `progress` 推进、`details.total_bytes` 等于清单总大小
 * - 失败后删除清除失败呈现，模型回到 `not_ready`
 * - 确定性失败（校验不通过、下载源 4xx、本地文件操作失败）后，该模型的重复触发下载直接返回该失败
 *   （500，`error` 文本为该次失败任务的 `failure_reason`）且不新建任务；该拦截无解除路径，删除模型不解除；
 *   确定性失败任务 `retry_ineffective` 为 true
 * - 可重试失败（网络请求失败、下载流中断耗尽、下载源 5xx）不标注重试无效（任务 `retry_ineffective` 为 false），
 *   可重新触发下载并新建任务
 * - 前置：共享组根由 `ensureSharedRoots` 自愈注册（本文件不触碰卷数据）
 */
import { createServer } from 'http';
import { existsSync, readFileSync, statSync } from 'fs';
import { mkdir, readdir, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import {
  test,
  expect,
  ensureSharedRoots,
  BASE_URL,
  DATA_DIR,
  type APIRequestContext,
} from '../fixtures';

test.beforeAll(async ({ request }) => {
  await ensureSharedRoots(request);
});

/** 模型固定目录根：`<data-dir>/models`（清单里的模型子目录落于其下）。 */
const MODELS_ROOT = join(DATA_DIR, 'models');

/** 假清单下载源基址的端口（与 `e2e/fixtures/models.fake.toml` 的 `source_base` 一致）。 */
const FAKE_MODEL_SERVER_PORT = 18082;

/** 假模型文件：假清单声明的哈希与大小即取此文件内容。 */
const FAKE_MODEL_BIN = join(__dirname, '..', 'fixtures', 'models.fake.bin');

/** 模型下载任务的任务类型（与后端一致）。 */
const MODEL_DOWNLOAD_TASK_TYPE = 'model_download';

/** 任务对外视图（`/api/tasks/query` 单项）。 */
interface TaskVo {
  readonly task_id: string;
  readonly task_type: string;
  readonly display_name: string;
  readonly status: string;
  readonly progress: number;
  readonly failure_reason: string | null;
  readonly retry_ineffective: boolean;
  readonly tags: Record<string, string>;
  readonly details: unknown;
}

/** 查询指定模型的下载任务列表（按任务标识升序，含历史终态任务）。 */
async function modelDownloadTasks(
  request: APIRequestContext,
  modelName: string,
): Promise<TaskVo[]> {
  const res = await request.post(`${BASE_URL}/api/tasks/query`, {
    data: { task_type: MODEL_DOWNLOAD_TASK_TYPE, tags: { model_name: modelName } },
  });
  expect(res.status()).toBe(200);
  return (await res.json()) as TaskVo[];
}

/** 轮询直到出现不在 `knownIds` 中且状态为 `status` 的下载任务，返回该任务。 */
async function waitForNewTask(
  request: APIRequestContext,
  modelName: string,
  knownIds: ReadonlySet<string>,
  status: 'succeeded' | 'failed',
): Promise<TaskVo> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const tasks = await modelDownloadTasks(request, modelName);
    const fresh = tasks.filter((task) => !knownIds.has(task.task_id));
    const latest = fresh.at(-1);
    if (latest?.status === status) return latest;
    if (Date.now() > deadline) {
      throw new Error(
        `等待模型 ${modelName} 的新下载任务变为 ${status} 超时（当前：${JSON.stringify(fresh)}）`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** 单文件模型：清单声明一个固定文件。 */
const SINGLE_FILE_MODEL = { name: 'pp-ocrv6-manga-det', dir: 'pp-ocrv6-manga-det', fileName: 'model.onnx' };

/** 多文件模型：清单声明两个固定文件。 */
const MULTI_FILE_MODEL = { name: 'pp-ocrv6-manga-rec', dir: 'pp-ocrv6-manga-rec', fileName: 'model.onnx' };

/** `GET /api/models` 单项（字段与后端 ModelInfo 一致）。 */
interface ModelInfo {
  readonly name: string;
  readonly purpose: string;
  readonly status: string;
  readonly size_bytes: number | null;
}

/** 在模型固定子目录写一个占位文件，返回写入字节数。 */
async function placeModelFile(modelDir: string, fileName: string, bytes: number): Promise<number> {
  const dir = join(MODELS_ROOT, modelDir);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, fileName), Buffer.alloc(bytes));
  return bytes;
}

/** 清掉模型的固定子目录（用例自建自清理）。 */
async function removeModelDir(modelDir: string): Promise<void> {
  await rm(join(MODELS_ROOT, modelDir), { recursive: true, force: true });
}

/** 读取列表中指定模型的状态项。 */
async function modelInfo(request: APIRequestContext, name: string): Promise<ModelInfo> {
  const res = await request.get(`${BASE_URL}/api/models`);
  expect(res.status()).toBe(200);
  const models = (await res.json()) as ModelInfo[];
  const found = models.find((model) => model.name === name);
  expect(found, `模型列表应包含 ${name}`).toBeDefined();
  return found!;
}

test.describe('Model management API', () => {
  /** 覆盖：内置清单与空模型目录下的状态查询。 */
  test('正常 - 模型列表在模型目录为空时应该返回全部内置模型且均未就绪', async ({ request }) => {
    const res = await request.get(`${BASE_URL}/api/models`);
    expect(res.status()).toBe(200);
    const models = (await res.json()) as ModelInfo[];

    const names = models.map((model) => model.name).sort();
    expect(names).toEqual([
      'comic-text-detector',
      'nanosakura',
      'pp-ocrv6-manga-det',
      'pp-ocrv6-manga-rec',
    ]);
    for (const model of models) {
      expect(model.purpose).toBeTruthy();
      expect(model.status).toBe('not_ready');
      expect(model.size_bytes).toBeNull();
    }
  });

  /** 覆盖：手动放置不校验，固定文件集合齐备即已就绪。 */
  test('正常 - 手动放置模型文件后列表应该显示已就绪并给出文件大小', async ({ request }) => {
    try {
      const size = await placeModelFile(SINGLE_FILE_MODEL.dir, SINGLE_FILE_MODEL.fileName, 1024);

      const info = await modelInfo(request, SINGLE_FILE_MODEL.name);

      expect(info.status).toBe('ready');
      expect(info.size_bytes).toBe(size);
    } finally {
      await removeModelDir(SINGLE_FILE_MODEL.dir);
    }
  });

  /** 覆盖：多文件模型的就绪判定要求固定文件集合齐备。 */
  test('异常 - 多文件模型缺少任一固定文件时列表应该保持未就绪', async ({ request }) => {
    try {
      await placeModelFile(MULTI_FILE_MODEL.dir, MULTI_FILE_MODEL.fileName, 256);

      const info = await modelInfo(request, MULTI_FILE_MODEL.name);

      expect(info.status).toBe('not_ready');
      expect(info.size_bytes).toBeNull();
    } finally {
      await removeModelDir(MULTI_FILE_MODEL.dir);
    }
  });

  /** 覆盖：删除把固定文件从模型目录移除，模型回到未就绪。 */
  test('正常 - 删除已就绪模型应该移除固定文件并回到未就绪', async ({ request }) => {
    try {
      await placeModelFile(SINGLE_FILE_MODEL.dir, SINGLE_FILE_MODEL.fileName, 512);
      const before = await modelInfo(request, SINGLE_FILE_MODEL.name);
      expect(before.status).toBe('ready');

      const res = await request.delete(`${BASE_URL}/api/models/${SINGLE_FILE_MODEL.name}`);
      expect(res.status()).toBe(200);
      const deleted = (await res.json()) as ModelInfo;
      expect(deleted.status).toBe('not_ready');

      expect(
        existsSync(join(MODELS_ROOT, SINGLE_FILE_MODEL.dir, SINGLE_FILE_MODEL.fileName)),
      ).toBe(false);
      const after = await modelInfo(request, SINGLE_FILE_MODEL.name);
      expect(after.status).toBe('not_ready');
    } finally {
      await removeModelDir(SINGLE_FILE_MODEL.dir);
    }
  });

  /** 覆盖：未知模型的下载端点错误面（不触发真实下载）。 */
  test('异常 - 下载未知模型时应该返回 404', async ({ request }) => {
    const res = await request.post(`${BASE_URL}/api/models/no-such-model/download`);
    expect(res.status()).toBe(404);
    const body = await res.json();
    expect(body.error).toBeDefined();
  });

  /** 覆盖：未知模型的删除端点错误面。 */
  test('异常 - 删除未知模型时应该返回 404', async ({ request }) => {
    const res = await request.delete(`${BASE_URL}/api/models/no-such-model`);
    expect(res.status()).toBe(404);
    const body = await res.json();
    expect(body.error).toBeDefined();
  });
});

test.describe('Model download (fake manifest)', () => {
  test.skip(
    !process.env.JIANCE_MODEL_MANIFEST,
    '未设置 JIANCE_MODEL_MANIFEST（后端用真实清单），不跑假清单下载用例',
  );

  /** 假模型文件内容：假清单声明的哈希与大小即取它。 */
  let fakeModelBody: Buffer;
  /** 校验失败用例的目标模型：假服务器对其路径返回与清单哈希不匹配的字节。 */
  const CHECKSUM_MISMATCH_MODEL = 'comic-text-detector';
  /** 下载源非 2xx 用例的目标模型：假服务器对其路径返回 404。 */
  const NOT_FOUND_MODEL = 'nanosakura';
  /** 制造未结束窗口的目标模型：首次文件请求先写出一段字节后挂起，待释放后写完余下字节。 */
  const SLOW_MODEL = MULTI_FILE_MODEL.name;
  /** 慢速响应先写出的字节数。 */
  const SLOW_FIRST_CHUNK = 1024;
  /** 慢速挂起只对首个文件请求生效。 */
  let slowHoldArmed = true;
  /** 释放挂起中的慢速响应；未挂起时为空。 */
  let releaseSlowResponse: (() => void) | null = null;
  /** 可重试失败用例的目标模型：假服务器对其首次文件请求返回 5xx，之后恢复正常。 */
  const TRANSIENT_FAILURE_MODEL = SINGLE_FILE_MODEL.name;
  /** 是否还有一次 5xx 瞬态失败待返回（用例内设定，用掉或收尾时复位）。 */
  let transientFailureArmed = false;

  /** 本地假文件服务器：`nanosakura` 路径返回 404，`comic-text-detector` 路径返回截断字节，`pp-ocrv6-manga-det` 首次请求返回 503，`pp-ocrv6-manga-rec` 首个请求先写少量字节后挂起，其余路径返回假模型文件字节。 */
  let server: ReturnType<typeof createServer>;

  test.beforeAll(async () => {
    fakeModelBody = readFileSync(FAKE_MODEL_BIN);
    server = createServer((req, res) => {
      if (req.url?.includes(NOT_FOUND_MODEL)) {
        res.writeHead(404, { 'Content-Type': 'text/plain', Connection: 'close' });
        res.end();
        return;
      }
      if (req.url?.includes(TRANSIENT_FAILURE_MODEL) && transientFailureArmed) {
        transientFailureArmed = false;
        res.writeHead(503, { 'Content-Type': 'text/plain', Connection: 'close' });
        res.end();
        return;
      }
      const body = req.url?.includes(CHECKSUM_MISMATCH_MODEL)
        ? fakeModelBody.subarray(0, fakeModelBody.length - 1)
        : fakeModelBody;
      if (req.url?.includes(SLOW_MODEL) && slowHoldArmed) {
        slowHoldArmed = false;
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': body.length,
          Connection: 'close',
        });
        res.write(body.subarray(0, SLOW_FIRST_CHUNK));
        releaseSlowResponse = () => res.end(body.subarray(SLOW_FIRST_CHUNK));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': body.length,
        Connection: 'close',
      });
      res.end(body);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(FAKE_MODEL_SERVER_PORT, '127.0.0.1', () => resolve());
    });
  });

  test.afterAll(async () => {
    releaseSlowResponse?.();
    releaseSlowResponse = null;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** 覆盖：假清单下模型下载的真实链路——HTTP 下载、按假哈希校验、固定路径落盘、就绪与删除。 */
  test('正常 - 模型下载在假清单与本地文件服务器下应该校验落盘并置为已就绪', async ({ request }) => {
    const filePath = join(MODELS_ROOT, SINGLE_FILE_MODEL.dir, SINGLE_FILE_MODEL.fileName);
    try {
      const res = await request.post(`${BASE_URL}/api/models/${SINGLE_FILE_MODEL.name}/download`);
      expect(res.status()).toBe(200);

      await expect
        .poll(async () => (await modelInfo(request, SINGLE_FILE_MODEL.name)).status, {
          message: '下载应在校验通过后转为已就绪',
          timeout: 20000,
        })
        .toBe('ready');

      expect(existsSync(filePath)).toBe(true);
      expect(statSync(filePath).size).toBe(fakeModelBody.length);

      const deleted = await request.delete(`${BASE_URL}/api/models/${SINGLE_FILE_MODEL.name}`);
      expect(deleted.status()).toBe(200);
      expect(((await deleted.json()) as ModelInfo).status).toBe('not_ready');

      expect(existsSync(filePath)).toBe(false);
      expect((await modelInfo(request, SINGLE_FILE_MODEL.name)).status).toBe('not_ready');
    } finally {
      await removeModelDir(SINGLE_FILE_MODEL.dir);
    }
  });

  /** 覆盖：确定性失败（校验不通过）不落固定路径、清理 `.part`、记录 failed 任务（`failure_reason` 非空）且模型呈 failed；重复触发直接返回该失败且不新建任务；删除模型清除失败呈现但不解除拦截（《模型管理》§2、§3、§4）。 */
  test('异常 - 模型确定性失败（校验不通过）后重复触发下载应该返回该失败且删除模型不解除', async ({ request }) => {
    const modelDir = join(MODELS_ROOT, CHECKSUM_MISMATCH_MODEL);
    const filePath = join(modelDir, 'model.onnx');
    try {
      const before = new Set(
        (await modelDownloadTasks(request, CHECKSUM_MISMATCH_MODEL)).map((task) => task.task_id),
      );
      const res = await request.post(
        `${BASE_URL}/api/models/${CHECKSUM_MISMATCH_MODEL}/download`,
      );
      expect(res.status()).toBe(200);

      const failed = await waitForNewTask(request, CHECKSUM_MISMATCH_MODEL, before, 'failed');
      const failureReason = failed.failure_reason ?? '';
      expect(failureReason.length).toBeGreaterThan(0);
      expect(failed.retry_ineffective, '确定性失败任务应标重试无效').toBe(true);
      expect((await modelInfo(request, CHECKSUM_MISMATCH_MODEL)).status).toBe('failed');
      expect(existsSync(filePath)).toBe(false);
      const entries = existsSync(modelDir) ? await readdir(modelDir) : [];
      expect(entries.filter((name) => name.endsWith('.part'))).toEqual([]);

      const tasksBeforeRepeat = await modelDownloadTasks(request, CHECKSUM_MISMATCH_MODEL);
      const repeat = await request.post(
        `${BASE_URL}/api/models/${CHECKSUM_MISMATCH_MODEL}/download`,
      );
      expect(repeat.status()).toBe(500);
      expect((await repeat.json()).error).toBe(failureReason);
      expect(await modelDownloadTasks(request, CHECKSUM_MISMATCH_MODEL)).toHaveLength(
        tasksBeforeRepeat.length,
      );
      expect((await modelInfo(request, CHECKSUM_MISMATCH_MODEL)).status).toBe('failed');

      const removed = await request.delete(`${BASE_URL}/api/models/${CHECKSUM_MISMATCH_MODEL}`);
      expect(removed.status()).toBe(200);
      expect(((await removed.json()) as ModelInfo).status).toBe('not_ready');
      expect((await modelInfo(request, CHECKSUM_MISMATCH_MODEL)).status).toBe('not_ready');

      const again = await request.post(
        `${BASE_URL}/api/models/${CHECKSUM_MISMATCH_MODEL}/download`,
      );
      expect(again.status()).toBe(500);
      expect((await again.json()).error).toBe(failureReason);
      expect(await modelDownloadTasks(request, CHECKSUM_MISMATCH_MODEL)).toHaveLength(
        tasksBeforeRepeat.length,
      );
    } finally {
      await removeModelDir(CHECKSUM_MISMATCH_MODEL);
    }
  });

  /** 覆盖：下载源返回 404 的确定性失败不落固定路径、清理 `.part`、记录 failed 任务（`failure_reason` 非空）且模型呈 failed；重复触发直接返回该失败且不新建任务（《模型管理》§2 I3、§4）。 */
  test('异常 - 模型确定性失败（下载源 404）后重复触发下载应该返回该失败且不新建任务', async ({ request }) => {
    const modelDir = join(MODELS_ROOT, NOT_FOUND_MODEL);
    const filePath = join(modelDir, 'model.onnx');
    try {
      const before = new Set(
        (await modelDownloadTasks(request, NOT_FOUND_MODEL)).map((task) => task.task_id),
      );
      const res = await request.post(`${BASE_URL}/api/models/${NOT_FOUND_MODEL}/download`);
      expect(res.status()).toBe(200);

      const failed = await waitForNewTask(request, NOT_FOUND_MODEL, before, 'failed');
      expect(failed.task_type).toBe(MODEL_DOWNLOAD_TASK_TYPE);
      expect(failed.display_name).toBe('下载模型');
      expect(failed.tags.model_name).toBe(NOT_FOUND_MODEL);
      expect(failed.retry_ineffective, '确定性失败任务应标重试无效').toBe(true);
      const failureReason = failed.failure_reason ?? '';
      expect(failureReason.length).toBeGreaterThan(0);
      expect(failureReason).toContain('404');
      expect((await modelInfo(request, NOT_FOUND_MODEL)).status).toBe('failed');
      expect(existsSync(filePath)).toBe(false);
      const entries = existsSync(modelDir) ? await readdir(modelDir) : [];
      expect(entries.filter((name) => name.endsWith('.part'))).toEqual([]);

      const tasksBeforeRepeat = await modelDownloadTasks(request, NOT_FOUND_MODEL);
      const repeat = await request.post(`${BASE_URL}/api/models/${NOT_FOUND_MODEL}/download`);
      expect(repeat.status()).toBe(500);
      expect((await repeat.json()).error).toBe(failureReason);
      expect(await modelDownloadTasks(request, NOT_FOUND_MODEL)).toHaveLength(
        tasksBeforeRepeat.length,
      );
      expect((await modelInfo(request, NOT_FOUND_MODEL)).status).toBe('failed');
    } finally {
      await removeModelDir(NOT_FOUND_MODEL);
    }
  });

  /** 覆盖：模型下载经任务系统执行——任务 `details.total_bytes` 为清单声明的文件大小之和，成功后记录 `model_download` 任务（标签 `model_name`）为 `succeeded` 且进度为 1（《模型管理》§2、§4）。 */
  test('正常 - 模型下载成功后应该记录 model_download 任务为 succeeded 且进度为 1', async ({ request }) => {
    const before = new Set(
      (await modelDownloadTasks(request, SINGLE_FILE_MODEL.name)).map((task) => task.task_id),
    );
    try {
      const res = await request.post(`${BASE_URL}/api/models/${SINGLE_FILE_MODEL.name}/download`);
      expect(res.status()).toBe(200);

      const task = await waitForNewTask(request, SINGLE_FILE_MODEL.name, before, 'succeeded');
      expect(task.task_type).toBe(MODEL_DOWNLOAD_TASK_TYPE);
      expect(task.display_name).toBe('下载模型');
      expect(task.tags.model_name).toBe(SINGLE_FILE_MODEL.name);
      expect(task.progress).toBe(1);
      expect(task.failure_reason).toBeNull();
      expect(task.retry_ineffective, '成功任务重试无效属性应为否').toBe(false);
      expect(task.details).toEqual({ total_bytes: fakeModelBody.length });

      expect((await modelInfo(request, SINGLE_FILE_MODEL.name)).status).toBe('ready');
    } finally {
      await request.delete(`${BASE_URL}/api/models/${SINGLE_FILE_MODEL.name}`);
      await removeModelDir(SINGLE_FILE_MODEL.dir);
    }
  });

  /** 覆盖：下载未结束时重复触发下载与删除返回 409，列表呈 `downloading` 且任务进度推进、`details.total_bytes` 等于清单声明的文件大小之和（《模型管理》§2、§3、§4）。 */
  test('异常 - 模型下载未结束时重复触发下载与删除应该返回 409 且列表呈 downloading', async ({ request }) => {
    slowHoldArmed = true;
    const totalBytes = fakeModelBody.length * 2;
    try {
      const res = await request.post(`${BASE_URL}/api/models/${SLOW_MODEL}/download`);
      expect(res.status()).toBe(200);
      const started = (await res.json()) as ModelInfo;
      expect(started.status).toBe('downloading');

      await expect
        .poll(
          async () => {
            const info = await modelInfo(request, SLOW_MODEL);
            const tasks = await modelDownloadTasks(request, SLOW_MODEL);
            const task = tasks.find((t) =>
              ['created', 'pending', 'running'].includes(t.status),
            );
            return (
              info.status === 'downloading' &&
              task !== undefined &&
              task.details !== null &&
              typeof task.details === 'object' &&
              (task.details as { total_bytes?: number }).total_bytes === totalBytes &&
              task.progress > 0 &&
              task.progress < 1
            );
          },
          {
            message:
              '挂起期间列表应呈 downloading 且任务进度推进、details.total_bytes 等于清单总字节',
            timeout: 20000,
          },
        )
        .toBe(true);

      const again = await request.post(`${BASE_URL}/api/models/${SLOW_MODEL}/download`);
      expect(again.status()).toBe(409);
      expect((await again.json()).error).toBe(`模型 ${SLOW_MODEL} 正在下载中`);

      const remove = await request.delete(`${BASE_URL}/api/models/${SLOW_MODEL}`);
      expect(remove.status()).toBe(409);
      expect((await remove.json()).error).toBe(`模型 ${SLOW_MODEL} 正在下载中，无法删除`);

      const tasks = await modelDownloadTasks(request, SLOW_MODEL);
      const unfinished = tasks.filter((task) =>
        ['created', 'pending', 'running'].includes(task.status),
      );
      expect(unfinished).toHaveLength(1);
      expect(unfinished[0].task_type).toBe(MODEL_DOWNLOAD_TASK_TYPE);
      expect(unfinished[0].display_name).toBe('下载模型');
      expect(unfinished[0].progress).toBeGreaterThan(0);
      expect(unfinished[0].progress).toBeLessThan(1);
      expect(unfinished[0].details).toEqual({ total_bytes: totalBytes });
    } finally {
      releaseSlowResponse?.();
      releaseSlowResponse = null;
      try {
        await expect
          .poll(async () => (await modelInfo(request, SLOW_MODEL)).status, {
            message: '释放挂起响应后下载应完成并置为已就绪',
            timeout: 20000,
          })
          .toBe('ready');
        await request.delete(`${BASE_URL}/api/models/${SLOW_MODEL}`);
      } catch {
        // 清理失败不覆盖用例断言结果，目录由下方兜底清理
      }
      await removeModelDir(MULTI_FILE_MODEL.dir);
    }
  });

  /** 覆盖：下载失败后删除模型清除失败呈现，模型回到 `not_ready`（《模型管理》§3、§4）。 */
  test('异常 - 下载失败后删除模型应该回到 not_ready', async ({ request }) => {
    try {
      await request.delete(`${BASE_URL}/api/models/${SINGLE_FILE_MODEL.name}`);
      transientFailureArmed = true;

      const before = new Set(
        (await modelDownloadTasks(request, SINGLE_FILE_MODEL.name)).map((task) => task.task_id),
      );
      const res = await request.post(`${BASE_URL}/api/models/${SINGLE_FILE_MODEL.name}/download`);
      expect(res.status()).toBe(200);
      await waitForNewTask(request, SINGLE_FILE_MODEL.name, before, 'failed');
      expect((await modelInfo(request, SINGLE_FILE_MODEL.name)).status).toBe('failed');

      const removed = await request.delete(`${BASE_URL}/api/models/${SINGLE_FILE_MODEL.name}`);
      expect(removed.status()).toBe(200);
      expect(((await removed.json()) as ModelInfo).status).toBe('not_ready');
      expect((await modelInfo(request, SINGLE_FILE_MODEL.name)).status).toBe('not_ready');
    } finally {
      transientFailureArmed = false;
      await removeModelDir(SINGLE_FILE_MODEL.dir);
    }
  });

  /** 覆盖：可重试失败（下载源 5xx）不标注重试无效，重新触发下载新建任务并成功就绪（《模型管理》§2）。 */
  test('正常 - 可重试失败后重新触发下载应该新建任务并成功就绪', async ({ request }) => {
    const filePath = join(MODELS_ROOT, SINGLE_FILE_MODEL.dir, SINGLE_FILE_MODEL.fileName);
    try {
      // 清掉其它用例可能留下的状态（用例自洽）
      await request.delete(`${BASE_URL}/api/models/${SINGLE_FILE_MODEL.name}`);
      transientFailureArmed = true;

      const before = new Set(
        (await modelDownloadTasks(request, SINGLE_FILE_MODEL.name)).map((task) => task.task_id),
      );
      const res = await request.post(`${BASE_URL}/api/models/${SINGLE_FILE_MODEL.name}/download`);
      expect(res.status()).toBe(200);

      const failed = await waitForNewTask(request, SINGLE_FILE_MODEL.name, before, 'failed');
      expect(failed.failure_reason ?? '').not.toBe('');
      expect(failed.retry_ineffective, '可重试失败任务不应标重试无效').toBe(false);
      expect((await modelInfo(request, SINGLE_FILE_MODEL.name)).status).toBe('failed');

      const retried = await request.post(
        `${BASE_URL}/api/models/${SINGLE_FILE_MODEL.name}/download`,
      );
      expect(retried.status()).toBe(200);
      const succeeded = await waitForNewTask(
        request,
        SINGLE_FILE_MODEL.name,
        new Set([...before, failed.task_id]),
        'succeeded',
      );
      expect(succeeded.task_id).not.toBe(failed.task_id);
      expect(succeeded.progress).toBe(1);
      expect((await modelInfo(request, SINGLE_FILE_MODEL.name)).status).toBe('ready');
      expect(existsSync(filePath)).toBe(true);
    } finally {
      transientFailureArmed = false;
      await request.delete(`${BASE_URL}/api/models/${SINGLE_FILE_MODEL.name}`);
      await removeModelDir(SINGLE_FILE_MODEL.dir);
    }
  });
});
