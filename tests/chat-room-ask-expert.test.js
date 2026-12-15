const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../js/chat-room.js'), 'utf8');
const start = source.indexOf('    // The session whose Q&A room this logs room');
const end = source.indexOf('    // ---------- connection ----------');
assert.ok(start >= 0 && end > start, 'Ask-expert functions not found in chat-room.js');
const paramsStart = source.indexOf('    function validId(value)');
const paramsEnd = source.indexOf('    // The setup dialog');
assert.ok(paramsStart >= 0 && paramsEnd > paramsStart, 'URL parameter functions not found in chat-room.js');
const constants = ['ASK_EXPERT_PREFIX', 'ViewType', 'DEFAULT_WORKSPACE_ID', 'COMAGENTS_WORKSPACE_ID',
  'COMAGENTS_ROOM_PREFIX', 'MAX_ID_LENGTH', 'AVATAR_ALIASES']
  .map(name => source.match(new RegExp(`const ${name}[^\\n]+\\n`))[0]).join('');

// Loads the page's URL parameter and ask-expert functions on a page opened at `href`; popups it opens are recorded.
function page(href) {
  const { origin, pathname, search } = new URL(href);
  const context = vm.createContext({
    URL, URLSearchParams, Object,
    window: { location: { origin, pathname, search } },
    Avatar: Object.freeze({ HUMAN_MANAGER: 'human-manager', AI_AGENT: 'ai-agent' })
  });
  vm.runInContext(constants + source.slice(paramsStart, paramsEnd) + source.slice(start, end), context);
  const popups = [];
  context.element = () => ({});
  context.ui = { expertDialog: {
    open: false,
    append(frame) { popups.push(frame.src); },
    showModal() { this.open = true; },
    close() { this.open = false; }
  } };
  return { context, popups, handler: context.expertRequestHandler(context.readParams()) };
}

const sessionId = '67956cf8-d3b6-425e-b007-0d7f3929c5ac';
const logsUrl = `https://secure.fileshare.ovh/chat-room.html?accountId=MBugai&comagentsSessionId=${sessionId}`;

test('only ASK_EXPERT_MCP for this session asks for an expert', () => {
  const { asksExpert } = page(logsUrl).context;
  assert.equal(asksExpert(`ASK_EXPERT_MCP::${sessionId}`, sessionId), true);
  assert.equal(asksExpert(`ASK_EXPERT_MCP::${sessionId}\n`, sessionId), true);
  assert.equal(asksExpert('ASK_EXPERT_MCP::another-session', sessionId), false);
  assert.equal(asksExpert('ASK_EXPERT_MCP::', sessionId), false);
  assert.equal(asksExpert(`ask_expert_mcp::${sessionId}`, sessionId), false);
  assert.equal(asksExpert(`hello ASK_EXPERT_MCP::${sessionId}`, sessionId), false);
  assert.equal(asksExpert(null, sessionId), false);
});

test('the expert chat is the session Q&A room, signed in with the same account as a human manager', () => {
  const { expertChatUrl } = page(logsUrl).context;
  assert.equal(expertChatUrl({ accountId: 'MBugai', sessionId, qAndASessionId: sessionId }),
    'https://secure.fileshare.ovh/chat-room.html?viewType=q_and_a&accountId=MBugai&avatar=human-manager'
    + `&comagentsSessionId=${sessionId}`);
  assert.equal(expertChatUrl({ accountId: 'Anna & Bob', sessionId: 's-1', qAndASessionId: 's-1' }),
    'https://secure.fileshare.ovh/chat-room.html?viewType=q_and_a&accountId=Anna+%26+Bob&avatar=human-manager'
    + '&comagentsSessionId=s-1');
});

test('only a session logs room opens the popup, for its own session', () => {
  const logs = page(logsUrl);
  logs.handler(null, 'ASK_EXPERT_MCP::another-session');
  assert.equal(logs.popups.length, 0);
  logs.handler(null, `ASK_EXPERT_MCP::${sessionId}`);
  assert.equal(logs.popups.length, 1);

  for (const href of [
    `https://secure.fileshare.ovh/chat-room.html?viewType=q_and_a&accountId=MBugai&comagentsSessionId=${sessionId}`,
    `https://secure.fileshare.ovh/chat-room.html?channelId=comagents_agent_session_logs_${sessionId}`
      + '&workspaceId=comagents-realm&accountId=MBugai&viewType=logs',
    'https://secure.fileshare.ovh/chat-room.html?channelId=room-1&accountId=MBugai'
  ]) {
    assert.equal(page(href).handler, null, href);
  }
});

test('a COMAGENTS session logs room answers in the Q&A room of the stage session that asks', () => {
  const stageId = 'dd51ee52-166a-4963-9a9d-c3614f24b4e1';
  const logs = page(`${logsUrl}&qAndASessionId=${stageId}&waitingForExpert=true`);
  const params = logs.context.readParams();
  assert.equal(params.channelId, `comagents_agent_session_logs_${sessionId}`, 'the logs room stays the session\'s');
  assert.equal(logs.context.expertChatUrl(params),
    'https://secure.fileshare.ovh/chat-room.html?viewType=q_and_a&accountId=MBugai&avatar=human-manager'
    + `&comagentsSessionId=${stageId}&logsSessionId=${sessionId}`);
  logs.handler(null, `ASK_EXPERT_MCP::${sessionId}`);
  assert.equal(logs.popups.length, 0, 'the COMAGENTS session itself never asks');
  logs.handler(null, `ASK_EXPERT_MCP::${stageId}`);
  assert.equal(logs.popups.length, 1);
  const popup = page(logs.popups[0]).context.readParams();
  assert.equal(popup.channelId, `comagents_agent_session_q_and_a_${stageId}`);
  assert.equal(popup.logsSessionId, sessionId, 'it copies to the logs room that opened it');
});

test('the Q&A room opened in the popup never opens another popup', () => {
  const logs = page(logsUrl);
  logs.handler(null, `ASK_EXPERT_MCP::${sessionId}`);
  const popup = page(logs.popups[0]);
  assert.equal(popup.context.readParams().sessionView, 'q_and_a');
  assert.equal(popup.handler, null);
});

test('the initial expert flag applies only to a session logs link and stays out of the Q&A link', () => {
  for (const suffix of ['&waitingForExpert=true', '&waitingForExpert']) {
    const { context } = page(logsUrl + suffix);
    const params = context.readParams();
    assert.equal(params.waitingForExpert, true);
    assert.equal(page(context.expertChatUrl(params)).context.readParams().waitingForExpert, false);
  }
  for (const url of [logsUrl, logsUrl + '&waitingForExpert=false',
    logsUrl + '&viewType=q_and_a&waitingForExpert=true',
    'https://secure.fileshare.ovh/chat-room.html?channelId=room&waitingForExpert=true']) {
    assert.equal(page(url).context.readParams().waitingForExpert, false);
  }
});

test('a live message closes the open Q&A popup only in logs and only for the popup account', () => {
  const renderLive = source.slice(source.indexOf('    function renderLive(message)'),
    source.indexOf('    function toggleExpand(button)'));
  for (const [url, accountId, open, shouldClose] of [
    [logsUrl, 'MBugai', true, true],
    [logsUrl, 'other-account', true, false],
    [logsUrl, null, true, false],
    [logsUrl, 'MBugai', false, false],
    [logsUrl + '&viewType=q_and_a', 'MBugai', true, false],
    ['https://secure.fileshare.ovh/chat-room.html?channelId=room&accountId=MBugai', 'MBugai', true, false]
  ]) {
    const { context } = page(url);
    const params = context.readParams();
    let closed = 0;
    const expertDialog = {
      open,
      close() {
        this.open = false;
        closed++;
      }
    };
    const message = { sender: accountId ? { accountId, deviceId: 'another-device' } : null };
    const rendered = [];
    Object.assign(context, {
      sessionView: params.sessionView, session: { isMine: sender => sender?.accountId === params.accountId },
      ui: { expertDialog }, isNearBottom: () => true, insertMessage: value => rendered.push(value),
      scrollToLatest() {}, document: { hidden: false }, scheduleMarkRead() {}
    });
    vm.runInContext(renderLive, context);
    context.renderLive(message);
    assert.equal(closed, Number(shouldClose), url);
    assert.deepEqual(rendered, [message]);
  }
});

function watch(url = logsUrl) {
  const { context, popups } = page(url);
  const timers = [];
  const parent = {};
  let now = 0;
  let sequence = 0;
  let listener;
  Object.assign(context.window, {
    parent,
    setInterval(callback, ms) { timers.push({ callback, ms }); },
    addEventListener(type, callback) { if (type === 'message') listener = callback; }
  });
  const origin = 'https://cockpit.test';
  Object.assign(context, {
    Date: { now: () => now }, document: { referrer: origin + '/' },
    session: { isMine: sender => sender.own },
    PushcaChannel: { avatarOf: sender => sender.avatar },
    joined: true, PushcaClient: { isOpen: () => true }
  });
  context.watchExpertQuestions(context.readParams());
  return {
    popups, timers,
    close() { context.ui.expertDialog.close(); },
    tick() { now += timers[0].ms; timers[0].callback(); },
    log(body, avatar = 'ai-agent', own = false, sendTime = ++sequence) {
      context.trackExpertQuestion({ sender: { avatar, own }, body, sendTime });
    },
    status(waitingForExpert, overrides = {}) {
      listener({ source: parent, origin, data: { type: 'comagents-expert-status', sessionId,
        qAndASessionId: 'active-stage', waitingForExpert }, ...overrides });
    }
  };
}

test('logs reopen a dismissed Q&A every ten seconds through repeated tool progress until an answer', () => {
  const room = watch();
  assert.deepEqual(room.timers.map(timer => timer.ms), [10000]);
  room.log('tool: mcp__comagents-tool__ask_expert');
  room.tick();
  assert.equal(room.popups.length, 0);
  room.log('Question: Any text here\nincluding multiple lines');
  for (let i = 0; i < 50; i++) room.log('event: tool_progress');
  room.tick();
  assert.equal(room.popups.length, 1);
  room.tick();
  assert.equal(room.popups.length, 1, 'keeps the existing draft');
  room.close();
  room.tick();
  assert.equal(room.popups.length, 2);
  room.close();
  room.log('Here is the answer', 'human-manager');
  room.log('Question: loaded from older history', 'ai-agent', false, 1);
  room.log('event: tool_progress');
  room.tick();
  assert.equal(room.popups.length, 2);
  room.log('Question: Another one?');
  room.tick();
  assert.equal(room.popups.length, 3);
  room.close();
  room.log('text: resumed');
  room.tick();
  assert.equal(room.popups.length, 3);
});

test('expert reminders ignore human questions, own messages, plain chat and Q&A rooms', () => {
  const room = watch();
  room.log('Question: human message', 'human-manager');
  room.tick();
  room.log('Question: own message', 'ai-agent', true);
  room.tick();
  assert.equal(room.popups.length, 0);
  assert.equal(watch(logsUrl + '&viewType=q_and_a').timers.length, 0);
  assert.equal(watch('https://secure.fileshare.ovh/chat-room.html?channelId=test&accountId=a').timers.length, 0);
});

test('only the embedding cockpit can refresh the matching session and route reminders to the active stage', () => {
  const room = watch();
  room.status(true, { origin: 'https://elsewhere.test' });
  room.status(true, { source: {} });
  room.status(true, { data: { type: 'comagents-expert-status', sessionId: 'other',
    qAndASessionId: 'active-stage', waitingForExpert: true } });
  assert.equal(room.popups.length, 0);
  room.status(true);
  const query = new URL(room.popups[0]).searchParams;
  assert.equal(query.get('comagentsSessionId'), 'active-stage');
  assert.equal(query.get('logsSessionId'), sessionId);
  room.status(true);
  assert.equal(room.popups.length, 1);
  room.close();
  room.status(true);
  assert.equal(room.popups.length, 2);
  room.close();
  room.log('Question: already answered in Q&A');
  room.status(false);
  room.tick();
  room.tick();
  room.tick();
  assert.equal(room.popups.length, 2, 'a dropped cockpit connection cannot revive an answered question');
  room.log('Question: new question during outage');
  room.tick();
  assert.equal(room.popups.length, 3);
});
