#!/usr/bin/env bash
# Copyright 2026 Arayuz
# SPDX-License-Identifier: AGPL-3.0-only

# 安装 addlicense 到项目内 tools/addlicense/（gitignored，不入库）。
# 幂等：已安装则跳过；含 sha256 校验（checksums.txt），不符即删除中止。
set -eu

VERSION="${1:-v1.2.0}"
DEST="tools/addlicense"
BIN="$DEST/addlicense"
BASE="https://github.com/google/addlicense/releases/download/$VERSION"

if [ -x "$BIN" ]; then
    echo "  [✓] addlicense 已安装: $BIN"
    exit 0
fi

echo "  [✗] addlicense 缺失，安装 $VERSION ..."
mkdir -p "$DEST"

OS=$(uname -s)
ARCH=$(uname -m)
case "$OS-$ARCH" in
    Linux-x86_64)  ASSET="addlicense_${VERSION}_Linux_x86_64.tar.gz" ;;
    Linux-aarch64) ASSET="addlicense_${VERSION}_Linux_arm64.tar.gz" ;;
    Darwin-x86_64) ASSET="addlicense_${VERSION}_macOS_x86_64.tar.gz" ;;
    Darwin-arm64)  ASSET="addlicense_${VERSION}_macOS_arm64.tar.gz" ;;
    *) echo "错误: 不支持的平台 $OS-$ARCH，请手动下载 addlicense 解压到 $DEST/" >&2; exit 1 ;;
esac

echo "  >>> 下载 $ASSET ..."
if ! curl -fsSL "$BASE/$ASSET" -o "$DEST/$ASSET"; then
    echo "错误: 下载失败，可手动下载 $BASE/$ASSET 并解压到 $DEST/" >&2
    rm -rf "$DEST"
    exit 1
fi

echo "  >>> 下载 checksums.txt 并校验 sha256 ..."
if ! curl -fsSL "$BASE/checksums.txt" -o "$DEST/checksums.txt"; then
    echo "错误: checksums.txt 下载失败" >&2
    exit 1
fi

EXPECTED=$(awk -v a="$ASSET" '$2 == a { print $1 }' "$DEST/checksums.txt")
ACTUAL=$(sha256sum "$DEST/$ASSET" | awk '{print $1}')
if [ -z "$EXPECTED" ] || [ "$EXPECTED" != "$ACTUAL" ]; then
    echo "错误: sha256 校验失败（期望 $EXPECTED，实际 $ACTUAL），安装中止" >&2
    rm -rf "$DEST"
    exit 1
fi
echo "  [✓] sha256 校验通过"

tar -xzf "$DEST/$ASSET" -C "$DEST"
rm -f "$DEST/$ASSET" "$DEST/checksums.txt"
echo "  [✓] addlicense 已安装: $BIN"
