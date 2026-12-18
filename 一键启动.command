#!/bin/bash
set -e
cd "$(dirname "$0")"
NODE_BIN="$HOME/Library/Application Support/股票预测/runtime/node/bin/node"
if [[ ! -x "$NODE_BIN" ]]; then NODE_BIN="$(command -v node || true)"; fi
if [[ -z "$NODE_BIN" ]]; then
  echo "请先安装本项目指定的Node.js 22.23.4运行环境。"
  exit 1
fi
URL="$("$NODE_BIN" --input-type=module <<'JS'
import { manageService } from "./scripts/market-server.mjs";
try {
  const origin = await manageService({
    fetchImpl: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(10000) })
  });
  process.stdout.write(origin + "\n");
} catch (error) {
  console.error(error.status ? error.message : "本地页面启动失败，请核对 Node 及项目日志。");
  process.exitCode = 1;
}
JS
)"
echo "访问地址：$URL"
echo "关闭最后一个项目网页后，本项目自动退出。"
open "$URL/?v=$(date +%s)"
