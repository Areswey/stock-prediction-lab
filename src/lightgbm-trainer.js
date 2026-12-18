import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { MODEL_ALGORITHM } from "./lightgbm-model.js";

/** 一个学习worker复用一个原生训练进程；排盘、箭头和准确率在JS中只读推演同一棵树。 */
export class LightGBMTrainer {
  constructor() { this.sequence = 0; this.pending = new Map(); this.child = null; }
  train(data) {
    if (!this.child) {
      const child = this.child = spawn(fileURLToPath(new URL("../runtime/lightgbm/bin/python", import.meta.url)),
        ["-u", fileURLToPath(new URL("../scripts/train_market_model.py", import.meta.url))],
        { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1",
          DYLD_FALLBACK_LIBRARY_PATH: fileURLToPath(new URL("../runtime/lightgbm/lib", import.meta.url)) } });
      let detail = "";
      child.stderr.on("data", chunk => { detail = (detail + chunk.toString()).slice(-4000); });
      const rejectAll = error => { for (const request of this.pending.values()) request.reject(error); this.pending.clear(); if (this.child === child) this.child = null; };
      child.on("error", () => rejectAll(new Error("LightGBM运行环境不可用，请按项目说明安装。")));
      child.on("exit", code => rejectAll(new Error(`LightGBM训练进程退出（${code}）：${detail}`)));
      createInterface({ input: child.stdout }).on("line", line => {
        let result;
        try { result = JSON.parse(line); } catch { rejectAll(new Error("LightGBM训练返回无效数据。")); child.kill(); return; }
        const request = this.pending.get(result.id);
        if (!request) return;
        this.pending.delete(result.id);
        result.error ? request.reject(new Error(`LightGBM训练失败：${result.error}`)) : request.resolve(result);
      });
    }
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(JSON.stringify({ ...data, id, algorithm: MODEL_ALGORITHM }) + "\n", error => {
        if (error) { this.pending.delete(id); reject(error); }
      });
    });
  }
  close() { this.child?.kill(); this.child = null; }
}
