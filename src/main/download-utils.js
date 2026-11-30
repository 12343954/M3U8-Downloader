const path = require('path');
const fs = require('fs');
const download = require('download');
const got = require('got');
const filenamify = require('filenamify');
const { pipeline } = require('stream');
const { promisify } = require('util');

const streamPipeline = promisify(pipeline);
const MIN_SEGMENT_BYTES = 16;
const DEFAULT_NO_PROGRESS_TIMEOUT = 90000;
const DIRECT_CHUNK_SIZE = 1024 * 1024;
const DIRECT_CHUNK_CONCURRENCY = 3;

function delay(ms, shouldCancel) {
    return new Promise(resolve => {
        const timer = setTimeout(() => {
            clearInterval(cancelTimer);
            resolve(false);
        }, ms);
        const cancelTimer = shouldCancel ? setInterval(() => {
            if (!shouldCancel()) return;
            clearTimeout(timer);
            clearInterval(cancelTimer);
            resolve(true);
        }, 100) : null;
    });
}

function getNoProgressTimeout(options) {
    const timeout = options && options.timeout;
    if (typeof timeout === 'number') return Math.max(timeout, DEFAULT_NO_PROGRESS_TIMEOUT);
    if (timeout && typeof timeout === 'object') {
        const values = [timeout.request, timeout.response, timeout.socket].filter(Number.isFinite);
        return Math.max(DEFAULT_NO_PROGRESS_TIMEOUT, ...values);
    }
    return DEFAULT_NO_PROGRESS_TIMEOUT;
}

function createActivityWatchdog({ uri, timeoutMs, logger, onTimeout }) {
    let stopped = false;
    let lastActivity = Date.now();
    const intervalMs = Math.min(5000, Math.max(1000, Math.floor(timeoutMs / 10)));
    const timer = setInterval(() => {
        if (stopped) return;
        const idleMs = Date.now() - lastActivity;
        if (idleMs < timeoutMs) return;
        stopped = true;
        clearInterval(timer);
        const error = new Error('download stalled: no progress for ' + idleMs + 'ms, url=' + uri);
        error.code = 'ESTALLED';
        logger && logger.error(error.message);
        onTimeout(error);
    }, intervalMs);

    return {
        touch() {
            lastActivity = Date.now();
        },
        stop() {
            stopped = true;
            clearInterval(timer);
        }
    };
}

function createDownloadHelpers({ logger, isTaskActive }) {
    function safeUnlink(filePath) {
        try {
            if (filePath && fs.existsSync(filePath)) {
                fs.rmSync(filePath, { force: true });
            }
        } catch (error) {
            logger && logger.error(error);
        }
    }

    function safeRemoveDir(dir) {
        try {
            if (dir && fs.existsSync(dir)) {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        } catch (error) {
            logger && logger.error(error);
        }
    }

    function quarantineFile(filePath, reason = 'invalid') {
        try {
            if (!filePath || !fs.existsSync(filePath)) return '';
            let target = filePath + '.invalid';
            if (fs.existsSync(target)) {
                target = filePath + '.' + Date.now() + '.invalid';
            }
            fs.renameSync(filePath, target);
            logger && logger.error('Quarantined media segment: ' + filePath + ' -> ' + target + ', reason=' + reason);
            return target;
        } catch (error) {
            logger && logger.error(error);
            return '';
        }
    }

    function getTaskDir(baseDir, taskName) {
        const safeTaskName = filenamify(taskName, { replacement: '_' });
        return path.basename(baseDir) == safeTaskName ? baseDir : path.join(baseDir, safeTaskName);
    }

    async function downloadFileWithRetry(uri, dir, options, taskId, maxRetries = 10, onRetry) {
        const filePath = path.join(dir, options.filename);
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            if (taskId != null && isTaskActive && !isTaskActive(taskId)) {
                return { ok: false, canceled: true };
            }
            let watchdog = null;
            try {
                let expectedBytes = null;
                let activeRequest = null;
                // Retrying is owned by this method.  Avoid got's implicit retries,
                // otherwise one visible retry can issue several hidden requests.
                const task = download(uri, dir, { ...options, retry: { limit: 0 } });
                watchdog = createActivityWatchdog({
                    uri,
                    timeoutMs: getNoProgressTimeout(options),
                    logger,
                    onTimeout: error => {
                        if (activeRequest && activeRequest.destroy) activeRequest.destroy(error);
                        else if (task.destroy) task.destroy(error);
                        else task.emit('error', error);
                    }
                });
                task.on('response', res => {
                    watchdog.touch();
                    expectedBytes = getExpectedContentLength(res && res.headers);
                });
                task.on('downloadProgress', () => watchdog.touch());
                task.on('request', req => {
                    activeRequest = req;
                    watchdog.touch();
                    const interval = setInterval(() => {
                        if (taskId != null && isTaskActive && !isTaskActive(taskId)) {
                            req.destroy();
                            clearInterval(interval);
                        }
                    }, 100);
                    req.once('close', () => clearInterval(interval));
                    req.once('error', () => clearInterval(interval));
                });
                await task;
                watchdog.stop();
                const actualBytes = assertDownloadedFileComplete(filePath, expectedBytes);
                return { ok: true, expectedBytes, actualBytes };
            } catch (err) {
                if (watchdog) watchdog.stop();
                logger && logger.error(`download failed, attempt=${attempt}/${maxRetries}, url=${uri}, error=${err && (err.code || err.message || err)}`);
                safeUnlink(filePath);
                if (taskId != null && isTaskActive && !isTaskActive(taskId)) {
                    return { ok: false, canceled: true, error: err };
                }
                if (attempt >= maxRetries) return { ok: false, error: err };
                if (onRetry) onRetry({ attempt: attempt + 1, maxRetries });
                const canceled = await delay(Math.min(30000, 1000 * attempt * attempt), () => taskId != null && isTaskActive && !isTaskActive(taskId));
                if (canceled) return { ok: false, canceled: true, error: err };
            }
        }
        return { ok: false };
    }

    async function downloadFileStreamWithRetry(uri, filePath, options, taskId, maxRetries = 10, onProgress, onRetry) {
        const gotOptions = { ...options };
        delete gotOptions.filename;
        const validateResponse = gotOptions.validateResponse;
        delete gotOptions.validateResponse;
        // Keep retry ownership here so the retry count and backoff remain bounded.
        gotOptions.retry = { limit: 0 };

        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            if (taskId != null && isTaskActive && !isTaskActive(taskId)) {
                return { ok: false, canceled: true };
            }

            let watchdog = null;
            try {
                fs.mkdirSync(path.dirname(filePath), { recursive: true });
                const stream = got.stream(uri, gotOptions);
                let interval;
                let expectedBytes = null;
                let activeRequest = null;
                watchdog = createActivityWatchdog({
                    uri,
                    timeoutMs: getNoProgressTimeout(gotOptions),
                    logger,
                    onTimeout: error => {
                        if (activeRequest && activeRequest.destroy) activeRequest.destroy(error);
                        else stream.destroy(error);
                    }
                });

                stream.on('response', res => {
                    watchdog.touch();
                    expectedBytes = getExpectedContentLength(res && res.headers);
                    if (validateResponse) {
                        try {
                            validateResponse(res);
                        } catch (error) {
                            stream.destroy(error);
                        }
                    }
                });

                stream.on('data', () => watchdog.touch());
                stream.on('downloadProgress', progress => {
                    watchdog.touch();
                    if (onProgress) onProgress(progress, attempt);
                });

                stream.on('request', req => {
                    activeRequest = req;
                    watchdog.touch();
                    interval = setInterval(() => {
                        if (taskId != null && isTaskActive && !isTaskActive(taskId)) {
                            req.destroy();
                        }
                    }, 100);
                    req.once('close', () => clearInterval(interval));
                    req.once('error', () => clearInterval(interval));
                });

                await streamPipeline(stream, fs.createWriteStream(filePath));
                if (interval) clearInterval(interval);
                watchdog.stop();

                const actualBytes = assertDownloadedFileComplete(filePath, expectedBytes);
                return { ok: true, expectedBytes, actualBytes };
            } catch (err) {
                if (watchdog) watchdog.stop();
                logger && logger.error(`stream download failed, attempt=${attempt}/${maxRetries}, url=${uri}, error=${err && (err.code || err.message || err)}`);
                safeUnlink(filePath);
                if (taskId != null && isTaskActive && !isTaskActive(taskId)) {
                    return { ok: false, canceled: true, error: err };
                }
                if (attempt >= maxRetries) return { ok: false, error: err };
                if (onRetry) onRetry({ attempt: attempt + 1, maxRetries, error: err });
                const canceled = await delay(Math.min(30000, 1000 * attempt * attempt), () => taskId != null && isTaskActive && !isTaskActive(taskId));
                if (canceled) return { ok: false, canceled: true, error: err };
            }
        }
        return { ok: false };
    }

    async function probeByteRange(uri, options, taskId) {
        if (taskId != null && isTaskActive && !isTaskActive(taskId)) return { canceled: true };
        const gotOptions = { ...options, retry: { limit: 0 }, throwHttpErrors: false };
        delete gotOptions.filename;
        const headers = { ...(gotOptions.headers || {}), Range: 'bytes=0-0' };
        const response = await new Promise((resolve, reject) => {
            const stream = got.stream(uri, { ...gotOptions, headers });
            stream.once('error', reject);
            stream.once('response', res => {
                resolve({ statusCode: res.statusCode, headers: res.headers });
                stream.destroy();
            });
        });
        if (taskId != null && isTaskActive && !isTaskActive(taskId)) return { canceled: true };
        const contentRange = response.headers && response.headers['content-range'];
        const matched = typeof contentRange === 'string' && contentRange.match(/^bytes\s+0-0\/(\d+)$/i);
        if (response.statusCode !== 206 || !matched) return { supported: false };
        const total = Number.parseInt(matched[1], 10);
        return Number.isFinite(total) && total > 0 ? { supported: true, total } : { supported: false };
    }

    async function downloadFileInChunks(uri, filePath, options, taskId, maxRetries = 5, onProgress, onRetry) {
        let probe;
        try {
            probe = await probeByteRange(uri, options, taskId);
        } catch (error) {
            logger && logger.info(`Range probe failed, fallback to stream download, url=${uri}, error=${error.code || error.message}`);
            return { ok: false, rangeUnsupported: true, error };
        }
        if (probe.canceled) return { ok: false, canceled: true };
        if (!probe.supported) return { ok: false, rangeUnsupported: true };

        const partsDir = filePath + '.parts-1mb';
        fs.mkdirSync(partsDir, { recursive: true });
        const chunks = [];
        for (let start = 0, index = 0; start < probe.total; start += DIRECT_CHUNK_SIZE, index++) {
            const end = Math.min(probe.total - 1, start + DIRECT_CHUNK_SIZE - 1);
            chunks.push({ index, start, end, size: end - start + 1, path: path.join(partsDir, `${index}.part`) });
        }

        const transferred = new Map();
        chunks.forEach(chunk => {
            if (fs.existsSync(chunk.path) && fs.statSync(chunk.path).size === chunk.size) transferred.set(chunk.index, chunk.size);
        });
        const reportProgress = () => onProgress && onProgress({
            transferred: Array.from(transferred.values()).reduce((sum, value) => sum + value, 0),
            total: probe.total
        });
        reportProgress();

        let nextIndex = 0;
        let stopped = false;
        let failure = null;
        const getNextChunk = () => {
            while (nextIndex < chunks.length) {
                const chunk = chunks[nextIndex++];
                if (!transferred.has(chunk.index)) return chunk;
            }
            return null;
        };
        const workers = Array.from({ length: Math.min(DIRECT_CHUNK_CONCURRENCY, chunks.length) }, async () => {
            while (!stopped) {
                const chunk = getNextChunk();
                if (!chunk) return;
                const headers = { ...(options.headers || {}), Range: `bytes=${chunk.start}-${chunk.end}` };
                const result = await downloadFileStreamWithRetry(uri, chunk.path, {
                    ...options,
                    headers,
                    validateResponse: response => {
                        if (response.statusCode === 206 && response.headers['content-range'] === `bytes ${chunk.start}-${chunk.end}/${probe.total}`) return;
                        const error = new Error(`server ignored byte range ${chunk.start}-${chunk.end}`);
                        error.code = 'ERANGE_UNSUPPORTED';
                        throw error;
                    }
                }, taskId, maxRetries, progress => {
                    transferred.set(chunk.index, progress.transferred || 0);
                    reportProgress();
                }, retry => {
                    transferred.set(chunk.index, 0);
                    reportProgress();
                    onRetry && onRetry({ ...retry, chunkIndex: chunk.index + 1, chunkCount: chunks.length });
                });
                if (!result.ok) {
                    stopped = true;
                    failure = result;
                    return;
                }
                transferred.set(chunk.index, chunk.size);
                reportProgress();
            }
        });
        await Promise.all(workers);
        if (failure) {
            if (failure.canceled) return failure;
            if (failure.error && failure.error.code === 'ERANGE_UNSUPPORTED') {
                safeRemoveDir(partsDir);
                return { ...failure, rangeUnsupported: true };
            }
            return failure;
        }

        const joiningPath = filePath + '.joining';
        safeUnlink(joiningPath);
        try {
            const outputFd = await fs.promises.open(joiningPath, 'w');
            try {
                const buffer = Buffer.allocUnsafe(1024 * 1024);
                for (const chunk of chunks) {
                    const inputFd = await fs.promises.open(chunk.path, 'r');
                    try {
                        for (let position = 0; position < chunk.size;) {
                            const { bytesRead: bytes } = await inputFd.read(buffer, 0, Math.min(buffer.length, chunk.size - position), position);
                            if (!bytes) throw new Error(`incomplete chunk: ${chunk.index}`);
                            let written = 0;
                            while (written < bytes) {
                                const result = await outputFd.write(buffer, written, bytes - written);
                                if (!result.bytesWritten) throw new Error('failed to write merged file');
                                written += result.bytesWritten;
                            }
                            position += bytes;
                        }
                    } finally {
                        await inputFd.close();
                    }
                }
            } finally {
                await outputFd.close();
            }
            assertDownloadedFileComplete(joiningPath, probe.total);
            safeUnlink(filePath);
            fs.renameSync(joiningPath, filePath);
            safeRemoveDir(partsDir);
            return { ok: true, expectedBytes: probe.total, actualBytes: probe.total };
        } catch (error) {
            safeUnlink(joiningPath);
            return { ok: false, error };
        }
    }

    return {
        safeUnlink,
        safeRemoveDir,
        quarantineFile,
        getTaskDir,
        validateMediaSegmentFile,
        downloadFileWithRetry,
        downloadFileStreamWithRetry,
        downloadFileInChunks
    };
}

function getExpectedContentLength(headers) {
    if (!headers) return null;
    if (headers['content-encoding']) return null;
    const value = headers['content-length'];
    if (value == null) return null;
    const expectedBytes = Number.parseInt(Array.isArray(value) ? value[0] : value, 10);
    return Number.isFinite(expectedBytes) && expectedBytes >= 0 ? expectedBytes : null;
}

function assertDownloadedFileComplete(filePath, expectedBytes) {
    if (!fs.existsSync(filePath)) {
        throw new Error('downloaded file is missing: ' + filePath);
    }

    const actualBytes = fs.statSync(filePath).size;
    if (actualBytes <= 0) {
        throw new Error('downloaded file is empty: ' + filePath);
    }

    if (expectedBytes != null && actualBytes !== expectedBytes) {
        throw new Error('downloaded file size mismatch: ' + filePath + ', expected=' + expectedBytes + ', actual=' + actualBytes);
    }

    return actualBytes;
}

function parseId3PayloadSize(buffer) {
    if (buffer.length < 10 || buffer.toString('ascii', 0, 3) !== 'ID3') return 0;
    return 10 +
        ((buffer[6] & 0x7f) << 21) +
        ((buffer[7] & 0x7f) << 14) +
        ((buffer[8] & 0x7f) << 7) +
        (buffer[9] & 0x7f);
}

function hasMpegTsSync(buffer) {
    const start = parseId3PayloadSize(buffer);
    for (let offset = start; offset < Math.min(start + 188, buffer.length); offset++) {
        if (buffer[offset] !== 0x47) continue;
        let hits = 0;
        for (let pos = offset; pos < buffer.length; pos += 188) {
            if (buffer[pos] !== 0x47) break;
            hits++;
            if (hits >= 3) return true;
        }
    }
    return false;
}

function hasMp4Box(buffer) {
    if (buffer.length < 12) return false;
    const box = buffer.toString('ascii', 4, 8);
    return ['ftyp', 'moof', 'mdat', 'styp'].includes(box);
}

function hasAdtsHeader(buffer) {
    return buffer.length >= 2 && buffer[0] === 0xff && (buffer[1] & 0xf0) === 0xf0;
}

function isTextErrorPayload(buffer) {
    const sample = buffer.toString('utf8', 0, Math.min(buffer.length, 512)).trimStart().toLowerCase();
    return /^<!doctype\b/.test(sample) ||
        /^<html\b/.test(sample) ||
        /^<\?xml\b/.test(sample) ||
        /^<error\b/.test(sample) ||
        /^\{/.test(sample) ||
        /^\[/.test(sample);
}

function validateMediaSegmentFile(filePath) {
    if (!fs.existsSync(filePath)) {
        return { ok: false, reason: 'missing' };
    }

    const stat = fs.statSync(filePath);
    if (stat.size < MIN_SEGMENT_BYTES) {
        return { ok: false, reason: 'too small (' + stat.size + ' bytes)' };
    }

    const fd = fs.openSync(filePath, 'r');
    try {
        const buffer = Buffer.alloc(Math.min(stat.size, 4096));
        fs.readSync(fd, buffer, 0, buffer.length, 0);

        if (isTextErrorPayload(buffer)) {
            return { ok: false, reason: 'text error payload' };
        }

        if (hasMpegTsSync(buffer) || hasMp4Box(buffer) || hasAdtsHeader(buffer)) {
            return { ok: true };
        }

        return { ok: false, reason: 'unknown media signature' };
    } finally {
        fs.closeSync(fd);
    }
}

module.exports = {
    validateMediaSegmentFile,
    getExpectedContentLength,
    assertDownloadedFileComplete,
    createDownloadHelpers
};
