// The cockpit supplies the metadata. No extra requests or graph layout libraries are needed.
const AgentScenario = (() => {
    'use strict';
    const {decodeJson} = typeof module === 'undefined' ? AgentMetadata : require('./agent-metadata.js');
    const EXIT = -1;
    const DEFAULT_LIMIT = 16;

    function validateScenario(stages, limit) {
        if (!Array.isArray(stages) || !Number.isInteger(limit) || limit < 1) throw new Error('Invalid scenario');
        const byNumber = new Map(stages.map(stage => [stage.stageNumber, stage]));
        if (!byNumber.has(0) || byNumber.size !== stages.length) throw new Error('Invalid stage numbers');
        for (const {stageNumber, agent, routes} of stages) {
            if (!Number.isInteger(stageNumber) || stageNumber < 0 || typeof agent !== 'string' || !agent.trim()
                || !Array.isArray(routes) || !routes.length) throw new Error('Invalid stage');
            for (const route of routes) {
                if (route.stageNumber !== EXIT && !byNumber.has(route.stageNumber)) throw new Error('Missing target');
                if (!route.predicate) throw new Error('Missing condition');
            }
        }
        return byNumber;
    }

    // Visit the last alternative first to keep its destination directly below the decision.
    function orderedStages(byNumber) {
        const ordered = [];
        const seen = new Set();
        const pending = [0];
        while (pending.length) {
            const number = pending.pop();
            if (number === EXIT || seen.has(number)) continue;
            seen.add(number);
            const stage = byNumber.get(number);
            ordered.push(stage);
            for (const route of stage.routes) pending.push(route.stageNumber);
        }
        return ordered;
    }

    function effectiveRoutes(routes) {
        const result = [];
        for (const route of routes) {
            const condition = normalizePredicate(route.predicate);
            const unconditional = condition['@type'] === 'AlwaysTrue';
            result.push({...route, unconditional, label: unconditional ? '' : formatCondition(condition)});
            if (unconditional) break;
        }
        return result;
    }

    function readScenario(encoded) {
        const {stages: definitions, limitOfSubAgentSessions, executionStrategy} = decodeJson(encoded);
        // A stage names an agent or an MCP tool, in either case; the cockpit knows both by their name in upper case.
        const stages = definitions?.map(({agentOrTool, ...stage}) => ({...stage, agent: agentOrTool?.toUpperCase()}));
        const limit = limitOfSubAgentSessions ?? DEFAULT_LIMIT;
        const byNumber = validateScenario(stages, limit);
        const effective = new Map(stages.map(stage =>
            [stage.stageNumber, {...stage, routes: effectiveRoutes(stage.routes)}]));
        // Parallel routes select stages from the initial request. Their targets don't drive execution.
        if (executionStrategy === 'PARALLEL') {
            return {stages: [...effective.values()], limit, executionStrategy};
        }
        const ordered = orderedStages(effective);
        // A stage hidden by an earlier unconditional route is valid. An entirely disconnected one isn't.
        if (ordered.length !== stages.length && orderedStages(byNumber).length !== stages.length) {
            throw new Error('Unreachable stage');
        }
        return {stages: ordered, limit};
    }

    function displayName(value) {
        return value.toLowerCase().replaceAll('_', ' ').replace(/\b\w/g, c => c.toUpperCase())
            .replace(/\bUrl\b/g, 'URL');
    }

    const sides = new Map([['agentRequestContext', 'REQUEST'], ['stageRequestContext', 'STAGE_REQUEST'],
        ['agentResponseContext', 'RESPONSE']]);
    const sources = {REQUEST: 'Input · ', STAGE_REQUEST: 'Stage input · '};
    function fieldLabel({side, itemName, field}) {
        return (sources[side] ?? '') + displayName(itemName) + (field === 'DESCRIPTION' ? ' description' : '');
    }

    const operators = new Map([['Equals', '='], ['Contains', 'contains'], ['Greater', '>'], ['Less', '<']]);
    const operatorTypes = new Map([...operators.keys()].map(type => [type.toUpperCase(), type]));
    function formatCondition(node, parent = '') {
        const type = node['@type'];
        if (operators.has(type)) {
            return formatCondition(node.left) + ' ' + operators.get(type) + ' ' + formatCondition(node.right);
        }
        switch (type) {
            case 'And':
            case 'Or': {
                const label = node.conditions.map(child => formatCondition(child, type)).join(' ' + type.toLowerCase() + ' ');
                return type === 'Or' && parent === 'And' ? '(' + label + ')' : label;
            }
            case 'Text': return '“' + node.text + '”';
            case 'Ref': return fieldLabel(node.ref);
            case 'GetWord': return 'Word of ' + formatCondition(node.text) + ' split by ' + JSON.stringify(node.delimiter)
                + ' after skipping ' + formatNumber(node.offset);
            case 'Increment': return formatNumber(node.number) + ' + ' + formatNumber(node.by);
            case 'ExistsAndNotBlank': return fieldLabel(node.ref) + ' present';
            case 'AlwaysTrue': return 'Always';
            case 'Raw': return node.text;
            default: return JSON.stringify(node);
        }
    }

    // A given number goes without quotes.
    function formatNumber(node) {
        return node.text ?? formatCondition(node);
    }

    // Convert notation to the same condition tree as typed JSON. Preserve unknown notation verbatim.
    function normalizePredicate(predicate) {
        if (typeof predicate !== 'string') {
            const condition = predicate?.condition ?? predicate;
            if (!condition?.['@type']) throw new Error('Invalid predicate');
            return condition;
        }
        const text = predicate.trim();
        if (!text) throw new Error('Empty predicate');
        const tokens = text.match(/'(?:\\.|[^'\\])*'|[(),']|[^\s(),']+/g) ?? [];
        let index = 0;
        function take(token) {
            if (tokens[index] !== token) return false;
            index++;
            return true;
        }
        function operand() {
            return take('GET_WORD') ? word() : numberOrRef();
        }
        function numberOrRef() {
            return take('INCREMENT') ? increment() : textOrRef();
        }
        function word() {
            const text = take('(') && textOrRef();
            const delimiter = text && take(',') && textOrRef()?.text;
            const offset = delimiter && take(',') && numberOrRef();
            return offset && take(')') ? {'@type': 'GetWord', text, delimiter, offset} : null;
        }
        function increment() {
            const number = take('(') && textOrRef();
            const by = number && take(',') && textOrRef();
            return by && take(')') ? {'@type': 'Increment', number, by} : null;
        }
        function textOrRef() {
            const token = tokens[index++];
            if (token?.length > 1 && token.startsWith("'")) {
                return {'@type': 'Text', text: token.slice(1, -1).replace(/\\(['\\])/g, '$1')};
            }
            const [, context, itemName, field] = /^(\w+)\.([\w-]+)\.(value|description)$/.exec(token) ?? [];
            const side = sides.get(context);
            return side && {'@type': 'Ref', ref: {side, itemName, field: field.toUpperCase()}};
        }
        function atom() {
            if (take('(')) {
                const nested = expression();
                return take(')') ? nested : null;
            }
            if (take('ALWAYS_TRUE')) return {'@type': 'AlwaysTrue'};
            const op = tokens[index++];
            if (!take('(')) return null;
            const left = operand();
            if (!left) return null;
            if (op === 'EXISTS_AND_NOT_BLANK') {
                return left.ref && take(')') ? {'@type': 'ExistsAndNotBlank', ref: left.ref} : null;
            }
            const type = operatorTypes.get(op);
            if (!type || !take(',')) return null;
            const right = operand();
            return right && take(')') ? {'@type': type, left, right} : null;
        }
        function group(type, next) {
            const conditions = [next()];
            while (take(type.toUpperCase())) conditions.push(next());
            if (!conditions.every(Boolean)) return null;
            return conditions.length === 1 ? conditions[0] : {'@type': type, conditions};
        }
        function expression() {
            return group('Or', () => group('And', atom));
        }
        const parsed = expression();
        return parsed && index === tokens.length ? parsed : {'@type': 'Raw', text};
    }

    // Every decision owns a row. A failed test goes to the next test or exits.
    // Only disjoint returns share the left lane. Other jumps use local, clickable stage references.
    function layout(stages) {
        const rows = [];
        const stageRows = new Map();
        const loops = [];
        function add(kind, props = {}) {
            const row = {kind, ...props, line: rows.length + 1};
            rows.push(row);
            return row;
        }
        // An edge {from, target, label, testIndex} leaves the test at testIndex, its label being the answer that
        // takes it; without a label it leaves the stage itself.
        function connect(source, edge, next) {
            const {target} = edge;
            if (target === next) {
                add('arrow', edge);
            } else if (target === EXIT) {
                add('arrow', edge);
                add('end');
            } else if (stageRows.has(target) && stageRows.get(target) < source.line
                && (!loops.length || loops.at(-1).end < stageRows.get(target))) {
                loops.push({start: stageRows.get(target), end: source.line, ...edge});
                source.loop = target;
            } else {
                add('arrow', edge);
                add('jump', {target});
            }
        }

        stages.forEach((stage, index) => {
            const from = stage.stageNumber;
            const next = stages[index + 1]?.stageNumber;
            let source = add('stage', {stage});
            stageRows.set(stage.stageNumber, source.line);
            for (const [i, route] of stage.routes.entries()) {
                const target = route.stageNumber;
                if (route.unconditional) {
                    connect(source, {from, target, label: i ? 'No' : '', testIndex: i - 1}, next);
                    break;
                }
                add('arrow', {label: i ? 'No' : '', from, testIndex: i - 1});
                source = add('test', {route, from});
                if (i < stage.routes.length - 1) {
                    source.side = {label: 'Yes', target, testIndex: i};
                } else {
                    source.side = {label: 'No', target: EXIT, testIndex: i};
                    connect(source, {from, target, label: 'Yes', testIndex: i}, next);
                }
            }
        });
        return {rows, loops};
    }

    function element(tag, className, text) {
        const node = document.createElement(tag);
        node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function endNode(ui, label = 'End') {
        if (!ui.showResponse) return element('span', 'flow-end', label);
        const button = element('button', 'flow-end', label);
        button.type = 'button';
        button.setAttribute('aria-label', label + ' · View final response');
        button.addEventListener('click', ui.showResponse);
        return button;
    }

    function destination(target, stages, graph, ui) {
        if (target === EXIT) return endNode(ui);
        const button = element('button', 'flow-jump', '↗ ' + target);
        button.title = 'Go to stage ' + target + ' · ' + displayName(stages.get(target).agent);
        button.setAttribute('aria-label', button.title);
        button.type = 'button';
        button.addEventListener('click', () => {
            const node = graph.querySelector('[data-stage="' + target + '"]');
            node.focus({preventScroll: true});
            node.scrollIntoView({block: 'center'});
        });
        return button;
    }

    function stageCard(stage, {providerIconFor, showAgent}, isStart) {
        const node = element('div', 'flow-stage');
        node.tabIndex = -1;
        node.dataset.stage = stage.stageNumber;
        const number = element('span', 'flow-number', stage.stageNumber);
        number.setAttribute('aria-label', 'Stage ' + stage.stageNumber);
        const title = element('strong', '', displayName(stage.agent));
        title.title = stage.agent;
        node.append(number, title);
        if (isStart) node.append(element('span', 'flow-start', 'Start'));
        const actions = element('span', 'flow-actions');
        const icon = providerIconFor(stage.agent);
        if (icon) actions.append(icon);
        const info = element('button', 'flow-info');
        info.type = 'button';
        info.title = 'About ' + title.textContent;
        info.setAttribute('aria-label', info.title);
        info.setAttribute('aria-haspopup', 'dialog');
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('class', 'transfer-icon');
        svg.setAttribute('aria-hidden', 'true');
        const use = document.createElementNS(svg.namespaceURI, 'use');
        use.setAttribute('href', '#agentInfoIcon');
        svg.append(use);
        info.append(svg);
        info.addEventListener('click', () => showAgent(stage.agent));
        actions.append(info);
        node.append(actions);
        return node;
    }

    function decision(route, label = route.label + '?') {
        const node = element('details', 'flow-test');
        const summary = element('summary', '', label);
        summary.title = 'Show condition and context mapping';
        node.append(summary);
        for (const [label, value] of [['Condition', route.predicate], ['Context mapping', route.contextMapper]]) {
            if (value == null) continue;
            node.append(element('strong', '', label),
                element('code', '', typeof value === 'string' ? value : JSON.stringify(value, null, 2)));
        }
        return node;
    }

    function parallelGraph(stages, ui) {
        const graph = element('div', 'flow-graph flow-parallel');
        const group = element('div', 'flow-parallel-stages');
        for (const stage of stages) {
            const branch = element('div', 'flow-parallel-stage');
            branch.append(stageCard(stage, ui, false));
            if (!stage.routes[0].unconditional) {
                for (const [index, route] of stage.routes.entries()) {
                    branch.append(decision(route, route.unconditional ? 'Otherwise' :
                        (index ? 'Or if ' : 'Run if ') + route.label));
                }
            }
            group.append(branch);
        }
        const allRun = stages.every(stage => stage.routes.some(route => route.unconditional));
        graph.append(element('div', 'flow-start', allRun ? 'All stages start together' : 'Matching stages start together'),
            group, element('div', 'flow-arrow'), endNode(ui, 'Combine responses'));
        return graph;
    }

    function draw({stages, limit, executionStrategy}, ui) {
        const parallel = executionStrategy === 'PARALLEL';
        const heading = element('div', 'flow-heading');
        heading.append(element('h3', '', parallel ? 'Parallel scenario' : 'Scenario flow'), element('span', '',
            stages.length + (stages.length === 1 ? ' stage' : ' stages') + ' · Session limit ' + limit));
        if (parallel) return [heading, parallelGraph(stages, ui)];
        const {rows, loops} = layout(stages);
        const byNumber = new Map(stages.map(stage => [stage.stageNumber, stage]));
        const graph = element('div', 'flow-graph');
        graph.classList.toggle('has-loops', loops.length > 0);
        graph.classList.toggle('has-branches', rows.some(row => row.side));
        for (const row of rows) {
            let node;
            switch (row.kind) {
                case 'stage': node = stageCard(row.stage, ui, row.stage.stageNumber === 0); break;
                case 'arrow':
                    node = element('div', 'flow-arrow', row.label);
                    ui.connector?.(node, row);
                    break;
                case 'test': node = decision(row.route); break;
                case 'end': node = endNode(ui); break;
                case 'jump': node = destination(row.target, byNumber, graph, ui); break;
            }
            node.style.gridRow = row.line;
            graph.append(node);
            if (row.side) {
                const branch = element('div', 'flow-branch');
                branch.style.gridRow = row.line;
                branch.append(element('span', 'flow-across', row.side.label), destination(row.side.target, byNumber, graph, ui));
                ui.connector?.(branch.firstElementChild, {from: row.from, ...row.side});
                graph.append(branch);
            }
            if (row.loop !== undefined) node.setAttribute('aria-description', 'Return to stage ' + row.loop);
        }
        for (const loop of loops) {
            const line = element('div', 'flow-loop');
            line.style.gridRow = loop.start + ' / ' + (loop.end + 1);
            line.append(element('span', '', loop.label || 'Repeat'));
            line.title = 'Return to stage ' + loop.target;
            ui.connector?.(line, loop);
            graph.append(line);
        }
        return [heading, graph];
    }

    function render(section, details, ui) {
        section.replaceChildren();
        section.hidden = details.harnessProvider !== 'COMAGENTS';
        if (section.hidden) return;
        if (!details.scenario) {
            section.textContent = 'No scenario available.';
            return;
        }
        let scenario;
        try {
            scenario = readScenario(details.scenario);
        } catch (error) {
            console.warn('Invalid scenario metadata for', details.agent, error);
            section.textContent = 'Unable to display this scenario.';
            return;
        }
        try {
            section.append(...draw(scenario, ui));
            return scenario;
        } catch (error) {
            console.error('Scenario rendering failed for', details.agent, error);
            section.textContent = 'Unable to render the scenario graph.';
        }
    }

    return {render, readScenario, layout, normalizePredicate, formatCondition, displayName};
})();

if (typeof module !== 'undefined') module.exports = AgentScenario;
