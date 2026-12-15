// Chat room page: connects to Pushca as ?accountId=, joins ?channelId= and renders the conversation. A room given in
// the link is never created: a missing one is reported. Only a new room entered in the setup dialog is created.
// ?avatar=ai-agent|human-manager (or ai|human) picks the avatar, human manager by default (AI agent in a comagents
// session link that names its ?accountId=).
// ?workspaceId= picks the Pushca workspace (secure-chat by default): a room only admits members of its own workspace.
// ?comagentsSessionId= (instead of ?channelId=) opens a comagents agent session room in the comagents-realm workspace;
// ?viewType=q_and_a|logs (logs by default) picks which of the session's rooms. In a logs room, ?qAndASessionId= names
// the session whose Q&A room the expert answers in (?comagentsSessionId= by default): for a COMAGENTS session, the
// stage session that asks; in a Q&A room, ?logsSessionId= names the session whose logs room it copies to
// (?comagentsSessionId= by default): the COMAGENTS session whose logs room opened it. A session room is titled by its
// view and captioned by its session id, shows no empty-room hint, its tab is titled Comagents thread; a Q&A room copies
// every sent message to the session's logs room and focuses the composer; a message sent in a logs room starts with
// /inject-into-agent-session_<sessionId> or /abort-running-tools-and-inject-into-agent-session_<sessionId>
// (a space before the text). The prefix is hidden in the conversation. The page never adds members
// to session rooms (the comagents backend does): a non-member is told so. A session room has no invite link, and its
// setup dialog asks only for the account id: no room id, the avatar is the link's. A sender or member that announces
// no avatar is shown as an AI agent there. When the agent asks an expert (a plain Pushca message
// ASK_EXPERT_MCP::<qAndASessionId>), a logs room opens that session's Q&A room in a popup. A live log message from the
// popup's account closes it. The cockpit refreshes the active stage and expert status every 10 seconds.
// Logs without a current status use delivered messages. A ?channelId= link is always a plain room.
// Channel commands, history and member presence live in pushca-channel.js. The socket URL comes from the Pushca
// REST open-connection endpoint (not the public WebSocket sign-in), and this page reconnects the same way.
(() => {
    'use strict';

    const OPEN_CONNECTION_URL = 'https://secure.fileshare.ovh/pushca/open-connection';
    const RECONNECT_DELAYS_MS = Object.freeze([1000, 2000, 5000, 10000, 30000]);
    const DEFAULT_WORKSPACE_ID = 'secure-chat';
    const COMAGENTS_WORKSPACE_ID = 'comagents-realm';
    const COMAGENTS_ROOM_PREFIX = 'comagents_agent_session_';
    // values are also the room id infix: comagents_agent_session_<viewType>_<sessionId>
    const ViewType = Object.freeze({Q_AND_A: 'q_and_a', LOGS: 'logs'});
    const VIEW_TITLES = Object.freeze({[ViewType.Q_AND_A]: 'AGENT SESSION Q&A', [ViewType.LOGS]: 'AGENT SESSION LOGS'});
    const SESSION_TAB_TITLE = 'Comagents thread';
    const APPLICATION_ID = 'CHAT_ROOM';
    // comagents AgentContextItemType: a message whose JSON {items} has only these is shown as a table
    const AGENT_CONTEXT_TYPES = Object.freeze(['STRING', 'FILE', 'GITHUB_REPOSITORY', 'GITHUB_PULL_REQUEST']);
    const MAX_ID_LENGTH = 128;
    const GROUP_WINDOW_MS = 5 * 60 * 1000;
    const NEAR_BOTTOM_PX = 120;
    const RESYNC_DELAY_MS = 5000;
    const MARK_READ_DELAY_MS = 1500;
    const TOAST_MS = 3500;
    const Avatar = PushcaChannel.Avatar;
    const AVATAR_ALIASES = Object.freeze({ai: Avatar.AI_AGENT, human: Avatar.HUMAN_MANAGER});
    const AVATAR_ROLES = Object.freeze({[Avatar.AI_AGENT]: 'AI agent', [Avatar.HUMAN_MANAGER]: 'Manager'});
    const STATUS_TEXT = Object.freeze({
        connecting: 'Connecting…', online: 'Online', reconnecting: 'Reconnecting…', offline: 'Offline'
    });
    // ```lang\ncode``` blocks; an unclosed fence runs to the end of the message.
    const FENCE = /```([^\n`]*)\n?([\s\S]*?)(?:```|$)/g;
    const INLINE = /`([^`\n]+)`|(https?:\/\/[^\s<>"'`]+)/g;
    const TRAILING_PUNCTUATION = /[.,!?;:)\]}]+$/;
    const ASK_EXPERT_PREFIX = 'ASK_EXPERT_MCP::';
    const ICONS = Object.freeze({
        copy: 'M9 9h10v12H9zM5 15V3h10',
        check: 'm5 12 5 5 9-10',
        fullscreen: 'M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5',
        exitFullscreen: 'M4 9h5V4m6 0v5h5M4 15h5v5m6 0v-5h5'
    });

    const ui = Object.freeze({
        title: document.getElementById('chatTitle'),
        channelCaption: document.getElementById('channelCaption'),
        status: document.getElementById('connectionStatus'),
        statusText: document.getElementById('connectionStatusText'),
        membersBtn: document.getElementById('membersBtn'),
        membersCount: document.getElementById('membersCount'),
        membersPanel: document.getElementById('membersPanel'),
        membersList: document.getElementById('membersList'),
        closeMembersBtn: document.getElementById('closeMembersBtn'),
        copyInviteBtn: document.getElementById('copyInviteBtn'),
        fullscreenBtn: document.getElementById('fullscreenBtn'),
        log: document.getElementById('chatLog'),
        empty: document.getElementById('chatEmpty'),
        messages: document.getElementById('chatMessages'),
        loadOlderBtn: document.getElementById('loadOlderBtn'),
        jumpBtn: document.getElementById('jumpLatestBtn'),
        jumpText: document.getElementById('jumpLatestText'),
        composer: document.getElementById('composer'),
        abortRunningToolsOption: document.getElementById('abortRunningToolsOption'),
        abortRunningTools: document.getElementById('abortRunningTools'),
        input: document.getElementById('messageInput'),
        sendBtn: document.getElementById('sendBtn'),
        selfAvatar: document.getElementById('selfAvatar'),
        composerHint: document.getElementById('composerHint'),
        charCount: document.getElementById('charCount'),
        setupDialog: document.getElementById('setupDialog'),
        setupForm: document.getElementById('setupForm'),
        setupRoomField: document.getElementById('setupRoomField'),
        setupChannelId: document.getElementById('setupChannelId'),
        generateRoomIdBtn: document.getElementById('generateRoomIdBtn'),
        setupAccountId: document.getElementById('setupAccountId'),
        setupAvatars: document.getElementById('setupAvatars'),
        expertDialog: document.getElementById('expertDialog'),
        closeExpertBtn: document.getElementById('closeExpertBtn'),
        toast: document.getElementById('toast')
    });

    const rawText = new WeakMap(); // message element -> original text without the injection prefix, for copying
    const outgoingText = new WeakMap(); // pending message element -> text to send, including any injection prefix
    const delivered = new WeakMap(); // pending message element -> its send result, while the logs copy is missing
    const pendingBodies = new Set(); // bodies waiting for the long-message check
    const timeFormat = new Intl.DateTimeFormat(undefined, {hour: '2-digit', minute: '2-digit'});
    const dateTimeFormat = new Intl.DateTimeFormat(undefined, {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'});
    const fullFormat = new Intl.DateTimeFormat(undefined, {dateStyle: 'full', timeStyle: 'medium'});
    let baseTitle = document.title; // SESSION_TAB_TITLE in a comagents session room
    let pageTitle = baseTitle; // tab title while nothing is unread
    const enterSends = !window.matchMedia('(pointer: coarse)').matches;

    let session = null;
    let sessionView = null; // ViewType of a comagents session room, null for any other room
    let sessionCaption = null; // the session id, shown instead of the room name in a comagents session room
    let unknownAvatar = Avatar.HUMAN_MANAGER; // of a sender or member that announces none; AI agent in a session room
    let logsCopy = null; // the session's logs room in a comagents Q&A room: sent messages are copied there
    let logsJoined = false;
    let messagePrefix = ''; // the agent injection command in a comagents logs room
    let abortToolsPrefix = ''; // the injection command that also aborts running tools
    let joined = false;
    // true only for a new room entered in the setup dialog; a room from the link must already exist
    let allowCreate = false;
    let syncing = null;
    let resyncTimer = null;
    let reconnectTimer = null;
    let reconnectAttempt = 0;
    let connecting = false; // from the REST request until the socket opens or fails
    let markReadTimer = null;
    let toastTimer = null;
    let layoutFrame = 0;
    let scrollIntent = null; // {bottom: true} or {fromBottom: px}, applied after long messages are measured
    let followingLatest = true;
    let unseen = 0;
    let unread = 0;

    // ---------- parameters ----------

    function validId(value) {
        return value.length > 0 && value.length <= MAX_ID_LENGTH && !/[\u0000-\u001f\u007f]/.test(value) ? value : '';
    }

    function sessionRoomId(viewType, sessionId) {
        return sessionId ? validId(`${COMAGENTS_ROOM_PREFIX}${viewType}_${sessionId}`) : '';
    }

    function readParams() {
        const params = new URLSearchParams(window.location.search);
        const text = name => (params.get(name) || '').trim();
        const avatar = text('avatar').toLowerCase();
        // any non-empty comagentsSessionId makes a session link; an invalid one leaves its room unset
        const sessionId = text('comagentsSessionId');
        const viewType = text('viewType').toLowerCase() === ViewType.Q_AND_A ? ViewType.Q_AND_A : ViewType.LOGS;
        return {
            sessionId: validId(sessionId),
            sessionView: sessionId ? viewType : null,
            // the session whose Q&A room a logs room's popup opens
            qAndASessionId: sessionId && viewType === ViewType.LOGS
                ? validId(text('qAndASessionId')) || validId(sessionId) : null,
            // the session whose logs room a Q&A room copies every sent message to
            logsSessionId: sessionId && viewType === ViewType.Q_AND_A
                ? validId(text('logsSessionId')) || validId(sessionId) : null,
            waitingForExpert: Boolean(validId(sessionId)) && viewType === ViewType.LOGS
                && params.has('waitingForExpert') && ['', 'true'].includes(text('waitingForExpert').toLowerCase()),
            workspaceId: sessionId ? COMAGENTS_WORKSPACE_ID : validId(text('workspaceId')) || DEFAULT_WORKSPACE_ID,
            channelId: sessionId ? sessionRoomId(viewType, validId(sessionId)) : validId(text('channelId')),
            accountId: validId(text('accountId')),
            // without an account id the person signs in through the setup dialog: a human manager by default
            avatar: AVATAR_ALIASES[avatar] || (Object.values(Avatar).includes(avatar) ? avatar
                : sessionId && text('accountId') ? Avatar.AI_AGENT : Avatar.HUMAN_MANAGER)
        };
    }

    // The setup dialog's room and the link that reopens it. A session link keeps its room and avatar: only the account
    // id is entered.
    function setupChoice(params, {channelId, accountId, avatar}) {
        if (params.sessionView) {
            const query = new URLSearchParams({
                comagentsSessionId: params.sessionId, viewType: params.sessionView, accountId, avatar: params.avatar
            });
            if (params.qAndASessionId && params.qAndASessionId !== params.sessionId) {
                query.set('qAndASessionId', params.qAndASessionId);
            }
            if (params.logsSessionId && params.logsSessionId !== params.sessionId) {
                query.set('logsSessionId', params.logsSessionId);
            }
            if (params.waitingForExpert) query.set('waitingForExpert', 'true');
            return {chosen: {...params, accountId}, query};
        }
        const chosen = {...params, channelId: channelId || crypto.randomUUID(), accountId, avatar};
        const query = new URLSearchParams({channelId: chosen.channelId, accountId, avatar});
        // keeps a non-default workspace from the link the dialog was opened with
        if (params.workspaceId !== DEFAULT_WORKSPACE_ID) {
            query.set('workspaceId', params.workspaceId);
        }
        return {chosen, query};
    }

    function showSetup(params) {
        ui.setupChannelId.value = params.channelId;
        ui.setupAccountId.value = params.accountId;
        ui.setupForm.elements.avatar.value = params.avatar;
        ui.setupRoomField.hidden = ui.setupAvatars.disabled = params.sessionView !== null;
        ui.setupDialog.hidden = false;
        ui.channelCaption.textContent = 'Not connected';
        setStatus('offline');
        (params.channelId ? ui.setupAccountId : ui.setupChannelId).focus();
        ui.generateRoomIdBtn.addEventListener('click', () => {
            ui.setupChannelId.value = crypto.randomUUID();
            ui.setupAccountId.focus();
        });
        ui.setupForm.addEventListener('submit', event => {
            event.preventDefault();
            const accountId = validId(ui.setupAccountId.value.trim());
            if (!accountId) {
                ui.setupAccountId.focus();
                return;
            }
            const {chosen, query} = setupChoice(params, {
                channelId: validId(ui.setupChannelId.value.trim()),
                accountId,
                avatar: ui.setupForm.elements.avatar.value
            });
            // no reload: a reloaded page would treat the room as given in the link, which must already exist
            window.history.replaceState(null, '', `?${query}`);
            ui.setupDialog.hidden = true;
            start(chosen, chosen.channelId !== params.channelId);
        });
    }

    // ---------- small DOM helpers ----------

    function element(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function svgIcon(path) {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('class', 'transfer-icon');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('aria-hidden', 'true');
        const shape = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        shape.setAttribute('d', path);
        svg.append(shape);
        return svg;
    }

    function avatarElement(avatar) {
        const holder = element('span', 'chat-avatar');
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('class', 'chat-avatar-art');
        svg.setAttribute('role', 'img');
        svg.setAttribute('aria-label', AVATAR_ROLES[avatar]);
        const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
        use.setAttribute('href', `#avatar-${avatar}`);
        svg.append(use);
        holder.append(svg);
        return holder;
    }

    function iconButton(action, label, path) {
        const button = element('button', 'chat-icon-button');
        button.type = 'button';
        button.dataset.action = action;
        button.title = label;
        button.setAttribute('aria-label', label);
        button.append(svgIcon(path));
        return button;
    }

    function showToast(text, isError = false) {
        ui.toast.textContent = text;
        ui.toast.classList.toggle('is-error', isError);
        ui.toast.hidden = false;
        window.clearTimeout(toastTimer);
        toastTimer = window.setTimeout(() => { ui.toast.hidden = true; }, TOAST_MS);
    }

    async function copyText(text, button) {
        if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
            showToast('Copying is not available in this browser', true);
            return;
        }
        try {
            await navigator.clipboard.writeText(text);
            if (button) {
                button.replaceChildren(svgIcon(ICONS.check));
                window.setTimeout(() => button.replaceChildren(svgIcon(ICONS.copy)), 1500);
            }
            return true;
        } catch (error) {
            showToast('Your browser blocked copying to the clipboard', true);
            return false;
        }
    }

    // ---------- message text ----------

    function appendWebLink(parent, href) {
        let parsed = null;
        try {
            parsed = new URL(href);
        } catch (error) {
            parsed = null;
        }
        if (parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
            const link = element('a', '', href);
            link.href = parsed.href;
            link.target = '_blank';
            link.rel = 'noopener noreferrer nofollow';
            parent.append(link);
        } else {
            parent.append(href);
        }
    }

    function appendLink(parent, url) {
        const trailing = (url.match(TRAILING_PUNCTUATION) || [''])[0];
        appendWebLink(parent, trailing ? url.slice(0, -trailing.length) : url);
        if (trailing) parent.append(trailing);
    }

    function appendInline(parent, text) {
        let last = 0;
        for (const match of text.matchAll(INLINE)) {
            parent.append(text.slice(last, match.index));
            if (match[1] !== undefined) {
                parent.append(element('code', '', match[1]));
            } else {
                appendLink(parent, match[2]);
            }
            last = match.index + match[0].length;
        }
        parent.append(text.slice(last));
    }

    function codeBlock(code, language) {
        const block = element('div', 'chat-code');
        const bar = element('div', 'chat-code-bar');
        bar.append(element('span', '', language || 'code'), iconButton('copy-code', 'Copy code', ICONS.copy));
        const pre = element('pre');
        pre.append(element('code', '', code.replace(/\n$/, '')));
        block.append(bar, pre);
        return block;
    }

    function readAgentContext(text) {
        if (!text.trimStart().startsWith('{')) return null;
        try {
            const {items} = JSON.parse(text);
            return Array.isArray(items) && items.every(item => item
                && AGENT_CONTEXT_TYPES.includes(item.type)
                && typeof item.name === 'string'
                && typeof item.value === 'string'
                && (item.description == null || typeof item.description === 'string')) ? items : null;
        } catch {
            return null;
        }
    }

    // A response under a label line, as the orchestrator posts a scenario's: the label and the items, or null.
    function readLabeledAgentContext(text) {
        const newline = text.indexOf('\n');
        if (newline <= 0) return null;
        const items = readAgentContext(text.slice(newline + 1));
        return items ? {label: text.slice(0, newline).trim(), items} : null;
    }

    function renderAgentContext(items) {
        const table = element('table', 'chat-context');
        const header = table.createTHead().insertRow();
        for (const title of ['Description', 'Value']) {
            const heading = element('th', '', title);
            heading.scope = 'col';
            header.append(heading);
        }

        const rows = table.createTBody();
        for (const item of items) {
            const row = rows.insertRow();
            const description = element('th', '', item.description?.trim() || item.name);
            description.scope = 'row';
            const value = element('td');
            row.append(description, value);
            if (item.type === 'STRING') {
                const content = element('div', 'chat-context-copy');
                content.append(element('span', '', item.value), iconButton('copy-context-value', 'Copy value', ICONS.copy));
                value.append(content);
            } else {
                appendWebLink(value, item.value);
            }
        }
        return table;
    }

    // the label first, the table on a line of its own under it
    function renderLabeledAgentContext({label, items}) {
        const fragment = document.createDocumentFragment();
        const heading = element('div', 'chat-context-label');
        appendInline(heading, label);
        fragment.append(heading, renderAgentContext(items));
        return fragment;
    }

    function renderBody(text) {
        const items = readAgentContext(text);
        if (items) return renderAgentContext(items);
        const labeled = readLabeledAgentContext(text);
        if (labeled) return renderLabeledAgentContext(labeled);

        const fragment = document.createDocumentFragment();
        let last = 0;
        for (const match of text.matchAll(FENCE)) {
            appendInline(fragment, text.slice(last, match.index).replace(/\n$/, ''));
            fragment.append(codeBlock(match[2], match[1].trim()));
            last = match.index + match[0].length;
            if (text[last] === '\n') last++;
        }
        appendInline(fragment, text.slice(last));
        return fragment;
    }

    // The text used for rendering and copying, with any logs room injection prefix removed.
    function messageText(body) {
        if (typeof body === 'string') {
            if (messagePrefix && body.startsWith(messagePrefix)) return body.slice(messagePrefix.length);
            if (abortToolsPrefix && body.startsWith(abortToolsPrefix)) return body.slice(abortToolsPrefix.length);
            return body;
        }
        return body === null || body === undefined ? '' : JSON.stringify(body, null, 2);
    }

    // ---------- message list ----------

    function formatTime(time) {
        const date = new Date(time);
        return date.toDateString() === new Date().toDateString() ? timeFormat.format(date) : dateTimeFormat.format(date);
    }

    function buildMessage(message) {
        const text = messageText(message.body);
        const avatar = PushcaChannel.avatarOf(message.sender, unknownAvatar);
        const accountId = message.sender ? message.sender.accountId : 'unknown';
        const article = element('article', 'chat-message');
        article.classList.toggle('is-own', session.isMine(message.sender));
        article.classList.toggle('is-ai', avatar === Avatar.AI_AGENT);
        article.dataset.account = accountId;
        article.dataset.avatar = avatar;
        if (message.messageId) article.dataset.id = message.messageId;
        rawText.set(article, text);

        const meta = element('div', 'chat-message-meta');
        const time = element('time', 'chat-time', formatTime(message.sendTime));
        time.dateTime = new Date(message.sendTime).toISOString();
        time.title = fullFormat.format(new Date(message.sendTime));
        const actions = element('div', 'chat-message-actions');
        actions.append(iconButton('copy-message', 'Copy message', ICONS.copy));
        meta.append(element('span', 'chat-author', accountId), element('span', 'chat-role', AVATAR_ROLES[avatar]), time, actions);

        const body = element('div', 'chat-message-body');
        body.append(renderBody(text));
        const expand = element('button', 'chat-expand', 'Show full message');
        expand.type = 'button';
        expand.dataset.action = 'expand';
        expand.hidden = true;
        expand.setAttribute('aria-expanded', 'false');

        const main = element('div', 'chat-message-main');
        main.append(meta, body, expand);
        article.append(avatarElement(avatar), main);
        pendingBodies.add(body);
        return article;
    }

    function isGroupedWith(previous, current) {
        return Boolean(previous) && previous.classList.contains('chat-message')
            && current.classList.contains('chat-message')
            && previous.dataset.account === current.dataset.account
            && previous.dataset.avatar === current.dataset.avatar
            && Number(current.dataset.time) - Number(previous.dataset.time) < GROUP_WINDOW_MS;
    }

    function refreshGrouping(item) {
        if (item && item.classList.contains('chat-message')) {
            item.classList.toggle('is-continued', isGroupedWith(item.previousElementSibling, item));
        }
    }

    // Items stay ordered by send time, so history pages and live pushes can arrive in any order.
    function insertItem(item, time) {
        item.dataset.time = String(time);
        const items = ui.messages.children;
        let index = items.length;
        while (index > 0 && Number(items[index - 1].dataset.time) > time) index--;
        ui.messages.insertBefore(item, items[index] || null);
        refreshGrouping(item);
        refreshGrouping(item.nextElementSibling);
        refreshEmptyState();
    }

    function insertMessage(message) {
        if (message.messageId && ui.messages.querySelector(`[data-id="${CSS.escape(message.messageId)}"]`)) return;
        if (sessionView === ViewType.LOGS) trackExpertQuestion(message);
        insertItem(buildMessage(message), message.sendTime);
    }

    function addSystemNote(text) {
        insertItem(element('div', 'chat-system', text), Date.now());
    }

    function refreshEmptyState() {
        ui.empty.hidden = sessionView !== null || !joined || ui.messages.querySelector('.chat-message') !== null;
    }

    function isNearBottom() {
        return ui.log.scrollHeight - ui.log.scrollTop - ui.log.clientHeight < NEAR_BOTTOM_PX;
    }

    function scheduleLayout(intent) {
        if (intent) scrollIntent = intent;
        if (!layoutFrame) layoutFrame = window.requestAnimationFrame(flushLayout);
    }

    // Messages taller than most of the visible log are folded; reads happen before writes to avoid layout thrash.
    function flushLayout() {
        layoutFrame = 0;
        const limit = Math.max(240, Math.round(ui.log.clientHeight * 0.7));
        const tall = [...pendingBodies].filter(body => body.isConnected && body.scrollHeight > limit + 120);
        pendingBodies.clear();
        for (const body of tall) {
            body.style.setProperty('--chat-clamp', `${limit}px`);
            body.classList.add('is-clamped');
            body.nextElementSibling.hidden = false;
        }
        if (scrollIntent && scrollIntent.bottom) {
            ui.log.scrollTop = ui.log.scrollHeight;
        } else if (scrollIntent) {
            ui.log.scrollTop = ui.log.scrollHeight - scrollIntent.fromBottom;
        }
        scrollIntent = null;
    }

    function scrollToLatest() {
        unseen = 0;
        ui.jumpBtn.hidden = true;
        scheduleLayout({bottom: true});
    }

    function renderBatch(messages, stick) {
        messages.forEach(insertMessage);
        if (stick) scrollToLatest(); else scheduleLayout();
    }

    function renderLive(message) {
        const fromOwnAccount = session.isMine(message.sender);
        if (sessionView === ViewType.LOGS && fromOwnAccount && ui.expertDialog.open) {
            ui.expertDialog.close();
        }
        const stick = isNearBottom() || fromOwnAccount;
        insertMessage(message);
        if (stick) {
            scrollToLatest();
        } else {
            unseen++;
            ui.jumpText.textContent = unseen === 1 ? '1 new message' : `${unseen} new messages`;
            ui.jumpBtn.hidden = false;
            scheduleLayout();
        }
        if (document.hidden) {
            if (!fromOwnAccount) {
                unread++;
                document.title = `(${unread}) ${baseTitle}`;
            }
        } else {
            scheduleMarkRead();
        }
    }

    function toggleExpand(button) {
        const body = button.previousElementSibling;
        const expanded = body.classList.toggle('is-clamped') === false;
        button.textContent = expanded ? 'Show less' : 'Show full message';
        button.setAttribute('aria-expanded', String(expanded));
        if (!expanded) button.closest('.chat-message').scrollIntoView({block: 'nearest'});
    }

    async function loadOlder() {
        ui.loadOlderBtn.disabled = true;
        const fromBottom = ui.log.scrollHeight - ui.log.scrollTop;
        try {
            const older = await session.loadOlder();
            older.forEach(insertMessage);
            scheduleLayout({fromBottom});
        } catch (error) {
            console.error(error);
            showToast('Could not load earlier messages', true);
        } finally {
            ui.loadOlderBtn.disabled = false;
            ui.loadOlderBtn.hidden = !session.hasOlder;
        }
    }

    // ---------- members ----------

    function renderMembers(members) {
        const sorted = [...members].sort((a, b) =>
            Number(session.isMine(b)) - Number(session.isMine(a))
            || Number(b.active) - Number(a.active)
            || a.accountId.localeCompare(b.accountId));
        const online = members.filter(member => member.active).length;
        ui.membersCount.textContent = String(members.length);
        ui.membersBtn.setAttribute('aria-label', `Room members: ${members.length}, ${online} online`);
        ui.membersBtn.title = `${members.length} members, ${online} online`;
        ui.membersList.replaceChildren(...sorted.map(member => {
            const avatar = member.avatar || unknownAvatar;
            const item = element('li', 'chat-member');
            item.classList.toggle('is-active', member.active);
            const picture = avatarElement(avatar);
            picture.append(element('span', 'chat-presence'));
            const text = element('span', 'chat-member-text');
            const name = session.isMine(member) ? `${member.accountId} (you)` : member.accountId;
            text.append(element('span', 'chat-member-name', name),
                element('span', 'chat-member-role', `${AVATAR_ROLES[avatar]} · ${member.active ? 'online' : 'offline'}`));
            item.append(picture, text);
            return item;
        }));
    }

    function setMembersOpen(open) {
        ui.membersPanel.hidden = !open;
        ui.membersBtn.setAttribute('aria-expanded', String(open));
    }

    // ---------- composer ----------

    function canSend() {
        return joined && PushcaClient.isOpen() && ui.input.value.trim().length > 0;
    }

    function refreshComposer() {
        ui.sendBtn.disabled = !canSend();
        const length = ui.input.value.length;
        ui.charCount.textContent = length > 500 ? `${length.toLocaleString()} characters` : '';
    }

    function autosize() {
        ui.input.style.height = 'auto';
        ui.input.style.height = `${ui.input.scrollHeight}px`;
    }

    function setPendingState(article, state, failure = 'Not sent.') {
        article.classList.toggle('is-pending', state === 'sending');
        article.classList.toggle('is-failed', state === 'failed');
        const line = article.querySelector('.chat-message-state') || element('div', 'chat-message-state');
        if (state === 'sending') {
            line.replaceChildren('Sending…');
        } else {
            const retry = element('button', '', 'Retry');
            retry.type = 'button';
            retry.dataset.action = 'retry';
            const discard = element('button', '', 'Discard');
            discard.type = 'button';
            discard.dataset.action = 'discard';
            line.replaceChildren(failure, retry, discard);
        }
        article.querySelector('.chat-message-main').append(line);
    }

    // The logs room is joined on the first copy and never created.
    async function copyToLogs(text) {
        if (!logsJoined) {
            await logsCopy.join({addMember: false});
            logsJoined = true;
        }
        await logsCopy.send(text);
    }

    // A message already sent whose logs copy failed keeps its send result: Retry sends only the missing copy.
    async function deliver(article) {
        setPendingState(article, 'sending');
        try {
            const text = outgoingText.get(article);
            const result = delivered.get(article) || await session.send(text);
            delivered.set(article, result);
            if (logsCopy) await copyToLogs(text);
            delivered.delete(article);
            const {message, echoed} = result;
            if (echoed) {
                const next = article.nextElementSibling;
                article.remove();
                refreshGrouping(next);
                refreshEmptyState();
            } else {
                const sent = buildMessage(message);
                sent.dataset.time = article.dataset.time;
                article.replaceWith(sent);
                refreshGrouping(sent);
                refreshGrouping(sent.nextElementSibling);
                scheduleLayout();
            }
        } catch (error) {
            console.error(error);
            setPendingState(article, 'failed', delivered.has(article) ? 'Not copied to the session logs.' : 'Not sent.');
        }
    }

    function sendDraft() {
        if (!canSend()) return;
        const prefix = ui.abortRunningTools.checked ? abortToolsPrefix : messagePrefix;
        const text = prefix + ui.input.value;
        ui.input.value = '';
        autosize();
        refreshComposer();
        const draft = new ChannelMessage(session.member, session.channel.id, null, null, Date.now(), text, []);
        const article = buildMessage(draft);
        outgoingText.set(article, text);
        delete article.dataset.id; // not known until Pushca answers
        insertItem(article, draft.sendTime);
        scrollToLatest();
        void deliver(article);
    }

    // ---------- ask an expert ----------

    // The session whose Q&A room this logs room answers in asks for an expert: a plain Pushca message
    // ASK_EXPERT_MCP::<sessionId>.
    function asksExpert(text, sessionId) {
        return typeof text === 'string' && text.startsWith(ASK_EXPERT_PREFIX)
            && text.slice(ASK_EXPERT_PREFIX.length).trim() === sessionId;
    }

    // The Q&A room of the session that asks, signed in with this page's account as a human manager; it copies to this
    // logs room.
    function expertChatUrl(params) {
        const url = new URL(window.location.pathname, window.location.origin);
        url.search = new URLSearchParams({
            viewType: ViewType.Q_AND_A,
            accountId: params.accountId,
            avatar: Avatar.HUMAN_MANAGER,
            comagentsSessionId: params.qAndASessionId
        }).toString();
        if (params.qAndASessionId !== params.sessionId) url.searchParams.set('logsSessionId', params.sessionId);
        return url.href;
    }

    // An open popup is left as it is; the frame (and its Pushca connection) lives only while the popup is open.
    function openExpertChat(params) {
        if (ui.expertDialog.open) return;
        const frame = element('iframe', 'chat-expert-frame');
        frame.title = 'Agent session Q&A';
        frame.allow = 'clipboard-write';
        frame.src = expertChatUrl(params);
        ui.expertDialog.append(frame);
        ui.expertDialog.showModal();
    }

    // The plain Pushca message handler: only a logs room opens the popup. The popup's Q&A room gets none, so it can
    // never open another popup.
    function expertRequestHandler(params) {
        if (params.sessionView !== ViewType.LOGS) return null;
        return (ws, text) => {
            if (asksExpert(text, params.qAndASessionId)) openExpertChat(params);
        };
    }

    const EXPERT_CHECK_MS = 10000;
    let latestLogTime = -Infinity;
    let pendingLogQuestion = false;

    // History pages may arrive after a live answer. Progress events don't change the question's state.
    function trackExpertQuestion({sender, body, sendTime}) {
        if (sendTime < latestLogTime) return;
        const agent = !session.isMine(sender) && PushcaChannel.avatarOf(sender, Avatar.AI_AGENT) === Avatar.AI_AGENT;
        const text = typeof body === 'string' ? body.trim() : '';
        if (agent && text === 'event: tool_progress') return;
        latestLogTime = sendTime;
        pendingLogQuestion = agent && /^Question:\s*\S/.test(text);
    }

    function isExpertStatus(data, sessionId) {
        return data?.type === 'comagents-expert-status' && data.sessionId === sessionId
            && typeof data.waitingForExpert === 'boolean'
            && typeof data.qAndASessionId === 'string' && Boolean(validId(data.qAndASessionId));
    }

    function watchExpertQuestions(params) {
        if (params.sessionView !== ViewType.LOGS) return;
        if (params.waitingForExpert) openExpertChat(params);

        // Allow one missed cockpit refresh before falling back to the log.
        let lastStatus = -Infinity;
        window.setInterval(() => {
            if (!pendingLogQuestion || Date.now() - lastStatus < 2 * EXPERT_CHECK_MS) return;
            if (joined && PushcaClient.isOpen()) openExpertChat(params);
        }, EXPERT_CHECK_MS);

        if (window.parent === window) return;
        const parentOrigin = document.referrer ? new URL(document.referrer).origin : window.location.origin;
        window.addEventListener('message', ({source, origin, data}) => {
            if (source !== window.parent || origin !== parentOrigin || !isExpertStatus(data, params.sessionId)) return;
            lastStatus = Date.now();
            params.qAndASessionId = data.qAndASessionId;
            if (data.waitingForExpert) openExpertChat(params);
            else pendingLogQuestion = false;
        });
    }

    // ---------- connection ----------

    function setStatus(state) {
        ui.status.dataset.state = state;
        ui.statusText.textContent = STATUS_TEXT[state];
        ui.status.title = `Connection: ${STATUS_TEXT[state]}`;
        refreshComposer();
    }

    function scheduleMarkRead() {
        window.clearTimeout(markReadTimer);
        markReadTimer = window.setTimeout(() => {
            if (joined && PushcaClient.isOpen()) {
                session.markAsRead().catch(error => console.warn('Channel was not marked as read', error));
            }
        }, MARK_READ_DELAY_MS);
    }

    async function runSync() {
        if (!joined) {
            const result = await session.join({allowCreate, addMember: !sessionView});
            joined = true;
            ui.channelCaption.textContent = roomCaption(session.channel.name);
            if (result.created) {
                addSystemNote(`Room “${session.channel.name}” was created`);
            } else if (result.joined) {
                addSystemNote(`${session.member.accountId} joined the room`);
            }
            const latest = await session.loadLatest();
            renderBatch(latest, true);
            ui.loadOlderBtn.hidden = !session.hasOlder;
        } else {
            await session.loadInfo();
            renderBatch(await session.loadLatest(), isNearBottom());
        }
        refreshEmptyState();
        refreshComposer();
        scheduleMarkRead();
    }

    // Runs on every (re)connect: the first run joins the channel, later runs fetch what was missed.
    function synchronize() {
        window.clearTimeout(resyncTimer);
        if (!syncing) {
            syncing = runSync()
                .catch(error => {
                    if (error.code === PushcaChannel.CHANNEL_NOT_FOUND) {
                        roomNotFound();
                        return;
                    }
                    if (error.code === PushcaChannel.NOT_A_MEMBER) {
                        notAMember();
                        return;
                    }
                    console.error(error);
                    showToast('Could not open the chat room. Retrying…', true);
                    resyncTimer = window.setTimeout(() => {
                        if (PushcaClient.isOpen()) void synchronize();
                    }, RESYNC_DELAY_MS);
                })
                .finally(() => { syncing = null; });
        }
        return syncing;
    }

    // Pushca registers the client for this IP and answers with the WebSocket URL to open.
    async function requestWsUrl(client) {
        const response = await fetch(OPEN_CONNECTION_URL, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({client, mobile: isMobile(), pusherInstanceId: null, apiKey: null})
        });
        if (!response.ok) {
            throw new Error(`Pushca open-connection failed: HTTP ${response.status}`);
        }
        const {browserAdvertisedUrl, pusherInstanceId} = await response.json();
        if (!browserAdvertisedUrl) {
            throw new Error('Pushca open-connection returned no WebSocket URL');
        }
        PushcaClient.pusherInstanceId = pusherInstanceId;
        return browserAdvertisedUrl;
    }

    function scheduleReconnect() {
        connecting = false;
        if (reconnectTimer || PushcaClient.isOpen()) return;
        const delayMs = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
        reconnectAttempt++;
        setStatus('reconnecting');
        reconnectTimer = window.setTimeout(() => {
            reconnectTimer = null;
            void connect();
        }, delayMs);
    }

    // A reconnect refreshes the device id time stamp, as PushcaClient.restoreWsConnection does.
    async function connect() {
        if (connecting || PushcaClient.isOpen()) return;
        connecting = true;
        const client = reconnectAttempt === 0 ? PushcaClient.ClientObj : refreshClientObj(PushcaClient.ClientObj);
        try {
            PushcaClient.wsUrl = await requestWsUrl(client);
            PushcaClient.ClientObj = client;
            PushcaClient.openWebSocket(null, scheduleReconnect, null);
        } catch (error) {
            console.error(error);
            scheduleReconnect();
        }
    }

    function roomCaption(name) {
        return `# ${sessionCaption || name}`;
    }

    // nothing to retry: the room has to be created by its owner first
    function roomNotFound() {
        ui.channelCaption.textContent = `${roomCaption(session.channel.id)} · not found`;
        addSystemNote(`Room “${session.channel.id}” does not exist. Check the link, or ask its owner to create it.`);
        showToast('This room does not exist', true);
    }

    // nothing to retry either: session room members are added by the comagents backend, never by this page
    function notAMember() {
        ui.channelCaption.textContent = `${roomCaption(session.channel.id)} · no access`;
        addSystemNote(`${session.member.accountId} is not a member of this room.`);
        showToast('You are not a member of this room', true);
    }

    function enableFullscreenLogs() {
        const button = ui.fullscreenBtn;
        // Shrinking back to the cockpit would otherwise leave the newest messages below the fold.
        window.addEventListener('resize', () => {
            if (followingLatest) scrollToLatest();
        });

        function updateButton() {
            const active = Boolean(document.fullscreenElement);
            button.title = active ? 'Exit fullscreen (Esc)' : 'View logs in fullscreen';
            button.setAttribute('aria-label', button.title);
            button.replaceChildren(svgIcon(active ? ICONS.exitFullscreen : ICONS.fullscreen));
        }
        updateButton();
        button.hidden = false;
        document.addEventListener('fullscreenchange', updateButton);
        button.addEventListener('click', async () => {
            try {
                if (document.fullscreenElement) await document.exitFullscreen();
                else await document.documentElement.requestFullscreen();
            } catch {
                showToast('Could not switch fullscreen mode', true);
            }
        });
    }

    function start(params, createMissingRoom = false) {
        allowCreate = createMissingRoom;
        const member = PushcaChannel.createMember(params.workspaceId, params.accountId, APPLICATION_ID, params.avatar);
        session = PushcaChannel.open(params.channelId, member, {
            onMessage: renderLive,
            onMembersChange: renderMembers
        });
        sessionView = params.sessionView;
        sessionCaption = sessionView ? params.sessionId : null;
        unknownAvatar = sessionView ? Avatar.AI_AGENT : Avatar.HUMAN_MANAGER;
        if (sessionView === ViewType.Q_AND_A) {
            logsCopy = PushcaChannel.open(sessionRoomId(ViewType.LOGS, params.logsSessionId), member);
        }
        if (sessionView) {
            baseTitle = SESSION_TAB_TITLE;
            ui.title.textContent = VIEW_TITLES[sessionView];
            ui.title.classList.add('chat-session-title');
        }
        pageTitle = sessionView ? baseTitle : `${params.channelId} · ${baseTitle}`;
        document.title = pageTitle;
        ui.channelCaption.textContent = roomCaption(params.channelId);
        ui.channelCaption.title = `Room ${params.channelId} · signed in as ${params.accountId}`;
        ui.selfAvatar.replaceWith(Object.assign(avatarElement(params.avatar), {id: 'selfAvatar'}));
        ui.input.placeholder = `Message as ${params.accountId}…`;
        const canInject = sessionView === ViewType.LOGS && Boolean(params.sessionId);
        messagePrefix = canInject ? `/inject-into-agent-session_${params.sessionId} ` : '';
        abortToolsPrefix = canInject ? `/abort-running-tools-and-inject-into-agent-session_${params.sessionId} ` : '';
        ui.abortRunningToolsOption.hidden = !canInject;
        ui.abortRunningTools.checked = false;
        ui.copyInviteBtn.hidden = sessionView !== null;
        if (sessionView === ViewType.LOGS && document.fullscreenEnabled) enableFullscreenLogs();
        if (sessionView === ViewType.Q_AND_A) ui.input.focus();
        renderMembers(session.memberList());

        PushcaClient.onOpenHandler = () => {
            connecting = false;
            reconnectAttempt = 0;
            setStatus('online');
            void synchronize();
        };
        PushcaClient.onCloseHandler = scheduleReconnect;
        PushcaClient.onMessageHandler = expertRequestHandler(params);
        watchExpertQuestions(params);
        PushcaClient.ClientObj = member;
        setStatus('connecting');
        void connect();
    }

    // ---------- events ----------

    ui.messages.addEventListener('click', event => {
        const button = event.target.closest('button[data-action]');
        if (!button) return;
        const article = button.closest('.chat-message');
        switch (button.dataset.action) {
            case 'copy-message':
                void copyText(rawText.get(article), button);
                break;
            case 'copy-code':
                void copyText(button.closest('.chat-code').querySelector('pre').textContent, button);
                break;
            case 'copy-context-value':
                void copyText(button.previousElementSibling.textContent, button);
                break;
            case 'expand':
                toggleExpand(button);
                break;
            case 'retry':
                if (joined && PushcaClient.isOpen()) void deliver(article);
                else showToast('Waiting for the connection to come back', true);
                break;
            case 'discard': {
                const next = article.nextElementSibling;
                article.remove();
                refreshGrouping(next);
                refreshEmptyState();
                break;
            }
        }
    });

    ui.log.addEventListener('scroll', () => {
        followingLatest = isNearBottom();
        if (!ui.jumpBtn.hidden && followingLatest) {
            unseen = 0;
            ui.jumpBtn.hidden = true;
        }
    }, {passive: true});

    ui.jumpBtn.addEventListener('click', scrollToLatest);
    ui.loadOlderBtn.addEventListener('click', () => void loadOlder());
    ui.membersBtn.addEventListener('click', () => setMembersOpen(ui.membersPanel.hidden));
    ui.closeMembersBtn.addEventListener('click', () => setMembersOpen(false));
    ui.closeExpertBtn.addEventListener('click', () => ui.expertDialog.close());
    ui.expertDialog.addEventListener('close', () => ui.expertDialog.querySelector('iframe')?.remove());
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !ui.membersPanel.hidden) setMembersOpen(false);
    });

    ui.copyInviteBtn.addEventListener('click', async () => {
        if (!session) return;
        const invite = new URL(window.location.pathname, window.location.origin);
        invite.searchParams.set('channelId', session.channel.id);
        if (await copyText(invite.href)) showToast('Invite link copied. Each person picks their own name.');
    });

    ui.input.addEventListener('input', () => {
        autosize();
        refreshComposer();
    });
    ui.input.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.isComposing
            && (enterSends || event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            sendDraft();
        }
    });
    ui.composer.addEventListener('submit', event => {
        event.preventDefault();
        sendDraft();
        ui.input.focus();
    });

    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && unread > 0) {
            unread = 0;
            document.title = pageTitle;
            scheduleMarkRead();
        }
    });

    // ---------- start ----------

    // Back online: retry now instead of waiting for the backoff delay.
    window.addEventListener('online', () => {
        if (!session || PushcaClient.isOpen()) return;
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
        void connect();
    });

    const params = readParams();
    if (!enterSends) {
        ui.input.enterKeyHint = 'enter';
        ui.composerHint.textContent = 'Tap Send · Enter for a new line';
    }
    if (params.sessionView && !params.channelId) {
        ui.channelCaption.textContent = 'Invalid session link';
        setStatus('offline');
    } else if (!params.channelId || !params.accountId) {
        showSetup(params);
    } else {
        start(params);
    }
})();
