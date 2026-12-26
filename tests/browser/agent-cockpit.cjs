// Run with node --test tests/browser/agent-cockpit.cjs and Playwright Core installed.
// The browser uses local fixtures for all API responses.
const test = require('node:test');
const assert = require('node:assert/strict');
const {createHmac} = require('node:crypto');
const {pathToFileURL} = require('node:url');
const {chromium} = require('playwright-core');

const present = 'EXISTS_AND_NOT_BLANK(agentResponseContext.pull_request_url.value)';
const stage = (stageNumber, agent, target, predicate) => ({
    stageNumber, agentOrTool: agent, routes: [{stageNumber: target, predicate, contextMapper: '[agentResponseContext.result]'}]
});
const scenario = stages => Buffer.from(JSON.stringify({stages})).toString('base64');
const agents = [
    {agent: 'SOFTWARE_FACTORY', harnessProvider: 'COMAGENTS', description: 'Build and review a feature. '.repeat(24),
        scenario: scenario([
            stage(0, 'FEATURE_DEVELOPER', 1, present),
            stage(1, 'MERGE_REQUEST_REVIEW', 2, "EQUALS(agentResponseContext.verdict.value, 'CHANGES_REQUESTED')"),
            stage(2, 'REVIEW_COMMENTS_FIXSTOR', 1, present)
        ])},
    {agent: 'NESTED_SCENARIO', harnessProvider: 'COMAGENTS', description: 'Run the factory.',
        scenario: scenario([stage(0, 'SOFTWARE_FACTORY', -1, 'ALWAYS_TRUE')])},
    ...['FEATURE_DEVELOPER', 'MERGE_REQUEST_REVIEW', 'REVIEW_COMMENTS_FIXSTOR'].map(agent =>
        ({agent, harnessProvider: 'CLAUDE_CODE', description: 'About ' + agent}))
];

// agents and sessions as the orchestrator sends them: the agent an object, its name in lower case
const wire = items => items.map(item => ({...item, agent: {name: item.agent.toLowerCase()}}));

// Pushca as the cockpit's connection sees it: open-connection answers, the WebSocket opens, and send() pushes a plain
// message, as Pushca relays one to the account, to the page
async function fakePushca(page) {
    const sockets = [];
    const signIns = [];
    await page.route('https://secure.fileshare.ovh/pushca/open-connection', route => {
        signIns.push(route.request().postDataJSON());
        return route.fulfill({
            json: {browserAdvertisedUrl: 'wss://example.invalid/'},
            headers: {'Access-Control-Allow-Origin': '*'}
        });
    });
    // what the page sends over it: its commands, as id@@COMMAND@@{json}
    const frames = [];
    await page.routeWebSocket('wss://example.invalid/', socket => {
        socket.onMessage(frame => frames.push(String(frame)));
        sockets.push(socket);
    });
    return {send: text => sockets.at(-1).send(text), signIns, frames};
}

const PUSHCA_API_KEY = 'Y2hhbm5lbFRlc3QtYmYzNGMwNzI6eTVKY3oyb2xlblhyQVlPbFZHamRKQXZ3Y29UV1ZaTVc=';

async function checkGeometry(graph) {
    const issues = await graph.evaluate(element => {
        const nodes = [...element.children];
        const issues = [];
        for (const [i, node] of nodes.entries()) {
            if (node.scrollWidth > node.clientWidth + 1) issues.push('Overflow in ' + node.className);
            const a = node.getBoundingClientRect();
            for (const other of nodes.slice(i + 1)) {
                const b = other.getBoundingClientRect();
                if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top) {
                    issues.push(node.className + ' overlaps ' + other.className);
                }
            }
        }
        return issues;
    });
    assert.deepEqual(issues, []);
}

test('stage info keeps the parent graph, focus, scroll position and selected agent', async t => {
    const browser = await chromium.launch({channel: 'chrome'});
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    let reads = 0;
    await page.clock.install();
    await page.route('http://localhost:8088/**', route => {
        const catalog = route.request().url().endsWith('/agents');
        if (catalog) reads++;
        return route.fulfill({
            json: catalog ? {agents: wire(agents)} : {agentSessions: []},
            headers: {'Access-Control-Allow-Origin': '*'}
        });
    });
    await fakePushca(page);
    await page.goto(pathToFileURL(require.resolve('../../agent-cockpit.html')).href);
    await page.click('#newSession');
    await page.selectOption('#agent', 'NESTED_SCENARIO');
    await page.click('#agentInfo');
    const dialogs = page.locator('.agent-description-dialog[open]');
    const parentButton = dialogs.first().locator('.flow-info');
    await parentButton.click();
    const factory = dialogs.nth(1);
    const body = factory.locator('.agent-description-body');
    assert.equal(await factory.locator('h2').textContent(), 'SOFTWARE_FACTORY');
    assert.equal(await factory.getByRole('img', {name: 'Anthropic'}).count(), 3);
    const buttons = factory.locator('.flow-info');
    assert.equal(await buttons.count(), 3);
    for (const width of [885, 375, 320]) {
        await page.setViewportSize({width, height: 852});
        if (width === 885) assert.ok(await body.evaluate(el => el.scrollHeight === el.clientHeight));
        await checkGeometry(factory.locator('.flow-graph'));
        for (const [i, agent] of agents.slice(2).entries()) {
            const button = buttons.nth(i);
            assert.ok(await button.evaluate(el => el.querySelector('use').getBBox().width > 0));
            await button.click();
            assert.equal(await dialogs.count(), 3);
            assert.equal(await dialogs.last().locator('.agent-description').textContent(), agent.description);
            assert.equal(await dialogs.last().locator('.flow-graph').count(), 0);
            if (i === 1) await dialogs.last().locator('.close').click();
            else await page.keyboard.press('Escape');
            assert.ok(await button.evaluate(el => el === document.activeElement));
        }
    }
    await factory.locator('summary').first().click();
    await checkGeometry(factory.locator('.flow-graph'));
    await buttons.last().scrollIntoViewIfNeeded();
    const scrollTop = await body.evaluate(el => el.scrollTop);
    assert.ok(scrollTop > 0);
    await buttons.last().click();
    await page.keyboard.press('Escape');
    assert.equal(await body.evaluate(el => el.scrollTop), scrollTop);
    assert.equal(await factory.locator('details[open]').count(), 1);
    await page.keyboard.press('Escape');
    assert.ok(await parentButton.evaluate(el => el === document.activeElement));
    await page.keyboard.press('Escape');
    await page.waitForSelector('.agent-description-dialog', {state: 'detached'});
    assert.equal(await page.inputValue('#agent'), 'NESTED_SCENARIO');
    assert.equal(reads, 1);
    await page.click('#startDialog header .close');
    agents[1].description = 'Updated scenario description';
    await page.clock.fastForward(61_000);
    await page.click('#newSession');
    await page.selectOption('#agent', 'NESTED_SCENARIO');
    await page.click('#agentInfo');
    assert.equal(reads, 2);
    assert.equal(await dialogs.first().locator('.agent-description').textContent(), agents[1].description);
    assert.deepEqual(errors, []);
});

async function trackerPage(t, catalog = agents) {
    const browser = await chromium.launch({channel: 'chrome'});
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const agentSessions = [catalog[0], agents[2]].map(({agent}, i) =>
        ({agent, sessionId: 'session' + i, state: 'RUNNING', createdAt: Date.now()}));
    await page.route('http://localhost:8088/**', route => route.fulfill({
        json: route.request().url().endsWith('/agents') ? {agents: wire(catalog)} : {agentSessions: wire(agentSessions)},
        headers: {'Access-Control-Allow-Origin': '*'}
    }));
    await page.route('http://localhost:8088/agent-response/session0', route => route.fulfill({
        json: {agentContext: {items: [{type: 'STRING', name: 'verdict', value: 'APPROVED'}]}},
        headers: {'Access-Control-Allow-Origin': '*'}
    }));
    await fakePushca(page);
    await page.goto(pathToFileURL(require.resolve('../../agent-cockpit.html')).href);
    await page.evaluate(() => {
        const channelId = 'comagents_agent_session_logs_session0';
        const message = (agent, time, body) => ({channelId, messageId: String(time), sendTime: time, body,
            sender: {accountId: agent + '_-1234567@comagents.com', deviceId: agent + '-id'}});
        window.pushLog = (agent, time, body, deviceId) => {
            const log = message(agent, time, body);
            if (deviceId) log.sender.deviceId = deviceId;
            PushcaClient.onChannelMessageHandler(log);
        };
        // the tracker closes its log channel, not the cockpit's connection
        const open = PushcaChannel.open;
        PushcaChannel.open = (...args) => {
            const room = open(...args);
            const close = room.close.bind(room);
            room.close = () => {
                window.stopped = true;
                close();
            };
            return room;
        };
        PushcaClient.getChannels = async () => ({channels: [{channel: {id: channelId}}]});
        PushcaClient.getChannelHistory = async () => ({messages: [message('feature_developer', 1, 'init: model')]});
        window.advance = () => {
            PushcaClient.onChannelMessageHandler(message('feature_developer', 2, 'done: success, 3 turns'));
            PushcaClient.onChannelMessageHandler(message('merge_request_review', 3, 'tool: Read'));
        };
        window.finishScenario = () => PushcaClient.onChannelMessageHandler(message('agent-orchestrator', 4,
            'software_factory session0 final response:\n{"items":[{"name":"verdict","value":"APPROVED"}]}'));
    });
    const trigger = page.locator('.track-flow:visible');
    await trigger.waitFor();
    assert.equal(await trigger.count(), 1);
    assert.ok(await trigger.evaluate(el => el.nextElementSibling.matches('.kill-switch') && Boolean(el.title)));
    await trigger.click();
    const dialog = page.locator('#flowDialog[open]');
    await dialog.locator('.track-channel.online').waitFor();
    t.after(() => assert.deepEqual(errors, []));
    return {page, dialog, trigger};
}

test('only Comagents rows track parent history and live pushes while the chat is collapsed', async t => {
    const {page, dialog, trigger} = await trackerPage(t);
    await dialog.locator('[data-stage="0"][data-phase=active]').waitFor();
    await dialog.locator('summary').first().click();
    const developer = dialog.locator('[data-stage="0"]');
    await developer.locator('strong').click();
    const logs = page.locator('#stageLogs[open]');
    await logs.getByText('init: model').waitFor();
    assert.equal(await logs.locator('code').textContent(), 'feature_developer-id');
    assert.equal(await logs.locator('input, textarea, [contenteditable], iframe').count(), 0);
    await page.evaluate(() => window.advance());
    await logs.getByText('done: success, 3 turns').waitFor();
    assert.deepEqual(await logs.locator('li span').allTextContents(), ['init: model', 'done: success, 3 turns']);
    await page.keyboard.press('Escape');
    assert.ok(await developer.locator('.track-badge').evaluate(el => el === document.activeElement));
    await developer.locator('.flow-info').click();
    await page.locator('.agent-description-dialog[open]').waitFor();
    assert.equal(await logs.count(), 0);
    await page.keyboard.press('Escape');
    await dialog.locator('[data-stage="1"][data-phase=active]').waitFor();
    assert.equal(await dialog.locator('[data-stage="0"]').getAttribute('data-phase'), 'done');
    assert.equal(await dialog.locator('.flow-stage.passed').count(), 1);
    assert.equal(await dialog.locator('.flow-arrow.passed').count(), 2);
    assert.equal(await dialog.locator('.flow-across.passed, .flow-loop.passed').count(), 0);
    const light = dialog.locator('[data-stage="1"] .stage-light');
    assert.ok(await light.isVisible());
    assert.equal(await dialog.locator('.stage-light:visible').count(), 1);
    assert.ok(await light.evaluate(svg => svg.getAnimations({subtree: true}).some(a => a.playState === 'running')));
    await page.emulateMedia({reducedMotion: 'reduce'});
    assert.equal(await light.evaluate(svg => svg.getAnimations({subtree: true}).length), 0);
    assert.equal(await dialog.locator('details[open] .track-outcome').textContent(), 'Yes');
    assert.equal(await dialog.locator('.track-entry').count(), 2);
    assert.equal(await page.locator('.room iframe').count(), 0);
    for (const width of [1220, 390, 320]) {
        await page.setViewportSize({width, height: 840});
        assert.ok(await dialog.evaluate(el => el.clientWidth === innerWidth && el.clientHeight === innerHeight));
        await checkGeometry(dialog.locator('.flow-graph'));
    }
    assert.equal(await dialog.locator('button.flow-end:enabled').count(), 0);
    await page.evaluate(() => window.finishScenario());
    const end = dialog.locator('.flow-across.passed + button.flow-end');
    await end.click();
    await page.locator('#infoDialog[open] #infoBody table').getByText('APPROVED').waitFor();
    assert.equal(await page.textContent('#infoSession'), 'session0');
    await page.click('#showInfoJson');
    assert.match(await page.textContent('#infoBody pre'), /APPROVED/);
    await page.keyboard.press('Escape');
    assert.ok(await end.evaluate(el => el === document.activeElement));
    assert.equal(await dialog.locator('details[open]').count(), 1);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.stopped);
    await trigger.click();
    await dialog.locator('[data-stage="0"][data-phase=active]').waitFor();
    assert.equal(await dialog.locator('.track-entry').count(), 1);
    await dialog.locator('.close').click();
});

test('a repeated stage keeps the selected visit open and reopens on the latest sub-session', async t => {
    const {page, dialog} = await trackerPage(t);
    await page.evaluate(() => window.advance());
    const review = dialog.locator('[data-stage="1"] .track-badge:enabled');
    await review.press('Enter');
    const logs = page.locator('#stageLogs[open]');
    await logs.getByText('tool: Read').waitFor();
    await page.evaluate(() => {
        window.pushLog('review_comments_fixstor', 4, 'tool: Edit');
        window.pushLog('merge_request_review', 5, 'second review', 'review-2');
    });
    await logs.locator('select').waitFor();
    assert.deepEqual(await logs.locator('li span').allTextContents(), ['tool: Read']);
    await logs.locator('select').selectOption({label: 'Visit 2'});
    assert.equal(await logs.locator('code').textContent(), 'review-2');
    assert.deepEqual(await logs.locator('li span').allTextContents(), ['second review']);
    await logs.locator('select').selectOption({label: 'Visit 1'});
    await logs.locator('.close').click();
    await review.click();
    assert.equal(await logs.locator('code').textContent(), 'review-2');
});

test('the stages of MCP tools light up from the orchestrator\'s lines, up to the end', async t => {
    const catalog = [{agent: 'PUBLISH_WEATHER_FORECAST', harnessProvider: 'COMAGENTS', scenario: scenario([
        stage(0, 'WEATHER_FORECAST', 1, 'EXISTS_AND_NOT_BLANK(agentResponseContext.forecast.value)'),
        stage(1, 'APPEND_TO_GLOBAL_FILE', 2, 'EXISTS_AND_NOT_BLANK(agentResponseContext.file.value)'),
        stage(2, 'PUBLISH_GLOBAL_FILE', -1, 'ALWAYS_TRUE')
    ])}, ...agents];
    const {page, dialog} = await trackerPage(t, catalog);
    await page.evaluate(() => window.pushLog('weather_forecast', 2, 'tool: WebSearch'));
    await dialog.locator('[data-stage="0"][data-phase=active]').waitFor();
    assert.equal(await dialog.locator('[data-stage="1"]').getAttribute('data-phase'), 'pending');
    await page.evaluate(() => {
        window.pushLog('weather_forecast', 3, 'done: success, 12 turns');
        window.pushLog('agent-orchestrator', 4,
            'append_to_global_file e6a7d3d1-8d2d-40b7-9b8d-c3248c7a07a1 (Sevastopol_2026-12-25.md) done');
    });
    await dialog.locator('[data-stage="1"].passed[data-phase=done]').waitFor();
    assert.equal(await dialog.locator('[data-stage="0"].passed').count(), 1);
    await page.evaluate(() => {
        window.pushLog('agent-orchestrator', 5,
            'publish_global_file 48cdc5d2-64f5-4833-9c2a-ef50070351be (Sevastopol_2026-12-25.md) done');
        window.pushLog('agent-orchestrator', 6, 'publish_weather_forecast session0 final response:\n'
            + '{"items":[{"type":"GLOBAL_FILE","name":"link","value":"https://example.invalid/forecast"}]}');
    });
    await dialog.locator('[data-stage="2"].passed[data-phase=done]').waitFor();
    await dialog.locator('button.flow-end:enabled').first().waitFor();
    assert.match(await dialog.locator('.track-result').textContent(), /Done · Returned link/);
    await dialog.locator('[data-stage="1"] .track-badge').click();
    await page.locator('#stageLogs[open]').getByText(/^append_to_global_file .* done$/).waitFor();
});

test('parallel stage cards isolate concurrent logs on a narrow screen', async t => {
    const stages = ['BINANCE', 'COINBASE', 'KRAKEN'].map((name, i) => stage(i, name, -1, 'ALWAYS_TRUE'));
    const scenario = Buffer.from(JSON.stringify({executionStrategy: 'PARALLEL', stages})).toString('base64');
    const {page, dialog} = await trackerPage(t, [{agent: 'BTC', harnessProvider: 'COMAGENTS', scenario}, ...agents]);
    await page.setViewportSize({width: 375, height: 812});
    await page.evaluate(() => {
        window.pushLog('binance', 2, 'Binance price');
        window.pushLog('coinbase', 3, 'Coinbase price');
        window.pushLog('kraken', 4, 'Kraken price');
        window.pushLog('coinbase', 5, 'done: success');
    });
    await dialog.locator('.flow-parallel [data-stage="1"].passed').click();
    const logs = page.locator('#stageLogs[open]');
    assert.deepEqual(await logs.locator('li span').allTextContents(), ['Coinbase price', 'done: success']);
    assert.ok(await logs.locator('select').isHidden());
    const price = 'Coinbase: 45029.81 USDT (2026-12-18 06:21 UTC, https://www.coinbase.com/price/bitcoin)';
    await page.evaluate(value => {
        window.pushLog('coinbase', 6, '{"items":[null]}');
        window.pushLog('coinbase', 7, JSON.stringify({items: [{type: 'STRING', name: 'btc_usdt_rate', value}]}));
    }, price);
    const table = logs.locator('table');
    await table.waitFor();
    assert.deepEqual(await table.locator('thead th').allTextContents(), ['Description', 'Value']);
    assert.equal(await table.locator('tbody th').textContent(), 'btc_usdt_rate');
    assert.equal(await table.locator('.context-table-value').textContent(), price);
    assert.ok(await table.getByRole('button', {name: 'Copy btc_usdt_rate'}).isVisible());
    assert.equal(await logs.locator('li > span').last().textContent(), '{"items":[null]}');
    for (const width of [375, 1220]) {
        await page.setViewportSize({width, height: 812});
        assert.ok(await logs.locator('ol').evaluate(el => el.scrollWidth <= el.clientWidth));
    }
});

test('empty catalogs retry and never clear the last usable agent picker or session metadata', async t => {
    const browser = await chromium.launch({channel: 'chrome'});
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.clock.install();
    let catalog = [];
    let reads = 0;
    await page.route('http://localhost:8088/**', route => {
        const isCatalog = route.request().url().endsWith('/agents');
        if (isCatalog) reads++;
        return route.fulfill({
            json: isCatalog ? {agents: wire(catalog)} : {agentSessions: wire([
                {agent: 'SOFTWARE_FACTORY', sessionId: 'parent', state: 'RUNNING', createdAt: Date.now()}
            ])},
            headers: {'Access-Control-Allow-Origin': '*'}
        });
    });
    await fakePushca(page);
    await page.goto(pathToFileURL(require.resolve('../../agent-cockpit.html')).href);
    await page.click('#newSession');
    await page.getByText(/No agents available/).waitFor();
    assert.ok(await page.isDisabled('#submitStart'));
    catalog = agents;
    await page.clock.fastForward(10_000);
    await page.waitForSelector('#submitStart:enabled');
    await page.selectOption('#agent', 'NESTED_SCENARIO');
    await page.click('#startDialog header .close');

    catalog = [];
    const before = reads;
    const empty = page.waitForResponse('**/agent-cockpit/agents');
    await page.clock.fastForward(61_000);
    await (await empty).finished();
    const retry = page.waitForResponse('**/agent-cockpit/agents');
    await page.click('#newSession');
    await (await retry).finished();
    assert.equal(reads, before + 2);
    assert.equal(await page.locator('#agent option').count(), agents.length);
    assert.equal(await page.inputValue('#agent'), 'NESTED_SCENARIO');
    assert.ok(await page.isEnabled('#submitStart'));
    assert.ok(await page.isVisible('.track-flow'));
    await page.click('#agentInfo');
    await page.locator('.agent-description-dialog .flow-stage').waitFor();
    await page.keyboard.press('Escape');
    await page.click('#startDialog header .close');
    catalog = agents.slice(0, 2);
    await page.clock.fastForward(10_000);
    await page.click('#newSession');
    assert.equal(await page.locator('#agent option').count(), 2);
});

// the cockpit with a catalog of agents and no sessions; POST /start answers with a new session; tell() is the local
// browser bridge's health message to the account, signed as the bridge signs it: with the cockpit's secret, or another
const BRIDGE_DEVICE_ID = 'b'.repeat(64);

async function cockpitPage(t, catalog, {clock = false} = {}) {
    const browser = await chromium.launch({channel: 'chrome'});
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    t.after(() => assert.deepEqual(errors, []));
    if (clock) await page.clock.install();
    const started = [];
    await page.route('http://localhost:8088/**', route => {
        const url = route.request().url();
        if (url.endsWith('/start')) started.push(route.request().postDataJSON());
        return route.fulfill({
            json: url.endsWith('/agents') ? {agents: wire(catalog)}
                : url.endsWith('/start') ? {sessionId: 'session-' + started.length} : {agentSessions: []},
            headers: {'Access-Control-Allow-Origin': '*'}
        });
    });
    const pushca = await fakePushca(page);
    await page.goto(pathToFileURL(require.resolve('../../agent-cockpit.html')).href);
    await page.waitForFunction(() => CockpitConnection.isOpen());
    const secret = () => page.evaluate(() => localStorage.getItem('agentCockpit.healthSecret'));
    const tell = async (ready, {deviceId = BRIDGE_DEVICE_ID, signedWith, sentAt} = {}) => {
        const key = signedWith ?? await secret();
        const time = sentAt ?? await page.evaluate(() => Date.now());
        const signature = createHmac('sha256', key)
            .update(`agent-browser-bridge-health|${deviceId}|${ready}|${time}`).digest('hex');
        pushca.send(JSON.stringify({type: 'agent-browser-bridge-health', deviceId, ready, sentAt: time, signature}));
    };
    return {page, started, tell, secret, signIns: pushca.signIns, frames: pushca.frames};
}

test('the connect browser dialog gives the launch command of each system, ready to copy', async t => {
    const {page, signIns, secret} = await cockpitPage(t, agents);
    assert.equal(signIns[0].apiKey, PUSHCA_API_KEY, 'the cockpit signs in to Pushca with the API key');
    assert.equal(signIns[0].client.accountId, 'MBugai');
    await page.evaluate(() => {
        window.copied = [];
        Object.defineProperty(navigator, 'clipboard', {value: {writeText: async text => window.copied.push(text)}});
    });
    const healthSecret = await secret();
    assert.match(healthSecret, /^[A-Za-z0-9_-]{43}$/, 'made on first load: 32 random bytes');
    const unix = "curl -fsSL 'http://localhost:8088/agent-cockpit/browser-bridge/launch.sh' | sh -s -- "
        + `--orchestrator-url 'http://localhost:8088' --owner 'MBugai' --pushca-api-key '${PUSHCA_API_KEY}' `
        + `--health-secret '${healthSecret}'`;
    const windows = "& ([scriptblock]::Create((irm 'http://localhost:8088/agent-cockpit/browser-bridge/launch.ps1'))) "
        + `-OrchestratorUrl 'http://localhost:8088' -Owner 'MBugai' -PushcaApiKey '${PUSHCA_API_KEY}' `
        + `-HealthSecret '${healthSecret}'`;

    await page.click('#connectBrowser');
    const dialog = page.locator('#bridgeDialog[open]');
    const system = await page.evaluate(() => navigator.platform);
    const detected = /win/i.test(system) ? 'windows' : /mac/i.test(system) ? 'macos' : 'linux';
    assert.equal(await dialog.locator('[aria-pressed=true]').getAttribute('data-system'), detected);
    for (const [name, command] of [['macOS', unix], ['Linux', unix], ['Windows', windows]]) {
        await dialog.getByRole('button', {name}).click();
        assert.equal(await dialog.getByRole('button', {name}).getAttribute('aria-pressed'), 'true');
        assert.equal(await page.textContent('#bridgeCommand'), command, name);
    }
    await dialog.getByRole('button', {name: 'Copy'}).click();
    await dialog.getByRole('button', {name: 'Copied'}).waitFor();
    assert.deepEqual(await page.evaluate(() => window.copied), [windows]);

    // the box at the left, its text right after it on the same line
    const unique = dialog.getByLabel(/Unique device id/);
    const [box, text] = await page.locator('.bridge-unique-device-id').evaluate(label => {
        const range = document.createRange();
        range.selectNodeContents(label.lastChild);
        return [label.querySelector('input').getBoundingClientRect(), range.getBoundingClientRect()]
            .map(({left, right, top, bottom, width}) => ({left, right, top, bottom, width}));
    });
    assert.ok(box.width < 30, JSON.stringify(box));
    assert.ok(text.left > box.right && text.left - box.right < 16 && text.top < box.bottom, JSON.stringify(text));

    await unique.check();
    assert.equal(await page.textContent('#bridgeCommand'), windows + ' -Udid');
    await dialog.getByRole('button', {name: 'macOS'}).click();
    assert.equal(await page.textContent('#bridgeCommand'), unix + ' --udid');
    await page.click('#bridgeDialog header .close');
    await page.click('#connectBrowser');
    assert.equal(await unique.isChecked(), true, 'kept in this browser');
    await unique.uncheck();
    assert.equal(await page.textContent('#bridgeCommand'), unix);
});

test('a ready bridge closes the dialog, puts Close browser bridge in place, and lets an agent using the browser start',
    async t => {
        const requestSchema = Buffer.from(JSON.stringify({type: 'object', properties: {items: {type: 'array',
            minItems: 1, prefixItems: [{type: 'object', required: ['type', 'name', 'value'], properties: {
                type: {const: 'STRING'}, name: {const: 'browser_bridge_device_id'}, value: {type: 'string', minLength: 1,
                    description: 'the device id of the person\'s local browser bridge'}}}]}}}))
            .toString('base64');
        const {page, tell, started, secret, frames} = await cockpitPage(t, [{agent: 'JOB_SEARCH',
            harnessProvider: 'CLAUDE_CODE', description: 'Searches jobs in your browser.', requestSchema}], {clock: true});
        const light = page.locator('#bridgeLight');
        const connect = page.locator('#connectBrowser');
        const close = page.locator('#closeBridge');
        const deviceId = page.locator('#requestFields input.bridge-device-id-input');
        const storedId = () => page.evaluate(() => localStorage.getItem('agentCockpit.deviceId'));

        await page.click('#newSession');
        await page.selectOption('#agent', 'JOB_SEARCH');
        assert.equal(await light.getAttribute('data-state'), 'off');
        assert.equal(await deviceId.getAttribute('type'), 'password', 'masked');
        assert.equal(await deviceId.evaluate(input => input.readOnly), true);
        assert.equal(await deviceId.inputValue(), '', 'no ready bridge');
        assert.ok(await page.locator('#requestFields .request-field-hint').isHidden(), 'nothing to explain');
        await page.click('#submitStart');
        assert.match(await page.textContent('#contextError'), /connect it first/);
        assert.equal(started.length, 0, 'it can\'t start');
        await page.click('#startDialog header .close');

        // signed with another secret, or sent long ago: not the bridge's
        await tell(true, {signedWith: 'another secret'});
        await tell(true, {sentAt: await page.evaluate(() => Date.now()) - 100_000});
        await page.waitForTimeout(300);
        assert.equal(await light.getAttribute('data-state'), 'off');

        await connect.click();
        await tell(false);
        await page.locator('#bridgeLight[data-state=running]').waitFor();
        assert.ok(await page.locator('#bridgeDialog[open]').isVisible(), 'running, but its browser isn\'t connected');
        await tell(true);
        await page.locator('#bridgeDialog').waitFor({state: 'hidden'});
        assert.ok(await connect.isHidden());
        assert.ok(await close.isVisible());
        assert.equal(await storedId(), BRIDGE_DEVICE_ID);

        await page.click('#newSession');
        await page.selectOption('#agent', 'JOB_SEARCH');
        assert.equal(await deviceId.inputValue(), BRIDGE_DEVICE_ID);
        await page.getByRole('button', {name: 'Show the device id'}).click();
        assert.equal(await deviceId.getAttribute('type'), 'text');
        // whatever Raw JSON says, the bridge's id goes
        await page.click('#useContextJson');
        await page.fill('#context', JSON.stringify({items: [{type: 'STRING', name: 'browser_bridge_device_id',
            value: 'typed'}]}));
        await page.click('#submitStart');
        await page.locator('#startDialog').waitFor({state: 'hidden'});
        assert.equal(started.at(-1).agentContext.items[0].value, BRIDGE_DEVICE_ID);

        // Close browser bridge: the bridge gets its command, signed with the secret; the cockpit forgets it at once
        await close.click();
        await connect.waitFor();
        assert.equal(await storedId(), null);
        const sent = frames.map(frame => frame.split('@@')).find(([, command]) => command === 'SEND_MESSAGE');
        const {filter, message} = JSON.parse(sent[2]);
        assert.deepEqual([filter.accountId, filter.deviceId, filter.applicationId],
            ['agent-browser-bridge@comagents.com', BRIDGE_DEVICE_ID, 'AGENT_LOCAL_BROWSER_BRIDGE']);
        const command = JSON.parse(message);
        assert.equal(command.type, 'agent-browser-bridge-close');
        assert.equal(command.signature, createHmac('sha256', await secret())
            .update(`agent-browser-bridge-close|${BRIDGE_DEVICE_ID}|${command.sentAt}`).digest('hex'));

        // heard again, then silent for 25 s: gone, its device id forgotten, and the agent can't start
        await tell(true);
        await close.waitFor();
        await page.clock.fastForward(20_000);
        assert.ok(await close.isVisible(), 'two heartbeats missed are no outage yet');
        await page.clock.fastForward(10_000);
        await connect.waitFor();
        assert.equal(await storedId(), null);
        await page.click('#newSession');
        await page.selectOption('#agent', 'JOB_SEARCH');
        await page.click('#useContextBuilder');
        assert.equal(await deviceId.inputValue(), '');
        await page.click('#submitStart');
        assert.match(await page.textContent('#contextError'), /connect it first/);
        assert.equal(started.length, 1);
    });

test('only the conditions that held are lit when several lead to the same place', async t => {
    const has = name => 'EXISTS_AND_NOT_BLANK(agentResponseContext.' + name + '.value)';
    const catalog = [{agent: 'THREE_CITIES', harnessProvider: 'COMAGENTS', scenario: scenario([
        stage(0, 'FETCH_GLOBAL_FILE_METADATA', 1, 'ALWAYS_TRUE'),
        {...stage(1, 'DELAY', 0, has('CITY_1')), routes: [['CITY_1', 0], ['CITY_2', 0], ['CITY_3', 2]].map(([city, target]) =>
            ({stageNumber: target, predicate: has(city), contextMapper: '[]'}))},
        stage(2, 'DELETE_GLOBAL_FILE', -1, has('deleted'))
    ])}, ...agents];
    const {page, dialog} = await trackerPage(t, catalog);
    await page.evaluate(() => {
        const ids = [1, 2, 3, 4, 5].map(n => 'e6a7d3d1-8d2d-40b7-9b8d-c3248c7a07a' + n);
        const lines = [['fetch_global_file_metadata', 0, 'route 1 holds, to stage 1'], ['delay', 1, 'route 2 holds, to stage 0'],
            ['fetch_global_file_metadata', 0, 'route 1 holds, to stage 1'], ['delay', 1, 'route 3 holds, to stage 2'],
            ['delete_global_file', 2, 'route 1 holds, to the end']];
        lines.forEach(([tool, number, route], i) => {
            window.pushLog('agent-orchestrator', 10 + 2 * i, tool + ' ' + ids[i] + ' done');
            window.pushLog('agent-orchestrator', 11 + 2 * i,
                'three_cities session0 stage ' + number + ' (' + ids[i] + '): ' + route);
        });
        window.pushLog('agent-orchestrator', 30, 'three_cities session0 final response:\n{"items":[]}');
    });
    await dialog.locator('[data-stage="2"].passed[data-phase=done]').waitFor();
    assert.deepEqual(await dialog.locator('.track-outcome').allTextContents(), ['No 2', 'Yes 1 · No 1', 'Yes 1', 'Yes'],
        'counted over the visits, as the arrows are lit');
    // aside: City 1 and City 2 lead back to stage 0, City 3 and the last one to the end when they don't hold
    const lit = await dialog.locator('.flow-across, .flow-loop').evaluateAll(edges =>
        edges.map(edge => edge.textContent + ' ' + edge.classList.contains('passed')));
    assert.deepEqual(lit, ['Yes false', 'Yes true', 'No false', 'No false']);
    assert.ok(await dialog.locator('.flow-arrow').evaluateAll(arrows => arrows.every(a => a.classList.contains('passed'))),
        'the way down to the end');
    for (const width of [1220, 390, 320]) {
        await page.setViewportSize({width, height: 840});
        await checkGeometry(dialog.locator('.flow-graph'));
    }
});

test('Show sub-sessions lists them below their parent, now and on every refresh', async t => {
    const browser = await chromium.launch({channel: 'chrome'});
    t.after(() => browser.close());
    const page = await browser.newPage({viewport: {width: 1440, height: 800}});
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const session = (sessionId, parentSessionId, name, harness, state, more) => ({
        sessionId, parentSessionId, agent: {name, aiHarnessProvider: harness, sourceFolderHash: 'hash'}, state,
        agentContext: {items: []}, createdAt: 1_798_289_472_181, responseAvailable: false, waitingForExpert: false,
        activeSessionId: sessionId, subSessions: [], ...more
    });
    let subSessions = [
        session('runner-1', 'scenario', 'integration_test_runner', 'CLAUDE_CODE', 'ARCHIVED'),
        session('nested', 'scenario', 'nested_scenario', 'COMAGENTS', 'RUNNING'),
        session('delay-1', 'scenario', 'delay', 'COMAGENTS', 'RUNNING',
            {agent: {name: 'delay', aiHarnessProvider: 'COMAGENTS'}})
    ];
    const asked = [];
    await page.clock.install();
    await page.route('http://localhost:8088/**', route => {
        const url = new URL(route.request().url());
        const headers = {'Access-Control-Allow-Origin': '*'};
        if (url.pathname.endsWith('/agents')) return route.fulfill({json: {agents: wire(agents)}, headers});
        const included = url.searchParams.get('includeSubSessions');
        asked.push(included);
        return route.fulfill({headers, json: {agentSessions: [
            session('scenario', 'scenario', 'software_factory', 'COMAGENTS', 'RUNNING',
                {subSessions: included === 'true' ? subSessions : []}),
            session('single', 'single', 'feature_developer', 'CLAUDE_CODE', 'RUNNING')
        ]}});
    });
    await page.route('https://secure.fileshare.ovh/chat-room.html**',
        route => route.fulfill({contentType: 'text/html', body: ''}));
    await fakePushca(page);
    await page.goto(pathToFileURL(require.resolve('../../agent-cockpit.html')).href);
    const ids = () => page.locator('.session:visible .session-id').allTextContents();
    // the list the action has the page ask for, answered and shown
    const refreshedBy = async action => {
        const answer = page.waitForResponse(response => response.url().includes('/agent-cockpit/sessions'));
        await action();
        await (await answer).finished();
        await page.evaluate(() => new Promise(requestAnimationFrame));
    };
    const periodicRefresh = () => refreshedBy(() => page.clock.fastForward(10_000));
    await page.locator('.session').nth(1).waitFor();
    assert.deepEqual(await ids(), ['scenario', 'single']);
    assert.deepEqual([...new Set(asked)], ['false']);

    await page.getByLabel('Show sub-sessions').check();
    await page.locator('.sub-session').nth(1).waitFor();
    assert.equal(asked.at(-1), 'true');
    assert.deepEqual(await ids(), ['scenario', 'runner-1', 'nested', 'single']);
    assert.equal(await page.textContent('#count'), '4');
    assert.equal(await page.locator('.sub-session :is(.kill-switch, .track-flow):visible').count(), 0);
    assert.equal(await page.locator('.kill-switch:visible').count(), 2);

    // a sub-session's row opens right below the header, with its parent's logs
    const runner = page.locator('.session', {hasText: 'runner-1'});
    await runner.locator('.toggle').click();
    const logs = new URL(await runner.locator('iframe').getAttribute('src'));
    assert.equal(logs.searchParams.get('comagentsSessionId'), 'scenario');
    assert.equal(logs.searchParams.get('qAndASessionId'), 'runner-1');
    const gap = await runner.evaluate(row => row.getBoundingClientRect().top
        - document.querySelector('.session-table-header').getBoundingClientRect().bottom);
    assert.ok(Math.abs(gap) <= 1, 'gap ' + gap);

    // one that is gone from the list has ended
    subSessions = subSessions.slice(1);
    await periodicRefresh();
    assert.equal(asked.at(-1), 'true');
    assert.equal(await runner.locator('.state').getAttribute('data-state'), 'DONE');

    await refreshedBy(() => page.getByLabel('Show sub-sessions').uncheck());
    assert.equal(asked.at(-1), 'false');
    assert.deepEqual(await ids(), ['scenario', 'single']);
    assert.equal(await page.locator('.room:visible').count(), 0);
    assert.equal(await page.textContent('#count'), '2');
    await periodicRefresh();
    assert.deepEqual(asked.slice(-2), ['false', 'false']);
    // hidden, not ended: the list without sub-sessions says nothing about them
    const nested = page.locator('.session', {hasText: 'nested'});
    assert.equal(await nested.locator('.state').getAttribute('data-state'), 'RUNNING');
    assert.deepEqual(errors, []);
});
