const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const source = fs.readFileSync(require.resolve('../js/chat-room.js'), 'utf8');
const start = source.indexOf('    function validId(value)');
const end = source.indexOf('    function showSetup(params)');
assert.ok(start >= 0 && end > start, 'URL parameter functions not found in chat-room.js');
const constants = ['DEFAULT_WORKSPACE_ID', 'COMAGENTS_WORKSPACE_ID', 'COMAGENTS_ROOM_PREFIX', 'ViewType', 'MAX_ID_LENGTH', 'AVATAR_ALIASES']
  .map(name => source.match(new RegExp(`const ${name}[^\\n]+\\n`))[0]).join('');

// Loads the page's parameter functions for the given query string.
function page(search) {
  const context = vm.createContext({
    URLSearchParams, Object, crypto: webcrypto,
    window: { location: { search } },
    Avatar: Object.freeze({ HUMAN_MANAGER: 'human-manager', AI_AGENT: 'ai-agent' })
  });
  vm.runInContext(constants + source.slice(start, end)
    + '\nthis.readParams = readParams; this.setupChoice = setupChoice;', context);
  return context;
}

const readParams = search => page(search).readParams();

// What the setup dialog submits for a link opened with `search`: the room it starts and the query it writes.
function setupChoice(search, form) {
  const context = page(search);
  const { chosen, query } = context.setupChoice(context.readParams(), form);
  return { chosen: JSON.parse(JSON.stringify(chosen)), query: Object.fromEntries(query) };
}

test('workspace defaults to secure-chat', () => {
  assert.equal(readParams('?channelId=room-1&accountId=anna').workspaceId, 'secure-chat');
  assert.equal(readParams('?channelId=room-1&accountId=anna&workspaceId=%20%20').workspaceId, 'secure-chat');
});

test('workspaceId picks another workspace, e.g. for comagents agent session chats', () => {
  const params = readParams('?channelId=code_review_session_1&accountId=MBugai&avatar=human-manager'
    + '&workspaceId=comagents-secure-chat');
  assert.equal(params.workspaceId, 'comagents-secure-chat');
  assert.equal(params.channelId, 'code_review_session_1');
  assert.equal(params.accountId, 'MBugai');
});

test('an invalid workspaceId falls back to the default', () => {
  assert.equal(readParams(`?workspaceId=${'x'.repeat(129)}`).workspaceId, 'secure-chat');
  assert.equal(readParams('?workspaceId=a%07b').workspaceId, 'secure-chat');
});

test('comagentsSessionId opens the session logs room in the comagents-realm workspace by default', () => {
  const params = readParams('?comagentsSessionId=s-42&accountId=anna');
  assert.equal(params.channelId, 'comagents_agent_session_logs_s-42');
  assert.equal(params.workspaceId, 'comagents-realm');
});

test('viewType picks the q_and_a or logs session room', () => {
  assert.equal(readParams('?comagentsSessionId=s-42&viewType=q_and_a').channelId, 'comagents_agent_session_q_and_a_s-42');
  assert.equal(readParams('?comagentsSessionId=s-42&viewType=logs').channelId, 'comagents_agent_session_logs_s-42');
  assert.equal(readParams('?comagentsSessionId=s-42&viewType=other').channelId, 'comagents_agent_session_logs_s-42');
});

test('a comagents session always uses comagents-realm and ignores channelId and workspaceId', () => {
  const params = readParams('?comagentsSessionId=s-42&channelId=room-1&workspaceId=secure-chat');
  assert.equal(params.channelId, 'comagents_agent_session_logs_s-42');
  assert.equal(params.workspaceId, 'comagents-realm');
});

test('a session id too long for a room id leaves the room unset', () => {
  for (const sessionId of ['x'.repeat(120), 'x'.repeat(129)]) {
    const params = readParams(`?comagentsSessionId=${sessionId}&channelId=room-1`);
    assert.equal(params.channelId, '');
    assert.equal(params.workspaceId, 'comagents-realm');
    assert.equal(params.sessionView, 'logs');
  }
});

test('an empty comagentsSessionId is no session link', () => {
  const params = readParams('?comagentsSessionId=%20&channelId=room-1');
  assert.equal(params.sessionView, null);
  assert.equal(params.channelId, 'room-1');
});

test('the setup dialog of a session link keeps its room and avatar, only the account id is entered', () => {
  const { chosen, query } = setupChoice('?comagentsSessionId=s-42&viewType=q_and_a&avatar=ai',
    { channelId: 'other-room', accountId: 'anna', avatar: 'human-manager' });
  assert.equal(chosen.channelId, 'comagents_agent_session_q_and_a_s-42');
  assert.equal(chosen.workspaceId, 'comagents-realm');
  assert.equal(chosen.sessionView, 'q_and_a');
  assert.equal(chosen.accountId, 'anna');
  assert.equal(chosen.avatar, 'ai-agent');
  assert.deepEqual(query, { comagentsSessionId: 's-42', viewType: 'q_and_a', accountId: 'anna', avatar: 'ai-agent' });
  const human = setupChoice('?comagentsSessionId=s-42', { channelId: '', accountId: 'anna', avatar: 'ai-agent' });
  assert.equal(human.chosen.avatar, 'human-manager');
  assert.equal(human.query.avatar, 'human-manager');
});

test('the setup dialog of a channelId link opens the room entered, keeping a non-default workspace', () => {
  const { chosen, query } = setupChoice('?channelId=room-1&workspaceId=comagents-realm',
    { channelId: 'room-2', accountId: 'anna', avatar: 'ai-agent' });
  assert.equal(chosen.channelId, 'room-2');
  assert.equal(chosen.sessionView, null);
  assert.deepEqual(query, { channelId: 'room-2', accountId: 'anna', avatar: 'ai-agent', workspaceId: 'comagents-realm' });
  const generated = setupChoice('', { channelId: '', accountId: 'anna', avatar: 'human-manager' });
  assert.match(generated.chosen.channelId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(generated.query, { channelId: generated.chosen.channelId, accountId: 'anna', avatar: 'human-manager' });
});

test('a comagents session room has the view it was opened with', () => {
  assert.equal(readParams('?comagentsSessionId=s-42&accountId=anna').sessionView, 'logs');
  assert.equal(readParams('?comagentsSessionId=s-42&viewType=logs').sessionView, 'logs');
  assert.equal(readParams('?comagentsSessionId=s-42&viewType=q_and_a').sessionView, 'q_and_a');
});

test('a channelId link is a plain room, even to a comagents session room', () => {
  const params = readParams('?channelId=comagents_agent_session_logs_s-42&workspaceId=comagents-realm&viewType=logs');
  assert.equal(params.sessionView, null);
  assert.equal(params.channelId, 'comagents_agent_session_logs_s-42');
  assert.equal(params.workspaceId, 'comagents-realm');
  assert.equal(readParams('?channelId=room-1&accountId=anna').sessionView, null);
});

test('the avatar defaults to AI agent in a comagents session link with an account id, else to human manager', () => {
  assert.equal(readParams('?comagentsSessionId=s-42&accountId=anna').avatar, 'ai-agent');
  assert.equal(readParams('?comagentsSessionId=s-42&accountId=anna&avatar=unknown').avatar, 'ai-agent');
  assert.equal(readParams('?comagentsSessionId=s-42&accountId=anna&avatar=human').avatar, 'human-manager');
  // signs in through the setup dialog
  assert.equal(readParams('?comagentsSessionId=s-42').avatar, 'human-manager');
  assert.equal(readParams('?comagentsSessionId=s-42&avatar=ai').avatar, 'ai-agent');
  assert.equal(readParams('?channelId=room-1&accountId=anna').avatar, 'human-manager');
  assert.equal(readParams('?channelId=comagents_agent_session_logs_s-42&workspaceId=comagents-realm').avatar,
    'human-manager');
});

test('only a comagentsSessionId link is a Q&A view, the one that copies messages to the logs room', () => {
  assert.equal(readParams('?comagentsSessionId=s-42&viewType=q_and_a').sessionView, 'q_and_a');
  assert.equal(readParams('?channelId=comagents_agent_session_q_and_a_s-42&workspaceId=comagents-realm&viewType=q_and_a')
    .sessionView, null);
  assert.equal(readParams('?channelId=room-1&viewType=q_and_a').sessionView, null);
});
