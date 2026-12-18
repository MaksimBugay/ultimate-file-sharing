// Run with node --test tests/browser/agent-cockpit.cjs and Playwright Core installed.
// The browser uses local fixtures for all API responses.
const test = require('node:test');
const assert = require('node:assert/strict');
const {pathToFileURL} = require('node:url');
const {chromium} = require('playwright-core');

const present = 'EXISTS_AND_NOT_BLANK(agentResponseContext.pull_request_url.value)';
const stage = (stageNumber, agent, target, predicate) => ({
    stageNumber, agent, routes: [{stageNumber: target, predicate, contextMapper: '[agentResponseContext.result]'}]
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
            json: catalog ? {agents} : {agentSessions: []},
            headers: {'Access-Control-Allow-Origin': '*'}
        });
    });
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
        json: route.request().url().endsWith('/agents') ? {agents: catalog} : {agentSessions},
        headers: {'Access-Control-Allow-Origin': '*'}
    }));
    await page.route('https://secure.fileshare.ovh/pushca/open-connection', route => route.fulfill({
        json: {browserAdvertisedUrl: 'wss://example.invalid/'},
        headers: {'Access-Control-Allow-Origin': '*'}
    }));
    await page.route('http://localhost:8088/agent-response/session0', route => route.fulfill({
        json: {agentContext: {items: [{type: 'STRING', name: 'verdict', value: 'APPROVED'}]}},
        headers: {'Access-Control-Allow-Origin': '*'}
    }));
    await page.goto(pathToFileURL(require.resolve('../../agent-cockpit.html')).href);
    await page.evaluate(() => {
        const channelId = 'comagents_agent_session_logs_session0';
        const message = (agent, time, body) => ({channelId, messageId: String(time), sendTime: time, body,
            sender: {accountId: agent + '@comagents.com', deviceId: agent + '-id'}});
        window.pushLog = (agent, time, body, deviceId) => {
            const log = message(agent, time, body);
            if (deviceId) log.sender.deviceId = deviceId;
            PushcaClient.onChannelMessageHandler(log);
        };
        PushcaClient.openWebSocket = open => open();
        PushcaClient.stopWebSocket = () => { window.stopped = true; };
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
            json: isCatalog ? {agents: catalog} : {agentSessions: [
                {agent: 'SOFTWARE_FACTORY', sessionId: 'parent', state: 'RUNNING', createdAt: Date.now()}
            ]},
            headers: {'Access-Control-Allow-Origin': '*'}
        });
    });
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
