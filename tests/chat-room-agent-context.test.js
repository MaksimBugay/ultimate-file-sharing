const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../js/chat-room.js'), 'utf8');
const start = source.indexOf('    function readAgentContext(text)');
const end = source.indexOf('    function renderAgentContext(items)');
assert.ok(start >= 0 && end > start, 'readAgentContext not found in chat-room.js');
const constants = source.match(/const AGENT_CONTEXT_TYPES[^\n]+\n/)[0];

// Runs the page's readAgentContext(): the items of a message shown as a table, or null for one shown as text.
function readAgentContext(text) {
  const context = vm.createContext({ JSON, Object, Array });
  vm.runInContext(constants + source.slice(start, end) + '\nthis.readAgentContext = readAgentContext;', context);
  const items = context.readAgentContext(text);
  return items && JSON.parse(JSON.stringify(items));
}

test('an agent response with a result and a pull request is shown as a table', () => {
  const response = JSON.stringify({ items: [
    { type: 'STRING', name: 'result', value: 'Committed "Add getAndDelete(key)" into branch warmup-enhancement.' },
    { type: 'GITHUB_PULL_REQUEST', value: 'https://github.com/MaksimBugay/pushca/pull/2', name: 'MaksimBugay/pushca#2' }
  ] });
  assert.deepEqual(readAgentContext(response).map(item => item.type), ['STRING', 'GITHUB_PULL_REQUEST']);
});

test('every comagents agent context item type is shown as a table', () => {
  const items = ['STRING', 'FILE', 'GITHUB_REPOSITORY', 'GITHUB_PULL_REQUEST']
    .map(type => ({ type, name: type.toLowerCase(), value: 'https://example.com/x', description: null }));
  assert.equal(readAgentContext(JSON.stringify({ items })).length, 4);
});

test('other messages are shown as text', () => {
  assert.equal(readAgentContext('hello'), null);
  assert.equal(readAgentContext('{not json'), null);
  assert.equal(readAgentContext(JSON.stringify({ items: [{ type: 'UNKNOWN', name: 'a', value: 'b' }] })), null);
  assert.equal(readAgentContext(JSON.stringify({ items: [{ type: 'STRING', name: 'a' }] })), null);
});
