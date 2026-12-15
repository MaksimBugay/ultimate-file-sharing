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
