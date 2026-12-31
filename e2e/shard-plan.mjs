/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const WEIGHTS_PATH = join(SCRIPT_DIR, 'shard-weights.json');

export function collectTests(suite, titlePath) {
  const tests = [];
  for (const spec of suite.specs ?? []) {
    const joined = titlePath.concat([spec.title]).join(' › ');
    tests.push({
      file: spec.file,
      line: spec.line,
      column: spec.column,
      titlePathLine: `${spec.file}:${spec.line}:${spec.column} › ${joined}`,
      key: `${spec.file} › ${joined}`,
    });
  }
  for (const child of suite.suites ?? []) {
    tests.push(...collectTests(child, titlePath.concat([child.title])));
  }
  return tests;
}

export function bucketLpt(tests, shards) {
  const sorted = [...tests].sort((a, b) => {
    if (a.weight !== b.weight) return b.weight - a.weight;
    if (a.key < b.key) return -1;
    if (a.key > b.key) return 1;
    return 0;
  });
  const buckets = Array.from({ length: shards }, () => []);
  const totals = Array(shards).fill(0);
  for (const test of sorted) {
    let lightest = 0;
    for (let i = 1; i < shards; i++) {
      if (totals[i] < totals[lightest]) lightest = i;
    }
    buckets[lightest].push(test);
    totals[lightest] += test.weight;
  }
  return buckets;
}

export function writeShardLists(buckets, outDir) {
  mkdirSync(outDir, { recursive: true });
  buckets.forEach((bucket, index) => {
    const content = bucket.map((test) => `${test.titlePathLine}\n`).join('');
    writeFileSync(join(outDir, `shard-${index + 1}.txt`), content);
  });
}

export function verifyCoverage(tests, buckets) {
  const expectedKeys = new Set(tests.map((test) => test.key));
  const seenKeys = new Set();
  for (const bucket of buckets) {
    for (const test of bucket) {
      if (seenKeys.has(test.key)) {
        throw new Error(`覆盖校验失败: 用例重复 ${test.key}`);
      }
      if (!expectedKeys.has(test.key)) {
        throw new Error(`覆盖校验失败: 用例不在全量列表 ${test.key}`);
      }
      seenKeys.add(test.key);
    }
  }
  if (seenKeys.size !== expectedKeys.size) {
    throw new Error(`覆盖校验失败: 分片用例数 ${seenKeys.size} != 全量用例数 ${expectedKeys.size}`);
  }
}

export function runList() {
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

function main(argv) {
  let outDir = null;
  let shardsRaw = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') {
      outDir = argv[++i] ?? null;
    } else if (argv[i] === '--shards') {
      shardsRaw = argv[++i] ?? null;
    } else {
      console.error(`错误: 未知参数 ${argv[i]}（用法: node e2e/shard-plan.mjs --out <dir> --shards <N>）`);
      process.exit(1);
    }
  }
  if (!outDir) {
    console.error('用法: node e2e/shard-plan.mjs --out <dir> --shards <N>');
    process.exit(1);
  }
  if (!shardsRaw || !/^[1-9]\d*$/.test(shardsRaw)) {
    console.error(`错误: --shards 必须为正整数（当前值: ${shardsRaw ?? '空'}）`);
    process.exit(1);
  }
  const shards = Number(shardsRaw);

  let weights = {};
  if (existsSync(WEIGHTS_PATH)) {
    try {
      weights = JSON.parse(readFileSync(WEIGHTS_PATH, 'utf8'));
    } catch (err) {
      console.error(`错误: 权重表解析失败 (${WEIGHTS_PATH}): ${err.message}`);
      process.exit(1);
    }
  }

  const tree = runList();
  const tests = (tree.suites ?? [])
    .flatMap((suite) => collectTests(suite, []))
    .map((test) => {
      const weight = weights[test.key];
      return { ...test, weight: typeof weight === 'number' && weight > 0 ? weight : 100 };
    });

  const buckets = bucketLpt(tests, shards);
  try {
    verifyCoverage(tests, buckets);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  try {
    writeShardLists(buckets, outDir);
  } catch (err) {
    console.error(`错误: 写出分片列表失败 (${outDir}): ${err.message}`);
    process.exit(1);
  }

  let totalWeight = 0;
  buckets.forEach((bucket, index) => {
    const weightSum = bucket.reduce((sum, test) => sum + test.weight, 0);
    totalWeight += weightSum;
    console.log(`shard ${index + 1}/${shards}: ${bucket.length} tests, 权重合计 ${weightSum}`);
  });
  console.log(`total: ${tests.length} tests, 权重合计 ${totalWeight}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
