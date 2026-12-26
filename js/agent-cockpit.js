(() => {
    'use strict';
    const BACKEND_BASE_URL = 'http://localhost:8088';
    const ACTOR_ACCOUNT_ID = 'MBugai';
    // the organization's Pushca API key: the cockpit's connection and the local browser bridge's use it
    const PUSHCA_API_KEY = 'Y2hhbm5lbFRlc3QtYmYzNGMwNzI6eTVKY3oyb2xlblhyQVlPbFZHamRKQXZ3Y29UV1ZaTVc=';
    const REFRESH_MS = 10000;
    const CHAT_ORIGIN = 'https://secure.fileshare.ovh';
    // the context item an agent that uses the person's browser is asked for: their bridge's device id, which the
    // cockpit fills in itself, from the bridge while it is ready; without a ready bridge such an agent can't start
    const BRIDGE_DEVICE_ID_FIELD = 'browser_bridge_device_id';
    // the device id the local browser bridge told this cockpit last, and whether its command asks for a new one on
    // every start (Unique device id), kept in this browser
    const DEVICE_ID_STORAGE_KEY = 'agentCockpit.deviceId';
    const UNIQUE_DEVICE_ID_STORAGE_KEY = 'agentCockpit.uniqueDeviceId';
    // the secret this cockpit gives the bridge, kept in this browser: the bridge signs its health with it
    const HEALTH_SECRET_STORAGE_KEY = 'agentCockpit.healthSecret';
    // the bridge's health message, every 10 s while it is connected: silent for 25 s, it is taken for gone and its
    // device id forgotten; and one sent over 75 s ago (or ahead) isn't taken, nor is the cockpit's close command
    const BRIDGE_HEALTH_TYPE = 'agent-browser-bridge-health';
    const BRIDGE_CLOSE_TYPE = 'agent-browser-bridge-close';
    const BRIDGE_SILENCE_MS = 25000;
    const BRIDGE_MESSAGE_ACCEPTED_MS = 75000;
    // where the cockpit's close command goes: the bridge on the device it told
    const BRIDGE_ACCOUNT_ID = 'agent-browser-bridge@comagents.com';
    const BRIDGE_APPLICATION_ID = 'AGENT_LOCAL_BROWSER_BRIDGE';
    const PROVIDER_NAMES = new Map([['CLAUDE_CODE', 'Anthropic'], ['CODEX', 'OpenAI'], ['COMAGENTS', 'Comagents']]);
    // a session in one of these can't be aborted any more
    const ENDED_STATES = new Set(['DONE', 'KILLED']);
    const byId = id => document.getElementById(id);
    const rows = new Map();
    let agentsByName = new Map();
    const sessionList = byId('sessions');
    const sessionTable = sessionList.parentElement;
    const includeSubSessions = byId('includeSubSessions');
    const sessionTableHeader = sessionTable.querySelector('.session-table-header');
    const startDialog = byId('startDialog');
    const agentSelect = byId('agent');
    const agentInfo = byId('agentInfo');
    const infoDialog = byId('infoDialog');
    const abortDialog = byId('abortDialog');
    const contextBuilder = byId('contextBuilder');
    const contextTable = byId('contextTable');
    const contextTableBody = byId('contextItems');
    const contextItemEditor = byId('contextItemEditor');
    const contextInput = byId('context');
    const contextError = byId('contextError');
    const addContextButton = byId('addContextItem');
    const requestFieldList = byId('requestFields');
    let contextItems = [];
    // the items the selected agent's request schema asks for, and the controls their values are typed in
    let requestFields = [];
    let requestInputs = [];
    // the request field of the primary repository, -1 when an added item is the primary one (or none is);
    // and the primary repository controls of the request fields that are repositories, by field index
    let primaryRequestField = -1;
    let requestPrimaryActions = new Map();
    // the bridge device id input of the selected agent's request; null when it asks for none
    let bridgeDeviceIdInput = null;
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
            throw Object.assign(new Error(error?.message || `Request failed (HTTP ${response.status})`),
                {status: response.status});
        }
        // a 202 may come with a body (/start) or without (/agent-cockpit/abort-session)
        const text = await response.text();
        return text ? JSON.parse(text) : null;
    }

    function setProviderIcon(icon, provider) {
        const label = PROVIDER_NAMES.get(provider);
        if (!label) {
            delete icon.dataset.provider;
            icon.removeAttribute('role');
            icon.removeAttribute('aria-label');
            icon.removeAttribute('title');
            return;
        }
        icon.dataset.provider = provider;
        icon.title = label;
        icon.setAttribute('role', 'img');
        icon.setAttribute('aria-label', label);
    }

    function providerIcon(provider) {
        if (!PROVIDER_NAMES.has(provider)) return null;
        const icon = document.createElement('span');
        icon.className = 'provider-icon';
        setProviderIcon(icon, provider);
        return icon;
    }

    // The orchestrator sends each agent as an object; the cockpit keys and shows agents by their name in upper case,
    // as scenarios and session accounts name them.
    function agentName(agent) {
        return typeof agent?.name === 'string' ? agent.name.toUpperCase() : '';
    }

    // a scenario's stage that is an MCP tool, e.g. delay, has a session too, but no agent's sources
    function isToolSession({agent}) {
        return agent?.aiHarnessProvider === 'COMAGENTS' && !agent.sourceFolderHash;
    }

    function withAgentName(session) {
        const subSessions = (session.subSessions ?? []).filter(subSession => !isToolSession(subSession));
        return {...session, agent: agentName(session.agent), subSessions: subSessions.map(withAgentName)};
    }

    // the one an agent or a scenario started, not a person
    function isSubSession({sessionId, parentSessionId}) {
        return Boolean(parentSessionId) && parentSessionId !== sessionId;
    }

    const loadAgents = AgentMetadata.cachedLoader(async () => {
        const agents = (await request('/agent-cockpit/agents'))?.agents?.map(details => ({...details, agent: agentName(details.agent)}));
        // An empty refresh must neither replace the last catalog nor renew its cache lifetime.
        if (!Array.isArray(agents) || !agents.length || agents.some(item => !item?.agent?.trim())) {
            throw new Error('No agents available.');
        }
        agentsByName = new Map(agents.map(details => [details.agent, details]));
        for (const row of rows.values()) updateProvider(row);
        if (startDialog.open && !agentSelect.options.length) populateAgents();
        return agents;
    });

    async function copyText(button, text) {
        button.dataset.label ??= button.textContent;
        try {
            await navigator.clipboard.writeText(text);
            button.textContent = 'Copied';
        } catch {
            button.textContent = 'Copy failed';
        }
        window.setTimeout(() => { button.textContent = button.dataset.label; }, 1500);
    }

    // the context the info dialog shows, as a table or as raw JSON; null while there is none to show
    let infoContext = null;
    let infoRaw = false;
    function showInfoContext(context, emptyText) {
        infoContext = Array.isArray(context?.items) && context.items.length ? context : null;
        byId('infoTools').hidden = !infoContext;
        const body = byId('infoBody');
        if (!infoContext) {
            body.textContent = emptyText;
            return;
        }
        byId('showInfoTable').setAttribute('aria-pressed', String(!infoRaw));
        byId('showInfoJson').setAttribute('aria-pressed', String(infoRaw));
        if (infoRaw) {
            const pre = document.createElement('pre');
            pre.textContent = JSON.stringify(infoContext, null, 2);
            body.replaceChildren(pre);
        } else {
            body.replaceChildren(renderItemsTable(infoContext.items));
        }
    }

    let infoVersion = 0;
    async function showInfo(session, response) {
        const version = ++infoVersion;
        byId('infoTitle').textContent = response ? 'Agent response' : 'Agent context';
        byId('copyInfo').setAttribute('aria-label', response ? 'Copy agent response' : 'Copy agent context');
        const infoSession = byId('infoSession');
        infoSession.textContent = session.sessionId;
        infoSession.removeAttribute('title');
        const body = byId('infoBody');
        if (response) showInfoContext(null, 'Loading response…');
        else showInfoContext(session.agentContext, 'No context');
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
            showInfoContext(data.agentContext, 'No response items.');
        } catch (error) {
            if (version === infoVersion && infoDialog.open) showInfoContext(null, error.message);
        }
    }

    for (const [id, raw] of [['showInfoTable', false], ['showInfoJson', true]]) {
        byId(id).addEventListener('click', () => {
            infoRaw = raw;
            showInfoContext(infoContext, '');
        });
    }
    byId('copyInfo').addEventListener('click', event => {
        if (infoContext) void copyText(event.currentTarget, JSON.stringify(infoContext, null, 2));
    });

    let expandedRow = null;
    function fitLogsToViewport() {
        if (!expandedRow) return;
        const headingHeight = sessionTableHeader.getBoundingClientRect().height;
        const rowHeight = expandedRow.room.previousElementSibling.getBoundingClientRect().height;
        const height = Math.max(0, sessionTable.clientHeight - headingHeight - rowHeight - 2);
        sessionList.style.setProperty('--room-height', `${height}px`);
    }

    function collapseExpandedRow() {
        if (!expandedRow) return;
        expandedRow.room.hidden = true;
        expandedRow.room.replaceChildren();
        expandedRow.toggle.setAttribute('aria-expanded', 'false');
        expandedRow = null;
    }

    // A scenario keeps its own logs while the active stage owns the Q&A room; a sub-session logs to its parent's.
    function expertStatus(session) {
        return {
            sessionId: session.parentSessionId ?? session.sessionId,
            qAndASessionId: session.activeSessionId ?? session.sessionId,
            waitingForExpert: !ENDED_STATES.has(session.state) && session.waitingForExpert === true
        };
    }

    function createLogsFrame(session) {
        const {sessionId, qAndASessionId, waitingForExpert} = expertStatus(session);
        const url = new URL('/chat-room.html', CHAT_ORIGIN);
        url.search = new URLSearchParams({avatar: 'human-manager', accountId: ACTOR_ACCOUNT_ID,
            comagentsSessionId: sessionId, qAndASessionId}).toString();
        if (waitingForExpert) url.searchParams.set('waitingForExpert', 'true');
        const frame = document.createElement('iframe');
        frame.title = 'Session logs for ' + session.agent;
        frame.allow = 'clipboard-write; fullscreen';
        frame.src = url.href;
        return frame;
    }

    function updateProvider(row) {
        const provider = agentsByName.get(row.session.agent)?.harnessProvider;
        setProviderIcon(row.providerIcon, provider);
        // a nested scenario's flow is in its parent's log channel, which the tracker reads for the parent only
        row.track.hidden = provider !== 'COMAGENTS' || isSubSession(row.session);
    }

    function createRow(session) {
        const node = byId('rowTemplate').content.firstElementChild.cloneNode(true);
        const toggle = node.querySelector('.toggle');
        const room = node.querySelector('.room');
        const row = {session, node, room, toggle};
        const subSession = isSubSession(session);
        node.classList.toggle('sub-session', subSession);
        // a parent session and its sub-sessions stay together, whichever of them is opened
        row.group = subSession ? rows.get(session.parentSessionId).group : document.createElement('div');
        row.group.classList.add('session-group');
        room.id = 'room-' + session.sessionId;
        toggle.setAttribute('aria-controls', room.id);
        const agent = node.querySelector('.agent');
        agent.textContent = agent.title = session.agent;
        row.providerIcon = node.querySelector('.provider-icon');
        row.track = node.querySelector('.track-flow');
        row.track.setAttribute('aria-label', 'Track execution of ' + session.agent + ' session ' + session.sessionId);
        row.track.addEventListener('click', () => {
            const details = agentsByName.get(row.session.agent);
            if (details?.harnessProvider !== 'COMAGENTS') return;
            row.tracker = AgentFlow.open(byId('flowDialog'), row.session, details, {
                ...scenarioUI, renderLogResponse, showResponse: () => showInfo(row.session, true)
            });
            byId('flowDialog').addEventListener('close', () => {
                row.tracker.close();
                row.tracker = null;
            }, {once: true});
        });
        updateProvider(row);
        const sessionId = node.querySelector('.session-id');
        sessionId.textContent = sessionId.title = session.sessionId;
        const time = node.querySelector('time');
        const created = new Date(session.createdAt);
        time.dateTime = created.toISOString();
        time.textContent = dateFormat.format(created);
        time.title = 'Created ' + created.toLocaleString();
        toggle.addEventListener('click', () => {
            const wasExpanded = expandedRow === row;
            collapseExpandedRow();
            if (wasExpanded) return;

            if (sessionList.firstElementChild !== row.group) {
                const restoreFocus = document.activeElement === toggle;
                sessionList.prepend(row.group);
                if (restoreFocus) toggle.focus({preventScroll: true});
            }
            expandedRow = row;
            room.hidden = false;
            fitLogsToViewport();
            // right below the header: a sub-session's row is not the first of its group
            sessionTable.scrollTop += node.getBoundingClientRect().top - sessionTableHeader.getBoundingClientRect().bottom;

            room.append(createLogsFrame(row.session));
            toggle.setAttribute('aria-expanded', 'true');
        });
        row.state = node.querySelector('.state');
        row.stateLabel = row.state.querySelector('.state-label');
        row.response = node.querySelector('.response');
        node.querySelector('.context').addEventListener('click', () => showInfo(row.session, false));
        row.response.addEventListener('click', () => showInfo(row.session, true));
        row.killSwitch = node.querySelector('.kill-switch');
        row.killSwitch.setAttribute('aria-label', `Abort ${session.agent} session ${session.sessionId}`);
        row.killSwitch.addEventListener('click', () => confirmAbort(row));
        // only a parent session can be aborted, with all of its tree
        row.killSwitch.hidden = subSession;
        row.group.append(node);
        if (!subSession) sessionList.append(row.group);
        return row;
    }

    // aborting: the abort was accepted; the switch stays open until the session is reported as ended
    function updateKillSwitch(row) {
        const ended = ENDED_STATES.has(row.session.state);
        row.killSwitch.dataset.switch = ended || row.aborting ? 'off' : 'on';
        row.killSwitch.disabled = ended || row.aborting === true;
        row.killSwitch.title = ended ? 'Session ended' : row.aborting ? 'Abort requested' : 'Abort session';
    }

    let abortRow = null;
    function confirmAbort(row) {
        abortRow = row;
        byId('abortSession').textContent = row.session.agent + ' · ' + row.session.sessionId;
        byId('abortStatus').textContent = '';
        byId('confirmAbort').disabled = false;
        abortDialog.showModal();
    }

    byId('confirmAbort').addEventListener('click', async () => {
        const row = abortRow;
        if (!row || row.aborting || ENDED_STATES.has(row.session.state)) return;
        byId('confirmAbort').disabled = true;
        byId('abortStatus').textContent = 'Aborting…';
        try {
            await request('/agent-cockpit/abort-session', {method: 'POST', headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({sessionId: row.session.sessionId, actorAccountId: ACTOR_ACCOUNT_ID})});
            row.aborting = true;
            updateKillSwitch(row);
            byId('notice').textContent = 'Abort requested for session ' + row.session.sessionId;
            if (abortRow === row) abortDialog.close();
            void refresh(true);
        } catch (error) {
            const message = error.status === 404 ? 'This session is no longer running.'
                : 'Could not abort the session. ' + error.message;
            if (abortRow !== row) {
                byId('notice').textContent = `Session ${row.session.sessionId}: ${message}`;
                return;
            }
            byId('abortStatus').textContent = message;
            byId('confirmAbort').disabled = error.status === 404;
        }
    });
    abortDialog.addEventListener('close', () => { abortRow = null; });

    function updateRow(row, session) {
        row.session = session;
        row.tracker?.update(session);
        const state = session.state || 'UNKNOWN';
        row.state.dataset.state = state;
        const status = expertStatus(session);
        row.state.classList.toggle('expert', status.waitingForExpert);
        const stateLabel = state.replaceAll('_', ' ');
        row.stateLabel.textContent = row.stateLabel.title = stateLabel;
        row.response.disabled = session.responseAvailable !== true;
        updateKillSwitch(row);
        if (row === expandedRow && state !== 'UNKNOWN') {
            const frame = row.room.querySelector('iframe');
            frame.contentWindow.postMessage({type: 'comagents-expert-status', ...status}, CHAT_ORIGIN);
        }
    }

    function renderCount() {
        const shown = [...rows.values()].filter(row => includeSubSessions.checked || !isSubSession(row.session));
        byId('count').textContent = String(shown.length);
        byId('listStatus').textContent = shown.length ? '' : 'No registered sessions.';
    }

    // requestedAt: when the list was asked for; a session started here after that isn't in it yet, so isn't ended
    // withSubSessions: whether it was asked for with the sub-sessions; without them, it says nothing about theirs
    function renderSessions(parents, requestedAt, withSubSessions) {
        const currentSessions = new Map(parents.flatMap(parent => [parent, ...parent.subSessions])
            .map(session => [session.sessionId, session]));
        for (const [id, session] of currentSessions) {
            if (!rows.has(id)) rows.set(id, createRow(session));
        }
        for (const [id, row] of rows) {
            const session = currentSessions.get(id);
            if (session) {
                updateRow(row, session);
            } else if (!(row.startedAt > requestedAt) && (withSubSessions || !isSubSession(row.session))) {
                updateRow(row, {...row.session, state: 'DONE', responseAvailable: true, waitingForExpert: false});
            }
        }
        renderCount();
    }

    // A session started from this page shows at once, first, as running: /start returns once its executor started it,
    // while the next list may take a while, since it asks every executor for its sessions' status.
    function addStartedSession(session) {
        if (rows.has(session.sessionId)) return;
        const row = createRow(session);
        sessionList.prepend(row.group);
        row.startedAt = Date.now();
        rows.set(session.sessionId, row);
        updateRow(row, session);
        renderCount();
    }

    let refreshing = false;
    let refreshAgain = false;
    // afterChange: a session was just started or aborted, or Show sub-sessions changed, so a refresh already running may
    // have read the list before it and one more follows; the periodic refresh just skips
    async function refresh(afterChange = false) {
        if (refreshing) {
            refreshAgain ||= afterChange === true;
            return;
        }
        refreshing = true;
        void loadAgents().catch(() => {});
        try {
            const requestedAt = Date.now();
            const withSubSessions = includeSubSessions.checked;
            const data = await request('/agent-cockpit/sessions?includeSubSessions=' + withSubSessions);
            renderSessions(data.agentSessions.map(withAgentName), requestedAt, withSubSessions);
        } catch (error) {
            byId('listStatus').textContent = 'Could not refresh sessions. ' + error.message;
        } finally {
            refreshing = false;
            if (refreshAgain) {
                refreshAgain = false;
                void refresh();
            }
        }
    }

    // the rows of sub-sessions already listed are shown and hidden by the style sheet
    includeSubSessions.addEventListener('change', () => {
        if (!includeSubSessions.checked && expandedRow && isSubSession(expandedRow.session)) collapseExpandedRow();
        renderCount();
        void refresh(true);
    });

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

    const scenarioUI = {
        showAgent: showAgentDescription,
        providerIconFor: name => providerIcon(agentsByName.get(name)?.harnessProvider)
    };

    // Each stage gets its own modal so the parent keeps its expanded decisions and scroll position.
    function showAgentDescription(agent) {
        const details = agentsByName.get(agent) ?? {agent};
        const dialog = byId('agentDescriptionTemplate').content.firstElementChild.cloneNode(true);
        dialog.setAttribute('aria-label', agent);
        dialog.querySelector('h2').textContent = agent;
        dialog.querySelector('.agent-description').textContent = details.description?.trim() || 'No description available.';
        AgentScenario.render(dialog.querySelector('.agent-scenario'), details, scenarioUI);
        dialog.addEventListener('close', () => dialog.remove(), {once: true});
        document.body.append(dialog);
        dialog.showModal();
    }

    agentInfo.addEventListener('click', () => showAgentDescription(agentSelect.value));

    function populateAgents() {
        const selected = agentSelect.value;
        const options = [];
        for (const {agent, harnessProvider} of agentsByName.values()) {
            const option = new Option(agent, agent);
            const icon = providerIcon(harnessProvider);
            if (icon) {
                option.dataset.provider = harnessProvider;
                option.prepend(icon);
            }
            options.push(option);
        }
        // Preserve the customizable select's trigger when replacing its options.
        agentSelect.replaceChildren(...agentSelect.querySelectorAll(':scope > button'), ...options);
        if (agentsByName.has(selected)) agentSelect.value = selected;
        renderRequestFields();
        byId('submitStart').disabled = false;
        agentInfo.disabled = false;
        byId('startStatus').textContent = '';
    }

    // the local browser bridge: the command that downloads and runs it, from this cockpit's orchestrator and for its
    // account, on each system (with Unique device id, a new device id on every start), with the secret it signs its
    // health with; and its health, which it tells this account over Pushca, taken only signed with that secret: its
    // device id, kept and filled in where an agent asks for browser_bridge_device_id, and its state
    const bridgeDialog = byId('bridgeDialog');
    const bridgeSystemButtons = bridgeDialog.querySelectorAll('[data-system]');
    const uniqueDeviceIdBox = byId('bridgeUniqueDeviceId');
    const shellQuote = text => `'${text.replaceAll("'", "'\\''")}'`;
    const powerShellQuote = text => `'${text.replaceAll("'", "''")}'`;
    const bridgeScripts = BACKEND_BASE_URL + '/agent-cockpit/browser-bridge';
    let bridgeSystem = 'macos';
    // the bridge's last health message, and when it came
    let bridgeHealth = null;

    function bridgeCommand(system, unique) {
        if (system === 'windows') {
            return `& ([scriptblock]::Create((irm ${powerShellQuote(bridgeScripts + '/launch.ps1')}))) `
                + `-OrchestratorUrl ${powerShellQuote(BACKEND_BASE_URL)} -Owner ${powerShellQuote(ACTOR_ACCOUNT_ID)} `
                + `-PushcaApiKey ${powerShellQuote(PUSHCA_API_KEY)} -HealthSecret ${powerShellQuote(healthSecret)}`
                + (unique ? ' -Udid' : '');
        }
        return `curl -fsSL ${shellQuote(bridgeScripts + '/launch.sh')} | sh -s -- --orchestrator-url `
            + `${shellQuote(BACKEND_BASE_URL)} --owner ${shellQuote(ACTOR_ACCOUNT_ID)} `
            + `--pushca-api-key ${shellQuote(PUSHCA_API_KEY)} --health-secret ${shellQuote(healthSecret)}`
            + (unique ? ' --udid' : '');
    }

    function showBridgeCommand(system) {
        bridgeSystem = system;
        const deviceId = stored(DEVICE_ID_STORAGE_KEY);
        for (const button of bridgeSystemButtons) button.setAttribute('aria-pressed', button.dataset.system === system);
        uniqueDeviceIdBox.checked = stored(UNIQUE_DEVICE_ID_STORAGE_KEY) === 'true';
        byId('bridgeCommand').textContent = bridgeCommand(system, uniqueDeviceIdBox.checked);
        byId('bridgeDeviceId').hidden = deviceId === null;
        byId('bridgeDeviceIdValue').textContent = deviceId ?? '';
    }

    function stored(key) {
        try {
            return localStorage.getItem(key);
        } catch {
            return null;
        }
    }

    function store(key, value) {
        try {
            localStorage.setItem(key, value);
        } catch {
            // no storage here: nothing is kept, a new health secret is made on every load (so a bridge launched with the
            // last one isn't recognized), and the device id is typed in, and Unique device id ticked, every time
        }
    }

    // ready, running (its browser not connected) or off (nothing heard for a while)
    function bridgeState() {
        if (!bridgeHealth || Date.now() - bridgeHealth.at > BRIDGE_SILENCE_MS) return 'off';
        return bridgeHealth.ready ? 'ready' : 'running';
    }

    function showBridgeState() {
        const state = bridgeState();
        if (state === 'off' && bridgeHealth !== null) forgetBridge();
        // a ready bridge can be closed; any other, connected
        byId('connectBrowser').hidden = state === 'ready';
        byId('closeBridge').hidden = state !== 'ready';
        const light = byId('bridgeLight');
        light.dataset.state = state;
        light.title = {ready: 'Browser connected: the bridge is ready',
            running: 'The bridge runs, but its browser isn\'t connected', off: 'No bridge heard from'}[state];
        byId('bridgeState').textContent = light.title;
        if (bridgeDeviceIdInput !== null) showBridgeDeviceId(bridgeDeviceIdInput);
    }

    // made once, when this browser has none yet
    function newHealthSecret() {
        const bytes = crypto.getRandomValues(new Uint8Array(32));
        const secret = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
        store(HEALTH_SECRET_STORAGE_KEY, secret);
        return secret;
    }

    // as the bridge signs its health (type|deviceId|ready|sentAt) and checks the cockpit's commands (type|deviceId|sentAt):
    // HMAC-SHA256, as hex, of the parts joined with |, keyed with the secret
    async function signed(...parts) {
        const encoder = new TextEncoder();
        const key = await crypto.subtle.importKey('raw', encoder.encode(healthSecret), {name: 'HMAC', hash: 'SHA-256'},
            false, ['sign']);
        const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(parts.join('|')));
        return [...new Uint8Array(signature)].map(byte => byte.toString(16).padStart(2, '0')).join('');
    }

    // a health message of the bridge: signed with this cockpit's secret, and recent
    async function isBridgeHealth(message) {
        return message?.type === BRIDGE_HEALTH_TYPE && typeof message.deviceId === 'string' && message.deviceId !== ''
            && typeof message.ready === 'boolean' && Number.isFinite(message.sentAt)
            && Math.abs(Date.now() - message.sentAt) <= BRIDGE_MESSAGE_ACCEPTED_MS
            && message.signature === await signed(BRIDGE_HEALTH_TYPE, message.deviceId, message.ready, message.sentAt);
    }

    // gone, closed or silent: its device id isn't filled in any more, and Connect browser is back
    function forgetBridge() {
        bridgeHealth = null;
        try {
            localStorage.removeItem(DEVICE_ID_STORAGE_KEY);
        } catch {
            // nothing kept here
        }
    }

    // the cockpit's command to close the bridge, signed with its secret, to the bridge's device; forgotten at once
    async function closeBridge() {
        const deviceId = stored(DEVICE_ID_STORAGE_KEY);
        if (deviceId !== null) {
            const sentAt = Date.now();
            CockpitConnection.send(new ClientFilter('comagents-realm', BRIDGE_ACCOUNT_ID, deviceId, BRIDGE_APPLICATION_ID),
                JSON.stringify({type: BRIDGE_CLOSE_TYPE, deviceId, sentAt,
                    signature: await signed(BRIDGE_CLOSE_TYPE, deviceId, sentAt)}));
        }
        forgetBridge();
        showBridgeState();
    }

    const healthSecret = stored(HEALTH_SECRET_STORAGE_KEY) ?? newHealthSecret();
    CockpitConnection.onMessage(async text => {
        let message;
        try {
            message = JSON.parse(text);
        } catch {
            return;
        }
        if (!await isBridgeHealth(message)) return;
        bridgeHealth = {ready: message.ready, at: Date.now()};
        store(DEVICE_ID_STORAGE_KEY, message.deviceId);
        showBridgeState();
        // connected: the instructions are done with
        if (bridgeDialog.open && message.ready) bridgeDialog.close();
        else if (bridgeDialog.open) showBridgeCommand(bridgeSystem);
    });
    window.setInterval(showBridgeState, REFRESH_MS);
    showBridgeState();

    function thisSystem() {
        const platform = navigator.userAgentData?.platform ?? navigator.platform ?? '';
        if (/win/i.test(platform)) return 'windows';
        return /mac/i.test(platform) ? 'macos' : 'linux';
    }

    for (const button of bridgeSystemButtons) {
        button.addEventListener('click', () => showBridgeCommand(button.dataset.system));
    }
    uniqueDeviceIdBox.addEventListener('change', () => {
        store(UNIQUE_DEVICE_ID_STORAGE_KEY, String(uniqueDeviceIdBox.checked));
        showBridgeCommand(bridgeSystem);
    });
    byId('copyBridgeCommand').addEventListener('click', event => {
        void copyText(event.currentTarget, byId('bridgeCommand').textContent);
    });
    byId('closeBridge').addEventListener('click', () => void closeBridge());
    byId('connectBrowser').addEventListener('click', () => {
        showBridgeCommand(thisSystem());
        bridgeDialog.showModal();
    });

    byId('newSession').addEventListener('click', () => {
        collapseExpandedRow();
        startDialog.showModal();
        if (agentsByName.size) {
            populateAgents();
        } else {
            byId('startStatus').textContent = 'Loading available agents…';
        }
        // A refresh must not reset a form the user has already started filling in.
        void loadAgents().catch(error => {
            if (startDialog.open && !agentSelect.options.length) {
                byId('startStatus').textContent = 'Could not load agents. ' + error.message;
            }
        });
    });

    // The items an agent's request schema (the Base64 of its JSON text) asks for, in order: its
    // properties.items.prefixItems, of which the first minItems are required. The parts of an item are its text
    // properties, its value first, e.g. a repository's ref too. None without a schema, or when the schema has an item
    // whose type isn't a constant or that requires a property that isn't text.
    function readRequestFields(encodedSchema) {
        if (!encodedSchema) return [];
        let schema;
        try {
            schema = AgentMetadata.decodeJson(encodedSchema);
        } catch {
            return [];
        }
        const list = schema?.properties?.items;
        if (!Array.isArray(list?.prefixItems)) return [];
        const minItems = Number.isInteger(list.minItems) ? list.minItems : 0;
        const fields = list.prefixItems.map((item, index) => {
            const {type, name, value, ...others} = item?.properties ?? {};
            const required = Array.isArray(item?.required) ? item.required : [];
            if (typeof type?.const !== 'string' || (name !== undefined && typeof name?.const !== 'string')
                || typeof value !== 'object' || value === null) return null;
            const label = name?.const ?? contextTypes.get(type.const)?.value ?? type.const;
            const parts = [requestPart('value', value, required.includes('value'), label),
                ...Object.entries(others).filter(([, schema]) => schema?.type === 'string')
                    .map(([key, schema]) => requestPart(key, schema, required.includes(key), key))];
            if (required.some(key => key !== 'type' && key !== 'name' && !parts.some(part => part.key === key))) {
                return null;
            }
            return {type: type.const, name: name?.const, optional: index >= minItems, parts};
        });
        return fields.includes(null) ? [] : fields;
    }

    function requestPart(key, schema, required, label) {
        let pattern = null;
        try {
            if (typeof schema.pattern === 'string') pattern = new RegExp(schema.pattern, 'u');
        } catch {
            // a pattern JavaScript can't read is left to the agent to check
        }
        return {
            key,
            required,
            label: typeof schema.title === 'string' ? schema.title : label,
            description: typeof schema.description === 'string' ? schema.description : '',
            value: typeof schema.default === 'string' ? schema.default : '',
            options: Array.isArray(schema.enum) && schema.enum.length
                && schema.enum.every(option => typeof option === 'string') ? schema.enum : null,
            minLength: Number.isInteger(schema.minLength) ? schema.minLength : 0,
            pattern
        };
    }

    // an optional item with nothing typed in is left out of the request
    function isLeftOut(field, values) {
        return field.optional && field.parts.every(part => !values[part.key].trim());
    }

    // Why a part of an item that is sent can't have this value, or '' when it can.
    function requestValueError(part, value) {
        if (!value.trim()) return part.required ? 'Enter a value.' : '';
        if (value.length < part.minLength) return `Enter at least ${part.minLength} characters.`;
        if (part.pattern && !part.pattern.test(value)) return 'The value does not have the expected format.';
        return '';
    }

    // values: each field's part values by key; primaryIndex: the field whose item is the primary repository, or -1
    function requestItems(fields, values, primaryIndex = -1) {
        return fields.flatMap((field, index) => {
            const partValues = values[index];
            if (isLeftOut(field, partValues)) return [];
            const item = {type: field.type};
            if (field.name !== undefined) item.name = field.name;
            for (const {key, required} of field.parts) {
                if (required || partValues[key].trim()) item[key] = partValues[key];
            }
            if (index === primaryIndex) item.primary = true;
            return [item];
        });
    }

    // The part values of each request field from the first item of its type and name, the items no field took, and
    // the field whose item is marked as the primary repository (-1 for none).
    function takeRequestValues(fields, items) {
        const rest = [...items];
        let primary = -1;
        const values = fields.map((field, fieldIndex) => {
            const keys = new Set(field.parts.map(part => part.key));
            const index = rest.findIndex(item => item?.type === field.type && item.name === field.name
                && Object.entries(item).every(([key, value]) => key === 'type' || key === 'name'
                    || (keys.has(key) && typeof value === 'string')
                    || (key === 'primary' && field.type === 'GITHUB_REPOSITORY' && typeof value === 'boolean')));
            const item = index < 0 ? {} : rest.splice(index, 1)[0];
            if (item.primary === true && primary < 0) primary = fieldIndex;
            return Object.fromEntries(field.parts.map(part => [part.key, item[part.key] ?? '']));
        });
        return {values, rest, primary};
    }

    function createRequestInput(field, part) {
        let input;
        if (part.options) {
            input = document.createElement('select');
            if (!part.required || field.optional) input.add(new Option('', ''));
            for (const option of part.options) input.add(new Option(option, option));
        } else if (isBridgeDeviceIdField(field, part)) {
            // filled in by the cockpit, never typed: masked
            input = document.createElement('input');
            input.type = 'password';
            input.readOnly = true;
            input.className = 'bridge-device-id-input';
        } else if (field.type === 'STRING' && part.key === 'value') {
            input = document.createElement('textarea');
            input.rows = 2;
        } else {
            input = document.createElement('input');
            input.spellcheck = false;
        }
        input.value = part.value;
        input.required = part.required && !field.optional;
        return input;
    }

    function renderRequestFields() {
        requestFields = readRequestFields(agentsByName.get(agentSelect.value)?.requestSchema);
        requestInputs = [];
        requestPrimaryActions = new Map();
        bridgeDeviceIdInput = null;
        const nodes = [];
        for (const [index, field] of requestFields.entries()) {
            const inputs = {};
            for (const part of field.parts) {
                const input = inputs[part.key] = createRequestInput(field, part);
                const node = byId('requestFieldTemplate').content.firstElementChild.cloneNode(true);
                node.querySelector('.request-field-name').textContent = part.label;
                node.querySelector('.request-field-optional').hidden = input.required;
                const hint = node.querySelector('.request-field-hint');
                hint.textContent = part.description;
                hint.hidden = !part.description;
                if (part.description) {
                    hint.id = 'requestFieldHint' + nodes.length;
                    input.setAttribute('aria-describedby', hint.id);
                }
                node.querySelector('label').append(input);
                nodes.push(node);
                if (field.type === 'GITHUB_REPOSITORY' && part.key === 'value') {
                    nodes.push(createRequestPrimaryActions(index));
                }
                if (isBridgeDeviceIdField(field, part)) bridgeDeviceIdInput = createBridgeDeviceIdField(node, input);
            }
            requestInputs.push(inputs);
        }
        requestFieldList.replaceChildren(...nodes);
        byId('contextOptional').hidden = requestFields.some(field => !field.optional);
        primaryRequestField = contextItems.some(item => item.primary) ? -1 : requestRepositoryIndexes()[0] ?? -1;
        renderContextTable();
    }

    function isBridgeDeviceIdField(field, part) {
        return field.type === 'STRING' && field.name === BRIDGE_DEVICE_ID_FIELD && part.key === 'value';
    }

    // the bridge device id field's eye, which shows its value
    function createBridgeDeviceIdField(node, input) {
        const reveal = document.createElement('button');
        reveal.type = 'button';
        reveal.className = 'secondary reveal-device-id';
        reveal.textContent = '👁';
        reveal.setAttribute('aria-label', 'Show the device id');
        reveal.setAttribute('aria-pressed', 'false');
        reveal.addEventListener('click', () => {
            const shown = input.type === 'password';
            input.type = shown ? 'text' : 'password';
            reveal.setAttribute('aria-pressed', String(shown));
        });
        node.querySelector('label').append(reveal);
        // the cockpit's own field: nothing to explain to the person
        node.querySelector('.request-field-hint').hidden = true;
        showBridgeDeviceId(input);
        return input;
    }

    // the bridge's device id while it is ready; otherwise none, and the agent can't start
    function showBridgeDeviceId(input) {
        input.value = bridgeState() === 'ready' ? stored(DEVICE_ID_STORAGE_KEY) ?? '' : '';
    }

    // at a start: an agent asking for the bridge's device id starts only with a ready bridge (its request's field, before
    // the builder checks it, or an item of the context)
    function refusedWithoutReadyBridge(asked) {
        if (!asked || bridgeState() === 'ready') return false;
        contextError.textContent = 'This agent uses your browser: connect it first (Connect browser), and wait for its '
            + 'light to turn green.';
        return true;
    }

    // ...and gets the ready bridge's device id, whatever was typed
    function withBridgeDeviceId(agentContext) {
        const items = agentContext?.items?.filter(item => item.type === 'STRING' && item.name === BRIDGE_DEVICE_ID_FIELD)
            ?? [];
        if (refusedWithoutReadyBridge(items.length > 0)) return false;
        for (const item of items) item.value = stored(DEVICE_ID_STORAGE_KEY);
        return true;
    }

    // shown while there are several repositories: whether the field's repository is the primary one
    function createRequestPrimaryActions(index) {
        const actions = byId('contextTableActionsTemplate').content.firstElementChild.cloneNode(true);
        actions.querySelector('.remove-context-item').remove();
        const primary = actions.querySelector('.make-context-primary');
        primary.setAttribute('aria-label', 'Make this repository the primary repository');
        primary.addEventListener('click', () => {
            clearPrimaryRepository();
            primaryRequestField = index;
            renderContextTable();
            contextError.textContent = '';
            actions.querySelector('.context-primary-status').focus();
        });
        requestPrimaryActions.set(index, actions);
        return actions;
    }

    // the request fields that are repositories; the first is the primary one by default, as the one the agent asks for
    function requestRepositoryIndexes() {
        return requestFields.flatMap((field, index) => field.type === 'GITHUB_REPOSITORY' ? [index] : []);
    }

    function repositoryCount() {
        return requestRepositoryIndexes().length
            + contextItems.filter(item => item.type === 'GITHUB_REPOSITORY').length;
    }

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

    function clearPrimaryRepository() {
        for (const item of contextItems) {
            if (item.type === 'GITHUB_REPOSITORY') delete item.primary;
        }
        primaryRequestField = -1;
    }

    function setPrimaryRepository(primary) {
        clearPrimaryRepository();
        primary.primary = true;
    }

    function createContextTableRow(item) {
        const row = byId('contextTableRowTemplate').content.firstElementChild.cloneNode(true);
        row.querySelector('.context-table-label').textContent = contextItemLabel(item);
        row.querySelector('.context-table-value').textContent = item.value;
        if (typeof item.ref === 'string' && item.ref) {
            const ref = document.createElement('small');
            ref.className = 'context-table-ref';
            ref.textContent = 'Branch, tag, or commit: ' + item.ref;
            row.cells[1].append(ref);
        }
        return row;
    }

    // the actions of a context table row, on its value's line, at the right
    function appendValueActions(row, actions) {
        const value = row.querySelector('.context-table-value');
        const content = document.createElement('div');
        content.className = 'value-actions';
        value.replaceWith(content);
        content.append(value, actions);
    }

    // Stage agents post plain context JSON. Nested scenarios prefix it with a label line.
    function renderLogResponse(body) {
        const text = body.trim();
        const newline = text.indexOf('\n');
        const labeled = !text.startsWith('{') && newline > 0;
        const json = labeled ? text.slice(newline + 1).trimStart() : text;
        if (!json.startsWith('{')) return null;
        let items;
        try {
            items = JSON.parse(json).items;
        } catch {
            return null;
        }
        if (!Array.isArray(items) || !items.length || !items.every(item => contextTypes.has(item?.type)
            && typeof item.name === 'string' && typeof item.value === 'string'
            && (item.description == null || typeof item.description === 'string'))) return null;
        const table = renderItemsTable(items, 'Description');
        if (labeled) table.createCaption().textContent = text.slice(0, newline);
        return table;
    }

    // a read-only table of context items: text with a copy button, http(s) URLs as links
    function renderItemsTable(items, firstHeading = 'Description or name') {
        const table = document.createElement('table');
        table.className = 'context-table';
        const heading = table.createTHead().insertRow();
        for (const text of [firstHeading, 'Value']) {
            const header = document.createElement('th');
            header.scope = 'col';
            header.textContent = text;
            heading.append(header);
        }
        const rows = table.createTBody();
        for (const item of items) {
            const row = createContextTableRow(item);
            const value = row.querySelector('.context-table-value');
            rows.append(row);
            if (item.type === 'STRING') {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'secondary';
                button.textContent = 'Copy';
                button.setAttribute('aria-label', 'Copy ' + contextItemLabel(item));
                button.addEventListener('click', () => void copyText(button, item.value));
                appendValueActions(row, button);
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
        const repositories = repositoryCount();
        const tableRows = contextItems.map((item, index) => {
            const row = createContextTableRow(item);
            const actions = byId('contextTableActionsTemplate').content.firstElementChild.cloneNode(true);
            actions.querySelector('.context-primary-status').hidden = !item.primary;
            const primary = actions.querySelector('.make-context-primary');
            primary.hidden = item.type !== 'GITHUB_REPOSITORY' || repositories < 2 || item.primary === true;
            primary.setAttribute('aria-label', 'Make ' + contextItemLabel(item) + ' the primary repository');
            primary.addEventListener('click', () => {
                setPrimaryRepository(item);
                renderContextTable();
                contextError.textContent = '';
                contextTableBody.children[index].querySelector('.context-primary-status').focus();
            });
            const remove = actions.querySelector('.remove-context-item');
            remove.setAttribute('aria-label', 'Remove ' + contextItemLabel(item));
            remove.addEventListener('click', () => removeContextItem(index));
            appendValueActions(row, actions);
            return row;
        });
        contextTableBody.replaceChildren(...tableRows);
        contextTable.hidden = tableRows.length === 0;
        for (const [index, actions] of requestPrimaryActions) {
            actions.hidden = repositories < 2;
            actions.querySelector('.context-primary-status').hidden = index !== primaryRequestField;
            actions.querySelector('.make-context-primary').hidden = index === primaryRequestField;
        }
    }

    function removeContextItem(index) {
        const [removed] = contextItems.splice(index, 1);
        if (removed.primary) primaryRequestField = requestRepositoryIndexes()[0] ?? -1;
        renderContextTable();
        contextError.textContent = '';
        const neighbor = contextTableBody.children[Math.min(index, contextItems.length - 1)];
        (neighbor?.querySelector('.remove-context-item')
            ?? contextItemEditor.querySelector('.context-type') ?? addContextButton).focus();
    }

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

    function requestFieldValues() {
        return requestInputs.map(inputs => Object.fromEntries(
            Object.entries(inputs).map(([key, input]) => [key, input.value])));
    }

    function builderItems() {
        const primary = repositoryCount() > 1 ? primaryRequestField : -1;
        return [...requestItems(requestFields, requestFieldValues(), primary), ...contextItems];
    }

    function readBuilderContext() {
        const values = requestFieldValues();
        for (const [index, field] of requestFields.entries()) {
            if (isLeftOut(field, values[index])) continue;
            for (const part of field.parts) {
                const error = requestValueError(part, values[index][part.key]);
                if (error) {
                    contextError.textContent = part.label + ': ' + error;
                    requestInputs[index][part.key].focus();
                    return undefined;
                }
            }
        }
        const items = builderItems();
        return items.length ? {items} : null;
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
        byId('contextBuilderTools').hidden = raw;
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
        const items = builderItems();
        contextInput.value = items.length ? JSON.stringify({items}, null, 2) : '';
        showContextMode(true);
        contextInput.focus();
    });
    byId('useContextBuilder').addEventListener('click', () => {
        if (!contextBuilder.hidden) return;
        const context = readContextJson();
        if (context === undefined) return;
        const {values, rest: items, primary} = takeRequestValues(requestFields, context?.items ?? []);
        if (context && (Object.keys(context).length !== 1 || !items.every(canEditInBuilder))) {
            contextError.textContent = 'This draft uses fields or item types the builder cannot edit. Continue in Raw JSON.';
            return;
        }
        if (items.some(item => !item.value?.trim() || (contextTypes.get(item.type).name && !item.name?.trim()))) {
            contextError.textContent = 'Complete the required names and values before switching to Builder.';
            return;
        }
        values.forEach((partValues, index) => {
            for (const [key, value] of Object.entries(partValues)) requestInputs[index][key].value = value;
        });
        contextItems = items;
        primaryRequestField = primary >= 0 || items.some(item => item.primary) ? primary
            : requestRepositoryIndexes()[0] ?? -1;
        renderContextTable();
        showContextMode(false);
    });
    byId('copyContext').addEventListener('click', event => {
        const text = contextBuilder.hidden ? contextInput.value : JSON.stringify({items: builderItems()}, null, 2);
        void copyText(event.currentTarget, text);
    });
    contextBuilder.closest('.context-editor').addEventListener('input', () => { contextError.textContent = ''; });
    agentSelect.addEventListener('change', () => {
        renderRequestFields();
        contextError.textContent = '';
    });

    const startProgress = byId('startProgress');
    const startProgressFill = startProgress.querySelector('.start-progress-fill');
    // A start takes some seconds, how many isn't known: the bar fills in 7 s and starts over meanwhile, and fills up
    // from where it is once the executor started the session.
    function showStartProgress() {
        startProgress.classList.remove('running', 'done');
        startProgressFill.style.width = '';
        startProgress.hidden = false;
        startProgress.classList.add('running');
    }

    async function finishStartProgress() {
        // the animation's width, kept as the fill's own, so it transitions from there
        startProgressFill.style.width = getComputedStyle(startProgressFill).width;
        startProgress.classList.replace('running', 'done');
        void startProgressFill.offsetWidth;
        startProgressFill.style.width = '';
        await new Promise(resolve => window.setTimeout(resolve, 250));
        startProgress.hidden = true;
    }

    let starting = false;
    byId('startForm').addEventListener('submit', async event => {
        event.preventDefault();
        if (starting || byId('submitStart').disabled) return;
        const rawMode = contextBuilder.hidden;
        if (!rawMode && contextItemEditor.firstElementChild) {
            contextError.textContent = 'Save or cancel the current item before starting the session.';
            return;
        }
        if (refusedWithoutReadyBridge(bridgeDeviceIdInput !== null)) return;
        const agentContext = rawMode ? readContextJson() : readBuilderContext();
        if (agentContext === undefined || !withBridgeDeviceId(agentContext)) return;
        if (!rawMode && agentContext) {
            const repos = agentContext.items.filter(item => item.type === 'GITHUB_REPOSITORY');
            if (repos.length > 1 && repos.filter(item => item.primary).length !== 1) {
                contextError.textContent = 'Choose one primary repository when adding multiple repositories.';
                contextBuilder.querySelector('.context-item-actions:not([hidden]) > .make-context-primary:not([hidden])')
                    ?.focus();
                return;
            }
        }
        starting = true;
        byId('submitStart').disabled = true;
        byId('startStatus').textContent = 'Starting session…';
        showStartProgress();
        try {
            const agent = agentSelect.value;
            const loggingLevel = byId('level').value;
            const result = await request('/start', {method: 'POST', headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({agent, agentContext, actorAccountId: ACTOR_ACCOUNT_ID,
                    actorDeviceId: null, agentResponseWaiterDeviceId: null, loggingLevel})});
            addStartedSession({sessionId: result.sessionId, agent, agentContext, loggingLevel, createdAt: Date.now(),
                state: 'RUNNING', responseAvailable: false, waitingForExpert: false});
            await finishStartProgress();
            byId('startForm').reset();
            contextItems = [];
            renderContextTable();
            showContextMode(false);
            byId('account').value = ACTOR_ACCOUNT_ID;
            startDialog.close();
            void refresh(true);
        } catch (error) {
            startProgress.hidden = true;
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
    CockpitConnection.start(ACTOR_ACCOUNT_ID, PUSHCA_API_KEY);
    new ResizeObserver(fitLogsToViewport).observe(sessionTable);
    void refresh();
    window.setInterval(refresh, REFRESH_MS);
})();
