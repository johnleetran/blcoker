// ==UserScript==
// @name         Twitch Ad Block + Stream Recovery
// @namespace    twitch-ad-recovery.local
// @version      1.2.0
// @description  Removes Twitch's stitched video ads and keeps the live stream playing by switching to a clean, ad-free feed of the same broadcast during ad breaks (or to the broadcast's live recording during commercials). Also hides Stream Display Ad banners.
// @match        https://www.twitch.tv/*
// @match        https://player.twitch.tv/*
// @run-at       document-start
// @grant        none
// @inject-into  page
// ==/UserScript==

/*
 * How it works
 * ------------
 * Twitch inserts ("stitches") ads directly into the HLS playlist of *your* playback session.
 * The broadcast itself keeps going, so this script:
 *   1. Hooks the video player's Web Worker so it can see every playlist the player loads.
 *   2. When an ad shows up, opens extra signed-out playback sessions of the same channel
 *      (different player types / platforms) in parallel and checks which ones are ad-free.
 *   3. Feeds the player the clean session's live segments instead of the ad, numbered so
 *      they continue seamlessly from what the player already has (aligned by timestamp).
 *   4. Switches back to your own session as soon as its ad break is over.
 *   5. If *every* session has the ad at the same time (e.g. the streamer just ran a commercial,
 *      which reaches every signed-out viewer), plays the stream from the broadcast's own
 *      recording instead: Twitch records the broadcast while it is live (the in-progress VOD)
 *      and that recording has no ads. It trails the live stream by a few seconds and comes in
 *      10 s chunks, so the stream continues ~10-20 s behind live until the commercial is over,
 *      then rejoins your own session without skipping anything.
 *   6. Until the recording has caught up (the first ~10 s of a commercial), or for channels that
 *      don't save their broadcasts or keep them subscriber-only, keeps the player fed with the
 *      ad (at real-time pace, so it never buffers far ahead of the live stream) but covered by a
 *      black panel and muted, with a countdown. As soon as any feed is clean again the cover comes
 *      off once the stream is playing. (Starving the player instead makes Twitch decide the stream
 *      went offline.) Set recordingFallback: false to always use the cover during commercials.
 *   7. Watches the <video> element and un-sticks playback (gap jump / pause-play / reload)
 *      if it stalls around a switch.
 *   8. Hides Twitch's "Stream Display Ads" (banners shown under the player or in a frame that
 *      shrinks the video while the stream keeps playing) and keeps the video full size.
 * Only one Twitch ad blocker should be active at a time; disable other Twitch ad-block userscripts.
 *
 * Debugging: run `__twitchAdRecovery` in the DevTools console for status, stats and recent events.
 * Optional overrides (then reload the page):
 *   localStorage.setItem('twitchAdRecovery:debug', 'true')
 *   localStorage.setItem('twitchAdRecovery:config', JSON.stringify({ allowLowQuality: false }))
 *   localStorage.setItem('twitchAdRecovery:config', JSON.stringify({ recordingFallback: false }))
 *   localStorage.setItem('twitchAdRecovery:config', JSON.stringify({ debugPlaylists: true }))
 *   localStorage.removeItem('twitchAdRecovery:config')    // back to the defaults
 */
(function () {
    'use strict';

    const VERSION = '1.2.0';
    const TAG = '[TwitchAdRecovery]';

    const isPlayerHost = location.hostname === 'player.twitch.tv';
    let isTopFrame = true;
    try { isTopFrame = window.self === window.top; } catch (e) { isTopFrame = false; }
    if (!isTopFrame && !isPlayerHost && !location.pathname.startsWith('/embed')) {
        return;
    }
    if (window.__twitchAdRecovery) {
        return;
    }

    const CONFIG = {
        // Ordered by preference. Each one is a separate signed-out playback session of the same
        // broadcast; Twitch decides ads per session, so some of them come back without the ad.
        candidates: [
            { id: 'site', playerType: 'site', platform: 'web' },
            { id: 'popout', playerType: 'popout', platform: 'web' },
            { id: 'site-ios', playerType: 'site', platform: 'ios' },
            { id: 'channel_home_live', playerType: 'channel_home_live', platform: 'web' },
            { id: 'mobile_web', playerType: 'mobile_web', platform: 'web' },
            { id: 'dashboard', playerType: 'dashboard', platform: 'web' },
            { id: 'embed', playerType: 'embed', platform: 'web' },
            { id: 'autoplay', playerType: 'autoplay', platform: 'android', lowQuality: true },
            { id: 'picture-by-picture', playerType: 'picture-by-picture', platform: 'web', lowQuality: true },
        ],
        allowLowQuality: true,          // use 360p feeds if no full-quality clean feed exists
        clientId: 'kimne78kx3ncx6brgo4mv6wki5h1ko',
        accessTokenHash: 'ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9',
        firstProbeWaitMs: 4000,         // how long the first ad-laden playlist response may wait for a clean feed
        reprobeIntervalMs: 4000,        // while no clean feed is known, how often sessions are re-checked
        upgradeProbeIntervalMs: 10000,  // while on a lower-quality feed, how often to look for a better one
        newWaveIfAdLongerMs: 15000,     // if every backup is in an ad ending later than this, open fresh sessions
        waveIntervalMs: 12000,          // ...but at most this often
        maxSessions: 27,                // cap on concurrent backup sessions per channel
        prewarm: true,                  // open backups during normal playback so they are past their own prerolls when an ad hits
        prewarmDelayMs: 15000,
        sessionMaxAgeMs: 10 * 60 * 1000,
        requestTimeoutMs: 5000,
        maxWindowSegments: 30,
        // When every feed has an ad (e.g. right after the streamer runs a commercial), keep the player
        // fed with your session's ad - covered and muted - instead of starving it. A starved player
        // decides the stream went offline and stops; a fed one switches to the stream the moment
        // a clean feed exists.
        hideAdWhenNoCleanFeed: true,
        holdStartSegments: 2,           // how much of the ad's live edge to start the covered hold with
        holdLeadMs: 6000,               // covered hold is fed at real-time pace, at most this far ahead
        resumeSegments: 3,              // after a covered hold, rejoin this close to the clean feed's live edge
        // A commercial reaches every live viewer at once, but the broadcast is also being recorded as a
        // VOD while it is live, and that recording has no ads. Play it instead of a black screen.
        recordingFallback: true,
        recordingStartSegments: 2,      // how far back in the recording to start when it takes over
        recordingRejoinWaitMs: 25000,   // after the break, keep playing the recording this long at most so no stream time is skipped
        debug: false,
        debugPlaylists: false,          // keep raw + served playlists in __twitchAdRecovery.playlists
    };
    try {
        const override = JSON.parse(localStorage.getItem('twitchAdRecovery:config') || 'null');
        if (override && typeof override === 'object') Object.assign(CONFIG, override);
        if (localStorage.getItem('twitchAdRecovery:debug') === 'true') CONFIG.debug = true;
    } catch (e) { /* storage unavailable */ }
    if (!CONFIG.allowLowQuality) {
        CONFIG.candidates = CONFIG.candidates.filter((c) => !c.lowQuality);
    }

    // ------------------------------------------------------------------------------------
    // Worker side. Serialized with toString() and prepended to Twitch's player worker, so it
    // must be fully self-contained (no references to anything outside this function).
    // ------------------------------------------------------------------------------------
    function workerMain(CONFIG) {
        'use strict';
        if (self.__twitchAdRecoveryWorker) return;
        self.__twitchAdRecoveryWorker = true;

        const realFetch = self.fetch;
        const AD_URL_PATTERNS = ['/adsquared/', '/_404/', '/processing'];
        const ACCESS_TOKEN_QUERY = 'query PlaybackAccessToken_Template($login: String!, $isLive: Boolean!, $vodID: ID!, $isVod: Boolean!, $playerType: String!, $platform: String!) { streamPlaybackAccessToken(channelName: $login, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) { value signature __typename } videoPlaybackAccessToken(id: $vodID, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isVod) { value signature __typename } }';

        let port = null;
        const outbox = [];
        let clientVersion = '';
        const stats = { breaks: 0, adSegmentsRemoved: 0, adSegmentsServed: 0, adSegmentsHidden: 0, backupSegmentsServed: 0, recordingSegmentsServed: 0, feedSwitches: 0, sessionsOpened: 0 };
        const channels = new Map();
        const variantsByUrl = new Map();
        const states = new Map();
        const seenAdUris = new Set();
        // Twitch reuses the exact same segment URLs when an ad creative airs again (even in a later
        // break), so a segment is identified by its timestamp plus URL, not by URL alone.
        const segId = (s) => s.pdt + '|' + s.uri;
        const hiddenUris = new Set();     // ad segments served on purpose during a covered hold
        const resumeUris = new Set();     // first stream segment after a covered hold

        self.addEventListener('message', function (event) {
            const data = event.data;
            if (data && data.__twitchAdRecoveryPort) {
                // Our private control channel; Twitch's own handlers never see this message.
                event.stopImmediatePropagation();
                port = data.__twitchAdRecoveryPort;
                port.onmessage = onControlMessage;
                while (outbox.length) port.postMessage(outbox.shift());
            }
        });

        function send(msg) {
            if (port) port.postMessage(msg);
            else if (outbox.length < 300) outbox.push(msg);
        }
        function log(msg, level) { send({ type: 'log', level: level || 'info', msg: String(msg) }); }
        function debug(msg) { if (CONFIG.debug) log(msg, 'debug'); }
        function onControlMessage(event) {
            const d = event.data || {};
            if (d.type === 'clientVersion') clientVersion = String(d.value || '');
        }
        function publishState(ch, st) {
            let etaAt = 0;
            if (ch && ch.breakActive && st && st.source === 'none') {
                // Whichever comes first: a backup's ad finishing or the ad on your own session finishing.
                const now = Date.now();
                for (const t of [earliestAdEta(ch), ch.mainAdEndsAt]) {
                    if (t > now && (!etaAt || t < etaAt)) etaAt = t;
                }
            }
            const last = st && st.window[st.window.length - 1];
            send({
                type: 'state',
                channel: ch ? ch.name : '',
                breakActive: !!(ch && ch.breakActive),
                source: st ? (st.source === 'main' || st.source === 'none' ? st.source : String(st.source).split('#')[0]) : 'main',
                hold: !!(ch && ch.breakActive && last && last.hold),
                rank: st && variantsByUrl.get(st.key) ? variantsByUrl.get(st.key).rank || 0 : 0,
                etaAt,
                stats: Object.assign({}, stats),
            });
        }

        // ---------- small helpers ----------
        function urlOf(input) {
            try { return typeof input === 'string' ? input : (input && input.url) || String(input); } catch (e) { return ''; }
        }
        function stripQuery(url) {
            const i = url.indexOf('?');
            return i === -1 ? url : url.slice(0, i);
        }
        function randomId(n) {
            const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
            let s = '';
            for (let i = 0; i < n; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
            return s;
        }
        function randomHex(n) {
            let s = '';
            for (let i = 0; i < n; i++) s += Math.floor(Math.random() * 16).toString(16);
            return s;
        }
        function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
        async function fetchWithTimeout(url, options, ms) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), ms);
            try {
                return await realFetch(url, Object.assign({}, options, { signal: controller.signal }));
            } finally {
                clearTimeout(timer);
            }
        }
        function textResponse(text, res) {
            const headers = new Headers(res.headers);
            headers.delete('content-length');
            headers.delete('content-encoding');
            return new Response(text, { status: res.status, statusText: res.statusText, headers });
        }
        function parseAttributes(s) {
            const out = {};
            const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
            let m;
            while ((m = re.exec(s))) out[m[1]] = m[2].replace(/^"|"$/g, '');
            return out;
        }
        function codecFamily(codecs) {
            const c = String(codecs || '').toLowerCase();
            if (c.includes('av01')) return 'av1';
            if (c.includes('hvc1') || c.includes('hev1')) return 'hevc';
            return 'avc';
        }

        // ---------- playlist parsing ----------
        function parseMaster(text) {
            const lines = text.split(/\r?\n/);
            const names = {};
            const variants = [];
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i].trim();
                if (line.startsWith('#EXT-X-MEDIA:')) {
                    const a = parseAttributes(line.slice(13));
                    if (a['GROUP-ID']) names[a['GROUP-ID']] = a.NAME || '';
                } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
                    const a = parseAttributes(line.slice(18));
                    let j = i + 1;
                    while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith('#'))) j++;
                    const url = (lines[j] || '').trim();
                    if (!url) continue;
                    const res = String(a.RESOLUTION || '0x0').split('x');
                    variants.push({
                        url,
                        width: parseInt(res[0], 10) || 0,
                        height: parseInt(res[1], 10) || 0,
                        fps: parseFloat(a['FRAME-RATE']) || 30,
                        bandwidth: parseInt(a.BANDWIDTH, 10) || 0,
                        codecs: a.CODECS || '',
                        group: a.VIDEO || '',
                        name: '',
                    });
                }
            }
            for (const v of variants) v.name = names[v.group] || (v.height ? v.height + 'p' : 'audio');
            return variants;
        }

        function isAdTitle(title) {
            if (!title) return false;
            return !title.toLowerCase().startsWith('live');
        }
        function isAdDateRange(line) {
            return /CLASS="twitch-stitched|ID="stitched-ad|CLASS="twitch-ad-quartile"|X-TV-TWITCH-AD-/.test(line) ||
                (/CLASS="twitch-stream-source"/.test(line) && !/X-TV-TWITCH-STREAM-SOURCE="live"/.test(line));
        }

        function parseMedia(text) {
            const pl = {
                version: 3, targetDuration: 2, mediaSequence: 0, discontinuitySequence: 0,
                header: [], dateranges: [], segments: [], prefetch: [], adRanges: [],
                cueOut: false, endList: false, elapsed: NaN, elapsedAnchor: null, adAnchor: null,
            };
            const lines = text.split(/\r?\n/);
            let map = null;
            let pdt = null;
            let extinf = null;
            let disc = false;
            let extra = [];
            for (const raw of lines) {
                const line = raw.trim();
                if (!line || line === '#EXTM3U') continue;
                if (line.charAt(0) !== '#') {
                    const m = /^#EXTINF:([0-9.]+)\s*,?(.*)$/.exec(extinf || '');
                    const prev = pl.segments[pl.segments.length - 1];
                    const duration = m ? parseFloat(m[1]) : pl.targetDuration;
                    if (pdt === null && prev && prev.pdt !== null) pdt = prev.pdt + prev.duration * 1000;
                    pl.segments.push({
                        seq: pl.mediaSequence + pl.segments.length,
                        uri: line,
                        extinf: extinf || ('#EXTINF:' + duration.toFixed(3) + ',live'),
                        duration,
                        title: m ? m[2].trim() : '',
                        pdt,
                        map,
                        disc,
                        extra,
                        ad: false,
                    });
                    pdt = null; extinf = null; disc = false; extra = [];
                    continue;
                }
                const colon = line.indexOf(':');
                const tag = colon === -1 ? line : line.slice(0, colon);
                const value = colon === -1 ? '' : line.slice(colon + 1);
                switch (tag) {
                    case '#EXT-X-VERSION': pl.version = parseInt(value, 10) || 3; break;
                    case '#EXT-X-TARGETDURATION': pl.targetDuration = parseFloat(value) || 2; break;
                    case '#EXT-X-MEDIA-SEQUENCE': pl.mediaSequence = parseInt(value, 10) || 0; break;
                    case '#EXT-X-DISCONTINUITY-SEQUENCE': pl.discontinuitySequence = parseInt(value, 10) || 0; break;
                    case '#EXT-X-PROGRAM-DATE-TIME': { const t = Date.parse(value); pdt = isNaN(t) ? null : t; break; }
                    case '#EXTINF': extinf = line; break;
                    case '#EXT-X-MAP': map = line; break;
                    case '#EXT-X-DISCONTINUITY': disc = true; break;
                    case '#EXT-X-DATERANGE': pl.dateranges.push(line); break;
                    case '#EXT-X-TWITCH-PREFETCH': pl.prefetch.push(line); break;
                    case '#EXT-X-ENDLIST': pl.endList = true; break;
                    case '#EXT-X-TWITCH-ELAPSED-SECS':
                        pl.elapsed = parseFloat(value);
                        if (pl.segments.length === 0) pl.header.push(line);
                        break;
                    case '#EXT-X-CUE-OUT':
                    case '#EXT-X-CUE-OUT-CONT': pl.cueOut = true; break;
                    default:
                        if (pl.segments.length === 0 && extinf === null && pdt === null) pl.header.push(line);
                        else extra.push(line);
                }
            }
            for (const line of pl.dateranges) {
                if (!/CLASS="twitch-stitched|ID="stitched-ad/.test(line)) continue;
                const a = parseAttributes(line.slice('#EXT-X-DATERANGE:'.length));
                const start = Date.parse(a['START-DATE']);
                if (isNaN(start)) continue;
                let end = a['END-DATE'] ? Date.parse(a['END-DATE']) : NaN;
                if (isNaN(end)) end = start + (parseFloat(a.DURATION || a['PLANNED-DURATION']) || 30) * 1000;
                const pos = parseInt(a['X-TV-TWITCH-AD-POD-POSITION'], 10);
                pl.adRanges.push({
                    start, end,
                    roll: a['X-TV-TWITCH-AD-ROLL-TYPE'] || '',
                    podDuration: parseFloat(a['X-TV-TWITCH-AD-POD-FILLED-DURATION']) || 0,
                    pos: isNaN(pos) ? -1 : pos,
                });
            }
            for (const seg of pl.segments) {
                seg.ad = isAdTitle(seg.title) || AD_URL_PATTERNS.some((p) => seg.uri.includes(p));
            }
            const last = pl.segments[pl.segments.length - 1];
            const edge = last && last.pdt !== null ? last.pdt + last.duration * 1000 : Date.now();
            pl.hasAdSegments = pl.segments.some((s) => s.ad);
            // A declared ad that has not finished by the playlist's live edge means one is running or imminent.
            pl.adUpcoming = pl.cueOut || pl.adRanges.some((r) => r.end > edge + 250);
            pl.tailIsAd = !!last && last.ad;
            pl.adSignal = pl.hasAdSegments || pl.adUpcoming;
            // ELAPSED-SECS is the first segment's position in the broadcast, which is also its position in
            // the broadcast's recording; this ties the two timelines together.
            const first = pl.segments[0];
            if (first && first.pdt !== null && isFinite(pl.elapsed)) {
                const anchor = first.pdt - pl.elapsed * 1000;
                if (pl.hasAdSegments) pl.adAnchor = anchor;
                else pl.elapsedAnchor = anchor;
            }
            return pl;
        }
        // Ad playlists carry the same timing (exact in live tests, with a rare one-segment slip), which
        // matters when the player joins during a commercial or the broadcast restarted during one: use
        // it once two in a row agree, unless an ad-free playlist already provided the same timeline.
        function noteAnchor(ch, pl) {
            if (!ch) return;
            if (pl.elapsedAnchor !== null) {
                ch.elapsedAnchor = pl.elapsedAnchor;
                return;
            }
            if (pl.adAnchor === null) return;
            const agrees = ch.adAnchor !== null && Math.abs(pl.adAnchor - ch.adAnchor) < 50;
            if (agrees && (ch.elapsedAnchor === null || Math.abs(pl.adAnchor - ch.elapsedAnchor) > 3000)) ch.elapsedAnchor = pl.adAnchor;
            ch.adAnchor = pl.adAnchor;
        }

        // ---------- channel + backup session management ----------
        function getChannel(name) {
            let ch = channels.get(name);
            if (!ch) {
                ch = {
                    name, usherUrl: '', masterLoadedAt: 0, sessions: [], failures: new Map(), sessionCounter: 0,
                    probing: null, lastProbeAt: 0, lastWaveAt: 0, lastPrewarmAt: 0,
                    breakActive: false, breakStartedAt: 0, breakInfo: '', noFeedLogged: false,
                    lastWinner: '', loggedSource: '', mainAdEndsAt: 0, mainPod: {}, gen: 0, usherRank: 0, noMoreWaves: false,
                    elapsedAnchor: null, adAnchor: null, rec: null, broadcastId: '',
                };
                channels.set(name, ch);
            }
            return ch;
        }
        function sessionByKey(ch, key) {
            return ch.sessions.find((s) => s.key === key) || null;
        }

        async function getAccessToken(login, cand, deviceId, vodId) {
            const variables = vodId
                ? { isLive: false, login: '', isVod: true, vodID: vodId, playerType: cand.playerType, platform: cand.platform }
                : { isLive: true, login, isVod: false, vodID: '', playerType: cand.playerType, platform: cand.platform };
            const headers = { 'Client-ID': CONFIG.clientId, 'X-Device-Id': deviceId, 'Content-Type': 'text/plain;charset=UTF-8' };
            if (clientVersion) headers['Client-Version'] = clientVersion;
            const bodies = [
                { operationName: 'PlaybackAccessToken', variables, extensions: { persistedQuery: { version: 1, sha256Hash: CONFIG.accessTokenHash } } },
                { operationName: 'PlaybackAccessToken_Template', query: ACCESS_TOKEN_QUERY, variables },
            ];
            let lastError = '';
            for (const body of bodies) {
                // Signed out on purpose: no cookies, no Authorization. A signed-in token would inherit
                // your account's ad break; a fresh signed-out viewer has its own, independent ad schedule.
                const res = await fetchWithTimeout('https://gql.twitch.tv/gql', {
                    method: 'POST', headers, body: JSON.stringify(body), credentials: 'omit',
                }, CONFIG.requestTimeoutMs);
                let json = null;
                try { json = await res.json(); } catch (e) { json = null; }
                const token = json && json.data && (vodId ? json.data.videoPlaybackAccessToken : json.data.streamPlaybackAccessToken);
                if (res.ok && token && token.value && token.signature) return token;
                lastError = 'HTTP ' + res.status + ' ' + JSON.stringify((json && json.errors) || json).slice(0, 160);
            }
            throw new Error('access token: ' + lastError);
        }

        async function openSession(ch, cand) {
            const session = {
                key: cand.id + '#' + (++ch.sessionCounter), cand, channel: ch.name, createdAt: Date.now(), variants: [],
                status: 'unknown', adEta: 0, checkedAt: 0, pl: null, variant: null, error: '', pod: {},
            };
            try {
                const token = await getAccessToken(ch.name, cand, randomId(32));
                const usher = new URL(ch.usherUrl);
                usher.searchParams.set('sig', token.signature);
                usher.searchParams.set('token', token.value);
                usher.searchParams.set('p', String(Math.floor(Math.random() * 1e7)));
                usher.searchParams.set('player_type', cand.playerType);
                usher.searchParams.set('platform', cand.platform);
                // Each backup is its own playback session, never the page's.
                if (usher.searchParams.has('play_session_id')) usher.searchParams.set('play_session_id', randomHex(32));
                const res = await fetchWithTimeout(usher.href, { credentials: 'omit' }, CONFIG.requestTimeoutMs);
                if (res.status !== 200) throw new Error('usher HTTP ' + res.status);
                session.variants = parseMaster(await res.text()).filter((v) => v.height > 0);
                if (!session.variants.length) throw new Error('no video variants');
                stats.sessionsOpened++;
            } catch (e) {
                session.status = 'error';
                session.error = e && e.message ? e.message : String(e);
            }
            return session;
        }

        function pickVariant(variants, target) {
            let best = null;
            let bestScore = Infinity;
            for (const v of variants) {
                let score;
                if (target && target.height) {
                    const dh = v.height - target.height;
                    score = (codecFamily(v.codecs) === codecFamily(target.codecs) ? 0 : 5000) +
                        (dh > 0 ? dh * 1.5 : -dh) + Math.abs(v.fps - target.fps) * 2;
                } else {
                    score = -v.bandwidth;
                }
                if (score < bestScore) { bestScore = score; best = v; }
            }
            return best;
        }
        function qualityGap(session, target) {
            const v = session.variant || pickVariant(session.variants, target);
            if (!v || !target || !target.height) return 0;
            return Math.abs(v.height - target.height) + Math.abs(v.fps - target.fps) / 10;
        }

        // When will this playlist's ad pod be over? Ad ranges are on the stream's timestamp timeline,
        // so measure what is left from the playlist's live edge. Twitch announces a pod one ad at a
        // time, but the first ad (POD-POSITION 0) carries the whole pod's length; `memo` keeps that
        // pod end across polls once the first ad has scrolled out of the playlist.
        function adRemainingMs(pl, memo) {
            const last = pl.segments[pl.segments.length - 1];
            if (!last || last.pdt === null) return 0;
            const edge = last.pdt + last.duration * 1000;
            let end = 0;
            for (const r of pl.adRanges) {
                end = Math.max(end, r.end);
                if (memo && r.pos === 0 && r.podDuration > 0) memo.podEnd = Math.max(memo.podEnd || 0, r.start + r.podDuration * 1000);
            }
            if (memo && memo.podEnd) end = Math.max(end, memo.podEnd);
            return Math.max(0, end - edge);
        }

        async function checkSession(session, target) {
            const v = pickVariant(session.variants, target);
            if (!v) { session.status = 'error'; session.error = 'no variant'; return; }
            const res = await fetchWithTimeout(v.url, { credentials: 'omit' }, CONFIG.requestTimeoutMs);
            if (res.status !== 200) {
                session.status = 'error';
                session.error = 'playlist HTTP ' + res.status;
                return;
            }
            const pl = parseMedia(await res.text());
            session.pl = pl;
            session.variant = v;
            session.checkedAt = Date.now();
            if (channels.has(session.channel)) noteAnchor(channels.get(session.channel), pl);
            if (pl.segments.length > 0 && !pl.tailIsAd && !pl.adUpcoming) {
                session.status = 'clean';
                session.adEta = 0;
                session.pod = {};
            } else {
                session.status = 'ads';
                const remaining = adRemainingMs(pl, session.pod);
                // Unknown remaining time (next ad of the pod not announced yet): look again soon.
                session.adEta = Date.now() + (remaining > 0 ? remaining : CONFIG.reprobeIntervalMs);
            }
        }

        function earliestAdEta(ch) {
            let eta = 0;
            for (const s of ch.sessions) {
                if (s.status === 'ads' && s.adEta && (!eta || s.adEta < eta)) eta = s.adEta;
            }
            return eta;
        }

        // Opens backup sessions for candidates that have none, re-checks sessions whose ad may be
        // over, and - when every session is stuck in a long ad - opens a fresh wave, since every new
        // session gets its own (often shorter) ad. Sessions in an ad are kept: their ad ends on its own.
        function probe(ch, target) {
            if (ch.probing) return ch.probing;
            if (Date.now() - ch.lastProbeAt < CONFIG.reprobeIntervalMs) return Promise.resolve();
            ch.lastProbeAt = Date.now();
            ch.probing = (async () => {
                const now = Date.now();
                ch.sessions = ch.sessions.filter((s) => s.status !== 'error' && now - s.createdAt < CONFIG.sessionMaxAgeMs);
                const jobs = [];
                const openAndCheck = async (cand) => {
                    const fail = ch.failures.get(cand.id);
                    if (fail && fail.until > Date.now()) return;
                    const s = await openSession(ch, cand);
                    if (s.status !== 'error') {
                        try { await checkSession(s, target); } catch (e) { s.status = 'error'; s.error = e.message || String(e); }
                    }
                    if (s.status === 'error') {
                        const count = (fail ? fail.count : 0) + 1;
                        // Back off from candidates Twitch keeps refusing (e.g. a retired player type).
                        ch.failures.set(cand.id, { count, until: Date.now() + Math.min(300000, 15000 * count) });
                        debug(cand.id + ' failed: ' + s.error);
                    } else {
                        ch.failures.delete(cand.id);
                        ch.sessions.push(s);
                    }
                };
                for (const s of ch.sessions) {
                    if (s.status === 'ads' && s.adEta > now + 1000) continue;
                    jobs.push((async () => {
                        try { await checkSession(s, target); } catch (e) { s.status = 'error'; s.error = e.message || String(e); }
                        // An expired backup (e.g. pre-opened long ago) is replaced right away.
                        if (s.status === 'error' && !ch.sessions.some((o) => o !== s && o.cand === s.cand && o.status !== 'error')) await openAndCheck(s.cand);
                    })());
                }
                const eta = earliestAdEta(ch);
                const allStuck = ch.sessions.length > 0 && ch.sessions.every((s) => s.status === 'ads') && (!eta || eta - now > CONFIG.newWaveIfAdLongerMs);
                const newWave = ch.breakActive && !ch.noMoreWaves && allStuck && now - ch.lastWaveAt > CONFIG.waveIntervalMs && ch.sessions.length < CONFIG.maxSessions;
                let opened = 0;
                for (const cand of CONFIG.candidates) {
                    const fail = ch.failures.get(cand.id);
                    if (fail && fail.until > now) continue;
                    if (!newWave && ch.sessions.some((s) => s.cand.id === cand.id)) continue;
                    opened++;
                    jobs.push(openAndCheck(cand));
                }
                if (opened) ch.lastWaveAt = now;
                if (newWave) debug('Every backup is in an ad for a while - opening ' + opened + ' fresh sessions');
                await Promise.allSettled(jobs);
                if (newWave && eta) {
                    // If every fresh session got an ad that ends no sooner than the ones already open, more
                    // sessions cannot help for the rest of this break - wait for the current ads to end instead.
                    // (When the streamer runs a commercial every viewer gets the same ad ending at the same
                    // moment; on some channels every new viewer gets a full-length ad of their own.)
                    const fresh = ch.sessions.filter((s) => s.createdAt >= now && s.status !== 'error');
                    let freshEta = 0;
                    for (const s of fresh) if (s.status === 'ads' && s.adEta && (!freshEta || s.adEta < freshEta)) freshEta = s.adEta;
                    if (fresh.length && fresh.every((s) => s.status === 'ads') && freshEta && freshEta >= eta - 5000) {
                        ch.noMoreWaves = true;
                        const left = Math.max(0, Math.round((eta - Date.now()) / 1000));
                        const fallback = ch.rec && ch.rec.state === 'ready' ? 'showing the stream from its recording' : 'keeping it covered';
                        if (!ch.mainAdEndsAt || Math.abs(freshEta - ch.mainAdEndsAt) < 8000) {
                            log('Every viewer gets the same ad right now (the streamer is running a commercial) - ' + fallback + ' until it ends in ~' + left + 's.');
                        } else {
                            log('New viewers get a full-length ad too, so opening more sessions will not help - ' + fallback + ' until the first backup is clean in ~' + left + 's.');
                        }
                    }
                }
                // Keep the pool bounded: drop the sessions whose ad ends last.
                ch.sessions = ch.sessions.filter((s) => s.status !== 'error');
                if (ch.sessions.length > CONFIG.maxSessions) {
                    ch.sessions.sort((a, b) => (a.status === 'clean' ? 0 : a.adEta || Infinity) - (b.status === 'clean' ? 0 : b.adEta || Infinity));
                    ch.sessions.length = CONFIG.maxSessions;
                }
                if (CONFIG.debug) {
                    const t = Date.now();
                    debug('Backups for ' + ch.name + ': ' + ch.sessions.map((s) => s.key + '=' + s.status +
                        (s.status === 'ads' && s.adEta ? '(' + Math.max(0, Math.round((s.adEta - t) / 1000)) + 's)' : '') +
                        (s.variant ? '@' + s.variant.name : '')).join(', '));
                }
            })().finally(() => { ch.probing = null; });
            return ch.probing;
        }

        function prewarm(ch, target) {
            const now = Date.now();
            if (CONFIG.recordingFallback && ch.usherUrl && !ch.breakActive && now - ch.masterLoadedAt >= CONFIG.prewarmDelayMs) loadRecording(ch);
            if (!CONFIG.prewarm || ch.breakActive || !ch.usherUrl || now - ch.masterLoadedAt < CONFIG.prewarmDelayMs) return;
            if (now - ch.lastPrewarmAt < CONFIG.sessionMaxAgeMs && ch.sessions.length) return;
            if (now - ch.lastPrewarmAt < 60000) return;
            ch.lastPrewarmAt = now;
            debug('Pre-opening backup sessions for ' + ch.name + ' so they are ready before the next ad break');
            probe(ch, target);
        }

        function bestCleanSession(ch, target, current) {
            let best = null;
            let bestScore = Infinity;
            for (const s of ch.sessions) {
                if (s.status !== 'clean' || Date.now() - s.checkedAt > 15000) continue;
                let score = qualityGap(s, target) * 10 + CONFIG.candidates.indexOf(s.cand);
                if (s === current) score -= 5;
                if (s.cand.id === ch.lastWinner) score -= 1;
                if (score < bestScore) { bestScore = score; best = s; }
            }
            return best;
        }

        function hasNewCleanSegments(pl, lastPdt) {
            return !!pl && pl.segments.some((s) => !s.ad && s.pdt !== null && (lastPdt === null || s.pdt > lastPdt + 500));
        }

        async function pickBackup(ch, st) {
            const target = st.target;
            const lastPdt = lastWindowPdt(st);
            const current = st.source && st.source !== 'main' && st.source !== 'none' ? sessionByKey(ch, st.source) : null;
            if (current && current.status === 'clean') {
                try { await checkSession(current, target); } catch (e) { current.status = 'error'; }
                if (current.status === 'clean' || (current.status === 'ads' && hasNewCleanSegments(current.pl, lastPdt))) {
                    if (qualityGap(current, target) > 0 && Date.now() - ch.lastProbeAt > CONFIG.upgradeProbeIntervalMs) {
                        probe(ch, target);
                    }
                    const better = bestCleanSession(ch, target, current);
                    if (better && better !== current) {
                        try { await checkSession(better, target); } catch (e) { better.status = 'error'; }
                        if (better.status === 'clean') return better;
                    }
                    return current;
                }
            }
            let best = bestCleanSession(ch, target, null);
            if (best) {
                try { await checkSession(best, target); } catch (e) { best.status = 'error'; }
                if (best.status === 'clean') return best;
            }
            const pending = probe(ch, target);
            const firstPolls = Date.now() - ch.breakStartedAt < CONFIG.firstProbeWaitMs + 2000;
            if (firstPolls || st.window.length === 0) {
                await Promise.race([pending, sleep(CONFIG.firstProbeWaitMs)]);
            }
            best = bestCleanSession(ch, target, null);
            return best;
        }

        // ---------- the broadcast's recording (in-progress VOD) ----------
        // Twitch records the broadcast while it is live and serves the recording without ads, about one
        // segment (2-12 s) behind the live stream. Its segments are positioned on the same "seconds since
        // the broadcast started" timeline the live playlists carry, so they line up exactly.
        function loadRecording(ch) {
            const now = Date.now();
            const rec = ch.rec || (ch.rec = { state: 'none', id: '', streamId: '', variants: [], loadedAt: 0, retryAt: 0, loading: null, playlists: new Map(), error: '' });
            if (rec.loading) return rec.loading;
            // The streamer restarted the broadcast: that starts a new recording.
            if (rec.streamId && ch.broadcastId && rec.streamId !== ch.broadcastId) {
                rec.state = 'none';
                rec.retryAt = 0;
            }
            if ((rec.state === 'ready' && now - rec.loadedAt < 600000) || now < rec.retryAt) return Promise.resolve();
            rec.loading = (async () => {
                try {
                    const headers = { 'Client-ID': CONFIG.clientId, 'X-Device-Id': randomId(32), 'Content-Type': 'text/plain;charset=UTF-8' };
                    if (clientVersion) headers['Client-Version'] = clientVersion;
                    const query = 'query { user(login: ' + JSON.stringify(ch.name) + ') { stream { id } videos(first: 1, type: ARCHIVE, sort: TIME) { edges { node { id status } } } } }';
                    const res = await fetchWithTimeout('https://gql.twitch.tv/gql', { method: 'POST', headers, body: JSON.stringify({ query }), credentials: 'omit' }, CONFIG.requestTimeoutMs);
                    const json = await res.json();
                    const user = json && json.data && json.data.user;
                    const edge = user && user.videos && user.videos.edges && user.videos.edges[0];
                    const video = edge && edge.node;
                    if (!user || !user.stream) throw new Error('channel is not live');
                    if (!video || video.status !== 'RECORDING') throw new Error('the channel does not save its broadcasts');
                    const token = await getAccessToken(ch.name, { playerType: 'site', platform: 'web' }, randomId(32), video.id);
                    const usher = new URL('https://usher.ttvnw.net/vod/' + encodeURIComponent(video.id) + '.m3u8');
                    usher.searchParams.set('sig', token.signature);
                    usher.searchParams.set('token', token.value);
                    usher.searchParams.set('allow_source', 'true');
                    usher.searchParams.set('playlist_include_framerate', 'true');
                    usher.searchParams.set('p', String(Math.floor(Math.random() * 1e7)));
                    const mres = await fetchWithTimeout(usher.href, { credentials: 'omit' }, CONFIG.requestTimeoutMs);
                    if (mres.status !== 200) throw new Error('the recording is not public (HTTP ' + mres.status + ')');
                    const variants = parseMaster(await mres.text()).filter((v) => v.height > 0);
                    if (!variants.length) throw new Error('the recording has no video');
                    const owner = /_(\d+)_\d+\//.exec(variants[0].url);
                    if (owner && user.stream.id && owner[1] !== String(user.stream.id)) throw new Error('the newest recording is from an earlier broadcast');
                    Object.assign(rec, { state: 'ready', id: video.id, streamId: String(user.stream.id || ''), variants, loadedAt: Date.now(), error: '' });
                    rec.playlists.clear();
                    debug('Found the live recording of ' + ch.name + ' (video ' + video.id + ') - it can stand in during commercials');
                } catch (e) {
                    Object.assign(rec, { state: 'unavailable', error: e && e.message ? e.message : String(e), retryAt: Date.now() + 120000 });
                    debug('No usable recording of ' + ch.name + ': ' + rec.error);
                }
            })().finally(() => { rec.loading = null; });
            return rec.loading;
        }
        function parseRecording(text, base, anchor) {
            const segs = [];
            let t = 0;
            let dur = 0;
            let map = null;
            let ended = false;
            for (const raw of text.split(/\r?\n/)) {
                const line = raw.trim();
                if (!line) continue;
                if (line.startsWith('#EXTINF:')) dur = parseFloat(line.slice(8)) || 0;
                else if (line.startsWith('#EXT-X-MAP:')) map = line.replace(/URI="([^"]+)"/, (m, u) => 'URI="' + new URL(u, base).href + '"');
                else if (line === '#EXT-X-ENDLIST') ended = true;
                else if (line.charAt(0) !== '#') {
                    segs.push({
                        seq: -1, uri: new URL(line, base).href, duration: dur, extinf: '#EXTINF:' + dur.toFixed(3) + ',live',
                        title: 'live', pdt: anchor + t * 1000, map, disc: false, extra: [], ad: false,
                    });
                    t += dur;
                }
            }
            return { segs: segs.slice(-12), endPdt: anchor + t * 1000, ended };
        }
        // The newest part of the recording for this playlist's quality, mapped onto the live timeline.
        async function recordingSegments(ch, st) {
            const rec = ch.rec;
            if (!rec || rec.state !== 'ready' || ch.elapsedAnchor === null) return null;
            const v = pickVariant(rec.variants, st.target);
            if (!v) return null;
            let entry = rec.playlists.get(v.url);
            if (!entry) {
                entry = { at: 0, data: null, pending: null };
                rec.playlists.set(v.url, entry);
            }
            if (!entry.pending && Date.now() - entry.at > 1500) {
                entry.pending = (async () => {
                    try {
                        const res = await fetchWithTimeout(v.url, { credentials: 'omit' }, CONFIG.requestTimeoutMs);
                        if (res.status !== 200) throw new Error('HTTP ' + res.status);
                        const data = parseRecording(await res.text(), v.url, ch.elapsedAnchor);
                        // Sanity check: the recording's end must sit right behind the live edge.
                        const behind = Date.now() - data.endPdt;
                        if (data.ended || behind < -15000 || behind > 90000) {
                            // Most likely a restarted broadcast (new recording): look it up again.
                            if (rec === ch.rec && rec.state === 'ready') Object.assign(rec, { state: 'none', retryAt: Date.now() + (data.ended ? 5000 : 30000) });
                            throw new Error(data.ended ? 'the recording has ended' : 'recording does not line up with the live stream (' + Math.round(behind / 1000) + 's)');
                        }
                        entry.data = data;
                    } catch (e) {
                        entry.data = null;
                        debug('Recording of ' + ch.name + ' not usable right now: ' + (e && e.message ? e.message : e));
                    }
                    entry.at = Date.now();
                })().finally(() => { entry.pending = null; });
            }
            if (entry.pending) await entry.pending;
            return entry.data ? entry.data.segs : null;
        }
        // No live feed without the ad: continue the stream from its recording. Returns true while the
        // recording is feeding the player; false means it is not (yet) usable and the covered hold applies.
        async function serveRecording(ch, st, mainPl, current) {
            if (!ch.rec || ch.rec.state !== 'ready') {
                loadRecording(ch);
                return false;
            }
            const segs = await recordingSegments(ch, st);
            if (segs) {
                const before = st.window.length ? st.window[st.window.length - 1] : null;
                if (appendSegments(st, segs, 'recording', mainPl)) {
                    st.recordingAt = Date.now();
                    if (st.source !== 'recording' && st.window[st.window.length - 1].src === 'recording') {
                        stats.feedSwitches++;
                        const first = st.window.find((e) => e.src === 'recording' && (!before || e.vseq > before.vseq));
                        if (current && ch.loggedSource !== 'recording') {
                            ch.loggedSource = 'recording';
                            log('No live feed without the ad - showing the stream from its recording instead' +
                                (first ? ' (~' + Math.max(1, Math.round((Date.now() - first.pdt) / 1000)) + 's behind live)' : '') + '.');
                        }
                        st.source = 'recording';
                    }
                }
            }
            const tail = st.window[st.window.length - 1];
            // Recording segments are 10 s long, so there is not something new on every poll.
            return !!tail && tail.src === 'recording' && Date.now() - (st.recordingAt || 0) < 25000;
        }
        // A live feed is clean again (the break is over, or a backup's ad ended first), but the recording
        // is a few seconds behind the point where that feed's clean part starts. Keep playing the
        // recording until it gets there so no stream time is skipped. Returns true while waiting.
        async function fillRejoinFromRecording(ch, st, main, feed) {
            let lastAd = -1;
            feed.forEach((s, i) => { if (s.ad) lastAd = i; });
            const rejoin = feed.slice(lastAd + 1).find((s) => !s.ad && s.pdt !== null);
            const missing = () => {
                const real = lastRealEntry(st);
                return !!real && real.pdt !== null && rejoin.pdt - (real.pdt + real.duration * 1000) > 1000;
            };
            if (!rejoin || !missing()) return false;
            if (!st.rejoinSince) st.rejoinSince = Date.now();
            const segs = await recordingSegments(ch, st);
            if (segs) appendSegments(st, segs.filter((s) => s.pdt < rejoin.pdt - 1000), 'recording', main);
            return missing() && Date.now() - st.rejoinSince < CONFIG.recordingRejoinWaitMs;
        }

        // ---------- the served playlist ("window") ----------
        function getState(key) {
            let st = states.get(key);
            if (!st) {
                const meta = variantsByUrl.get(key);
                st = {
                    key, channel: meta ? meta.channel : '', target: meta ? meta.variant : null,
                    window: [], discSeq: 0, synth: false, source: 'main', sourceLength: 15, advertisedSeq: 0,
                    heldUris: new Set(), polledAt: 0, holdStartedAt: 0, holdServedMs: 0,
                };
                states.set(key, st);
                if (states.size > 40) states.delete(states.keys().next().value);
            }
            return st;
        }
        // The newest real stream segment served (covered-hold entries carry made-up times).
        function lastRealEntry(st) {
            for (let i = st.window.length - 1; i >= 0; i--) {
                if (!st.window[i].hold) return st.window[i];
            }
            return null;
        }
        function lastWindowPdt(st) {
            const e = lastRealEntry(st);
            return e ? e.pdt : null;
        }
        // Whether a segment continues the stream past what was already served. Live feeds share segment
        // boundaries; the recording's 10 s segments do not, so next to them a segment counts as new
        // when most of it is (at most half a segment is repeated or skipped at the switch).
        function isNewSegment(st, seg, src) {
            const real = lastRealEntry(st);
            if (!real || real.pdt === null) return true;
            if (src === 'recording' || real.src === 'recording') {
                return seg.pdt + seg.duration * 1000 - (real.pdt + real.duration * 1000) > seg.duration * 500;
            }
            return seg.pdt > real.pdt + 500;
        }
        function outPdtOf(entry) {
            if (!entry) return null;
            return entry.outPdt !== undefined && entry.outPdt !== null ? entry.outPdt : entry.pdt;
        }
        function trimWindow(st) {
            const max = Math.min(CONFIG.maxWindowSegments, Math.max(6, st.sourceLength));
            while (st.window.length > max) {
                const removed = st.window.shift();
                if (removed.disc) st.discSeq++;
            }
        }
        function mirrorMain(st, pl) {
            st.window = pl.segments.map((s) => ({
                vseq: s.seq, uri: s.uri, extinf: s.extinf, pdt: s.pdt, duration: s.duration,
                map: s.map, disc: s.disc, extra: s.extra, src: 'main',
            }));
            st.discSeq = pl.discontinuitySequence;
        }
        // Where the main session's numbering puts a given moment; only used to pick the first number
        // when nothing has been served yet (e.g. a preroll right at stream start).
        function mainSeqAt(mainPl, pdt) {
            const segs = mainPl.segments;
            for (let i = segs.length - 1; i >= 0; i--) {
                const a = segs[i];
                if (a.pdt === null) continue;
                return a.seq + Math.round((pdt - a.pdt) / ((a.duration || 2) * 1000));
            }
            return null;
        }
        // The playlist the player used most recently for the same channel, other than this one.
        function peerState(st) {
            let best = null;
            for (const o of states.values()) {
                if (o === st || o.channel !== st.channel || !o.window.length || Date.now() - o.polledAt > 30000) continue;
                if (!best || o.polledAt > best.polledAt) best = o;
            }
            return best;
        }
        // Once a recording has stood in, the served numbers no longer follow Twitch's (one number per
        // 10 s recording segment instead of per 2 s). A playlist the player switches to (another quality)
        // is numbered like the one it was using, by matching segments, so it continues where it left off.
        function peerSeqFor(st, list) {
            const peer = peerState(st);
            if (!peer) return null;
            for (let i = list.length - 1; i >= 0; i--) {
                const s = list[i];
                for (let j = peer.window.length - 1; j >= 0; j--) {
                    const e = peer.window[j];
                    if (!e.hold && e.pdt !== null && Math.abs(e.pdt - s.pdt) < 500 && Math.abs(e.duration - s.duration) < 1) return e.vseq - i;
                }
            }
            return null;
        }
        function appendSegments(st, segs, src, mainPl) {
            let added = 0;
            let list = segs.filter((seg) => !seg.ad && seg.pdt !== null);
            const tail = st.window[st.window.length - 1];
            if (tail && tail.hold) {
                // Coming out of a covered hold: what the ad covered is gone anyway, so rejoin close
                // to the live edge instead of replaying the whole playlist.
                list = list.filter((seg) => isNewSegment(st, seg, src)).slice(-(src === 'recording' ? CONFIG.recordingStartSegments : CONFIG.resumeSegments));
            }
            const peerBase = tail ? null : peerSeqFor(st, list);
            for (let i = 0; i < list.length; i++) {
                const seg = list[i];
                const last = st.window[st.window.length - 1];
                if (!isNewSegment(st, seg, src)) continue;
                // HLS numbers segments implicitly (MEDIA-SEQUENCE + position), so the served numbers must
                // stay contiguous; skipped time is signalled with a discontinuity instead.
                let vseq;
                if (last) {
                    vseq = last.vseq + 1;
                } else {
                    vseq = peerBase !== null ? peerBase + i : src === 'main' ? seg.seq : mainSeqAt(mainPl, seg.pdt);
                    if (vseq === null || vseq < 0) vseq = seg.seq;
                    vseq = Math.max(vseq, st.advertisedSeq);
                }
                const gap = !!last && seg.pdt - last.pdt > (last.duration * 1000) * 1.5 + 250;
                const disc = !!last && (last.src !== src || last.map !== seg.map || seg.disc || gap);
                if (last && last.hold) {
                    resumeUris.add(seg.uri);
                    if (resumeUris.size > 50) resumeUris.delete(resumeUris.values().next().value);
                }
                // A recording segment may start a little before the last one served ends; the timestamps
                // the player sees still have to keep increasing.
                const prevOut = outPdtOf(last);
                st.window.push({
                    vseq, uri: seg.uri, extinf: seg.extinf, pdt: seg.pdt, duration: seg.duration,
                    map: seg.map, disc, extra: seg.extra, src, outPdt: prevOut === null ? seg.pdt : Math.max(seg.pdt, prevOut + 1),
                });
                added++;
                if (src === 'recording') stats.recordingSegmentsServed++;
                else if (src !== 'main') stats.backupSegmentsServed++;
            }
            trimWindow(st);
            return added;
        }
        // No clean feed exists yet: keep the player moving with the ad from your own session (the page
        // covers and mutes it) instead of an empty playlist, which makes the player give up on the stream.
        // The segments are relabelled as plain stream segments so the player shows no ad UI, and get
        // timestamps just after the last real one so the stream's own timeline stays in order.
        function appendHold(st, mainPl) {
            const ads = mainPl.segments.filter((s) => s.ad);
            if (!ads.length) return 0;
            const tail = st.window[st.window.length - 1];
            const now = Date.now();
            if (!tail || !tail.hold) { st.holdStartedAt = now; st.holdServedMs = 0; }
            let list;
            if (tail && tail.hold) {
                let lastHeld = -1;
                ads.forEach((s, i) => { if (st.heldUris.has(segId(s))) lastHeld = i; });
                list = lastHeld === -1 ? ads.slice(-1) : ads.slice(lastHeld + 1);
            } else {
                list = ads.filter((s) => !st.heldUris.has(segId(s))).slice(-CONFIG.holdStartSegments);
            }
            let added = 0;
            for (const seg of list) {
                // Twitch sometimes publishes the rest of an ad pod in one go. Passing it all on would park
                // half a minute of ad in the player's buffer, delaying the return to live (and outlasting
                // the cover); whatever is not served by the time the stream is back is simply skipped.
                if (st.holdServedMs > 0 && st.holdServedMs + seg.duration * 1000 > now - st.holdStartedAt + CONFIG.holdLeadMs) break;
                const last = st.window[st.window.length - 1];
                const peer = last ? null : peerState(st);
                st.window.push({
                    vseq: last ? last.vseq + 1 : Math.max(peer ? peer.window[peer.window.length - 1].vseq + 1 : seg.seq, st.advertisedSeq),
                    uri: seg.uri,
                    extinf: '#EXTINF:' + seg.duration.toFixed(3) + ',live',
                    pdt: last && outPdtOf(last) !== null ? outPdtOf(last) + 1 : Math.min(seg.pdt === null ? now : seg.pdt, now) - 60000,
                    duration: seg.duration,
                    map: seg.map,
                    disc: !!last && (!last.hold || last.map !== seg.map || seg.disc),
                    extra: [], src: 'hold', hold: true,
                });
                st.holdServedMs += seg.duration * 1000;
                st.heldUris.add(segId(seg));
                hiddenUris.add(seg.uri);
                if (st.heldUris.size > 300) st.heldUris.delete(st.heldUris.values().next().value);
                if (hiddenUris.size > 600) hiddenUris.delete(hiddenUris.values().next().value);
                stats.adSegmentsHidden++;
                added++;
            }
            trimWindow(st);
            return added;
        }
        function render(st, mainPl, includePrefetch) {
            const out = ['#EXTM3U', '#EXT-X-VERSION:' + Math.max(3, mainPl.version)];
            let td = mainPl.targetDuration;
            for (const s of st.window) td = Math.max(td, Math.ceil(s.duration));
            out.push('#EXT-X-TARGETDURATION:' + td);
            const mediaSeq = st.window.length ? st.window[0].vseq : Math.max(0, mainPl.mediaSequence, st.advertisedSeq);
            st.advertisedSeq = Math.max(st.advertisedSeq, mediaSeq);
            out.push('#EXT-X-MEDIA-SEQUENCE:' + mediaSeq);
            if (st.discSeq) out.push('#EXT-X-DISCONTINUITY-SEQUENCE:' + st.discSeq);
            for (const h of mainPl.header) {
                if (!/^#EXT-X-(START|TWITCH-LIVE-SEQUENCE|PLAYLIST-TYPE)/.test(h)) out.push(h);
            }
            for (const d of mainPl.dateranges) {
                if (isAdDateRange(d)) continue;
                const start = Date.parse((/START-DATE="([^"]+)"/.exec(d) || [])[1]);
                if (!isNaN(start) && mainPl.adRanges.some((r) => start >= r.start - 1000 && start < r.end)) continue;
                out.push(d);
            }
            let prevMap = null;
            for (const s of st.window) {
                if (s.disc) out.push('#EXT-X-DISCONTINUITY');
                if (s.map && s.map !== prevMap) { out.push(s.map); prevMap = s.map; }
                if (outPdtOf(s) !== null) out.push('#EXT-X-PROGRAM-DATE-TIME:' + new Date(outPdtOf(s)).toISOString());
                for (const e of s.extra) out.push(e);
                out.push(s.extinf);
                out.push(s.uri);
            }
            if (includePrefetch) for (const p of mainPl.prefetch) out.push(p);
            return out.join('\n') + '\n';
        }

        // ---------- ad break lifecycle ----------
        // Twitch can run a second, hidden player next to the visible one (a 360p/160p-only master loaded
        // just before an ad break), and a reloaded player may poll its old playlists for a moment. Only the
        // visible player's playlist drives the break state and the cover: of the playlists polled in the
        // last few seconds, the one from the master with the best quality ladder, then the newest master.
        function isPrimary(ch, st) {
            if (!ch) return true;
            const now = Date.now();
            let best = null;
            let bestRank = null;
            for (const o of states.values()) {
                if (o.channel !== ch.name || (o !== st && now - o.polledAt > 6000)) continue;
                const m = variantsByUrl.get(o.key) || {};
                const rank = [m.rank || 0, m.gen || 0, o.polledAt || 0];
                if (!best || rank[0] > bestRank[0] || (rank[0] === bestRank[0] && (rank[1] > bestRank[1] || (rank[1] === bestRank[1] && rank[2] > bestRank[2])))) {
                    best = o;
                    bestRank = rank;
                }
            }
            return !best || best === st;
        }
        function startBreak(ch, mainPl) {
            if (ch.breakActive) return;
            ch.breakActive = true;
            ch.breakStartedAt = Date.now();
            ch.noFeedLogged = false;
            ch.noMoreWaves = false;
            stats.breaks++;
            const r = mainPl.adRanges.find((x) => x.podDuration > 0) || mainPl.adRanges[0];
            ch.breakInfo = r && r.roll ? r.roll.toLowerCase() + (r.podDuration ? ', ~' + Math.round(r.podDuration) + 's' : '') : '';
            log('Ad break detected on ' + ch.name + (ch.breakInfo ? ' (' + ch.breakInfo + ')' : '') + ' - blocking it and looking for a clean feed of the stream...');
        }
        function endBreak(ch, st) {
            if (!ch.breakActive) return;
            ch.breakActive = false;
            const secs = Math.round((Date.now() - ch.breakStartedAt) / 1000);
            log('Ad break on ' + ch.name + ' is over after ' + secs + 's - back on your own stream session.');
            ch.loggedSource = '';
            ch.mainAdEndsAt = 0;
            ch.mainPod = {};
            ch.noMoreWaves = false;
            publishState(ch, st);
        }

        // Main is live again, but its first post-ad segment can be ahead of what the backup has delivered
        // so far. Keep pulling from the backup briefly so no stream time is skipped. Returns true while
        // still waiting on the backup.
        async function fillRejoinGap(ch, st, main, fresh) {
            const session = sessionByKey(ch, st.source);
            let lastAd = -1;
            fresh.forEach((s, i) => { if (s.ad) lastAd = i; });
            const rejoin = fresh.slice(lastAd + 1).find((s) => !s.ad);
            const lastPdt = lastWindowPdt(st);
            if (!session || !rejoin || lastPdt === null) return false;
            const missing = () => rejoin.pdt - lastWindowPdt(st) > rejoin.duration * 1000 + 500;
            if (!missing()) return false;
            if (!st.rejoinSince) st.rejoinSince = Date.now();
            try { await checkSession(session, st.target); } catch (e) { return false; }
            if (session.pl) appendSegments(st, session.pl.segments.filter((s) => s.pdt !== null && s.pdt < rejoin.pdt - 500), st.source, main);
            return missing() && Date.now() - st.rejoinSince < 6000 && session.status !== 'error';
        }

        // A playlist the player stopped polling (e.g. it changed quality and comes back to this one later)
        // restarts from Twitch's own numbering. Continuing its old window would number the new segments
        // far behind the variant the player just left, and it would wait for numbers that never come.
        function resetStaleWindow(st) {
            if (!st.polledAt || Date.now() - st.polledAt < 20000) return;
            st.window = [];
            st.discSeq = 0;
            st.advertisedSeq = 0;
            st.synth = false;
            st.source = 'main';
            st.rejoinSince = 0;
            st.heldUris.clear();
        }

        async function processMedia(key, text) {
            const st = getState(key);
            resetStaleWindow(st);
            const main = parseMedia(text);
            if (main.endList || (!main.segments.length && !main.adSignal)) return text;
            st.sourceLength = main.segments.length || st.sourceLength;
            const ch = st.channel ? getChannel(st.channel) : null;
            st.polledAt = Date.now();
            const current = isPrimary(ch, st);
            // Break state, logs and the page overlay follow the player's current session only.
            const chs = current ? ch : null;
            noteAnchor(ch, main);

            // Normal playback: hand Twitch's playlist through untouched.
            if (!main.adSignal && !st.synth) {
                mirrorMain(st, main);
                if (chs && chs.breakActive) endBreak(chs, st);
                if (chs) prewarm(chs, st.target);
                return text;
            }
            st.synth = true;
            for (const s of main.segments) {
                if (s.ad && !seenAdUris.has(segId(s))) {
                    seenAdUris.add(segId(s));
                    stats.adSegmentsRemoved++;
                    if (seenAdUris.size > 2000) seenAdUris.delete(seenAdUris.values().next().value);
                }
            }

            const lastPdt = lastWindowPdt(st);
            const fresh = main.segments.filter((s) => s.pdt !== null && (lastPdt === null || s.pdt > lastPdt + 500));
            const mainLive = !main.tailIsAd && !main.adUpcoming;

            if (mainLive || !ch || !ch.usherUrl) {
                const rejoining = mainLive && ch && st.source !== 'main' && st.source !== 'none' &&
                    (st.source === 'recording' ? await fillRejoinFromRecording(ch, st, main, fresh) : await fillRejoinGap(ch, st, main, fresh));
                if (rejoining) {
                    if (chs) publishState(chs, st);
                    return render(st, main, false);
                }
                st.rejoinSince = 0;
                appendSegments(st, fresh, 'main', main);
                if (!mainLive && CONFIG.hideAdWhenNoCleanFeed) appendHold(st, main);
                if (st.source !== 'main' && mainLive) {
                    stats.feedSwitches++;
                    debug('Back on the main feed for ' + (ch ? ch.name : key));
                }
                if (mainLive) st.source = 'main';
                // Ad segments may still sit in the playlist history, but the live edge is clean again.
                if (chs && mainLive) { endBreak(chs, st); prewarm(chs, st.target); } else if (chs && main.adSignal) { startBreak(chs, main); publishState(chs, st); }
                const last = st.window[st.window.length - 1];
                const mainLast = main.segments[main.segments.length - 1];
                return render(st, main, mainLive && !!last && !!mainLast && last.uri === mainLast.uri);
            }

            if (chs) {
                startBreak(chs, main);
                const mainRemaining = adRemainingMs(main, chs.mainPod);
                if (mainRemaining > 0) chs.mainAdEndsAt = Date.now() + mainRemaining;
            }
            const firstAd = fresh.findIndex((s) => s.ad);
            appendSegments(st, firstAd === -1 ? fresh : fresh.slice(0, firstAd), 'main', main);

            const session = await pickBackup(ch, st);
            if (session && session.pl && st.source === 'recording' && await fillRejoinFromRecording(ch, st, main, session.pl.segments)) {
                ch.noFeedLogged = false;
            } else if (session && session.pl) {
                st.rejoinSince = 0;
                appendSegments(st, session.pl.segments, session.key, main);
                if (st.source !== session.key) {
                    stats.feedSwitches++;
                    ch.lastWinner = session.cand.id;
                    if (ch.loggedSource !== session.cand.id) {
                        ch.loggedSource = session.cand.id;
                        log('Playing a clean feed (' + session.cand.id + ', ' + (session.variant ? session.variant.name : '?') + ') while the ad runs on your session.');
                    }
                }
                st.source = session.key;
                ch.noFeedLogged = false;
            } else if (CONFIG.recordingFallback && await serveRecording(ch, st, main, current)) {
                ch.noFeedLogged = false;
                probe(ch, st.target);
            } else {
                if (st.source !== 'none' && !ch.noFeedLogged && current) {
                    ch.noFeedLogged = true;
                    log('Every feed has an ad right now - ' + (CONFIG.hideAdWhenNoCleanFeed
                        ? 'keeping the player going with the ad covered and muted'
                        : 'holding the stream') + ' until one is clean' +
                        (CONFIG.recordingFallback && ch.rec && ch.rec.state === 'ready' ? ' or the recording catches up' : '') + '...', 'warn');
                }
                ch.loggedSource = '';
                st.source = 'none';
                if (CONFIG.hideAdWhenNoCleanFeed) appendHold(st, main);
                probe(ch, st.target);
            }
            if (chs) publishState(chs, st);
            return render(st, main, false);
        }

        // ---------- fetch hook ----------
        async function onMaster(url, input, init) {
            const res = await realFetch(input, init);
            if (res.status !== 200) return res;
            const text = await res.text();
            try {
                const u = new URL(url);
                const m = /\/hls\/([^/]+)\.m3u8$/.exec(u.pathname);
                if (m) {
                    const name = decodeURIComponent(m[1]).toLowerCase();
                    const ch = getChannel(name);
                    const variants = parseMaster(text);
                    const rank = variants.reduce((m, v) => Math.max(m, v.height), 0);
                    const broadcast = /BROADCAST-ID="(\d+)"/.exec(text);
                    if (broadcast) ch.broadcastId = broadcast[1];
                    ch.gen++;
                    // Backups copy this request's parameters, so keep the full-quality player's one.
                    if (!ch.usherUrl || rank >= ch.usherRank || Date.now() - ch.masterLoadedAt > 600000) {
                        ch.usherUrl = url;
                        ch.usherRank = rank;
                        ch.masterLoadedAt = Date.now();
                    }
                    for (const v of variants) {
                        variantsByUrl.set(stripQuery(v.url), { channel: name, variant: v, gen: ch.gen, rank });
                    }
                    while (variantsByUrl.size > 200) variantsByUrl.delete(variantsByUrl.keys().next().value);
                    debug('Player loaded ' + name + ' (' + variants.map((v) => v.name).join(', ') + ')');
                }
            } catch (e) {
                log('Could not read the master playlist: ' + (e && e.message), 'warn');
            }
            return textResponse(text, res);
        }

        async function onMedia(key, input, init) {
            const res = await realFetch(input, init);
            if (res.status !== 200) return res;
            const text = await res.text();
            let out;
            try {
                out = await processMedia(key, text);
            } catch (e) {
                log('Playlist handling error: ' + (e && e.stack ? e.stack : e), 'warn');
                out = text;
            }
            if (out !== text) {
                const servedAds = parseMedia(out).segments.filter((s) => s.ad && !hiddenUris.has(s.uri)).length;
                if (servedAds) stats.adSegmentsServed += servedAds;
            }
            if (CONFIG.debugPlaylists) send({ type: 'playlist', key, at: Date.now(), raw: text, out: out === text ? '' : out });
            return textResponse(out, res);
        }

        self.fetch = function (input, init) {
            const url = urlOf(input);
            if (resumeUris.size && url && (resumeUris.has(url) || resumeUris.has(stripQuery(url)))) {
                // The player is fetching the first stream segment after a covered ad: tell the page,
                // which uncovers the video once playback is past the ad.
                resumeUris.clear();
                send({ type: 'resume', at: Date.now() });
            }
            if (url && url.indexOf('.m3u8') !== -1) {
                if (/^https:\/\/usher\.ttvnw\.net\/api\/(v\d+\/)?channel\/hls\//.test(url)) {
                    return onMaster(url, input, init);
                }
                const key = stripQuery(url);
                if (variantsByUrl.has(key)) {
                    return onMedia(key, input, init);
                }
            }
            return realFetch.apply(this, arguments);
        };
        debug('Worker hook installed');
    }
    // END workerMain

    // ------------------------------------------------------------------------------------
    // Page side
    // ------------------------------------------------------------------------------------
    const pageState = {
        version: VERSION,
        workers: 0,
        breakActive: false,
        source: 'main',
        hold: false,
        etaAt: 0,
        lastBreakEndedAt: 0,
        stats: {},
        recoveries: { gapJumps: 0, nudges: 0, reloads: 0 },
        events: [],
        playlists: [],
    };
    try {
        Object.defineProperty(window, '__twitchAdRecovery', { value: pageState, enumerable: false });
    } catch (e) {
        return;
    }

    function pageLog(msg, level) {
        pageState.events.push(new Date().toLocaleTimeString() + ' ' + msg);
        if (pageState.events.length > 200) pageState.events.shift();
        if (level === 'debug' && !CONFIG.debug) return;
        const fn = level === 'warn' ? console.warn : (level === 'debug' ? console.debug : console.info);
        fn.call(console, '%c' + TAG, 'color:#9147ff;font-weight:bold', msg);
    }

    const ports = new Set();
    let clientVersion = '';
    function broadcast(msg) {
        for (const p of ports) {
            try { p.postMessage(msg); } catch (e) { ports.delete(p); }
        }
    }
    // Twitch may run more than one player worker; the visible player (best quality ladder) wins, then the most recent.
    const workerStates = new Map();
    function combineStates() {
        const now = Date.now();
        let best = null;
        const stats = {};
        for (const s of workerStates.values()) {
            for (const k in s.stats) stats[k] = (stats[k] || 0) + s.stats[k];
            if (!s.breakActive || now - s.at > 15000) continue;
            if (!best || (s.rank || 0) > (best.rank || 0) || ((s.rank || 0) === (best.rank || 0) && s.at > best.at)) best = s;
        }
        if (pageState.breakActive && !best) pageState.lastBreakEndedAt = now;
        pageState.breakActive = !!best;
        pageState.source = best ? best.source : 'main';
        pageState.hold = !!(best && best.hold);
        pageState.etaAt = best ? best.etaAt || 0 : 0;
        pageState.stats = stats;
    }
    function onWorkerMessage(data, wid) {
        if (!data || typeof data !== 'object') return;
        if (data.type === 'log') {
            pageLog(data.msg, data.level);
        } else if (data.type === 'state') {
            workerStates.set(wid, Object.assign({ at: Date.now() }, data));
            combineStates();
            updateCover();
            updateOverlay();
        } else if (data.type === 'resume') {
            // The player just requested the first stream segment after a covered hold: everything it has
            // buffered so far is ad.
            const video = mainVideo();
            cover.resumeFetchedAt = Date.now();
            cover.resumeBoundary = video ? bufferedEnd(video) : -1;
            updateCover();
        } else if (data.type === 'playlist') {
            pageState.playlists.push(data);
            if (pageState.playlists.length > 1500) pageState.playlists.shift();
        }
    }

    // --- Worker hook: prepend our code to Twitch's player worker ---
    const workerPrelude = '(' + workerMain.toString() + ')(' + JSON.stringify(CONFIG) + ');\n';
    function isTwitchOrigin(href) {
        try {
            const origin = new URL(href, location.href).origin;
            return /^https:\/\/([a-z0-9-]+\.)*twitch\.tv$/.test(origin);
        } catch (e) {
            return false;
        }
    }
    function readBlobSync(href) {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', href, false);
        xhr.overrideMimeType('text/javascript');
        xhr.send();
        return xhr.status === 200 || xhr.status === 0 ? xhr.responseText : null;
    }
    let workerCounter = 0;
    function wrapWorkerClass(Base) {
        if (typeof Base !== 'function' || Base.__twitchAdRecovery) return Base;
        class TwitchAdRecoveryWorker extends Base {
            constructor(url, options) {
                let injectedUrl = null;
                try {
                    const href = url instanceof URL ? url.href : String(url);
                    const isModule = options && options.type === 'module';
                    if (!isModule && isTwitchOrigin(href)) {
                        const body = href.startsWith('blob:') ? readBlobSync(href) : 'importScripts(' + JSON.stringify(new URL(href, location.href).href) + ');';
                        if (body) injectedUrl = URL.createObjectURL(new Blob([workerPrelude, body], { type: 'text/javascript' }));
                    }
                } catch (e) {
                    pageLog('Could not prepare the player worker: ' + (e && e.message), 'warn');
                    injectedUrl = null;
                }
                super(injectedUrl || url, options);
                if (injectedUrl) {
                    const channel = new MessageChannel();
                    const wid = ++workerCounter;
                    channel.port1.onmessage = (event) => onWorkerMessage(event.data, wid);
                    Base.prototype.postMessage.call(this, { __twitchAdRecoveryPort: channel.port2 }, [channel.port2]);
                    ports.add(channel.port1);
                    if (clientVersion) channel.port1.postMessage({ type: 'clientVersion', value: clientVersion });
                    pageState.workers++;
                    this.addEventListener('error', () => ports.delete(channel.port1));
                }
            }
        }
        Object.defineProperty(TwitchAdRecoveryWorker, '__twitchAdRecovery', { value: true });
        return TwitchAdRecoveryWorker;
    }
    let currentWorker = wrapWorkerClass(window.Worker);
    try {
        Object.defineProperty(window, 'Worker', {
            configurable: true,
            enumerable: false,
            get() { return currentWorker; },
            set(value) { currentWorker = wrapWorkerClass(value); },
        });
    } catch (e) {
        window.Worker = currentWorker;
    }

    // --- Pass Twitch's Client-Version to the worker so our token requests look like the site's ---
    const realPageFetch = window.fetch;
    window.fetch = function (input, init) {
        try {
            const url = typeof input === 'string' ? input : (input && input.url) || '';
            if (url.indexOf('gql.twitch.tv') !== -1) {
                const headers = (init && init.headers) || (input instanceof Request ? input.headers : null);
                let v = null;
                if (headers instanceof Headers) v = headers.get('Client-Version');
                else if (headers) v = headers['Client-Version'] || headers['client-version'];
                if (v && v !== clientVersion) {
                    clientVersion = v;
                    broadcast({ type: 'clientVersion', value: v });
                }
            }
        } catch (e) { /* never break the page's own requests */ }
        return realPageFetch.apply(this, arguments);
    };

    // --- Playback watchdog: un-stick the player around feed switches ---
    function findReactRoot() {
        const root = document.querySelector('#root');
        if (!root) return null;
        const key = Object.keys(root).find((k) => k.startsWith('__reactContainer$') || k === '_reactRootContainer');
        if (!key) return null;
        const node = root[key];
        return node && node._internalRoot ? node._internalRoot.current : node;
    }
    function findStateNode(root, test) {
        const stack = [root];
        let visited = 0;
        while (stack.length && visited++ < 50000) {
            const fiber = stack.pop();
            if (!fiber) continue;
            try { if (fiber.stateNode && test(fiber.stateNode)) return fiber.stateNode; } catch (e) { /* ignore */ }
            if (fiber.sibling) stack.push(fiber.sibling);
            if (fiber.child) stack.push(fiber.child);
        }
        return null;
    }
    function getPlayerHandles() {
        const root = findReactRoot();
        if (!root) return {};
        const host = findStateNode(root, (n) => n.props && n.props.mediaPlayerInstance && typeof n.setPlayerActive === 'function') ||
            findStateNode(root, (n) => n.props && n.props.mediaPlayerInstance);
        const player = host ? host.props.mediaPlayerInstance : null;
        const source = findStateNode(root, (n) => typeof n.setSrc === 'function' && typeof n.setInitialPlaybackSettings === 'function');
        return { player, source };
    }
    function mainVideo() {
        let best = null;
        let bestArea = 0;
        for (const v of document.querySelectorAll('video')) {
            const area = v.clientWidth * v.clientHeight;
            if (area > bestArea) { bestArea = area; best = v; }
        }
        return best;
    }
    function jumpGap(video) {
        const b = video.buffered;
        const t = video.currentTime;
        for (let i = 0; i < b.length; i++) {
            // Only jump into a range with real data behind it; seeking into a sliver just stalls again.
            if (b.start(i) > t + 0.05 && b.start(i) - t < 15 && b.end(i) - b.start(i) >= 1) {
                video.currentTime = b.start(i) + 0.05;
                return true;
            }
        }
        return false;
    }
    // --- Cover: if no ad-free feed exists anywhere, the player keeps playing the ad (so it never decides the
    // stream went offline), but blacked out and muted. Once the stream is back, the few seconds of ad still in
    // the player's buffer play out behind the cover. (Seeking past them is not safe: Twitch's player can
    // react to an external seek by flushing its buffer and stalling.) ---
    const OVERLAY_ID = 'twitch-ad-recovery-overlay';
    const COVER_ID = 'twitch-ad-recovery-cover';
    const cover = { phase: 'off', video: null, mutedByUs: false, userUnmuted: false, holdEndedAt: 0, resumeFetchedAt: 0, resumeBoundary: -1, boundary: -1, resumeVideoTime: 0 };
    let lastGestureAt = 0;
    function playerHost() {
        return document.querySelector('[data-a-target="video-player"]') || document.querySelector('.video-player');
    }
    function showCover(show) {
        let el = document.getElementById(COVER_ID);
        if (!show) {
            if (el) el.remove();
            return;
        }
        const host = playerHost();
        if (!host) return;
        if (!el) {
            el = document.createElement('div');
            el.id = COVER_ID;
            el.style.cssText = 'position:absolute;top:0;left:0;right:0;bottom:0;background:#000;z-index:2;pointer-events:none';
        }
        if (el.parentElement !== host) host.appendChild(el);
    }
    function muteForCover(video) {
        if (!video || cover.userUnmuted) return;
        if (cover.video !== video) {
            if (cover.mutedByUs && cover.video) cover.video.muted = false;
            cover.video = video;
            cover.mutedByUs = false;
        }
        if (!video.muted) {
            video.muted = true;
            cover.mutedByUs = true;
        }
    }
    function uncover(reason) {
        if (cover.phase === 'off') return;
        cover.phase = 'off';
        showCover(false);
        if (cover.mutedByUs && cover.video && cover.video.muted) cover.video.muted = false;
        cover.mutedByUs = false;
        cover.userUnmuted = false;
        cover.video = null;
        pageLog('Stream is back - removed the ad cover (' + reason + ').', 'debug');
        updateOverlay();
    }
    function bufferedEnd(video) {
        const b = video.buffered;
        return b.length ? b.end(b.length - 1) : video.currentTime;
    }
    function updateCover() {
        const video = mainVideo();
        const now = Date.now();
        if (pageState.hold) {
            if (cover.phase !== 'hold') {
                cover.phase = 'hold';
                pageLog('No ad-free feed yet - covering and muting the player instead of showing the ad.', 'debug');
            }
            showCover(true);
            muteForCover(video);
            return;
        }
        if (cover.phase === 'hold') {
            cover.phase = 'resuming';
            cover.holdEndedAt = now;
            cover.boundary = -1;
        }
        if (cover.phase !== 'resuming') return;
        showCover(true);
        muteForCover(video);
        // Safety net in case the end of the ad is never seen playing; allows for however much ad was
        // still buffered when the stream came back.
        const limit = cover.boundary < 0 ? 20000
            : Math.min(60000, Math.max(20000, (cover.boundary - cover.resumeVideoTime) * 1000 + 8000));
        if (!video || now - cover.holdEndedAt > limit) return uncover('timeout');
        if (cover.boundary < 0) {
            if (cover.resumeFetchedAt >= cover.holdEndedAt - 3000 && cover.resumeBoundary >= 0) cover.boundary = cover.resumeBoundary;
            else if (now - cover.holdEndedAt >= 6000) cover.boundary = bufferedEnd(video);
            else return;
            cover.resumeVideoTime = video.currentTime;
        }
        if (video.currentTime + 5 < cover.resumeVideoTime) return uncover('player timeline restarted');
        // Only uncover once the stream itself is actually playing, never on a frozen frame.
        if (video.currentTime >= cover.boundary + 0.5 && !video.paused && video.readyState >= 3) return uncover('stream playing again');
    }

    // Tells the viewer what is going on while no ad-free feed exists yet (instead of a silent black player).
    function updateOverlay() {
        let el = document.getElementById(OVERLAY_ID);
        const covered = cover.phase !== 'off';
        const fromRecording = !covered && pageState.breakActive && pageState.source === 'recording';
        if (!covered && !fromRecording && !(pageState.breakActive && pageState.source === 'none')) {
            if (el) el.remove();
            return;
        }
        const host = playerHost();
        if (!host) return;
        if (!el) {
            el = document.createElement('div');
            el.id = OVERLAY_ID;
        }
        const css = 'z-index:3;background:rgba(14,14,16,.85);color:#efeff1;border-radius:6px;pointer-events:none;' +
            'font:600 ' + (fromRecording ? '12px' : '14px') + '/1.4 Inter,Roobert,"Helvetica Neue",Helvetica,Arial,sans-serif;text-align:center;max-width:80%;position:absolute;' +
            (fromRecording ? 'left:12px;top:12px;padding:4px 10px;opacity:.8' : 'left:50%;top:50%;transform:translate(-50%,-50%);padding:10px 18px');
        if (el.dataset.css !== css) { el.style.cssText = css; el.dataset.css = css; }
        if (el.parentElement !== host) host.appendChild(el);
        if (fromRecording) {
            el.textContent = 'Ad blocked - playing the stream from its recording (slightly behind live)';
            return;
        }
        const secs = pageState.etaAt ? Math.ceil((pageState.etaAt - Date.now()) / 1000) : 0;
        el.textContent = 'Ad blocked - ' + (cover.phase === 'resuming'
            ? 'resuming the stream...'
            : secs > 0
                ? 'the stream resumes in about ' + secs + 's'
                : 'waiting for an ad-free copy of the stream...');
    }

    // --- Playback watchdog: un-stick the player around feed switches ---
    const watchdog = { lastTime: -1, stalledSince: 0, lastNudge: 0, lastReload: 0, autoPausedAt: 0, autoPlayTried: false };
    function nearAds(now) {
        return pageState.breakActive || cover.phase !== 'off' || now - pageState.lastBreakEndedAt < 60000;
    }
    for (const type of ['pointerdown', 'keydown', 'touchstart']) {
        window.addEventListener(type, () => { lastGestureAt = Date.now(); }, true);
    }
    document.addEventListener('volumechange', (e) => {
        // The viewer unmuted on purpose while the ad was covered: respect it.
        if (cover.phase !== 'off' && e.target === cover.video && !e.target.muted && Date.now() - lastGestureAt < 2000) {
            cover.userUnmuted = true;
            cover.mutedByUs = false;
        }
    }, true);
    document.addEventListener('pause', (e) => {
        if (!(e.target instanceof HTMLVideoElement) || e.target !== mainVideo()) return;
        const now = Date.now();
        if (nearAds(now) && now - lastGestureAt > 2000) {
            watchdog.autoPausedAt = now;
            watchdog.autoPlayTried = false;
            pageLog('The player paused itself around an ad break - resuming it.', 'debug');
        }
    }, true);
    document.addEventListener('play', (e) => {
        if (e.target instanceof HTMLVideoElement) watchdog.autoPausedAt = 0;
    }, true);
    function reloadPlayer(reason) {
        const now = Date.now();
        if (now - watchdog.lastReload < 30000) return;
        watchdog.lastReload = now;
        const { source } = getPlayerHandles();
        if (!source) return;
        pageState.recoveries.reloads++;
        pageLog(reason + ' - reloading the player.');
        try { source.setSrc({ isNewMediaPlayerInstance: true, refreshAccessToken: true }); } catch (e) { /* ignore */ }
    }

    setInterval(() => {
        combineStates();
        updateCover();
        updateOverlay();
        const video = mainVideo();
        const now = Date.now();
        if (video && video.paused && watchdog.autoPausedAt && !document.hidden) {
            const pausedFor = now - watchdog.autoPausedAt;
            if (pausedFor >= 4000 && !watchdog.autoPlayTried) {
                watchdog.autoPlayTried = true;
                pageState.recoveries.nudges++;
                const { player } = getPlayerHandles();
                try {
                    const p = player && typeof player.play === 'function' ? player.play() : video.play();
                    if (p && typeof p.catch === 'function') p.catch(() => {});
                } catch (e) { /* ignore */ }
            }
            if (pausedFor >= 12000) {
                watchdog.autoPausedAt = 0;
                reloadPlayer('The player stopped during an ad break');
            }
            return;
        }
        if (!video || !nearAds(now) || video.paused || video.ended || document.hidden) {
            watchdog.stalledSince = 0;
            watchdog.lastTime = video ? video.currentTime : -1;
            return;
        }
        if (video.currentTime !== watchdog.lastTime) {
            watchdog.lastTime = video.currentTime;
            watchdog.stalledSince = 0;
            return;
        }
        if (!watchdog.stalledSince) {
            watchdog.stalledSince = now;
            return;
        }
        const stalledFor = now - watchdog.stalledSince;
        if (stalledFor >= 2000 && jumpGap(video)) {
            pageState.recoveries.gapJumps++;
            pageLog('Skipped a gap in the buffer to keep the stream moving.', 'debug');
            return;
        }
        if (pageState.source === 'none' && !pageState.hold) return; // nothing playable yet; the worker keeps looking
        if (stalledFor >= 6000 && now - watchdog.lastNudge > 6000) {
            watchdog.lastNudge = now;
            pageState.recoveries.nudges++;
            const { player } = getPlayerHandles();
            try {
                if (player && typeof player.pause === 'function') { player.pause(); player.play(); } else { video.pause(); video.play(); }
                watchdog.autoPausedAt = 0;
                pageLog('Playback stalled - nudged the player.', 'debug');
            } catch (e) { /* ignore */ }
        }
        if (stalledFor >= 15000) reloadPlayer('Playback still stalled');
    }, 1000);

    // --- Hide leftover video-ad labels and Twitch's "Stream Display Ads" ---
    // Display ads are banners drawn by the page, not by the video stream: a "pushdown" banner under the
    // player (its container has no stable class, so it is matched by the ad iframe two levels down) and a
    // "squeezeback" frame that shrinks the video to ~84% to make room. Both are hidden and the video is
    // kept at full size.
    function addStyle() {
        const style = document.createElement('style');
        style.textContent = [
            '[data-a-target="video-ad-label"],[data-a-target="video-ad-countdown"]{display:none!important}',
            '[data-test-selector="sda-wrapper"],iframe[title="Stream Display Ad"],div:has(> div > iframe[class*="stream-display-ad__iframe"]){display:none!important}',
            '.video-player--stream-display-ad_squeezeback{width:100%!important;height:100%!important;top:0!important;inset-inline-start:0!important;transform:none!important}',
        ].join('\n');
        (document.head || document.documentElement).appendChild(style);
    }
    if (document.documentElement) addStyle(); else document.addEventListener('DOMContentLoaded', addStyle, { once: true });

    setTimeout(() => {
        if (typeof window.twitchAdSolutionsVersion !== 'undefined') {
            pageLog('Another Twitch ad blocker (TwitchAdSolutions/vaft) is also running - disable it, they will fight over the player.', 'warn');
        }
    }, 3000);

    pageLog('v' + VERSION + ' loaded');
})();
