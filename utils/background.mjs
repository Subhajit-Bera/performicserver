import { log } from '../middleware/requestContext.mjs';

const running = new Set();

/** Runs work after the response was sent. A failure is logged and never reaches the process. */
export const runInBackground = (label, work) => {
    const task = Promise.resolve()
        .then(work)
        .catch((err) => log('error', `[background] ${label} failed`, { error: err?.message ?? String(err) }))
        .finally(() => running.delete(task));
    running.add(task);
};

/** Resolves when all background work has finished. Used on shutdown and in tests. */
export const backgroundIdle = async () => {
    while (running.size > 0) await Promise.all(running);
};
