// The cockpit's Pushca connection, one per page as PushcaClient is: its account's CHAT_ROOM client, the address of the
// session log channels' members, signed in with the organization's API key, connected while the page is open and connected again, with growing pauses, when it
// drops. The flow tracker joins its log channels over it (whenOpen, onClose), the plain messages to the account, such as
// the local browser bridge's health, reach the onMessage listeners, and send() sends one, such as the cockpit's command
// to close the bridge.
const CockpitConnection = (() => {
    'use strict';

    const OPEN_CONNECTION_URL = 'https://secure.fileshare.ovh/pushca/open-connection';
    const openListeners = new Set();
    const closeListeners = new Set();
    const messageListeners = new Set();
    let client = null;
    let apiKey = null;
    let open = false;
    let attempt = 0;
    let timer = null;

    function start(account, organizationApiKey) {
        if (client) return;
        apiKey = organizationApiKey;
        client = PushcaChannel.createMember('comagents-realm', account, 'CHAT_ROOM', PushcaChannel.Avatar.HUMAN_MANAGER);
        PushcaClient.onMessageHandler = (_, message) => {
            for (const listener of messageListeners) listener(message);
        };
        void connect();
    }

    function dropped() {
        if (open) {
            open = false;
            for (const listener of closeListeners) listener();
        }
        if (timer) return;
        timer = setTimeout(() => {
            timer = null;
            void connect();
        }, Math.min(30000, 1000 * 2 ** attempt++));
    }

    async function connect() {
        try {
            const response = await fetch(OPEN_CONNECTION_URL, {
                method: 'POST', signal: AbortSignal.timeout(15000), headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({client, mobile: isMobile(), pusherInstanceId: null, apiKey})
            });
            if (!response.ok) return dropped();
            const {browserAdvertisedUrl, pusherInstanceId} = await response.json();
            if (!browserAdvertisedUrl) return dropped();
            PushcaClient.wsUrl = browserAdvertisedUrl;
            PushcaClient.pusherInstanceId = pusherInstanceId;
            PushcaClient.ClientObj = client;
            PushcaClient.openWebSocket(() => {
                open = true;
                attempt = 0;
                for (const listener of openListeners) listener();
            }, dropped, dropped);
        } catch {
            dropped();
        }
    }

    // a listener's removal
    function add(listeners, listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
    }

    return {
        start,
        client: () => client,
        isOpen: () => open,
        /** listener on every opening, at once too while open; gives its removal */
        whenOpen(listener) {
            const remove = add(openListeners, listener);
            if (open) listener();
            return remove;
        },
        /** listener whenever an open connection drops; gives its removal */
        onClose: listener => add(closeListeners, listener),
        /** listener of every plain message to the account; gives its removal */
        onMessage: listener => add(messageListeners, listener),
        /** a plain message to the Pushca clients the filter matches, in one attempt; nothing while not open */
        send(receivers, message) {
            if (open) void PushcaClient.broadcastMessage(crypto.randomUUID(), receivers, false, message);
        }
    };
})();
