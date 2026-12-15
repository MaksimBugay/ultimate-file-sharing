// Both the request schema and the scenario are UTF-8 JSON encoded as Base64.
const AgentMetadata = (() => {
    'use strict';
    const CACHE_MS = 60_000;

    function decodeJson(encoded) {
        const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
        return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
    }

    // The session refresh and the start dialog share pending requests. Only successes are cached.
    function cachedLoader(load, now = Date.now) {
        let pending;
        let cached;
        let expiresAt = 0;
        return function loadAgents() {
            if (now() < expiresAt) return Promise.resolve(cached);
            pending ??= load().then(agents => {
                cached = agents;
                expiresAt = now() + CACHE_MS;
                return agents;
            }).finally(() => { pending = null; });
            return pending;
        };
    }

    return {decodeJson, cachedLoader};
})();

if (typeof module !== 'undefined') module.exports = AgentMetadata;
