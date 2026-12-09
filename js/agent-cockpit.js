(() => {
    'use strict';
    const BACKEND_BASE_URL = 'http://localhost:8088';
    const ACTOR_ACCOUNT_ID = 'MBugai';
    const REFRESH_MS = 10000;
    const PROVIDER_NAMES = new Map([['CLAUDE_CODE', 'Anthropic'], ['CODEX', 'OpenAI']]);
    const byId = id => document.getElementById(id);
    const rows = new Map();
    const providersByAgent = new Map();
    const sessionList = byId('sessions');
    const sessionTable = sessionList.parentElement;
    const sessionTableHeader = sessionTable.querySelector('.session-table-header');
    const startDialog = byId('startDialog');
    const agentSelect = byId('agent');
    const infoDialog = byId('infoDialog');
    const contextBuilder = byId('contextBuilder');
    const contextTable = byId('contextTable');
    const contextTableBody = byId('contextItems');
    const contextItemEditor = byId('contextItemEditor');
    const contextInput = byId('context');
    const contextError = byId('contextError');
    const addContextButton = byId('addContextItem');
    const removeSelectedContextButton = byId('removeSelectedContextItem');
    let contextItems = [];
    let selectedContextItem = null;
    const contextTypes = new Map([
        ['STRING', {name: 'Name', value: 'Text', placeholder: 'Instructions or information for the agent'}],
        ['FILE', {name: 'File name', value: 'Download URL or stored file name', placeholder: 'requirements.md'}],
        ['GITHUB_REPOSITORY', {value: 'Repository URL', placeholder: 'https://github.com/owner/repository.git'}],
        ['GITHUB_PULL_REQUEST', {value: 'Pull request URL', placeholder: 'https://github.com/owner/repository/pull/42'}]
    ]);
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
        const infoSession = byId('infoSession');
        infoSession.textContent = session.sessionId;
        infoSession.removeAttribute('title');
        const body = byId('infoBody');
        if (response) {
            body.textContent = 'Loading response…';
        } else {
            const pre = document.createElement('pre');
            pre.textContent = session.agentContext ? JSON.stringify(session.agentContext, null, 2) : 'No context';
            body.replaceChildren(pre);
        }
        infoDialog.showModal();
        body.scrollTop = 0;
        if (!response) return;
        try {
            const data = await request('/agent-response/' + encodeURIComponent(session.sessionId));
            if (version !== infoVersion || !infoDialog.open) return;
            if (Number.isFinite(data.createdAt)) {
                const created = new Date(data.createdAt);
                infoSession.textContent = session.sessionId + ' · ' + dateFormat.format(created);
                infoSession.title = 'Response created ' + created.toLocaleString();
            }
            body.replaceChildren(renderResponseTable(data.agentContext));
        } catch (error) {
            if (version === infoVersion && infoDialog.open) body.textContent = error.message;
        }
    }

    let expandedRow = null;
    function fitLogsToViewport() {
        if (!expandedRow) return;
        const headingHeight = sessionTableHeader.getBoundingClientRect().height;
        const rowHeight = expandedRow.room.previousElementSibling.getBoundingClientRect().height;
        const height = Math.max(0, sessionTable.clientHeight - headingHeight - rowHeight - 2);
        sessionList.style.setProperty('--room-height', `${height}px`);
    }

    function createRow(session) {
        const node = byId('rowTemplate').content.firstElementChild.cloneNode(true);
        const toggle = node.querySelector('.toggle');
        const room = node.querySelector('.room');
        const row = {session, room, toggle};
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
            const wasExpanded = expandedRow === row;
            if (expandedRow) {
                expandedRow.room.hidden = true;
                expandedRow.room.replaceChildren();
                expandedRow.toggle.setAttribute('aria-expanded', 'false');
                expandedRow = null;
            }
            if (wasExpanded) return;

            if (sessionList.firstElementChild !== node) {
                const restoreFocus = document.activeElement === toggle;
                sessionList.prepend(node);
                if (restoreFocus) toggle.focus({preventScroll: true});
            }
            expandedRow = row;
            room.hidden = false;
            fitLogsToViewport();
            sessionTable.scrollTop = 0;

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

    function updateContextItem(card) {
        const type = card.querySelector('.context-type').value;
        const fields = contextTypes.get(type);
        const value = card.querySelector('.context-value');
        card.querySelector('.context-name-field').hidden = !fields.name;
        card.querySelector('.context-name').disabled = !fields.name;
        card.querySelector('.context-name-label').textContent = fields.name ?? '';
        card.querySelector('.context-value-label').textContent = fields.value;
        value.placeholder = fields.placeholder;
        value.rows = type === 'STRING' ? 3 : 1;
        value.spellcheck = type === 'STRING';
        card.querySelector('.context-repository-fields').hidden = type !== 'GITHUB_REPOSITORY';
    }

    function contextItemLabel(item) {
        const label = item.description?.trim() || item.name?.trim();
        if (label) return label;
        const github = /^https:\/\/github\.com\/([^/]+)\/([^/]+)(?:\/pull\/([0-9]+))?\/?$/.exec(item.value);
        if (!github) return contextTypes.get(item.type)?.value ?? 'Item';
        const [, owner, repo, number] = github;
        return owner + '/' + repo.replace(/\.git$/, '') + (number ? '#' + number : '');
    }

    function setPrimaryRepository(primary) {
        for (const item of contextItems) {
            if (item.type === 'GITHUB_REPOSITORY') delete item.primary;
        }
        primary.primary = true;
    }

    function createContextTableRow(item) {
        const row = byId('contextTableRowTemplate').content.firstElementChild.cloneNode(true);
        row.querySelector('.context-table-label').textContent = contextItemLabel(item);
        row.querySelector('.context-table-value').textContent = item.value;
        return row;
    }

    function renderResponseTable(context) {
        if (!context?.items?.length) return document.createTextNode('No response items.');
        const table = document.createElement('table');
        table.className = 'context-table';
        const heading = table.createTHead().insertRow();
        for (const text of ['Description', 'Value']) {
            const header = document.createElement('th');
            header.scope = 'col';
            header.textContent = text;
            heading.append(header);
        }
        const rows = table.createTBody();
        for (const item of context.items) {
            const row = createContextTableRow(item);
            const value = row.querySelector('.context-table-value');
            rows.append(row);
            if (item.type === 'STRING') {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'secondary';
                button.textContent = 'Copy';
                button.setAttribute('aria-label', 'Copy ' + contextItemLabel(item));
                button.addEventListener('click', async () => {
                    try {
                        await navigator.clipboard.writeText(item.value);
                        button.textContent = 'Copied';
                    } catch {
                        button.textContent = 'Copy failed';
                    }
                    window.setTimeout(() => { button.textContent = 'Copy'; }, 1500);
                });
                const content = document.createElement('div');
                content.className = 'response-copy';
                content.append(value, button);
                row.cells[1].append(content);
            } else {
                let url;
                try {
                    url = new URL(item.value);
                } catch {
                    continue;
                }
                if (url.protocol === 'http:' || url.protocol === 'https:') {
                    const link = document.createElement('a');
                    link.href = url.href;
                    link.target = '_blank';
                    link.rel = 'noopener noreferrer nofollow';
                    link.textContent = item.value;
                    value.replaceChildren(link);
                }
            }
        }
        return table;
    }

    function renderContextTable() {
        const repositoryCount = contextItems.filter(item => item.type === 'GITHUB_REPOSITORY').length;
        const tableRows = contextItems.map((item, index) => {
            const row = createContextTableRow(item);
            const title = row.querySelector('.context-table-label');
            const label = document.createElement('label');
            const select = document.createElement('input');
            select.type = 'radio';
            select.name = 'contextItemSelection';
            select.className = 'context-item-choice';
            select.checked = item === selectedContextItem;
            select.addEventListener('change', () => {
                selectedContextItem = item;
                removeSelectedContextButton.disabled = false;
            });
            label.append(select, title.textContent);
            title.replaceChildren(label);
            row.addEventListener('click', event => {
                if (event.target.closest('button, input, label') || window.getSelection()?.toString()) return;
                select.focus({preventScroll: true});
                select.click();
            });
            if (item.type === 'GITHUB_REPOSITORY' && (repositoryCount > 1 || item.primary)) {
                const actions = byId('contextTableActionsTemplate').content.firstElementChild.cloneNode(true);
                actions.querySelector('.context-primary-status').hidden = !item.primary;
                const primary = actions.querySelector('.make-context-primary');
                primary.hidden = item.primary === true;
                primary.setAttribute('aria-label', 'Make ' + contextItemLabel(item) + ' the primary repository');
                primary.addEventListener('click', () => {
                    setPrimaryRepository(item);
                    renderContextTable();
                    contextError.textContent = '';
                    contextTableBody.children[index].querySelector('.context-primary-status').focus();
                });
                row.cells[1].append(actions);
            }
            return row;
        });
        contextTableBody.replaceChildren(...tableRows);
        contextTable.hidden = tableRows.length === 0;
        removeSelectedContextButton.hidden = contextTable.hidden;
        removeSelectedContextButton.disabled = !selectedContextItem;
    }

    removeSelectedContextButton.addEventListener('click', () => {
        if (!selectedContextItem) return;
        const index = contextItems.indexOf(selectedContextItem);
        contextItems.splice(index, 1);
        selectedContextItem = null;
        renderContextTable();
        contextError.textContent = '';
        const neighbor = contextTableBody.children[Math.min(index, contextItems.length - 1)];
        (neighbor?.querySelector('.context-item-choice')
            ?? contextItemEditor.querySelector('.context-type') ?? addContextButton).focus();
    });

    function closeContextItemEditor() {
        contextItemEditor.replaceChildren();
        addContextButton.hidden = false;
        addContextButton.setAttribute('aria-expanded', 'false');
        contextError.textContent = '';
        addContextButton.focus();
    }

    function readNewContextItem(card) {
        const missing = [...card.querySelectorAll(':required:enabled')].find(field => !field.value.trim());
        if (missing) {
            contextError.textContent = 'Complete the required fields before adding the item.';
            missing.focus();
            return null;
        }
        const type = card.querySelector('.context-type').value;
        const item = {type, value: card.querySelector('.context-value').value};
        if (contextTypes.get(type).name) item.name = card.querySelector('.context-name').value;
        const description = card.querySelector('.context-description').value;
        if (description.trim()) item.description = description;
        if (type === 'GITHUB_REPOSITORY') {
            const ref = card.querySelector('.context-ref').value;
            if (ref.trim()) item.ref = ref;
            if (card.querySelector('.context-primary').checked) item.primary = true;
        }
        return item;
    }

    function readContextJson() {
        if (!contextInput.value.trim()) return null;
        let context;
        try {
            context = JSON.parse(contextInput.value);
        } catch {
            context = undefined;
        }
        if (Array.isArray(context?.items)) return context;
        contextError.textContent = 'Enter a JSON object with an items array, or leave the context empty.';
        contextInput.focus();
        return undefined;
    }

    function canEditInBuilder(item) {
        if (!item || !contextTypes.has(item.type)) return false;
        const fields = new Set(['type', 'value', 'description']);
        if (contextTypes.get(item.type).name) fields.add('name');
        if (item.type === 'GITHUB_REPOSITORY') {
            fields.add('ref');
            fields.add('primary');
        }
        return Object.entries(item).every(([key, value]) => {
            if (!fields.has(key)) return false;
            if (key === 'primary') return typeof value === 'boolean';
            return typeof value === 'string' || value === null;
        });
    }

    function showContextMode(raw) {
        contextBuilder.hidden = raw;
        contextBuilder.disabled = raw;
        byId('contextJson').hidden = !raw;
        byId('useContextBuilder').setAttribute('aria-pressed', String(!raw));
        byId('useContextJson').setAttribute('aria-pressed', String(raw));
        contextError.textContent = '';
    }

    addContextButton.addEventListener('click', () => {
        if (contextItemEditor.firstElementChild) return;
        contextError.textContent = '';
        const card = byId('contextItemTemplate').content.firstElementChild.cloneNode(true);
        const type = card.querySelector('.context-type');
        updateContextItem(card);
        type.addEventListener('change', () => updateContextItem(card));
        card.querySelector('.cancel-context-item').addEventListener('click', closeContextItemEditor);
        card.querySelector('.save-context-item').addEventListener('click', () => {
            const item = readNewContextItem(card);
            if (!item) return;
            if (item.primary) setPrimaryRepository(item);
            contextItems.push(item);
            renderContextTable();
            closeContextItemEditor();
        });
        contextItemEditor.append(card);
        addContextButton.hidden = true;
        addContextButton.setAttribute('aria-expanded', 'true');
        type.focus();
    });
    byId('useContextJson').addEventListener('click', () => {
        if (contextBuilder.hidden) return;
        if (contextItemEditor.firstElementChild) {
            contextError.textContent = 'Save or cancel the current item before switching modes.';
            return;
        }
        contextInput.value = contextItems.length ? JSON.stringify({items: contextItems}, null, 2) : '';
        showContextMode(true);
        contextInput.focus();
    });
    byId('useContextBuilder').addEventListener('click', () => {
        if (!contextBuilder.hidden) return;
        const context = readContextJson();
        if (context === undefined) return;
        if (context && (Object.keys(context).length !== 1 || !context.items.every(canEditInBuilder))) {
            contextError.textContent = 'This draft uses fields or item types the builder cannot edit. Continue in Raw JSON.';
            return;
        }
        const items = context?.items ?? [];
        if (items.some(item => !item.value?.trim() || (contextTypes.get(item.type).name && !item.name?.trim()))) {
            contextError.textContent = 'Complete the required names and values before switching to Builder.';
            return;
        }
        contextItems = items;
        selectedContextItem = null;
        renderContextTable();
        showContextMode(false);
    });
    contextBuilder.closest('.context-editor').addEventListener('input', () => { contextError.textContent = ''; });

    let starting = false;
    byId('startForm').addEventListener('submit', async event => {
        event.preventDefault();
        if (starting || byId('submitStart').disabled) return;
        const rawMode = contextBuilder.hidden;
        if (!rawMode && contextItemEditor.firstElementChild) {
            contextError.textContent = 'Save or cancel the current item before starting the session.';
            return;
        }
        const agentContext = rawMode ? readContextJson() : contextItems.length ? {items: contextItems} : null;
        if (agentContext === undefined) return;
        if (!rawMode && agentContext) {
            const repos = agentContext.items.filter(item => item.type === 'GITHUB_REPOSITORY');
            if (repos.length > 1 && repos.filter(item => item.primary).length !== 1) {
                contextError.textContent = 'Choose one primary repository when adding multiple repositories.';
                contextTableBody.querySelector('.make-context-primary:not([hidden])')?.focus();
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
            contextItems = [];
            selectedContextItem = null;
            renderContextTable();
            showContextMode(false);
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
    new ResizeObserver(fitLogsToViewport).observe(sessionTable);
    void refresh();
    window.setInterval(refresh, REFRESH_MS);
})();
