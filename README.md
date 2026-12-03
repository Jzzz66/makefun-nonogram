# Nonogram Solver — make.fun「Build the best nonogram solver, 2 December 2026」

[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/Jzzz66/makefun-nonogram/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/Jzzz66/makefun-nonogram/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)

Entered on [make.fun](https://make.fun/bounty/nonogram-solver-01-run-20261202).

## 运行方式

- 评分环境：`node /bot/main.ts`（Node 22）。程序读取输入目录（`MAKEFUN_INPUT_DIR` 或 `/input`）下所有 `puzzle.txt`，在输出目录（`MAKEFUN_OUTPUT_DIR` 或 `/output`）按实例子目录写 `solution.txt`。
- 本地：`node main.ts <inputDir> <outputDir>`。
- `puzzle.txt` 格式：首行宽高，其后依次为每行（上→下）、每列（左→右）的块长；`0` 表示无块。`solution.txt`：每行一个字符串，`#` 为填、`.` 为空。
- 本目录附 `puzzle.txt`/`solution.txt` 为 15×15 样例输入输出。

## 方法（原创实现）

1. **快速行求解 + 传播**：每条线用 O(k·L) 块放置 DP（前向/反向可行性）求出所有强制格，队列式传播到不动点；另有块自动机 DP 提供放置数与边际概率。
2. **全量失败文字探针**：每个未知格双向试探传播，矛盾的一侧强制取反，迭代到不动点。
3. **DFS**：分支于未知格最少的线、边际似然优先取值，每节点重复传播+探针；预算按面积分配（确定性节点/探针计数）。
4. **兜底**：边际偏置的随机贪心构造与精确 DP 距离下降（行替换+单格翻转）保留最优网格；大尺寸实例封顶投入以保证整组时限。

全程无随机时钟依赖（伪随机由题目内容播种）、无网络、无第三方依赖；两次运行输出逐字节一致。

## 本地验证（Node 24 实测，评分环境为 Node 22）

任务 kit 的 practice set（10 题，尺寸 22×17 至 65×69，校验器逐行逐列复核）：

- i001 22×17、i002 23×20、i003 30×24、i004 26×21、i005 44×43、i006 49×40：全部线索正确。
- i007 61×66、i008 60×67、i009 65×69、i010 65×68（60–70 档）：预算内未求得全对解，输出最优近似网格（该档为相变难点；kit 自带参考 search 在 i008 上 120 秒亦未解出）。
- 全套耗时约 21 秒（上限 60 秒）；连跑两次输出逐文件 diff 无差异（确定性通过）。
- 对照：house baseline line-guess 1.0.0 在同一 practice set 解出 2/10（i001、i003），本求解器 6/10。
- 自造混合尺寸 10 实例组（按任务档位与密度种植）：同样 6/10 全对、全套约 22 秒。
- 仓库体积：约 30 KB，远低于 1 MiB 上限。
