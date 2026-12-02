import { options, printResult, readBrief, runWorker, workerFlags, workerOptions } from './codex-worker.mjs';

try {
  const values = options(process.argv.slice(2), workerFlags, ['worktree', 'no-fallback']);
  const task = await runWorker(workerOptions(values, true), await readBrief());
  printResult(task, true);
} catch (error) {
  console.error(`执行器异常：${error.message}`);
  process.exitCode = 1;
}
