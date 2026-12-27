/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 任务系统查询 HTTP 契约 e2e
 *
 * 覆盖功能域：任务系统单任务查询与列表查询 HTTP 契约
 *
 * 关键点：
 * - 无查询条件与多个合法状态筛选均返回任务数组
 * - 未知任务类型返回空数组
 * - 不存在的任务返回 404 与错误信息
 * - JSON 请求体无法解析返回 400
 * - JSON 可解析但状态值无法识别返回 422
 * - 重试无效筛选字段为非布尔值时返回 422
 * - 用例只读任务接口，不构造私有根或改变全局状态
 */
import { test, expect, BASE_URL } from '../fixtures';

test.describe('Task query API', () => {
  /** 覆盖：docs/任务系统.md 的 ListTasks JSON 请求体契约 */
  test('正常 - 任务列表查询在无查询条件下应该返回 200 与任务数组', async ({ request }) => {
    const response = await request.post(`${BASE_URL}/api/tasks/query`, { data: {} });

    expect(response.status()).toBe(200);
    expect(Array.isArray(await response.json())).toBe(true);
  });

  /** 覆盖：docs/任务系统.md 的 ListTasks JSON 请求体契约 */
  test('正常 - 任务列表查询在同时筛选成功与失败状态时应该返回 200 与任务数组', async ({ request }) => {
    const response = await request.post(`${BASE_URL}/api/tasks/query`, {
      data: { statuses: ['succeeded', 'failed'] },
    });

    expect(response.status()).toBe(200);
    expect(Array.isArray(await response.json())).toBe(true);
  });

  /** 覆盖：docs/任务系统.md 的 ListTasks 多状态并集契约 */
  test('正常 - 任务列表查询在同时筛选创建与等待状态时应该返回 200 与任务数组', async ({ request }) => {
    const response = await request.post(`${BASE_URL}/api/tasks/query`, {
      data: { statuses: ['created', 'pending'] },
    });

    expect(response.status()).toBe(200);
    expect(Array.isArray(await response.json())).toBe(true);
  });

  /** 覆盖：docs/任务系统.md 的 GetTask 不存在任务错误契约 */
  test('异常 - 单任务查询在任务不存在时应该返回 404', async ({ request }) => {
    const taskId = 'e2e-missing-task';
    const response = await request.get(`${BASE_URL}/api/tasks/${taskId}`);

    expect(response.status()).toBe(404);
    expect(await response.json()).toEqual({ error: `任务 ${taskId} 不存在` });
  });

  /** 覆盖：docs/任务系统.md 的 ListTasks JSON 请求体契约 */
  test('正常 - 任务列表查询在任务类型未知时应该返回 200 与空数组', async ({ request }) => {
    const response = await request.post(`${BASE_URL}/api/tasks/query`, {
      data: { task_type: 'e2e-unknown-task-type' },
    });

    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual([]);
  });

  /** 覆盖：docs/任务系统.md 的 ListTasks JSON 请求体契约 */
  test('异常 - 任务列表查询在 JSON 可解析但状态值无法识别时应该返回 422', async ({ request }) => {
    const response = await request.post(`${BASE_URL}/api/tasks/query`, {
      data: { statuses: ['unknown'] },
    });

    expect(response.status()).toBe(422);
  });

  /** 覆盖：docs/任务系统.md 的 ListTasks JSON 请求体契约（retry_ineffective 为可选的布尔字段） */
  test('异常 - 任务列表查询在 retry_ineffective 为非布尔值时应该返回 422', async ({ request }) => {
    const response = await request.post(`${BASE_URL}/api/tasks/query`, {
      data: { retry_ineffective: 'true' },
    });

    expect(response.status()).toBe(422);
  });

  /** 覆盖：docs/任务系统.md 的 ListTasks JSON 请求体契约 */
  test('异常 - 任务列表查询在 JSON 请求体无法解析时应该返回 400', async ({ request }) => {
    const response = await request.post(`${BASE_URL}/api/tasks/query`, {
      headers: { 'Content-Type': 'application/json' },
      data: Buffer.from('{"statuses": invalid}'),
    });

    expect(response.status()).toBe(400);
  });
});
