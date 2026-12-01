const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../js/chat-room.js'), 'utf8');
const start = source.indexOf('    // The logs room is joined on the first copy');
const end = source.indexOf('    function sendDraft()');
assert.ok(start >= 0 && end > start, 'Delivery functions not found in chat-room.js');

// A fake channel session that records what it was asked to do; `fail` lists operations that throw once.
function channel(name, calls, fail, joins) {
  return {
    async join(options) {
      calls.push(`${name}:join`);
      joins.push(options);
      if (fail.delete(`${name}:join`)) throw Object.assign(new Error('missing'), { code: 'CHANNEL_NOT_FOUND' });
    },
    async send(text) {
      calls.push(`${name}:send:${text}`);
      if (fail.delete(`${name}:send`)) throw new Error('The message was not sent');
      return { message: { text }, echoed: false };
    }
  };
}

// Runs the page's deliver() for one pending message, in a Q&A room (with a logs copy) or any other room.
function harness({ qAndA = true, fail = [] } = {}) {
  const calls = [];
  const joins = [];
  const failing = new Set(fail);
  const states = [];
  const article = { dataset: {}, replaced: null, replaceWith(sent) { this.replaced = sent; } };
  const context = vm.createContext({
    console: { error() {} },
    rawText: new WeakMap([[article, 'hello']]),
    delivered: new WeakMap(),
    session: channel('qa', calls, failing, joins),
    logsCopy: qAndA ? channel('logs', calls, failing, joins) : null,
    setPendingState: (target, state, failure) => states.push(failure ? `${state}: ${failure}` : state),
    buildMessage: message => ({ message, dataset: {}, nextElementSibling: null }),
    refreshGrouping() {},
    refreshEmptyState() {},
    scheduleLayout() {}
  });
  vm.runInContext('let logsJoined = false;\n' + source.slice(start, end) + '\nthis.deliver = deliver;', context);
  return { calls, joins, states, article, deliver: () => context.deliver(article) };
}

test('a Q&A room message is sent to the Q&A room, then copied to the logs room it joins once', async () => {
  const { calls, joins, states, article, deliver } = harness();
  await deliver();
  assert.deepEqual(calls, ['qa:send:hello', 'logs:join', 'logs:send:hello']);
  // the comagents backend adds session room members, never the page
  assert.deepEqual(JSON.parse(JSON.stringify(joins)), [{ addMember: false }]);
  assert.deepEqual(states, ['sending']);
  assert.equal(article.replaced.message.text, 'hello');
});

test('a message outside a Q&A room is sent to its room only', async () => {
  const { calls, article, deliver } = harness({ qAndA: false });
  await deliver();
  assert.deepEqual(calls, ['qa:send:hello']);
  assert.ok(article.replaced);
});

test('a failed logs copy is retried without sending the message to the Q&A room again', async () => {
  const { calls, states, article, deliver } = harness({ fail: ['logs:send'] });
  await deliver();
  assert.deepEqual(states, ['sending', 'failed: Not copied to the session logs.']);
  assert.equal(article.replaced, null);
  await deliver();
  assert.deepEqual(calls, ['qa:send:hello', 'logs:join', 'logs:send:hello', 'logs:send:hello']);
  assert.ok(article.replaced);
});

test('a missing logs room fails the copy, and Retry joins it again', async () => {
  const { calls, states, deliver } = harness({ fail: ['logs:join'] });
  await deliver();
  assert.deepEqual(states, ['sending', 'failed: Not copied to the session logs.']);
  await deliver();
  assert.deepEqual(calls, ['qa:send:hello', 'logs:join', 'logs:join', 'logs:send:hello']);
});

test('a message the Q&A room did not accept is not sent', async () => {
  const { calls, states, deliver } = harness({ fail: ['qa:send'] });
  await deliver();
  assert.deepEqual(calls, ['qa:send:hello']);
  assert.deepEqual(states, ['sending', 'failed: Not sent.']);
  await deliver();
  assert.deepEqual(calls, ['qa:send:hello', 'qa:send:hello', 'logs:join', 'logs:send:hello']);
});
