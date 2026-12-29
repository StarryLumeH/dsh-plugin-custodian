/**
 * jobs.js —— 长任务的进度载体。
 *
 * 「批量启停 / 卸载 / 完整性检测 / 更新 / 重置」这些都是几十秒起步的操作，
 * 界面上需要转圈 + 逐条进度。做法统一：POST 拿到 jobId，然后轮询 GET。
 * 只有一份实现，避免每个功能各自发明一套进度协议。
 */
import { randomUUID } from 'node:crypto';

const MAX_JOBS = 24;
const MAX_LINES = 240;

export function createJobRegistry({ logger } = {}) {
  /** @type {Map<string, any>} */
  const jobs = new Map();

  function prune() {
    if (jobs.size <= MAX_JOBS) return;
    const finished = [...jobs.values()]
      .filter((job) => job.state !== 'running')
      .sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt));
    while (jobs.size > MAX_JOBS && finished.length) {
      jobs.delete(finished.shift().id);
    }
  }

  function push(job, level, text) {
    job.lines.push({ level, text, at: Date.now() });
    if (job.lines.length > MAX_LINES) job.lines.splice(0, job.lines.length - MAX_LINES);
    job.updatedAt = Date.now();
  }

  return {
    /**
     * 启动一个任务。runner 收到一个控制句柄，返回的结果会出现在 job.result。
     * runner 抛出即任务失败，错误信息保留给界面展示（绝不吞掉原因）。
     */
    start({ kind, title, total = 0 }, runner) {
      const job = {
        id: randomUUID(),
        kind,
        title,
        state: 'running',
        total,
        done: 0,
        step: '',
        lines: [],
        result: null,
        error: null,
        startedAt: Date.now(),
        updatedAt: Date.now(),
        endedAt: null,
      };
      jobs.set(job.id, job);
      prune();
      logger?.info('job', `开始 ${kind}: ${title}`);

      const handle = {
        progress(step, { done, total: nextTotal } = {}) {
          if (typeof step === 'string' && step) {
            job.step = step;
            push(job, 'info', step);
          }
          if (Number.isFinite(done)) job.done = done;
          if (Number.isFinite(nextTotal)) job.total = nextTotal;
          job.updatedAt = Date.now();
        },
        note(text) {
          push(job, 'info', text);
        },
        warn(text) {
          push(job, 'warn', text);
        },
        /** 只更新当前步骤文案与活跃时间，不追加日志行（等待进度用）。 */
        heartbeat(text) {
          if (typeof text === 'string' && text) job.step = text;
          job.updatedAt = Date.now();
        },
        setTotal(n) {
          job.total = n;
        },
      };

      Promise.resolve()
        .then(() => runner(handle))
        .then((result) => {
          job.result = result ?? null;
          job.state = 'done';
          job.endedAt = Date.now();
          logger?.info('job', `完成 ${kind}`);
        })
        .catch((error) => {
          job.error = error instanceof Error ? error.message : String(error);
          job.state = 'failed';
          job.endedAt = Date.now();
          push(job, 'error', job.error);
          logger?.error('job', `${kind} 失败：${job.error}`);
        })
        .finally(() => {
          job.done = job.total || job.done;
          job.updatedAt = Date.now();
        });

      return job.id;
    },

    get(id) {
      const job = jobs.get(id);
      if (!job) return null;
      return {
        id: job.id,
        kind: job.kind,
        title: job.title,
        state: job.state,
        total: job.total,
        done: job.done,
        step: job.step,
        lines: job.lines,
        result: job.result,
        error: job.error,
        startedAt: job.startedAt,
        endedAt: job.endedAt,
      };
    },
  };
}
