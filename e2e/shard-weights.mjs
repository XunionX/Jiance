/**
 * Copyright 2026 Arayuz
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT = resolve(SCRIPT_DIR, 'shard-weights.json');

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

function main(argv) {
  const inputPath = argv[0];
  if (!inputPath) {
    console.error('用法: node e2e/shard-weights.mjs <list-report-log> [--out <path>]');
    process.exit(1);
  }
  let outPath = DEFAULT_OUT;
  if (argv.length > 1) {
    if (argv[1] !== '--out' || !argv[2] || argv.length > 3) {
      console.error('用法: node e2e/shard-weights.mjs <list-report-log> [--out <path>]');
      process.exit(1);
    }
    outPath = argv[2];
  }

  let logText;
  try {
    logText = readFileSync(inputPath, 'utf8');
  } catch (err) {
    console.error(`错误: 读取日志失败 (${inputPath}): ${err.message}`);
    process.exit(1);
  }

  const entries = parseListLog(logText);
  const weightsByKey = new Map();
  for (const entry of entries) {
    const key = `${entry.file} › ${entry.titlePath}`;
    weightsByKey.set(key, Math.max(1, Math.round(entry.durationMs / 1000)));
  }

  const sortedKeys = [...weightsByKey.keys()].sort();
  const weights = Object.fromEntries(sortedKeys.map((key) => [key, weightsByKey.get(key)]));
  try {
    writeWeights(weights, outPath);
  } catch (err) {
    console.error(`错误: 写出权重表失败 (${outPath}): ${err.message}`);
    process.exit(1);
  }

  console.log(`解析用例: ${entries.length} 条，权重键: ${sortedKeys.length} 个`);
  console.log(`权重表已写出: ${outPath}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
