const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {createTrace} = require('../js/agent-flow.js');

const parent = {agent: 'FACTORY', sessionId: 'parent', state: 'RUNNING'};
const stage = (stageNumber, agent, ...targets) => ({stageNumber, agent,
    routes: targets.map(n => ({stageNumber: n, unconditional: n === -1}))});
const stages = [stage(0, 'DEVELOPER', 1), stage(1, 'REVIEW', 2), stage(2, 'FIX', 1)];
const message = (sendTime, name, body, deviceId = name) => ({
    messageId: 'm' + sendTime, sendTime, sender: {accountId: name + '_-1234567@comagents.com', deviceId}, body
});
const final = (time, label, items = []) => message(time, 'agent-orchestrator',
    label + ' final response:\n' + JSON.stringify({items}));

test('late history reconstructs visits without double counting echoes or unrelated sessions', () => {
    const trace = createTrace({stages}, parent);
    const live = message(7, 'review', 'tool: WebFetch', 'second');
    trace.add([live, {messageId: 'manager', sendTime: 9, sender: {accountId: 'manager'}, body: 'done: success'},
        message(8, 'other', 'init: model'), message(6, 'fix', 'done: success, 8 turns, $0.2875, 13.8s')]);
    trace.add([message(3, 'review', 'init: model'), message(4, 'review', '{"items":[{"name":"verdict"}]}'),
        message(1, 'developer', 'init: model'), message(2, 'developer', 'done: success'), live]);
    const {runs} = trace.snapshot(parent);
    assert.deepEqual(runs.map(r => [r.stage.stageNumber, r.attempt, r.count, r.state]), [
        [0, 1, 2, 'done'], [1, 1, 2, 'done'], [2, 1, 1, 'done'], [1, 2, 1, 'active']
    ]);
    assert.deepEqual(runs[2].next, {target: 1, answers: ['Yes']});
    assert.equal(runs[1].text, 'Returned verdict');
    assert.equal(trace.add([live]), false);
});

test('parallel agents update independently and progress keeps a question visible', () => {
    const trace = createTrace({stages, executionStrategy: 'PARALLEL'}, parent);
    trace.add([message(1, 'developer', 'init: model'), message(2, 'review', 'tool: WebSearch'),
        message(4, 'fix', 'event: tool_progress')]);
    trace.add([message(3, 'fix', 'Question: Approve?'), message(5, 'developer', 'done: success, 8 turns')]);
    const {runs} = trace.snapshot(parent);
    assert.deepEqual(runs.map(r => r.state), ['done', 'active', 'waiting']);
    assert.ok(runs.every(r => !r.next));
    trace.add([message(6, 'fix', 'text: Continuing'), message(7, 'review', 'done: error_max_turns')]);
    assert.deepEqual(trace.snapshot(parent).runs.map(r => r.state), ['done', 'error', 'active']);
});

test('stage logs keep full messages in order and isolate visits, even with late history and replays', () => {
    const trace = createTrace({stages}, parent);
    const text = 'tool: Read\n' + 'x'.repeat(500);
    const live = message(6, 'review', text, 'second');
    trace.add([live, message(7, 'review', 'event: tool_progress', 'second')]);
    trace.add([message(1, 'review', 'first visit'), message(2, 'fix', 'other stage'),
        message(3, 'review', 'unknown visit', null), message(5, 'review', 'init', 'second'), live,
        final(8, 'factory parent')]);
    const {runs} = trace.snapshot(parent);
    assert.deepEqual(trace.logs(runs.at(-1).key).map(m => m.body), ['init', text, 'event: tool_progress']);
    assert.deepEqual(trace.logs(runs[0].key).map(m => m.body), ['first visit']);
    assert.deepEqual(trace.logs(runs[2].key), []);
});

test('only the orchestrator can finalize the selected scenario and a nested final updates its own stage', () => {
    const trace = createTrace({stages}, parent);
    trace.add([message(1, 'developer', 'factory parent final response:\n{"items":[]}'),
        final(2, 'factory different'), final(3, 'review nested')]);
    assert.equal(trace.snapshot(parent).final, null);
    assert.deepEqual(trace.snapshot(parent).runs.map(r => r.state), ['ended', 'done']);
    trace.add([final(5, 'factory parent', [{name: 'error_response', value: 'Could not map stage'}])]);
    assert.equal(trace.snapshot({...parent, state: 'DONE'}).final.state, 'error');
    trace.add([final(4, 'factory parent')]);
    assert.equal(trace.snapshot(parent).final.text, 'Could not map stage');
});

test('a tool stage takes its state from the line the orchestrator posts when the tool ended', () => {
    const publish = [stage(0, 'WEATHER', 1), stage(1, 'APPEND_TO_GLOBAL_FILE', 2), stage(2, 'PUBLISH_GLOBAL_FILE', -1)];
    const id = 'e6a7d3d1-8d2d-40b7-9b8d-c3248c7a07a1';
    const appended = outcome => {
        const trace = createTrace({stages: publish}, parent);
        trace.add([message(1, 'weather', 'done: success'),
            message(2, 'agent-orchestrator', 'append_to_global_file ' + id + outcome)]);
        return trace;
    };
    const trace = appended(' (a.md) done');
    trace.add([message(3, 'agent-orchestrator', 'publish_global_file 48cdc5d2-64f5-4833-9c2a-ef50070351be (a.md) done'),
        final(4, 'factory parent')]);
    assert.deepEqual(trace.snapshot(parent).runs.map(r => [r.stage.stageNumber, r.state, r.next.target]),
        [[0, 'done', 1], [1, 'done', 2], [2, 'done', -1]]);
    for (const [outcome, state] of [[' done', 'done'], [' (a.md): append_to_global_file failed: 403', 'error'],
        [" (a.md): The append_to_global_file agent's session was aborted by Maks.", 'stopped']]) {
        assert.equal(appended(outcome).snapshot(parent).runs[1].state, state, outcome);
    }
});

test('a session account is the agent name before the hash of the backend id, negative or not', () => {
    const trace = createTrace({stages: [stage(0, 'AGENT_1', -1)]}, parent);
    const from = (sendTime, accountId) => ({...message(sendTime, 'x', 'init: model', accountId), sender: {accountId, deviceId: accountId}});
    trace.add([from(1, 'agent_1_42@comagents.com'), from(2, 'AGENT_1_-42@comagents.com'), from(3, 'agent_1_42@example.com')]);
    assert.deepEqual(trace.snapshot(parent).runs.map(r => r.agent), ['AGENT_1', 'AGENT_1']);
});

test('abort and terminal status clear active badges even when the response log is missing', () => {
    const trace = createTrace({stages}, parent);
    trace.add([message(1, 'developer', 'init: model')]);
    assert.equal(trace.snapshot({...parent, state: 'DONE'}).runs[0].state, 'ended');
    trace.add([message(2, 'agent-orchestrator', 'agent session was aborted by manager')]);
    const {runs, final} = trace.snapshot(parent);
    assert.equal(final.state, 'stopped');
    assert.equal(runs[0].state, 'stopped');
});

test('route priority is preserved and ambiguous transitions stay unmarked', () => {
    const trace = createTrace({stages: [stage(0, 'A', 2, 1), stage(1, 'B', 2, 2), stage(2, 'C', -1)]}, parent);
    trace.add([message(1, 'a', 'init'), message(2, 'b', 'init'), message(3, 'c', 'init')]);
    const {runs} = trace.snapshot(parent);
    assert.deepEqual(runs[0].next.answers, ['No', 'Yes']);
    assert.equal(runs[1].next, null);
});

test('the route the orchestrator posts is drawn where the next stage alone leaves it open', () => {
    const looped = {stageNumber: 1, agent: 'DELAY', routes: [{stageNumber: 0}, {stageNumber: 0}, {stageNumber: -1}]};
    const trace = createTrace({stages: [{...stage(0, 'FETCH', 1), routes: [{stageNumber: 1}, {stageNumber: 1}]}, looped]},
        parent);
    const call = (time, tool, id) => message(time, 'agent-orchestrator', tool + ' ' + id + ' done');
    const route = (time, text, scenario = 'factory parent') =>
        message(time, 'agent-orchestrator', scenario + ' stage ' + text);
    const ids = [1, 2, 3, 4].map(n => 'e6a7d3d1-8d2d-40b7-9b8d-c3248c7a07a' + n);
    // a route line may come before its stage's own line, and another scenario's says nothing about this one
    trace.add([route(1, '0 (' + ids[0] + '): route 2 holds, to stage 1'), call(2, 'fetch', ids[0]),
        call(3, 'delay', ids[1]), route(4, '1 (' + ids[1] + '): route 2 holds, to stage 0'),
        call(5, 'fetch', ids[2]), route(6, '0 (' + ids[2] + '): route 1 holds, to stage 1', 'factory other'),
        call(7, 'delay', ids[3]), route(8, '1 (' + ids[3] + '): no route holds, to the end')]);
    assert.deepEqual(trace.snapshot(parent).runs.map(r => r.next), [
        {target: 1, answers: ['No', 'Yes']}, {target: 0, answers: ['No', 'Yes']}, null,
        {target: -1, answers: ['No', 'No', 'No']}
    ]);
});

test('only a successful parent response marks an unambiguous exit', () => {
    const trace = createTrace({stages}, parent);
    trace.add([message(1, 'developer', 'done: success')]);
    assert.equal(trace.snapshot(parent).runs[0].next, undefined);
    trace.add([final(2, 'factory parent')]);
    assert.deepEqual(trace.snapshot(parent).runs[0].next, {target: -1, answers: ['No']});

    const ambiguous = createTrace({stages: [{...stages[0], routes: [{stageNumber: -1}]}]}, parent);
    ambiguous.add([message(1, 'developer', 'done: success'), final(2, 'factory parent')]);
    assert.equal(ambiguous.snapshot(parent).runs[0].next, null);
});

test('subscription reads the parent room without adding members, replays pages and closes only its room', async () => {
    let callbacks, opened, dropped, retry, closed = 0;
    const batches = [], states = [], removed = [];
    const client = {};
    const room = {
        join: async options => assert.equal(options.addMember, false),
        loadLatest: async () => { room.hasOlder = true; return [{messageId: 2}]; },
        loadOlder: async () => { room.hasOlder = false; return [{messageId: 1}]; },
        close: () => closed++
    };
    const context = vm.createContext({
        setTimeout: fn => { retry = fn; return 1; }, clearTimeout,
        CockpitConnection: {
            client: () => client,
            isOpen: () => true,
            whenOpen(listener) { opened = listener; listener(); return () => removed.push('open'); },
            onClose(listener) { dropped = listener; return () => removed.push('close'); }
        },
        PushcaChannel: {
            NOT_A_MEMBER: 'NOT_A_MEMBER',
            open: (id, member, handlers) => {
                assert.equal(id, 'comagents_agent_session_logs_parent');
                assert.equal(member, client);
                callbacks = handlers;
                return room;
            }
        }
    });
    const flow = vm.runInContext(fs.readFileSync(require.resolve('../js/agent-flow.js'), 'utf8') + '\nAgentFlow', context);
    const stop = flow.subscribe('parent', batch => batches.push(...batch.map(m => m.messageId)), s => states.push(s));
    await new Promise(setImmediate);
    callbacks.onMessage({messageId: 3});
    assert.deepEqual(batches, [2, 1, 3]);
    assert.equal(states.at(-1), 'Live');
    dropped();
    assert.equal(states.at(-1), 'Reconnecting…');
    opened();
    await new Promise(setImmediate);
    assert.equal(states.at(-1), 'Live');
    assert.deepEqual(batches, [2, 1, 3, 2], 'only up to the last message synced');
    const load = room.loadLatest;
    room.loadLatest = async () => { throw new Error('timeout'); };
    opened();
    await new Promise(setImmediate);
    assert.equal(states.at(-1), 'Reconnecting…');
    room.loadLatest = load;
    retry();
    await new Promise(setImmediate);
    assert.equal(states.at(-1), 'Live');
    stop();
    assert.equal(closed, 1);
    assert.deepEqual(removed, ['open', 'close']);
});
