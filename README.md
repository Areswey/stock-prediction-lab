# 股票预测研究工具

本地运行的市场与命理规则研究工具，将命理关系分析、行情下载、LightGBM 训练和预测复核放在一个界面中。

## 功能

- 支持数字货币、美股和 A股的日K检索与下载。
- 提供命理规则分析、时间线与公开案例格式演示。
- 支持专有模型、共用模型研究、训练任务管理和预测准确率复核。
- 在本机保存行情、模型及任务记录。

这是研究性实现。仓库不包含原本机训练样本、模型、预测记录或已验证的样本外预测成绩；代码公开不代表预测有效性已经得到证明。

## 环境与安装

需要 Node.js 22.23.4 或兼容且内置 SQLite 不低于 3.51.3 的版本，以及 Python 3 和可用的 OpenMP 运行库。

```sh
python3 -m venv runtime/lightgbm
runtime/lightgbm/bin/python -m pip install -r requirements.txt
npm start
```

`npm start` 输出本机访问地址，在浏览器打开即可。安装后的 LightGBM 必须能够在本机正常导入。
若系统提示缺少 OpenMP，须先安装与 Python 架构匹配的 OpenMP 运行库。数据源凭据在运行后的本地设置中填写，不随源码提供。
美股行情需用户自己的 Alpaca 数据权限；其他受限来源同样取决于用户权限与源端可用性。

## 测试

```sh
npm test
```

训练相关测试依赖上述 LightGBM 环境。公开版本移除了仅检查旧私人目录固定文件清单的历史验收项，保留应用行为测试。

## 数据和第三方组件

`data/public-cases.sample.json` 为格式示例。其余行情与用户记录在首次使用后由本地建立。
图表使用 TradingView Lightweight Charts，保留原组件声明及 Apache-2.0 许可证，详见 `THIRD_PARTY_NOTICES.md`。
