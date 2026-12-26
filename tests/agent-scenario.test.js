const test = require('node:test');
const assert = require('node:assert/strict');
const {readScenario, layout, normalizePredicate, formatCondition, render} = require('../js/agent-scenario.js');

const conditionLabel = predicate => formatCondition(normalizePredicate(predicate));
const encode = data => Buffer.from(JSON.stringify(data)).toString('base64');
const read = stages => readScenario(encode({stages}));
const stage = (stageNumber, ...routes) => ({stageNumber, agentOrTool: 'AGENT_' + stageNumber, routes});
const route = (stageNumber, predicate = 'ALWAYS_TRUE') => ({stageNumber, predicate});
const present = 'EXISTS_AND_NOT_BLANK(agentResponseContext.pull_request_url.value)';
const changes = "EQUALS(agentResponseContext.verdict.value, 'CHANGES_REQUESTED')";

test('parallel exchange agents start independently even when every route exits', () => {
    const stages = ['BINANCE', 'COINBASE', 'KRAKEN'].map((exchange, number) => ({
        ...stage(number, route(-1)), agentOrTool: 'BITCOIN_EXCHANGE_RATE_' + exchange
    }));
    const scenario = readScenario(encode({executionStrategy: 'PARALLEL', limitOfSubAgentSessions: 3, stages}));
    assert.equal(scenario.executionStrategy, 'PARALLEL');
    assert.equal(scenario.limit, 3);
    assert.deepEqual(scenario.stages.map(s => s.agent), stages.map(s => s.agentOrTool));
    assert.throws(() => readScenario(encode({executionStrategy: 'SEQUENTIAL', stages})), /Unreachable/);
});

test('a stage names an agent or an MCP tool in either case, and needs one', () => {
    const {stages} = read([{...stage(0, route(1)), agentOrTool: 'weather_forecast'},
        {...stage(1, route(-1)), agentOrTool: 'APPEND_TO_GLOBAL_FILE'}]);
    assert.deepEqual(stages.map(s => s.agent), ['WEATHER_FORECAST', 'APPEND_TO_GLOBAL_FILE']);
    for (const agentOrTool of [undefined, ' ']) {
        assert.throws(() => read([{...stage(0, route(-1)), agentOrTool}]), /Invalid stage/);
    }
});

test('parallel stages retain definition order and request conditions while checking route targets', () => {
    const parallel = stages => readScenario(encode({executionStrategy: 'PARALLEL', stages}));
    const city = 'EXISTS_AND_NOT_BLANK(agentRequestContext.city.value)';
    const {stages} = parallel([stage(7, route(0, city), route(-1), route(0, city)), stage(0, route(-1))]);
    assert.deepEqual(stages.map(s => s.stageNumber), [7, 0]);
    assert.deepEqual(stages[0].routes.map(r => r.label), ['Input · City present', '']);
    assert.throws(() => parallel([stage(0, route(7))]), /Missing target/);
});

test('factory starts at zero, keeps implicit exits and returns to review without duplicating stages', () => {
    const {stages, limit} = readScenario(encode({limitOfSubAgentSessions: 11, stages: [
        stage(2, route(1, present)), stage(0, route(1, present)), stage(1, route(2, changes))
    ]}));
    assert.equal(limit, 11);
    assert.deepEqual(stages.map(s => s.stageNumber), [0, 1, 2]);
    const {rows, loops} = layout(stages);
    assert.deepEqual(rows.filter(r => r.kind === 'test').map(r => r.side),
        Array(3).fill({label: 'No', target: -1, testIndex: 0}));
    assert.equal(loops.length, 1);
    assert.equal(rows[loops[0].start - 1].stage.stageNumber, 1);
    assert.equal(rows[loops[0].end - 1].route.stageNumber, 1);
    assert.equal(loops[0].label, 'Yes');
});

test('an unconditional exit has no invented decision, including typed JSON', () => {
    for (const predicate of ['ALWAYS_TRUE', {condition: {'@type': 'AlwaysTrue'}}]) {
        const {stages, limit} = read([stage(0, route(7, present)), stage(7, route(-1, predicate))]);
        assert.equal(limit, 16);
        const {rows, loops} = layout(stages);
        assert.deepEqual(rows.map(r => r.kind), ['stage', 'arrow', 'test', 'arrow', 'stage', 'arrow', 'end']);
        assert.deepEqual(loops, []);
    }
});

test('tests run in order, with a self reference, a shared stage and a final fallback', () => {
    const {stages} = read([stage(0, route(0, changes), route(9, present), route(5)),
        stage(5, route(9)), stage(9, route(-1))]);
    const {rows} = layout(stages);
    assert.deepEqual(rows.filter(r => r.kind === 'test').map(r => r.side),
        [{label: 'Yes', target: 0, testIndex: 0}, {label: 'Yes', target: 9, testIndex: 1}]);
    assert.deepEqual(rows.filter(r => r.kind === 'arrow').map(r => r.label), ['', 'No', 'No', '', '']);
    assert.deepEqual(rows.filter(r => r.kind === 'stage').map(r => r.stage.stageNumber), [0, 5, 9]);
});

test('overlapping returns use a reference while separate returns can reuse the lane', () => {
    const {stages} = read([stage(0, route(2, present), route(1)), stage(1, route(0, changes)),
        stage(2, route(3, present), route(0)), stage(3, route(3, changes))]);
    const {rows, loops} = layout(stages);
    assert.deepEqual(loops.map(l => l.target), [0, 3]);
    assert.ok(loops[0].end < loops[1].start);
    assert.deepEqual(rows.filter(r => r.kind === 'jump').map(r => r.target), [0]);
});

test('labels keep request and response distinct and preserve UTF-8 literals', () => {
    assert.equal(conditionLabel(present), 'Pull Request URL present');
    assert.equal(conditionLabel(changes), 'Verdict = “CHANGES_REQUESTED”');
    const predicate = "EQUALS(agentRequestContext.city.value, 'Київ')";
    const {stages} = read([stage(0, route(-1, predicate))]);
    assert.equal(conditionLabel(stages[0].routes[0].predicate), 'Input · City = “Київ”');
    assert.equal(conditionLabel({condition: {'@type': 'Less',
        left: {'@type': 'Ref', ref: {side: 'RESPONSE', itemName: 'findings', field: 'VALUE'}},
        right: {'@type': 'Text', text: '3'}}}), 'Findings < “3”');
    assert.equal(conditionLabel(present + ' AND (' + changes + ' OR ' + predicate + ')'),
        'Pull Request URL present and (Verdict = “CHANGES_REQUESTED” or Input · City = “Київ”)');
    assert.equal(conditionLabel("EQUALS(agentResponseContext.note.value, 'AND (a, b)')"), 'Note = “AND (a, b)”');
    const contains = "CONTAINS(agentResponseContext.report.description, 'blocker')";
    assert.equal(conditionLabel(contains), 'Report description contains “blocker”');
    assert.equal(normalizePredicate(contains)['@type'], 'Contains');
    const word = "EQUALS(GET_WORD(agentResponseContext.files.value, '\n', '1'), '')";
    assert.equal(conditionLabel(word), 'Word of Files split by "\\n" after skipping 1 = “”');
    assert.equal(conditionLabel("EQUALS('a', GET_WORD('a, b', ', ', agentRequestContext.index.value))"),
        '“a” = Word of “a, b” split by ", " after skipping Input · Index');
    assert.equal(conditionLabel("EQUALS(stageRequestContext.current_file.value, agentRequestContext.last.description)"),
        'Stage input · Current File = Input · Last description');
    assert.equal(normalizePredicate("EXISTS_AND_NOT_BLANK(stageRequestContext.files.value)").ref.side, 'STAGE_REQUEST');
    assert.equal(conditionLabel("LESS(INCREMENT(agentResponseContext.attempt.value, '1'), '5')"), 'Attempt + 1 < “5”');
    assert.equal(conditionLabel("EQUALS(GET_WORD('a,b', ',', INCREMENT('0', agentRequestContext.step.value)), 'b')"),
        'Word of “a,b” split by "," after skipping 0 + Input · Step = “b”');
    for (const broken of ["EQUALS(otherContext.a.value, 'a')", "EQUALS(INCREMENT('1'), '1')", "EQUALS(GET_WORD('a'), 'a')", "EQUALS(GET_WORD('a', ',', 0), 'a')"]) {
        assert.equal(conditionLabel(broken), broken);
    }
    assert.equal(conditionLabel('UNKNOWN(x)'), 'UNKNOWN(x)');
});

test('broken metadata cannot leave an old graph visible or break the description dialog', t => {
    const warnings = t.mock.method(console, 'warn', () => {});
    for (const stages of [[], [stage(1, route(-1))], [stage(0, route(4))],
        [stage(0, route(-1)), stage(0, route(-1))], [stage(0, route(-1)), stage(1, route(-1))]]) {
        assert.throws(() => read(stages));
    }
    const section = {replaceChildren() { this.textContent = ''; }};
    render(section, {agent: 'BROKEN', harnessProvider: 'COMAGENTS', scenario: '???'});
    assert.equal(warnings.mock.callCount(), 1);
    assert.equal(warnings.mock.calls[0].arguments[1], 'BROKEN');
    assert.equal(section.hidden, false);
    assert.match(section.textContent, /Unable/);
    render(section, {harnessProvider: 'COMAGENTS'});
    assert.match(section.textContent, /No scenario/);
    render(section, {harnessProvider: 'CODEX'});
    assert.equal(section.hidden, true);
    assert.equal(section.textContent, '');
});

test('routes after an unconditional match cannot create orphan stages or displace the real destination', () => {
    for (const predicate of ['ALWAYS_TRUE', {condition: {'@type': 'AlwaysTrue'}}]) {
        const {stages} = read([stage(0, route(1, predicate), route(2, changes)),
            stage(1, route(-1)), stage(2, route(3)), stage(3, route(-1))]);
        assert.deepEqual(stages.map(s => s.stageNumber), [0, 1]);
        assert.deepEqual(layout(stages).rows.map(r => r.kind), ['stage', 'arrow', 'stage', 'arrow', 'end']);
    }
});

test('a shadowed target remains visible when another route reaches it', () => {
    const {stages} = read([stage(0, route(1), route(2)), stage(1, route(2)), stage(2, route(-1))]);
    assert.deepEqual(stages.map(s => s.stageNumber), [0, 1, 2]);
    assert.equal(stages[0].routes.length, 1);
});

test('notation and typed conditions use one representation and preserve precedence', () => {
    const predicate = {condition: {'@type': 'And', conditions: [
        {'@type': 'ExistsAndNotBlank', ref: {side: 'RESPONSE', itemName: 'pull_request_url', field: 'VALUE'}},
        {'@type': 'Or', conditions: [
            {'@type': 'Equals', left: {'@type': 'Ref', ref: {side: 'RESPONSE', itemName: 'verdict', field: 'VALUE'}},
                right: {'@type': 'Text', text: 'CHANGES_REQUESTED'}},
            {'@type': 'Less', left: {'@type': 'Text', text: '1'}, right: {'@type': 'Text', text: '2'}}
        ]}
    ]}};
    const notation = present + ' AND (' + changes + " OR LESS('1', '2'))";
    assert.deepEqual(normalizePredicate(notation), normalizePredicate(predicate));
    assert.equal(conditionLabel(notation), conditionLabel(predicate));
    assert.equal(conditionLabel(String.raw`EQUALS('it\'s (fine)', 'a\\b')`), "“it's (fine)” = “a\\b”");
});
