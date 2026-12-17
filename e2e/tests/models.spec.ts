/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 自动翻译模型管理（后端）e2e
 *
 * 覆盖功能域：内置模型清单与状态查询、固定模型目录的就绪判定与删除、未知模型的错误面、
 * 模型下载（假清单 + 本地假文件服务器下的真实 HTTP 下载 / 校验 / 落盘 / 删除）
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
  readonly downloaded_bytes: number;
  readonly total_bytes: number | null;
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

  /** 本地假文件服务器：`nanosakura` 路径返回 404，`comic-text-detector` 路径返回截断字节，其余路径返回假模型文件字节。 */
  let server: ReturnType<typeof createServer>;

  test.beforeAll(async () => {
    fakeModelBody = readFileSync(FAKE_MODEL_BIN);
    server = createServer((req, res) => {
      if (req.url?.includes(NOT_FOUND_MODEL)) {
        res.writeHead(404, { 'Content-Type': 'text/plain', Connection: 'close' });
        res.end();
        return;
      }
      const body = req.url?.includes(CHECKSUM_MISMATCH_MODEL)
        ? fakeModelBody.subarray(0, fakeModelBody.length - 1)
        : fakeModelBody;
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

  /** 覆盖：下载校验失败（哈希不匹配）后模型标记失败、固定路径不落文件、临时 `.part` 被清理。 */
  test('异常 - 下载校验失败在哈希不匹配时应该标记失败且不落固定路径', async ({ request }) => {
    const modelDir = join(MODELS_ROOT, CHECKSUM_MISMATCH_MODEL);
    const filePath = join(modelDir, 'model.onnx');
    try {
      const res = await request.post(
        `${BASE_URL}/api/models/${CHECKSUM_MISMATCH_MODEL}/download`,
      );
      expect(res.status()).toBe(200);

      await expect
        .poll(async () => (await modelInfo(request, CHECKSUM_MISMATCH_MODEL)).status, {
          message: '哈希不匹配应转为下载失败',
          timeout: 20000,
        })
        .toBe('failed');

      expect(existsSync(filePath)).toBe(false);
      const entries = existsSync(modelDir) ? await readdir(modelDir) : [];
      expect(entries.filter((name) => name.endsWith('.part'))).toEqual([]);
    } finally {
      await removeModelDir(CHECKSUM_MISMATCH_MODEL);
    }
  });

  /** 覆盖：下载源返回非 2xx（404）时模型标记下载失败、固定路径不落文件、临时 `.part` 被清理（《模型管理》§2 I3、§4 `failed`）。 */
  test('异常 - 模型下载在下载源返回 404 时应该标记失败且不落固定路径', async ({ request }) => {
    const modelDir = join(MODELS_ROOT, NOT_FOUND_MODEL);
    const filePath = join(modelDir, 'model.onnx');
    try {
      const res = await request.post(`${BASE_URL}/api/models/${NOT_FOUND_MODEL}/download`);
      expect(res.status()).toBe(200);

      await expect
        .poll(async () => (await modelInfo(request, NOT_FOUND_MODEL)).status, {
          message: '下载源返回 404 应转为下载失败',
          timeout: 20000,
        })
        .toBe('failed');

      expect(existsSync(filePath)).toBe(false);
      const entries = existsSync(modelDir) ? await readdir(modelDir) : [];
      expect(entries.filter((name) => name.endsWith('.part'))).toEqual([]);
    } finally {
      await removeModelDir(NOT_FOUND_MODEL);
    }
  });
});
