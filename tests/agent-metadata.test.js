const test = require('node:test');
const assert = require('node:assert/strict');
const {decodeJson, cachedLoader} = require('../js/agent-metadata.js');

test('decodes UTF-8 metadata and rejects malformed Base64, UTF-8 and JSON', () => {
    const data = {city: 'Київ'};
    assert.deepEqual(decodeJson(Buffer.from(JSON.stringify(data)).toString('base64')), data);
    for (const value of ['???', 'Iv8i', 'ew==']) assert.throws(() => decodeJson(value));
});

test('agent lists expire one minute after success and share in-flight requests', async () => {
    let time = 0;
    let calls = 0;
    const load = cachedLoader(async () => ++calls, () => time);
    const first = load();
    time = 90_000;
    assert.equal(load(), first);
    assert.equal(await first, 1);
    time += 59_999;
    assert.equal(await load(), 1);
    time++;
    assert.deepEqual(await Promise.all([load(), load()]), [2, 2]);
});

test('failed metadata refresh is retried on the next request', async () => {
    let calls = 0;
    let time = 0;
    const load = cachedLoader(async () => {
        if (++calls === 2) throw new Error('offline');
        return calls;
    }, () => time);
    assert.equal(await load(), 1);
    time = 60_000;
    await assert.rejects(load(), /offline/);
    assert.equal(await load(), 3);
});
