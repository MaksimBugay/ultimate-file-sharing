(() => {
    'use strict';
    const BACKEND_BASE_URL = 'http://localhost:8088';
    const ACTOR_ACCOUNT_ID = 'MBugai';
    const REFRESH_MS = 10000;
    const SESSION_TOP_GAP = 8;
    const PROVIDER_NAMES = new Map([['CLAUDE_CODE', 'Anthropic'], ['CODEX', 'OpenAI']]);
    const byId = id => document.getElementById(id);
    const rows = new Map();
    const providersByAgent = new Map();
    const sessionList = byId('sessions');
    const startDialog = byId('startDialog');
    const agentSelect = byId('agent');
    const infoDialog = byId('infoDialog');
    const dateFormat = new Intl.DateTimeFormat(undefined, {
        month: 'short', day: 'numeric', hour: 'numeric', minute: 'numeric'
    });

    async function request(path, options) {
        const response = await fetch(BACKEND_BASE_URL + path, {cache: 'no-store', ...options});
        if (!response.ok) {
            const error = await response.json().catch(() => null);
            throw new Error(error?.message || `Request failed (HTTP ${response.status})`);
        }
        return response.json();
    }

    function setProviderIcon(icon, harnessProvider) {
        const name = PROVIDER_NAMES.get(harnessProvider);
        if (!name) return;
        icon.dataset.provider = harnessProvider;
        icon.setAttribute('role', 'img');
        icon.setAttribute('aria-label', name);
    }

    let agentsRequest;
    function loadAgents() {
        agentsRequest ??= request('/agent-cockpit/agents').then(({agents}) => {
            for (const {agent, harnessProvider} of agents) providersByAgent.set(agent, harnessProvider);
            for (const row of rows.values()) setProviderIcon(row.providerIcon, providersByAgent.get(row.session.agent));
            return agents;
        }).catch(error => {
            agentsRequest = null;
            throw error;
        });
        return agentsRequest;
    }

    let infoVersion = 0;
    async function showInfo(session, response) {
        const version = ++infoVersion;
        byId('infoTitle').textContent = response ? 'Agent response' : 'Agent context';
        byId('infoSession').textContent = session.sessionId;
        const body = byId('infoBody');
        body.textContent = response ? 'Loading response…' : JSON.stringify(session.agentContext, null, 2) || 'No context';
        infoDialog.showModal();
        if (!response) return;
        try {
            const data = await request('/agent-response/' + encodeURIComponent(session.sessionId));
            if (version === infoVersion) body.textContent = JSON.stringify(data, null, 2);
        } catch (error) {
            if (version === infoVersion) body.textContent = error.message;
        }
    }

    function fitLogsToViewport() {
        if (!sessionList.querySelector('.room:not([hidden])')) return;
        const table = sessionList.parentElement;
        const shell = table.closest('.transfer-shell');
        const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
        const rowHeight = sessionList.querySelector('.row').getBoundingClientRect().height;
        const scrollbarHeight = table.offsetHeight - table.clientHeight;
        const shellBottom = shell.getBoundingClientRect().bottom - table.getBoundingClientRect().bottom;
        const pagePadding = parseFloat(getComputedStyle(document.body).paddingBottom);
        const bottomSpace = scrollbarHeight + shellBottom + pagePadding + 2;

        const height = Math.max(0, Math.floor(viewportHeight - SESSION_TOP_GAP - rowHeight - bottomSpace));
        sessionList.style.setProperty('--room-height', `${height}px`);
    }

    function createRow(session) {
        const node = byId('rowTemplate').content.firstElementChild.cloneNode(true);
        const row = {node, session};
        const toggle = node.querySelector('.toggle');
        const room = node.querySelector('.room');
        room.id = 'room-' + session.sessionId;
        toggle.setAttribute('aria-controls', room.id);
        const agent = node.querySelector('.agent');
        agent.textContent = agent.title = session.agent;
        row.providerIcon = node.querySelector('.provider-icon');
        setProviderIcon(row.providerIcon, providersByAgent.get(session.agent));
        const sessionId = node.querySelector('.session-id');
        sessionId.textContent = sessionId.title = session.sessionId;
        const time = node.querySelector('time');
        const created = new Date(session.createdAt);
        time.dateTime = created.toISOString();
        time.textContent = dateFormat.format(created);
        time.title = 'Created ' + created.toLocaleString();
        toggle.addEventListener('click', () => {
            if (!room.hidden) {
                room.hidden = true;
                room.replaceChildren();
                toggle.setAttribute('aria-expanded', 'false');
                return;
            }

            // Reserve the panel's space so even the last session can scroll to the top before its logs load.
            room.hidden = false;
            fitLogsToViewport();
            const viewportTop = window.visualViewport?.offsetTop ?? 0;
            window.scrollBy(0, node.getBoundingClientRect().top - viewportTop - SESSION_TOP_GAP);

            const url = new URL('https://secure.fileshare.ovh/chat-room.html');
            url.search = new URLSearchParams({avatar: 'human-manager', accountId: ACTOR_ACCOUNT_ID,
                comagentsSessionId: session.sessionId}).toString();
            if (row.session.waitingForExpert) url.searchParams.set('waitingForExpert', 'true');
            const frame = document.createElement('iframe');
            frame.title = 'Session logs for ' + session.agent;
            frame.allow = 'clipboard-write';
            frame.src = url.href;
            room.append(frame);
            toggle.setAttribute('aria-expanded', 'true');
        });
        row.state = node.querySelector('.state');
        row.stateLabel = row.state.querySelector('.state-label');
        row.response = node.querySelector('.response');
        node.querySelector('.context').addEventListener('click', () => showInfo(row.session, false));
        row.response.addEventListener('click', () => showInfo(row.session, true));
        sessionList.append(node);
        return row;
    }

    function renderSessions(parents) {
        const currentSessions = new Map(parents.map(session => [session.sessionId, session]));
        // Keep the visible open room anchored when the status message above the table changes.
        const anchor = [...rows.values()].find(({node}) => !node.querySelector('.room').hidden
            && node.getBoundingClientRect().bottom > 0 && node.getBoundingClientRect().top < innerHeight)?.node;
        const top = anchor?.getBoundingClientRect().top;
        for (const [id, session] of currentSessions) {
            if (!rows.has(id)) rows.set(id, createRow(session));
        }
        for (const [id, row] of rows) {
            const session = currentSessions.get(id) ?? {
                ...row.session, state: 'DONE', responseAvailable: true, waitingForExpert: false
            };
            row.session = session;
            const state = session.state || 'UNKNOWN';
            row.state.dataset.state = state;
            row.state.classList.toggle('expert', session.waitingForExpert === true);
            const stateLabel = state.replaceAll('_', ' ');
            row.stateLabel.textContent = row.stateLabel.title = stateLabel;
            row.response.disabled = session.responseAvailable !== true;
        }
        byId('count').textContent = String(rows.size);
        byId('listStatus').textContent = rows.size ? '' : 'No registered sessions.';
        fitLogsToViewport();
        if (anchor?.isConnected) window.scrollBy(0, anchor.getBoundingClientRect().top - top);
    }

    let refreshing = false;
    async function refresh() {
        if (refreshing) return;
        refreshing = true;
        void loadAgents().catch(() => {});
        try {
            const data = await request('/agent-cockpit/sessions');
            renderSessions(data.agentSessions);
        } catch (error) {
            byId('listStatus').textContent = 'Could not refresh sessions. ' + error.message;
        } finally {
            refreshing = false;
        }
    }

    byId('actor').textContent = ACTOR_ACCOUNT_ID;
    byId('account').value = ACTOR_ACCOUNT_ID;
    if (CSS.supports('appearance: base-select') && CSS.supports('selector(select::picker(select))')) {
        const trigger = document.createElement('button');
        trigger.type = 'button';
        const selection = document.createElement('selectedcontent');
        selection.className = 'agent-selection';
        trigger.append(selection);
        agentSelect.prepend(trigger);
    }

    let agentLoad = 0;
    byId('newSession').addEventListener('click', async () => {
        const version = ++agentLoad;
        startDialog.showModal();
        agentSelect.options.length = 0;
        byId('submitStart').disabled = true;
        byId('startStatus').textContent = 'Loading available agents…';
        try {
            const agents = await loadAgents();
            if (version !== agentLoad) return;
            for (const {agent, harnessProvider} of agents) {
                const option = new Option(agent, agent);
                if (PROVIDER_NAMES.has(harnessProvider)) {
                    option.dataset.provider = harnessProvider;
                    const icon = document.createElement('span');
                    icon.className = 'provider-icon';
                    setProviderIcon(icon, harnessProvider);
                    option.prepend(icon);
                }
                agentSelect.add(option);
            }
            byId('submitStart').disabled = agents.length === 0;
            byId('startStatus').textContent = agents.length ? '' : 'No agents available.';
        } catch (error) {
            if (version === agentLoad) byId('startStatus').textContent = 'Could not load agents. ' + error.message;
        }
    });

    let starting = false;
    byId('startForm').addEventListener('submit', async event => {
        event.preventDefault();
        if (starting || byId('submitStart').disabled) return;
        let agentContext = null;
        const input = byId('context');
        if (input.value.trim()) {
            try {
                agentContext = JSON.parse(input.value);
            } catch {
                agentContext = null;
            }
            if (!Array.isArray(agentContext?.items)) {
                byId('startStatus').textContent = 'Enter a JSON object with an items array, or leave the context empty.';
                input.focus();
                return;
            }
        }
        starting = true;
        byId('submitStart').disabled = true;
        byId('startStatus').textContent = 'Starting session…';
        try {
            const result = await request('/start', {method: 'POST', headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({agent: agentSelect.value, agentContext, actorAccountId: ACTOR_ACCOUNT_ID,
                    actorDeviceId: null, agentResponseWaiterDeviceId: null, loggingLevel: byId('level').value})});
            byId('startForm').reset();
            byId('account').value = ACTOR_ACCOUNT_ID;
            startDialog.close();
            byId('notice').textContent = 'Started session ' + result.sessionId;
            void refresh();
        } catch (error) {
            byId('startStatus').textContent = 'Could not start session. ' + error.message;
        } finally {
            starting = false;
            byId('submitStart').disabled = false;
        }
    });

    for (const button of document.querySelectorAll('dialog .close')) {
        button.addEventListener('click', () => {
            const dialog = button.closest('dialog');
            if (dialog !== startDialog || !starting) dialog.close();
        });
    }
    startDialog.addEventListener('cancel', event => { if (starting) event.preventDefault(); });
    (window.visualViewport ?? window).addEventListener('resize', () => fitLogsToViewport());
    void refresh();
    window.setInterval(refresh, REFRESH_MS);
})();
