// The parent log channel carries the whole session tree. An executor's device ID
// identifies a visit, including when a loop runs the same agent again.
const AgentFlow = (() => {
    'use strict';
    const ORCHESTRATOR = 'agent-orchestrator@comagents.com';
    const terminal = new Set(['DONE', 'KILLED', 'FAILED', 'TIMED_OUT']);
    const labels = {
        active: 'Active', done: 'Done', error: 'Error', stopped: 'Stopped',
        waiting: 'Expert needed', ended: 'Ended', pending: 'No logs'
    };

    function response(text) {
        if (!text.startsWith('{')) return null;
        try {
            const {items} = JSON.parse(text);
            if (!Array.isArray(items)) return null;
            const error = items.find(item => item?.name === 'error_response');
            if (error) return {state: /session was aborted by /.test(error.value) ? 'stopped' : 'error',
                text: String(error.value).slice(0, 240)};
            const names = items.map(item => item?.name).filter(Boolean);
            return {state: 'done', text: names.length ? 'Returned ' + names.join(', ').slice(0, 220) : 'Response received'};
        } catch {
            return null;
        }
    }

    function activity(message, parent) {
        const {sender, sendTime, body} = message;
        if (!sender || !Number.isFinite(sendTime) || typeof body !== 'string') return null;
        const text = body.trim();
        if (!text) return null;
        if (typeof sender.accountId !== 'string') return null;
        const account = sender.accountId.toLowerCase();
        if (account === ORCHESTRATOR) {
            if (text.startsWith('agent session was aborted by ')) {
                return {parent: true, state: 'stopped', time: sendTime, text: text.slice(0, 240)};
            }
            const match = /^(\w+) (\S+) final response:\s*/.exec(text);
            if (!match) return null;
            const agent = match[1].toUpperCase();
            const id = match[2];
            const result = response(text.slice(match[0].length));
            if (!result) return null;
            return {agent, id, parent: id === parent.sessionId && agent === parent.agent, time: sendTime, ...result};
        }
        const agent = /^(\w+)@comagents\.com$/.exec(account)?.[1].toUpperCase();
        if (!agent) return null;
        const result = response(text);
        const done = /^done: ([^,\s]+)/.exec(text);
        const state = done ? (done[1] === 'success' ? 'done' : 'error') : /^Question:\s*\S/.test(text) ? 'waiting' : 'active';
        return {agent, id: sender.deviceId, time: sendTime, state, text: text.slice(0, 240), ...result};
    }

    // Infer only unambiguous routes between observed visits. Two alternatives
    // may have the same destination but different context mappings.
    function transition(stage, target) {
        if (!stage || target === undefined) return null;
        const matches = stage.routes.filter(route => route.stageNumber === target);
        // Falling through the last condition also exits the scenario.
        if (target === -1 && !stage.routes.at(-1).unconditional) {
            return matches.length ? null : {target, answers: stage.routes.map(() => 'No')};
        }
        if (matches.length !== 1) return null;
        const answers = [];
        for (const route of stage.routes) {
            if (!route.unconditional) answers.push(route === matches[0] ? 'Yes' : 'No');
            if (route === matches[0]) break;
        }
        return {target, answers};
    }

    function createTrace(scenario, parent) {
        const parallel = scenario.executionStrategy === 'PARALLEL';
        const visits = new Map();
        const seen = new Set();
        let final = null;

        function add(messages) {
            let changed = false;
            for (const message of messages) {
                if (!message.messageId || seen.has(message.messageId)) continue;
                seen.add(message.messageId);
                const event = activity(message, parent);
                if (!event) continue;
                if (event.parent) {
                    if (!final || event.time >= final.time) final = event;
                    changed = true;
                    continue;
                }
                const candidates = scenario.stages.filter(stage => stage.agent === event.agent);
                if (!candidates.length) continue;
                const key = event.agent + '/' + event.id;
                const visit = visits.get(key) ?? {key, candidates, first: event.time, last: event, messages: []};
                visit.first = Math.min(visit.first, event.time);
                visit.messages.push(message);
                if (visit.last.text === 'event: tool_progress' || (event.time >= visit.last.time
                    && event.text !== 'event: tool_progress')) visit.last = event;
                visits.set(key, visit);
                changed = true;
            }
            return changed;
        }

        // Replay by first observation, since older pages can arrive after live messages.
        function snapshot(session) {
            const ended = final || terminal.has(session.state);
            const ordered = [...visits.values()].sort((a, b) => a.first - b.first);
            const counts = new Map();
            const runs = [];
            for (const visit of ordered) {
                const {key, first, last, candidates, messages} = visit;
                const previous = runs.at(-1);
                let stage;
                if (candidates.length === 1) stage = candidates[0];
                else if (!parallel) {
                    const possible = candidates.filter(s => previous
                        ? previous.stage?.routes.some(route => route.stageNumber === s.stageNumber)
                        : s.stageNumber === 0);
                    if (possible.length === 1) stage = possible[0];
                }
                const number = stage?.stageNumber;
                if (previous && !parallel) previous.next = transition(previous.stage, number);
                const attempt = (counts.get(number) || 0) + 1;
                counts.set(number, attempt);
                let state = last.state;
                if (state === 'active' || state === 'waiting') {
                    if (ended) state = final?.state === 'stopped' || session.state === 'KILLED' ? 'stopped' : 'ended';
                    else if (!parallel && visit !== ordered.at(-1)) state = 'ended';
                    else if (session.waitingForExpert && last.id && session.activeSessionId === last.id) state = 'waiting';
                }
                runs.push({key, stage, attempt, first, count: messages.length, ...last, state});
            }
            const last = runs.at(-1);
            if (!parallel && last && final?.state === 'done') last.next = transition(last.stage, -1);
            return {runs, final};
        }
        function logs(key) {
            const visit = visits.get(key);
            return visit?.last.id ? visit.messages.slice().sort((a, b) => a.sendTime - b.sendTime) : [];
        }
        return {add, snapshot, logs};
    }

    // A read-only connection independent of the expandable chat iframe. Reopen
    // the history cursor on reconnect so even a multi-page outage is recovered.
    function subscribe(sessionId, account, accept, status) {
        const controller = new AbortController();
        const {signal} = controller;
        let timer, channel, checkpoint, attempt = 0;
        function disconnect() {
            channel?.close();
            channel = null;
            PushcaClient.stopWebSocket();
            // Drop socket callbacks that capture the room's full message history.
            PushcaClient.ws = null;
        }
        function retry() {
            if (signal.aborted || timer) return;
            status('Reconnecting…');
            timer = setTimeout(connect, Math.min(30000, 1000 * 2 ** attempt++));
            disconnect();
        }
        async function sync(room) {
            try {
                status('Loading history…');
                await room.join({addMember: false});
                if (room !== channel) return;
                let page = await room.loadLatest();
                const newest = page.at(-1)?.messageId;
                while (room === channel) {
                    accept(page);
                    if (!room.hasOlder || (checkpoint && page.some(message => message.messageId === checkpoint))) break;
                    page = await room.loadOlder();
                }
                if (room === channel) {
                    // Only advance after a complete sync, including missed pages.
                    checkpoint = newest ?? checkpoint;
                    attempt = 0;
                    status('Live');
                }
            } catch (error) {
                if (room !== channel) return;
                retry();
                if (error.code === PushcaChannel.NOT_A_MEMBER) status('No log access · Retrying…');
            }
        }
        async function connect() {
            timer = null;
            if (signal.aborted) return;
            try {
                const client = PushcaChannel.createMember('comagents-realm', account, 'CHAT_ROOM', PushcaChannel.Avatar.HUMAN_MANAGER);
                const request = await fetch('https://secure.fileshare.ovh/pushca/open-connection', {
                    method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({client, mobile: isMobile(), pusherInstanceId: null, apiKey: null})
                });
                if (!request.ok) return retry();
                const {browserAdvertisedUrl, pusherInstanceId} = await request.json();
                if (signal.aborted) return;
                if (!browserAdvertisedUrl) return retry();
                PushcaClient.wsUrl = browserAdvertisedUrl;
                PushcaClient.pusherInstanceId = pusherInstanceId;
                PushcaClient.ClientObj = client;
                const room = PushcaChannel.open('comagents_agent_session_logs_' + sessionId, client, {
                    onMessage: message => { if (room === channel) accept([message]); }
                });
                channel = room;
                const disconnected = () => { if (room === channel) retry(); };
                PushcaClient.openWebSocket(() => { if (room === channel) void sync(room); }, disconnected, disconnected);
            } catch {
                retry();
            }
        }
        status('Connecting…');
        void connect();
        return () => {
            controller.abort();
            clearTimeout(timer);
            disconnect();
        };
    }

    function node(tag, className, text) {
        const el = document.createElement(tag);
        el.className = className;
        if (text !== undefined) el.textContent = text;
        return el;
    }

    // Keep an open log pinned to its sub-session even if the stage runs again.
    function stageLogs(trace, clock, signal, renderLogResponse) {
        const dialog = document.getElementById('stageLogs');
        const title = dialog.querySelector('h2');
        const id = dialog.querySelector('code');
        const picker = dialog.querySelector('select');
        const list = dialog.querySelector('ol');
        const lines = new Map();
        let selected;
        let visits = [];

        function clear() {
            lines.clear();
            list.replaceChildren();
        }

        function display() {
            const run = visits.find(visit => visit.key === selected);
            if (!run || run.count === lines.size) return;
            const follow = !lines.size || list.scrollHeight - list.scrollTop - list.clientHeight < 48;
            id.textContent = run.id;
            trace.logs(selected).forEach(({messageId, sendTime, body}, index) => {
                let line = lines.get(messageId);
                if (!line) {
                    line = node('li', '');
                    const time = node('time', '', clock.format(sendTime));
                    time.title = new Date(sendTime).toLocaleString();
                    line.append(time, renderLogResponse(body) ?? node('span', '', body));
                    lines.set(messageId, line);
                }
                if (list.children[index] !== line) list.insertBefore(line, list.children[index] ?? null);
            });
            if (follow) list.scrollTop = list.scrollHeight;
        }

        function update(runs) {
            if (!dialog.open) return;
            const run = runs.find(item => item.key === selected);
            if (!run) return;
            const matches = runs.filter(item => item.id && item.stage === run.stage);
            if (matches.length !== visits.length || matches.some((item, i) => item.key !== visits[i].key)) {
                picker.replaceChildren(...matches.map(item => new Option('Visit ' + item.attempt, item.key)));
                picker.value = selected;
                picker.hidden = matches.length < 2;
            }
            visits = matches;
            display();
        }
        picker.addEventListener('change', () => {
            selected = picker.value;
            clear();
            display();
        }, {signal});
        function reset() {
            selected = null;
            visits = [];
            picker.replaceChildren();
            id.textContent = title.textContent = '';
            clear();
        }
        dialog.addEventListener('close', () => { if (!dialog.open) reset(); }, {signal});
        signal.addEventListener('abort', () => { dialog.close(); reset(); }, {once: true});
        function show(run, runs) {
            reset();
            selected = run.key;
            title.textContent = 'Stage ' + run.stage.stageNumber + ' · ' + AgentScenario.displayName(run.agent);
            dialog.showModal();
            update(runs);
        }
        return {show, update};
    }

    function open(dialog, initial, details, ui, account) {
        const find = selector => dialog.querySelector(selector);
        const map = find('.track-map');
        const list = find('.track-runs');
        const follow = find('.track-follow');
        const connection = find('.track-channel');
        const state = find('.track-state');
        const clock = new Intl.DateTimeFormat(undefined, {timeStyle: 'medium'});
        const listeners = new AbortController();
        const {signal} = listeners;
        const entries = new Map();
        let session = initial;
        let focusedKey;
        let following = true;
        let frame;
        find('h2').textContent = AgentScenario.displayName(initial.agent);
        find('.track-id').textContent = initial.sessionId;
        list.replaceChildren();
        const connectors = [];
        const scenario = AgentScenario.render(map, details, {
            ...ui, connector: (element, edge) => connectors.push({element, edge})
        });
        const trace = createTrace(scenario ?? {stages: []}, initial);
        const logs = stageLogs(trace, clock, signal, ui.renderLogResponse);
        let runs = [];
        const responseButtons = map.querySelectorAll('button.flow-end');
        const cards = new Map();
        const decisions = new Map();
        let stageNumber;
        for (const item of map.querySelectorAll('.flow-graph > .flow-stage, .flow-graph > .flow-test')) {
            if (item.classList.contains('flow-stage')) {
                stageNumber = Number(item.dataset.stage);
                decisions.set(stageNumber, []);
            } else {
                const outcome = node('span', 'track-outcome');
                item.querySelector('summary').append(outcome);
                decisions.get(stageNumber).push(outcome);
            }
        }
        const light = document.getElementById('stageLight').content.cloneNode(true);
        // Normalize the dash lengths to one full circuit at any card size.
        for (const rect of light.querySelectorAll('rect')) rect.setAttribute('pathLength', '100');
        for (const card of map.querySelectorAll('.flow-stage')) {
            const number = Number(card.dataset.stage);
            const badge = node('button', 'track-badge');
            badge.type = 'button';
            badge.setAttribute('aria-haspopup', 'dialog');
            badge.setAttribute('aria-controls', 'stageLogs');
            badge.setAttribute('aria-label', 'View logs for stage ' + number + ' · ' + card.querySelector('strong').textContent);
            card.addEventListener('click', event => {
                if (event.target.closest('.flow-info')) return;
                const run = runs.findLast(item => item.id && item.stage?.stageNumber === number);
                if (!run) return;
                badge.focus({preventScroll: true});
                logs.show(run, runs);
            });
            card.append(badge, light.cloneNode(true));
            cards.set(number, card);
        }

        function setFollow(value) {
            following = value;
            follow.setAttribute('aria-pressed', String(value));
            if (value) focusedKey = null;
        }
        setFollow(true);
        follow.addEventListener('click', () => { setFollow(!following); paint(); }, {signal});
        for (const panel of [list, map]) {
            for (const event of ['wheel', 'touchmove']) {
                panel.addEventListener(event, () => setFollow(false), {signal, passive: true});
            }
            panel.addEventListener('keydown', event => {
                if (/^(Page|Arrow|Home|End)/.test(event.key)) setFollow(false);
            }, {signal});
        }
        map.addEventListener('click', event => {
            if (event.target.closest('summary, .flow-jump')) setFollow(false);
        }, {signal});

        function locate(number) {
            const card = cards.get(number);
            if (!card) return;
            const bounds = card.getBoundingClientRect();
            const area = map.getBoundingClientRect();
            if (bounds.top < area.top || bounds.bottom > area.bottom) card.scrollIntoView({block: 'center'});
        }

        function entry(run, index) {
            let item = entries.get(run.key);
            const number = run.stage?.stageNumber;
            if (!item) {
                item = node('li', '');
                const button = node('button', 'track-entry');
                button.type = 'button';
                button.append(node('span', 'track-index'), node('strong', ''), node('time', ''),
                    node('span', 'track-detail'), node('span', 'track-meta'));
                button.addEventListener('click', () => {
                    setFollow(false);
                    const target = Number(button.dataset.target);
                    locate(target);
                    cards.get(target)?.focus({preventScroll: true});
                });
                item.append(button);
                entries.set(run.key, item);
            }
            if (list.children[index] !== item) list.insertBefore(item, list.children[index] ?? null);
            const button = item.firstElementChild;
            button.dataset.target = number;
            button.disabled = number === undefined;
            button.dataset.phase = run.state;
            button.title = (number === undefined ? 'Session ' : 'Show stage ' + number + ' · ') + (run.id || run.agent);
            const [badge, title, time, detail, meta] = button.children;
            badge.textContent = number ?? '–';
            title.textContent = AgentScenario.displayName(run.agent);
            time.textContent = clock.format(run.time);
            time.title = 'First log ' + clock.format(run.first) + ' · Latest log ' + time.textContent;
            detail.textContent = run.text;
            meta.textContent = labels[run.state] + (run.attempt > 1 ? ' · Visit ' + run.attempt : '')
                + ' · ' + run.count + (run.count === 1 ? ' message' : ' messages')
                + (run.next ? run.next.target === -1 ? ' → End' : ' → Stage ' + run.next.target : '');
            return item;
        }

        function paint() {
            const snapshot = trace.snapshot(session);
            const {final} = snapshot;
            runs = snapshot.runs;
            logs.update(runs);
            const latest = new Map();
            let current;
            runs.forEach((run, i) => {
                latest.set(run.stage?.stageNumber, run);
                entry(run, i);
                if (!current || run.time >= current.time) current = run;
            });
            // Keep the entire observed path lit when a loop revisits a stage.
            for (const {element, edge} of connectors) {
                const passed = runs.some(run => run.stage?.stageNumber === edge.from && run.next &&
                    (edge.testIndex === undefined ? run.next.target === edge.target : edge.testIndex < run.next.answers.length));
                element.classList.toggle('passed', passed);
            }
            map.querySelector('.flow-parallel')?.classList.toggle('merged', final?.state === 'done');
            // The final log can arrive before the next cockpit session refresh.
            for (const button of responseButtons) {
                button.disabled = !final && !terminal.has(session.state);
                button.title = button.disabled ? 'Waiting for the final response' : 'View final response';
            }
            for (const [number, card] of cards) {
                const run = latest.get(number);
                card.dataset.phase = run?.state ?? 'pending';
                card.classList.toggle('passed', run?.state === 'done' || (run?.state === 'ended' && !!run.next));
                const badge = card.querySelector('.track-badge');
                badge.disabled = !runs.some(item => item.id && item.stage?.stageNumber === number);
                card.title = badge.disabled ? '' : 'View sub-session logs';
                badge.textContent = labels[card.dataset.phase]
                    + (run?.attempt > 1 ? ' · Visit ' + run.attempt : '');
                decisions.get(number)?.forEach((outcome, i) => {
                    outcome.textContent = run?.next?.answers[i] ?? '';
                });
            }
            const result = final?.state ?? (session.state === 'KILLED' ? 'stopped' :
                ['FAILED', 'TIMED_OUT'].includes(session.state) ? 'error' : session.state === 'DONE' ? 'ended' :
                session.waitingForExpert ? 'waiting' : 'active');
            state.dataset.phase = result;
            const label = final ? labels[result] : result === 'waiting' ? labels.waiting :
                (session.state || 'Unknown').replaceAll('_', ' ');
            if (state.textContent !== label) state.textContent = label;
            find('.track-empty').textContent = terminal.has(session.state) || final
                ? 'No matching stage logs.' : 'Waiting for stage logs…';
            const end = find('.track-result');
            end.hidden = !final;
            if (final) {
                end.dataset.phase = final.state;
                end.textContent = 'Scenario · ' + labels[final.state] + ' · ' + final.text;
            }
            if (following && current) {
                if (focusedKey !== current.key) locate(current.stage?.stageNumber);
                focusedKey = current.key;
                entries.get(current.key).scrollIntoView({block: 'nearest'});
            }
        }

        function schedulePaint() {
            if (!frame) frame = requestAnimationFrame(() => { frame = null; paint(); });
        }
        dialog.showModal();
        map.scrollTop = 0;
        paint();
        const stop = subscribe(initial.sessionId, account, messages => {
            if (trace.add(messages)) schedulePaint();
        }, text => {
            connection.textContent = text === 'Live' ? 'Live · Session logs' : text;
            connection.classList.toggle('online', text === 'Live');
        });
        return {
            update(value) { session = value; schedulePaint(); },
            close() {
                listeners.abort();
                cancelAnimationFrame(frame);
                stop();
                map.replaceChildren();
                list.replaceChildren();
                find('.track-result').textContent = '';
            }
        };
    }

    return {open, createTrace, subscribe};
})();

if (typeof module !== 'undefined') module.exports = AgentFlow;
