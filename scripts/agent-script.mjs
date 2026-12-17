// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

// 固定沙箱查询脚本执行入口，由 make agent-script 调用。
// 用法: node scripts/agent-script.mjs <工作区根> <脚本路径>
// 脚本必须位于 OpenCode 临时目录的 scripts/ 下（os.tmpdir()/opencode/scripts）；
// 当前工作区根只读挂载到 /workspace，OpenCode 临时目录的 out/ 读写挂载到 /out，
// 脚本目录只读挂载到 /script。容器命令统一使用 docker。

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const IMAGE = "localhost/jiance-sandbox";

function fail(message) {
    console.error(message);
    process.exit(1);
}

function run(command, args, options = {}) {
    const result = spawnSync(command, args, { stdio: "inherit", ...options });
    if (result.error) {
        fail(`错误: 无法执行命令 ${command}: ${result.error.message}`);
    }
    return result.status ?? 1;
}

if (process.argv.length !== 4) {
    fail("用法: node scripts/agent-script.mjs <工作区根> <脚本路径>");
}

const rootArg = process.argv[2];
const scriptArg = process.argv[3];

if (!rootArg || !fs.existsSync(rootArg) || !fs.statSync(rootArg).isDirectory()) {
    fail(`错误: 工作区根目录不存在: ${rootArg}`);
}
const root = fs.realpathSync(rootArg);

if (!scriptArg) {
    fail("用法: make agent-script SCRIPT=<脚本绝对路径>（脚本放 OpenCode 临时目录 scripts/ 下）");
}
if (!path.isAbsolute(scriptArg)) {
    fail(`错误: SCRIPT 必须为绝对路径: ${scriptArg}`);
}
if (!fs.existsSync(scriptArg) || !fs.statSync(scriptArg).isFile()) {
    fail(`错误: 脚本不存在或不是普通文件: ${scriptArg}`);
}

const scriptsDir = path.join(os.tmpdir(), "opencode", "scripts");
if (!fs.existsSync(scriptsDir) || !fs.statSync(scriptsDir).isDirectory()) {
    fail(`错误: 脚本目录不存在: ${scriptsDir}（请先把查询脚本写在该目录下）`);
}
const scriptsDirReal = fs.realpathSync(scriptsDir);
const scriptDirReal = fs.realpathSync(path.dirname(scriptArg));
const scriptName = path.basename(scriptArg);
const relativeDir = path.relative(scriptsDirReal, scriptDirReal);
if (relativeDir.startsWith("..") || path.isAbsolute(relativeDir)) {
    fail(`错误: 脚本必须位于 ${scriptsDirReal} 下: ${scriptArg}`);
}
const containerScript = path.posix.join("/script", ...relativeDir.split(path.sep).filter(Boolean), scriptName);

const ext = path.extname(scriptName).toLowerCase();
const runners = { ".py": "python3", ".js": "node", ".mjs": "node", ".cjs": "node", ".sh": "bash" };
const runner = runners[ext];
if (!runner) {
    fail(`错误: 不支持的脚本扩展名（仅支持 .py / .js / .mjs / .cjs / .sh）: ${scriptName}`);
}

const outDir = path.join(os.tmpdir(), "opencode", "out");
fs.mkdirSync(outDir, { recursive: true });

const inspect = spawnSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore" });
if (inspect.error) {
    fail(`错误: 无法执行命令 docker: ${inspect.error.message}`);
}
if (inspect.status !== 0) {
    console.log(`=== 沙箱镜像 ${IMAGE} 不存在，先构建 ===`);
    const sandboxDir = path.join(root, "scripts", "sandbox");
    const status = run("docker", ["build", "-f", path.join(sandboxDir, "Containerfile"), "-t", IMAGE, sandboxDir]);
    if (status !== 0) {
        process.exit(status);
    }
}

const status = run("docker", [
    "run",
    "--rm",
    "--network",
    "none",
    "-v",
    `${root}:/workspace:ro`,
    "-v",
    `${outDir}:/out:rw`,
    "-v",
    `${scriptsDirReal}:/script:ro`,
    "-w",
    "/workspace",
    IMAGE,
    runner,
    containerScript,
]);
process.exit(status);
