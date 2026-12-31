/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const WEIGHTS_PATH = resolve(SCRIPT_DIR, 'shard-weights.json');
const BASELINE_FILE = 'baseline.spec.ts';

// list reporter 通过行（可带 `[shard i/N] ` 前缀）：
//   ✓ <序号> tests/<file>:<line>:<col> › <titlePath> (<耗时>)
const LIST_LINE_RE =
  /^\s*(?:\[shard \d+\/\d+\]\s*)?✓\s+\d+\s+tests\/(\S+?):(\d+):(\d+)\s+›\s+(.*?)\s+\(([0-9]+(?:\.[0-9]+)?)(ms|s|m)\)\s*$/;
const UNIT_MS = { ms: 1, s: 1000, m: 60_000 };

export function parseListLog(text) {
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    const match = LIST_LINE_RE.exec(line);
    if (!match) continue;
    const [, file, , , titlePath, amount, unit] = match;
    entries.push({
      file: file.replace(/^tests\//, ''),
      titlePath,
      durationMs: Number(amount) * UNIT_MS[unit],
    });
  }
  return entries;
}

export function writeWeights(weights, outPath) {
  writeFileSync(outPath, `${JSON.stringify(weights, null, 2)}\n`);
}

function collectTests(suite, titlePath) {
  const tests = [];
  for (const spec of suite.specs ?? []) {
    const joined = titlePath.concat([spec.title]).join(' › ');
    tests.push({
      file: spec.file,
      line: spec.line,
      column: spec.column,
      title: spec.title,
      titlePathLine: `${spec.file}:${spec.line}:${spec.column} › ${joined}`,
      key: `${spec.file} › ${joined}`,
    });
  }
  for (const child of suite.suites ?? []) {
    tests.push(...collectTests(child, titlePath.concat([child.title])));
  }
  return tests;
}

function runList() {
  const result = spawnSync(
    process.execPath,
    ['./node_modules/.bin/playwright', 'test', '--list', '--reporter=json'],
    { cwd: SCRIPT_DIR, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.error) {
    console.error(`错误: playwright --list 启动失败: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.stderr.write(result.stderr ?? '');
    console.error(`错误: playwright --list 退出码 ${result.status}`);
    process.exit(1);
  }
  try {
    return JSON.parse(result.stdout);
  } catch (err) {
    console.error(`错误: playwright --list 输出不是合法 JSON: ${err.message}`);
    process.exit(1);
  }
}

function resolveBaseline(tests) {
  const baselineTests = tests.filter((test) => test.file === BASELINE_FILE);
  if (baselineTests.length !== 1) {
    console.error(
      `错误: 基线用例应唯一（${BASELINE_FILE} 内应有 1 条 test，实际 ${baselineTests.length} 条）`,
    );
    process.exit(1);
  }
  return baselineTests[0];
}

function matchCases(tests, names) {
  const matched = [];
  const seen = new Set();
  for (const name of names) {
    const candidates = tests.filter((test) => test.title === name || test.key === name);
    if (candidates.length === 0) {
      console.error(`错误: 未找到用例「${name}」`);
      process.exit(1);
    }
    if (candidates.length > 1) {
      console.error(
        `错误: 用例名「${name}」匹配到多条用例:\n- ${candidates.map((test) => test.key).join('\n- ')}`,
      );
      process.exit(1);
    }
    const test = candidates[0];
    if (!seen.has(test.key)) {
      seen.add(test.key);
      matched.push(test);
    }
  }
  return matched;
}

function computeRatio(durationMs, baselineMs) {
  return Math.max(0.01, Math.round((durationMs / baselineMs) * 100) / 100);
}

function main(argv) {
  if (argv.length === 0 || argv.some((name) => name.startsWith('-'))) {
    console.error('用法: node e2e/shard-weights.mjs <用例名> [<用例名> ...]');
    process.exit(1);
  }

  const tree = runList();
  const tests = (tree.suites ?? []).flatMap((suite) => collectTests(suite, []));
  const baseline = resolveBaseline(tests);
  const matched = matchCases(tests, argv);

  const selected = [baseline, ...matched.filter((test) => test.key !== baseline.key)];
  const dir = mkdtempSync(join(tmpdir(), 'shard-weights-'));
  const listPath = join(dir, 'test-list.txt');
  writeFileSync(listPath, selected.map((test) => `${test.titlePathLine}\n`).join(''));

  let result;
  try {
    result = spawnSync(
      process.execPath,
      ['./node_modules/.bin/playwright', 'test', '--test-list', listPath, '--reporter=list'],
      { cwd: SCRIPT_DIR, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  if (result.error) {
    console.error(`错误: playwright test 启动失败: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.stdout.write(result.stdout ?? '');
    process.stderr.write(result.stderr ?? '');
    console.error(`错误: playwright test 退出码 ${result.status}`);
    process.exit(1);
  }

  const durations = new Map();
  for (const entry of parseListLog(result.stdout ?? '')) {
    durations.set(`${entry.file} › ${entry.titlePath}`, entry.durationMs);
  }

  const baselineMs = durations.get(baseline.key);
  if (baselineMs === undefined || !(baselineMs > 0)) {
    console.error(`错误: 结果中缺少基线用例耗时（${baseline.key}）`);
    process.exit(1);
  }

  const ratios = new Map();
  for (const test of matched) {
    const durationMs = durations.get(test.key);
    if (durationMs === undefined) {
      console.error(`错误: 结果中缺少用例耗时（${test.key}）`);
      process.exit(1);
    }
    ratios.set(test.key, test.key === baseline.key ? 1 : computeRatio(durationMs, baselineMs));
  }

  let existing = {};
  if (existsSync(WEIGHTS_PATH)) {
    try {
      existing = JSON.parse(readFileSync(WEIGHTS_PATH, 'utf8'));
    } catch (err) {
      console.error(`错误: 权重表解析失败 (${WEIGHTS_PATH}): ${err.message}`);
      process.exit(1);
    }
  }

  const merged = { ...existing, [baseline.key]: 1 };
  for (const [key, ratio] of ratios) {
    merged[key] = ratio;
  }
  const sortedKeys = Object.keys(merged).sort();
  const weights = Object.fromEntries(sortedKeys.map((key) => [key, merged[key]]));
  try {
    writeWeights(weights, WEIGHTS_PATH);
  } catch (err) {
    console.error(`错误: 写出权重表失败 (${WEIGHTS_PATH}): ${err.message}`);
    process.exit(1);
  }

  console.log(`基线: ${baseline.key} 耗时 ${baselineMs}ms → 比值 1`);
  for (const test of matched) {
    console.log(`用例: ${test.key} 耗时 ${durations.get(test.key)}ms → 比值 ${ratios.get(test.key)}`);
  }
  console.log(`权重表已更新: ${WEIGHTS_PATH}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
