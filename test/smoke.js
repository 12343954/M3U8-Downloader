const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { createDownloadHelpers, validateMediaSegmentFile, getExpectedContentLength, assertDownloadedFileComplete } = require('../src/main/download-utils');
const { createTaskRuntime } = require('../src/main/task-runtime');
const { createTaskState } = require('../src/main/task-state');
const { resolveHttpUri, resolveMediaUri, resolveKeyUri } = require('../src/main/url-resolver');
const { taskStatus, percentFormat } = require('../static/scripts/global-vars');

async function run() {
    assert.strictEqual(resolveHttpUri('https://a.com/x/index.m3u8', 'seg.ts'), 'https://a.com/x/seg.ts');
    assert.strictEqual(resolveHttpUri('https://a.com/x/index.m3u8', '/seg.ts'), 'https://a.com/seg.ts');
    assert.strictEqual(resolveHttpUri('https://a.com/x/index.m3u8', 'https://b.com/seg.ts'), 'https://b.com/seg.ts');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm3u8-smoke-'));
    const localM3u8 = path.join(tmp, 'index.m3u8');
    const localSeg = path.join(tmp, 'seg.ts');
    const localKey = path.join(tmp, 'aes.key');
    fs.writeFileSync(localM3u8, '#EXTM3U');
    fs.writeFileSync(localSeg, 'data');
    fs.writeFileSync(localKey, 'key');
    assert.ok(resolveMediaUri(`file:///${localM3u8}`, '', 'seg.ts').endsWith('/seg.ts') || resolveMediaUri(`file:///${localM3u8}`, '', 'seg.ts').endsWith('\\seg.ts'));
    assert.ok(resolveKeyUri(`file:///${localM3u8}`, '', 'aes.key').includes('aes.key'));

    const runtime = createTaskRuntime();
    runtime.resetFromTasks([{ id: 1 }], false);
    assert.strictEqual(runtime.has(1), true);
    assert.strictEqual(runtime.isActive(1), false);
    runtime.start(1);
    assert.strictEqual(runtime.isActive(1), true);
    runtime.remove(1);
    assert.strictEqual(runtime.has(1), false);

    const helpers = createDownloadHelpers({ logger: console, isTaskActive: () => true });
    assert.strictEqual(helpers.getTaskDir(path.join(tmp, 'movie'), 'movie'), path.join(tmp, 'movie'));
    assert.strictEqual(helpers.getTaskDir(tmp, 'movie'), path.join(tmp, 'movie'));
    helpers.safeRemoveDir(tmp);
    assert.strictEqual(fs.existsSync(tmp), false);

    const state = createTaskState({
        taskStatus,
        i18n: { t: key => key },
        percentFormat
    });
    assert.strictEqual(state.canRestoreAsPaused(taskStatus.downloading), true);
    assert.strictEqual(state.canRestoreAsPaused(taskStatus.done), false);

    const payload = Buffer.alloc(9 * 1024 * 1024 + 17, 0x5a);
    const server = http.createServer((request, response) => {
        const matched = (request.headers.range || '').match(/^bytes=(\d+)-(\d+)$/);
        if (!matched) {
            response.writeHead(200, { 'Content-Length': payload.length });
            response.end(payload);
            return;
        }
        const start = Number.parseInt(matched[1], 10);
        const end = Number.parseInt(matched[2], 10);
        response.writeHead(206, {
            'Accept-Ranges': 'bytes',
            'Content-Length': end - start + 1,
            'Content-Range': `bytes ${start}-${end}/${payload.length}`
        });
        response.end(payload.subarray(start, end + 1));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const chunkTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm3u8-chunks-'));
    const chunkPath = path.join(chunkTmp, 'media.dl');
    try {
        const chunkResult = await helpers.downloadFileInChunks(`http://127.0.0.1:${port}/media.mp4`, chunkPath, {}, null, 2);
        assert.strictEqual(chunkResult.ok, true);
        assert.deepStrictEqual(fs.readFileSync(chunkPath), payload);
    } finally {
        await new Promise(resolve => server.close(resolve));
        helpers.safeRemoveDir(chunkTmp);
    }

    console.log('smoke ok');
}

run().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
