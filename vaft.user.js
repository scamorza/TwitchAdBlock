// ==UserScript==
// @name         TwitchAd (vaft)
// @namespace    https://github.com/scamorza/TwitchAdBlock
// @version      2.3.4
// @description  Twitch ad blocking
// @updateURL    https://github.com/scamorza/TwitchAdBlock/raw/master/vaft.user.js
// @downloadURL  https://github.com/scamorza/TwitchAdBlock/raw/master/vaft.user.js
// @author       https://github.com/scamorza
// @match        *://*.twitch.tv/*
// @run-at       document-start
// @inject-into  page
// @grant        GM_xmlhttpRequest
// @grant        GM.xmlHttpRequest
// @grant        GM_info
// @grant        unsafeWindow
// @connect      twitch.tv
// @connect      ttvnw.net
// ==/UserScript==

// Same core trick as vaft: when a playlist carries ad markers, refetch the channel under a
// different playerType and serve that.
//
// Logs under [VAFT2].

// Runs in the page. backupRequest, when given, sends the backup lane's requests outside the page.
function vaftMain(backupRequest, scriptVersion) {
    'use strict';

    // @match covers every *.twitch.tv frame, including hidden auth/ads ones. frameElement is no
    // help: it returns null instead of throwing on a cross-origin parent.
    if (window.self !== window.top) {
        const host = document.location.hostname;
        const path = document.location.pathname;
        const isChatEmbed = /^\/embed\/[^/]+\/chat\/?$/.test(path);
        const isPlayerEmbed = !isChatEmbed && (
            host === 'player.twitch.tv' || host === 'embed.twitch.tv' ||
            host === 'clips.twitch.tv' || host === 'm.twitch.tv' ||
            path === '/embed' || path.startsWith('/embed/')
        );
        if (!isPlayerEmbed) {
            return;
        }
    }

    // Two ad blockers installed, exactly one runs. twitchAdSolutionsVersion is the name vaft and
    // the pixeltris original share, so they see each other.
    const OUR_VERSION = 1;
    const VERSION_MARKERS = ['vaftVersion', 'twitchAdSolutionsVersion'];
    const claimedBy = VERSION_MARKERS.find((name) => {
        return typeof window[name] !== 'undefined' && window[name] >= OUR_VERSION;
    });
    if (claimedBy) {
        console.log('[VAFT2] standing down, ' + claimedBy + ' is already set -- another ad blocker got here first');
        return;
    }
    VERSION_MARKERS.forEach((name) => { window[name] = OUR_VERSION; });

    const Config = {
        // -- ad blocking ---------------------------------------------------------------------
        // Tried in order; 'type/platform' asks for a type on an explicit platform. mobile_feed is
        // asked as android and, signed out, reaches 1080p avc.
        BackupPlayerTypes: ['mobile_feed'],
        // Every segment the player fetches passes our worker hook, and we know the number we gave
        // it: any request that is not (last + 1) is a splice we caused.
        TraceContinuity: true,
        RefreshTokenOnReload: true,

        // -- subscription --------------------------------------------------------------------
        // An ad-free subscription means the channel is never stitched: stand back for the visit.
        // Detection only removes work; an unreadable answer leaves everything armed.
        DetectSubscription: true,

        // -- overlay / squeezeback ads -------------------------------------------------------
        // Nothing is stitched in and the stream never stops: the picture shrinks, or a pod plays
        // above chat. Detection only; DeclineClientSideAds is what stops them.
        WatchOverlayAds: true,

        // -- client-side (display) ads --------------------------------------------------------
        // Twitch's ad manager drains its queue as:
        //     this.declineReason ? cmd.decline(this.declineReason) : this.isReady && cmd.fn()
        // cmd.fn() holds the fetch to the ad edge, so declineReason stops the request itself.
        // VOD ads take another path and are answered with an empty VAST instead.
        DeclineClientSideAds: true,

        // -- page visibility -----------------------------------------------------------------
        // Always reports the page visible: stops the background downscale (720p60 -> 360p30 in ~2
        // min). Cost: a stalled sink now reaches a local pause(), which RecoverBlockedPlayback undoes.
        HideVisibility: true,
        // One switch, two names: with document.hidden forced false a minimised window pauses with
        // no event, so the resume pays for the line above.
        get ResumeOnFocus() { return this.HideVisibility; },

        // -- quality -------------------------------------------------------------------------
        // Twitch's own 'video-quality-highest-available'. Does not stop the background downscale:
        // HideVisibility does. Kept across updates through window.vaft2.quality().
        PinHighestQuality: true,

        // -- recovery ------------------------------------------------------------------------
        // onSinkStop has three exits; only the muted one (pause + PlaybackBlocked, no retry) strands
        // the stream with nobody coming, so it is the only one acted on.
        RecoverBlockedPlayback: true,


        // A decode error tears the media element down and player-core waits for a click (Error
        // #3000). Held before acting: the same signature shows briefly during any ordinary load.
        RecoverDeadPlayer: true,

        // -- diagnostics ---------------------------------------------------------------------
        // The mark drawn over the player while an ad is blocked. These five are kept across updates
        // through window.vaft2.banner(); assigning to config alone does not store them. Standing
        // back on a subscribed channel is reported in the console, never on screen.
        ShowBanner: true,
        // Faded and blurred, for a mark that is noticed rather than read.
        BlurBanner: false,
        // Side of the mark, in pixels.
        SizeBanner: 20,
        // Any CSS color.
        ColorBanner: 'white',
        // Colour of the halo that carries the mark over a scene of its own colour. Empty for none.
        HaloBanner: 'rgba(0,0,0,.9)',
        // 'debug' | 'info' | 'warn' | 'off'
        LogLevel: 'info',
        // Report the player's own stitchedadstart/stitchedadend next to our own detection: one
        // without the other means AD_SIGNIFIER has drifted.
        CrossCheckAdEvents: true
    };

    const LEVELS = { debug: 10, info: 20, warn: 30, off: 99 };
    const VERSION = scriptVersion || 'dev';
    const seenOnce = new Map();

    function log(level, message) {
        if ((LEVELS[level] || 20) < (LEVELS[Config.LogLevel] || 20)) {
            return;
        }
        const line = '[VAFT2] ' + message;
        if (level === 'warn') {
            console.warn(line);
        } else {
            console.log(line);
        }
    }

    // For conditions that repeat every playlist request: the first occurrence is never swallowed.
    function logOnce(key, level, message) {
        if (seenOnce.get(key) === message) {
            return;
        }
        seenOnce.set(key, message);
        log(level, message);
    }

    function clearOnce(key) {
        seenOnce.delete(key);
    }

    const State = {
        adActive: false,
        // The newest segment is live again while the break's segments are still in the window.
        adHeadLive: false,
        // The break's exit line and trace have gone out, at the screen's handover or at the close.
        exitReported: false,
        adIsMidroll: false,
        activeBackupPlayerType: null,
        lastBackupFailure: null,
        workers: [],
        playerAdEvent: null,
        gqlTokenMode: 'persisted',
        // Channel we have stood back from, and the channel already asked about -- asking is once
        // per visit, so a negative answer is not re-sent on every playlist poll.
        subAdFree: null,
        subAskedFor: null,
        counters: { breaks: 0, reloads: 0, backupFailures: 0, recoveries: 0, deadPlayers: 0, continuityBreaks: 0 }
    };

    // Anything writing persistent state here also removes it: leaving the key behind when the
    // option is off leaves the setting applied to a browser that no longer asks for it.
    const QUALITY_KEY = 'video-quality-highest-available';
    const QUALITY_STAMP_KEY = 's-qs-ts';

    // Kept across updates like the banner settings: the script file is replaced by every update.
    const QUALITY_PREF_KEY = 'vaft2-quality';
    const PIN_DEFAULT = Config.PinHighestQuality;

    function loadQualityPref() {
        try {
            const stored = JSON.parse(localStorage.getItem(QUALITY_PREF_KEY) || 'null');
            if (stored && typeof stored.PinHighestQuality === 'boolean') {
                Config.PinHighestQuality = stored.PinHighestQuality;
            }
        } catch (err) {
            log('debug', 'unreadable quality setting, staying on the default: ' + err);
        }
    }

    // Stored only while it differs from the default, as the banner settings are.
    function saveQualityPref() {
        try {
            if (Config.PinHighestQuality !== PIN_DEFAULT) {
                localStorage.setItem(QUALITY_PREF_KEY,
                    JSON.stringify({ PinHighestQuality: Config.PinHighestQuality }));
            } else {
                localStorage.removeItem(QUALITY_PREF_KEY);
            }
        } catch (err) {
            log('debug', 'could not store the quality setting: ' + err);
        }
    }

    function applyQualityPreference(enabled) {
        try {
            if (enabled) {
                localStorage.setItem(QUALITY_STAMP_KEY, Date.now());
                // Must stay a string: Twitch reads it through a facade that JSON.parses on the
                // way out, and anything that is not valid JSON makes it drop the key entirely.
                localStorage.setItem(QUALITY_KEY, 'true');
            } else {
                localStorage.removeItem(QUALITY_KEY);
                localStorage.removeItem(QUALITY_STAMP_KEY);
            }
        } catch (err) {
            log('debug', 'could not ' + (enabled ? 'set' : 'clear') + ' the quality preference: ' + err);
        }
    }

    function installVisibilityLayer() {
        if (!Config.HideVisibility) {
            return;
        }
        // Captured before the overrides, so the script can still ask the real question.
        const nativeHidden = document.__lookupGetter__('hidden');
        const nativeWebkitHidden = document.__lookupGetter__('webkitHidden');
        Visibility.isReallyHidden = () =>
            (nativeHidden ? nativeHidden.apply(document) === true : false) ||
            (nativeWebkitHidden ? nativeWebkitHidden.apply(document) === true : false);

        const define = (prop, value) => {
            try {
                Object.defineProperty(document, prop, { get() { return value; } });
            } catch (err) {
                log('warn', 'could not override document.' + prop + ': ' + err);
            }
        };
        define('visibilityState', 'visible');
        define('hidden', false);
        define(/Firefox/.test(navigator.userAgent) ? 'mozHidden' : 'webkitHidden', false);

        const swallow = (e) => {
            // We run first and see the real event before swallowing it -- the only chance to
            // notice the window going away or coming back.
            const reallyHidden = Visibility.isReallyHidden();
            const video = document.getElementsByTagName('video')[0];
            if (reallyHidden) {
                Visibility.wasPlaying = !!(video && !video.paused && !video.ended);
            } else if (Config.ResumeOnFocus && Visibility.wasPlaying && video && video.paused && !video.ended) {
                // With document.hidden forced false, onSinkStop reaches a local pause() in the
                // branch that emits nothing, so RecoverBlockedPlayback never hears about it.
                Visibility.wasPlaying = false;
                log('debug', 'window came back with the stream paused, resuming');
                const found = getPlayer();
                playPlayer(found ? found.player : video, 'window focus');
                verifyResumed(true);
            }
            // A stream opened in a background tab needs the first real visibilitychange or it never
            // starts. Unprefixed only: the aliases share this handler and its one allowance.
            if (Visibility.allowNextVisibilityChange && e.type === 'visibilitychange' && !reallyHidden) {
                Visibility.allowNextVisibilityChange = false;
                log('debug', 'letting the first visibilitychange through so a background-opened stream starts');
                return;
            }
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
        };
        ['visibilitychange', 'webkitvisibilitychange', 'mozvisibilitychange'].forEach((name) => {
            document.addEventListener(name, swallow, true);
        });
        // Backstop: minimising does not reliably produce a visibilitychange on every platform.
        window.addEventListener('focus', () => {
            if (!Config.ResumeOnFocus) {
                return;
            }
            const video = document.getElementsByTagName('video')[0];
            if (Visibility.wasPlaying && video && video.paused && !video.ended) {
                Visibility.wasPlaying = false;
                log('debug', 'window focused with the stream paused, resuming');
                const found = getPlayer();
                playPlayer(found ? found.player : video, 'window focus');
                verifyResumed(true);
            }
        });
        window.addEventListener('blur', () => {
            const video = document.getElementsByTagName('video')[0];
            if (video && !video.paused && !video.ended) {
                Visibility.wasPlaying = true;
            }
        });
        Visibility.installed = true;
    }

    const Visibility = {
        installed: false,
        wasPlaying: false,
        isReallyHidden: () => false,
        allowNextVisibilityChange: false
    };

    function findReactNode(root, predicate) {
        if (root.stateNode && predicate(root.stateNode)) {
            return root.stateNode;
        }
        let node = root.child;
        while (node) {
            const found = findReactNode(node, predicate);
            if (found) {
                return found;
            }
            node = node.sibling;
        }
        return null;
    }

    // Walking the fiber tree is the main-thread cost, so the result is cached. The pair changes
    // only when the player is rebuilt, which detaches its <video>: isConnected is the O(1) check.
    let playerCache = null;

    // player-core warns on every method of a destroyed instance and leaves its core falsy: reading
    // core is silent. An absent property means an unknown shape, not a dead instance.
    function playerIsDeleted(p) {
        return !!p && 'core' in p && !p.core;
    }

    function playerCacheIsLive() {
        if (!playerCache) { return false; }
        try {
            if (typeof playerCache.controller.setSrc !== 'function') { return false; }
            if (playerIsDeleted(playerCache.player)) { return false; }
            // Captured with the pair: it detaches when the player is rebuilt, which is the test. A
            // null cached before the element existed is adopted here, or the entry would fail
            // forever.
            if (!playerCache.video) {
                playerCache.video = playerCache.player.getHTMLVideoElement?.() || null;
            }
            return !!playerCache.video && playerCache.video.isConnected;
        } catch {
            return false;
        }
    }

    function getPlayer() {
        if (playerCacheIsLive()) {
            return playerCache;
        }
        const rootNode = document.querySelector('#root');
        if (!rootNode) {
            return null;
        }
        let reactRoot = null;
        if (rootNode._reactRootContainer?._internalRoot?.current) {
            reactRoot = rootNode._reactRootContainer._internalRoot.current;
        } else {
            const key = Object.keys(rootNode).find((x) => x.startsWith('__reactContainer'));
            reactRoot = key ? rootNode[key] : null;
        }
        if (!reactRoot) {
            return null;
        }
        // A torn-down player stays in the tree: skip it in the walk.
        let instance = findReactNode(reactRoot, (n) => {
            if (!n.setPlayerActive || !n.props?.mediaPlayerInstance) { return false; }
            const mp = n.props.mediaPlayerInstance;
            return !playerIsDeleted(mp.playerInstance || mp);
        });
        instance = instance?.props?.mediaPlayerInstance || null;
        if (instance?.playerInstance) {
            instance = instance.playerInstance;
        }
        const controller = findReactNode(reactRoot, (n) => n.setSrc && n.setInitialPlaybackSettings);
        let video = null;
        try { video = instance?.getHTMLVideoElement?.() || null; } catch { video = null; }
        playerCache = instance && controller ? { player: instance, controller, video } : null;
        return playerCache;
    }

    // play() hands back a promise. Dropping it loses the difference between the browser refusing
    // the call and the call going through with the player staying paused anyway.
    function playPlayer(player, context) {
        try {
            const result = player.play();
            result?.catch?.((err) => log('debug', 'play() rejected after ' + context + ': ' + (err?.name || err)));
        } catch (err) {
            log('debug', 'play() threw after ' + context + ': ' + err);
        }
    }

    // How long after our play() we check that it took, and how many times we escalate. Sub-
    // parameters of RecoverBlockedPlayback: meaningless with it off.
    const RESUME_VERIFY_DELAY_MS = 2000;
    const RESUME_VERIFY_ATTEMPTS = 2;
    const Resume = { timer: null, attempts: 0 };

    function verifyResumed(isNewAttempt) {
        if (!Config.RecoverBlockedPlayback) {
            return;
        }
        if (isNewAttempt) {
            // Only on a genuinely new resume, not on this function rescheduling itself: without
            // the distinction one failed escalation disables recovery for the page's life.
            Resume.attempts = 0;
        }
        clearTimeout(Resume.timer);
        Resume.timer = setTimeout(() => {
            try {
                const found = getPlayer();
                const video = found?.player?.getHTMLVideoElement?.();
                // The <video> is ground truth: isPaused() and core.paused can go stale against it.
                if (!found || !video || (!video.paused && !video.ended)) {
                    Resume.attempts = 0;
                    return;
                }
                if (found.player.core?.state?.state === 'Buffering') {
                    // Working on it, not stranded. A reload looks exactly like this while it starts.
                    verifyResumed(false);
                    return;
                }
                if (Resume.attempts < RESUME_VERIFY_ATTEMPTS) {
                    Resume.attempts++;
                    log('debug', 'still paused after our resume, retrying play (' + Resume.attempts + '/' + RESUME_VERIFY_ATTEMPTS + ')');
                    playPlayer(found.player, 'resume retry');
                    verifyResumed(false);
                } else {
                    log('warn', 'player did not resume after ' + Resume.attempts + ' retries; leaving it alone rather than reloading in a loop');
                }
            } catch (err) {
                log('debug', 'resume verification failed: ' + err);
            }
        }, RESUME_VERIFY_DELAY_MS);
    }

    let listenersAttachedTo = null;

    function attachPlayerListeners(player) {
        if (!player?.addEventListener || listenersAttachedTo === player) {
            return;
        }
        listenersAttachedTo = player;
        const on = (event, handler) => {
            try {
                player.addEventListener(event, handler);
            } catch (err) {
                log('warn', 'could not listen for ' + event + ': ' + err);
            }
        };

        if (Config.RecoverBlockedPlayback) {
            // The one case player-core abandons: muted, sink stopped, pauses with no retry.
            on('PlayerPlaybackBlocked', () => {
                State.counters.recoveries++;
                log('info', 'PlaybackBlocked -- Twitch paused the muted stream and will not retry; resuming');
                playPlayer(player, 'playback blocked');
                verifyResumed(true);
            });
            // Reported, not undone: unmuting walks back into the same sink stop, and the browser
            // will not allow audible playback without a real gesture anyway.
            on('PlayerAudioBlocked', () => {
                log('warn', 'AudioBlocked -- Twitch muted the stream to keep it playing; unmute manually to get sound back');
            });
        }

        if (Config.CrossCheckAdEvents) {
            on('stitchedadstart', () => {
                State.playerAdEvent = 'start';
                log('debug', 'player reports stitchedadstart' + (State.adActive ? '' : ' -- we have NOT detected an ad, AdSignifier may have drifted'));
            });
            on('stitchedadend', () => {
                State.playerAdEvent = 'end';
                log('debug', 'player reports stitchedadend');
            });
        }
    }

    // The player instance is replaced on reload, so re-check when we touch it rather than polling.
    function ensurePlayerWired() {
        const found = getPlayer();
        if (found?.player) {
            attachPlayerListeners(found.player);
        }
        return found;
    }

    // A paused player and a destroyed one look the same through the player object. The <video>
    // tells them apart: a decode error leaves readyState 0, nothing buffered and no frame.
    function mediaIsTornDown() {
        try {
            const video = document.getElementsByTagName('video')[0];
            if (!video) {
                return false;
            }
            return video.readyState === 0 && video.buffered.length === 0 && !video.videoHeight;
        } catch {
            return false;
        }
    }

    // hev1 and hvc1 are the same decoder; everything else compares on the part before the first
    // dot. Duplicated from the worker's copy: different realms, and the worker is built from text.
    function codecFamilyOf(codecs) {
        const base = String(codecs || '').split(',')[0].trim().split('.')[0].toLowerCase();
        if (base === 'hev1' || base === 'hvc1') { return 'hevc'; }
        if (base.startsWith('avc')) { return 'avc'; }
        if (base.startsWith('av0')) { return 'av1'; }
        return base || '?';
    }

    // The backup lacks the player's codec: the player switches rendition itself for the break, which
    // rebuilds its decoder, and switches back at the end.
    let qualityBeforeBreak = null;
    function switchToBackupCodec(families) {
        if (qualityBeforeBreak) { return; }
        const player = getPlayer()?.player;
        const now = player?.getQuality?.();
        if (!now || !player.getQualities) { return; }
        // A player that has not started has no buffer to play out: it is switched at once.
        const video = player.getHTMLVideoElement?.();
        const started = !!video && video.readyState >= 3 && !video.paused;
        const target = player.getQualities()
            .filter((q) => families.includes(codecFamilyOf(q.codecs)))
            .sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bitrate || 0) - (a.bitrate || 0))[0];
        if (!target || codecFamilyOf(target.codecs) === codecFamilyOf(now.codecs)) { return; }
        qualityBeforeBreak = { name: now.name, auto: !!player.isAutoQualityMode?.() };
        player.setQuality(target, started);
        log('info', 'backup carries no ' + codecFamilyOf(now.codecs) + ' -- player switched to ' + target.name + ' for the break' + (started ? '' : ' (not started yet, immediate switch)'));
    }
    function restoreQualityAfterBreak() {
        const prev = qualityBeforeBreak;
        qualityBeforeBreak = null;
        if (!prev) { return; }
        const player = getPlayer()?.player;
        if (!player) { log('warn', 'quality not restored: player not found'); return; }
        if (prev.auto) {
            player.setAutoQualityMode(true);
        } else {
            const q = player.getQualities().find((x) => x.name === prev.name);
            if (!q) { log('warn', 'quality not restored: ' + prev.name + ' is no longer offered'); return; }
            player.setQuality(q, true);
        }
        log('info', 'quality restored to ' + (prev.auto ? 'auto' : prev.name));
    }

    // A hole in buffered is the defect the viewer sees: one range means clean. Sampled twice
    // because the first segments after a swap have not arrived when the break is declared over.
    function readBufferedRanges() {
        const video = document.getElementsByTagName('video')[0];
        if (!video || !video.buffered) { return null; }
        const out = [];
        for (let i = 0; i < video.buffered.length; i++) {
            out.push({ start: video.buffered.start(i), end: video.buffered.end(i) });
        }
        return { at: video.currentTime, ranges: out, ready: video.readyState,
                 head: out.length ? out[0].start : null, tail: out.length ? out[out.length - 1].end : null };
    }

    function describeBuffered(sample) {
        if (!sample || !sample.ranges.length) { return 'no buffer'; }
        if (sample.ranges.length === 1) { return 'contiguous'; }
        const holes = [];
        for (let i = 1; i < sample.ranges.length; i++) {
            holes.push((sample.ranges[i].start - sample.ranges[i - 1].end).toFixed(3) + 's at ' +
                sample.ranges[i - 1].end.toFixed(3));
        }
        return sample.ranges.length + ' ranges, hole(s) ' + holes.join(', ');
    }

    // Stall census. Measurement only, never touches the player. The buffer head is sampled with the
    // playhead: a stall and a rebuilt media element look the same on currentTime alone.
    const STALL_WINDOW_MS = 30000;
    const Stalls = { seen: 0, nearExit: 0, clear: 0, during: 0, exits: 0, lastExitAt: null,
                     clearMs: 0, prevAt: null, prevCt: null, prevEl: null, frozen: 0, inStall: false,
                     aheadAtFreeze: null, latAtFreeze: null, lastStallAt: null };

    // A break whose segments are still in the window but no longer on screen counts as over.
    function adOnScreen() {
        return State.adActive && !State.adHeadLive;
    }

    // Live latency asked of the player: the facade exposes getLiveLatency. A player that has just
    // loaded answers 0 before it has measured anything, so 0 counts as unread.
    function readLiveLatency() {
        try {
            const v = getPlayer()?.player?.getLiveLatency?.();
            return (typeof v === 'number' && isFinite(v) && v > 0) ? v : null;
        } catch (err) {
            return null;
        }
    }

    function startStallCensus() {
        if (!Config.TraceContinuity) { return; }
        setInterval(() => {
            try {
                const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
                const gap = Stalls.prevAt === null ? 0 : now - Stalls.prevAt;
                const el = document.getElementsByTagName('video')[0] || null;
                const prevEl = Stalls.prevEl, prevCt = Stalls.prevCt;
                Stalls.prevAt = now;
                Stalls.prevEl = el;
                Stalls.prevCt = el ? el.currentTime : null;
                // A background tab throttles timers: a late sample covers no interval, so it counts
                // neither as a stall nor as clear time.
                if (!el || el !== prevEl || prevCt === null || gap > 2000) {
                    Stalls.frozen = 0; Stalls.inStall = false; return;
                }
                // Starving, the player pauses the element, so el.paused cannot rule a stall out.
                // Told from a user pause by buffer end against the playhead together with
                // readyState down to 2.
                const tail = el.buffered.length ? el.buffered.end(el.buffered.length - 1) : null;
                const starving = el.paused && el.readyState <= 2 &&
                    tail !== null && (tail - el.currentTime) < 0.5;
                if (el.seeking || (el.paused && !starving)) {
                    Stalls.frozen = 0; Stalls.inStall = false; return;
                }
                const nearExit = Stalls.lastExitAt !== null && (now - Stalls.lastExitAt) <= STALL_WINDOW_MS;
                if (!adOnScreen() && !nearExit) { Stalls.clearMs += gap; }
                if (el.currentTime - prevCt > 0.05) { Stalls.frozen = 0; Stalls.inStall = false; return; }
                // Two frozen samples in a row, since one at 500ms can be a long frame; counted once
                // per stall.
                Stalls.frozen++;
                // Read on the first frozen sample: by the second the refill has begun.
                if (Stalls.frozen === 1) {
                    Stalls.lastStallAt = Date.now();
                    const atFreeze = readBufferedRanges();
                    Stalls.aheadAtFreeze = (atFreeze && atFreeze.tail !== null)
                        ? atFreeze.tail - atFreeze.at : null;
                    Stalls.latAtFreeze = readLiveLatency();
                }
                if (Stalls.frozen < 2 || Stalls.inStall) { return; }
                Stalls.inStall = true;
                Stalls.seen++;
                let where;
                if (adOnScreen()) { Stalls.during++; where = 'during a break'; }
                else if (nearExit) {
                    Stalls.nearExit++;
                    where = ((now - Stalls.lastExitAt) / 1000).toFixed(1) + 's after a break exit';
                } else { Stalls.clear++; where = 'in clear play'; }
                const ahead = Stalls.aheadAtFreeze;
                const lat = Stalls.latAtFreeze;
                log('warn', '[TRACE] stall #' + Stalls.seen + ' at ' + el.currentTime.toFixed(3) +
                    (ahead === null ? '' : ', buffer ' + ahead.toFixed(3) + 's ahead') +
                    (lat === null ? '' : ', latency ' + lat.toFixed(2) + 's') + ', ' + where +
                    ' -- ' + Stalls.nearExit + ' within ' + (STALL_WINDOW_MS / 1000) + 's of an exit over ' +
                    Stalls.exits + ' exit(s), ' + Stalls.clear + ' in ' +
                    (Stalls.clearMs / 60000).toFixed(1) + ' min of clear play' +
                    (Stalls.during ? ', ' + Stalls.during + ' during a break' : ''));
            } catch (err) {
                log('debug', 'stall census error: ' + err);
            }
        }, 500);
    }

    function reportExitBuffer() {
        // Read and cleared here: the report has early returns, and a leftover value would be
        // subtracted from another break's depth.
        const depthAtBreak = State.depthAtBreak;
        const latencyAtBreak = State.latencyAtBreak;
        const latencyAtHandover = State.latencyAtHandover;
        State.depthAtBreak = null;
        State.latencyAtBreak = null;
        State.latencyAtHandover = null;
        // Both ends must belong to the same playback, or the delta means nothing.
        const el0 = document.getElementsByTagName('video')[0] || null;
        const ch0 = Navigation.channel;
        const s0 = readBufferedRanges();
        // Elapsed time is measured, not assumed: setTimeout fires after at least N ms, never
        // exactly N.
        const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
        const ground = () => {
            const el = document.getElementsByTagName('video')[0] || null;
            if (Navigation.channel !== ch0) { return 'the channel changed'; }
            if (el !== el0) { return 'the player replaced its video element'; }
            if (adOnScreen()) { return 'another ad started'; }
            return null;
        };
        const sign = n => (n >= 0 ? '+' : '') + n.toFixed(3) + 's';
        setTimeout(() => {
            const moved1 = ground();
            const s1 = readBufferedRanges();
            setTimeout(() => {
                const moved = moved1 || ground();
                if (moved) {
                    log('info', '[TRACE] break exit not measurable -- ' + moved + ' while sampling');
                    return;
                }
                const s2 = readBufferedRanges();
                if (!s2 || !s1) { log('warn', '[TRACE] break exit: no player to sample'); return; }
                const wall = ((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) / 1000;
                const advanced = s2.at - s1.at;                    // over the last 6s
                const jumped = s0 ? s2.at - s0.at : null;
                const headMoved = (s0 && s0.head !== null && s2.head !== null) ? s2.head - s0.head : null;
                // A timeline restart is checked first: across one, the progress between samples
                // means nothing.
                const rebuilt = jumped !== null && headMoved !== null && jumped < -1 && headMoved < -1;
                let verdict;
                if (s2.ranges.length !== 1) { verdict = 'DEGRADED'; }
                else if (rebuilt) { verdict = 'CLEAN (timeline rebuilt at the exit)'; }
                else if (jumped !== null && jumped < -1) { verdict = 'DEGRADED (playhead seeked back)'; }
                else if (advanced < 4) { verdict = 'STALLED'; }
                else { verdict = 'CLEAN'; }
                log(verdict.indexOf('CLEAN') === 0 ? 'info' : 'warn',
                    '[TRACE] break exit ' + verdict + ' -- buffer ' + describeBuffered(s2) +
                    ', playhead ' + sign(advanced) + ' over the last 6s' +
                    (jumped === null ? '' : ', ' + sign(jumped) + ' in ' + wall.toFixed(3) + 's of wall clock') +
                    (headMoved === null ? '' : ', buffer head ' + sign(headMoved)) +
                    ', readyState ' + s2.ready +
                    (function () {
                        if (s2.tail === null) { return ''; }
                        const depth = s2.tail - s2.at;
                        if (typeof depthAtBreak !== 'number') { return ', depth ' + depth.toFixed(3) + 's'; }
                        return ', depth ' + depthAtBreak.toFixed(3) + 's -> ' + depth.toFixed(3) +
                            's (' + sign(depth - depthAtBreak) + ' across the break)';
                    })() +
                    (function () {
                        const now = readLiveLatency();
                        if (now === null) { return ''; }
                        const mid = (typeof latencyAtHandover === 'number')
                            ? latencyAtHandover.toFixed(2) + 's at the handover -> ' : '';
                        if (typeof latencyAtBreak !== 'number') { return ', latency ' + mid + now.toFixed(2) + 's'; }
                        return ', latency ' + latencyAtBreak.toFixed(2) + 's -> ' + mid + now.toFixed(2) +
                            's (' + sign(now - latencyAtBreak) + ' across the break' +
                            (typeof latencyAtHandover === 'number'
                                ? ': ' + sign(latencyAtHandover - latencyAtBreak) + ' during, ' +
                                  sign(now - latencyAtHandover) + ' after'
                                : '') + ')';
                    })());
            }, 6000);
        }, 2000);
    }

    function describePlayback() {
        try {
            const player = getPlayer()?.player;
            const quality = player?.getQuality?.();
            if (!quality) {
                return 'quality unknown';
            }
            const mine = codecFamilyOf(quality.codecs);
            let siblings = '';
            try {
                const ladder = player.getQualities?.() || [];
                const same = ladder.filter((q) => codecFamilyOf(q.codecs) === mine).length;
                siblings = ', ' + same + '/' + ladder.length + ' variant(s) share the codec';
            } catch {}
            // The label is the player's opinion and goes stale during a backup swap: it keeps the
            // name it had while we hand it a different variant. videoWidth is what was decoded.
            let real = '';
            try {
                const video = document.getElementsByTagName('video')[0];
                if (video?.videoWidth) {
                    const actual = video.videoWidth + 'x' + video.videoHeight;
                    real = ' [decoding ' + actual + (actual === quality.width + 'x' + quality.height
                        ? '' : ' -- NOT what the label says') + ']';
                }
            } catch {}
            return quality.name + ' ' + mine + ' (' + quality.codecs + ')' + siblings + real;
        } catch (err) {
            return 'quality unreadable: ' + err;
        }
    }

    // Loop guard: a second reload inside this window degrades to pause/play. Shortening it turns
    // the mitigation back into the loop it exists to break.
    const RELOAD_COOLDOWN_MS = 90000;
    let lastReloadAt = 0;

    // True when it acted: a reload, or the pause/play that stands in for one.
    function reloadPlayer() {
        const found = ensurePlayerWired();
        if (!found) {
            log('warn', 'asked to reload but the player could not be found');
            return false;
        }
        // Never act on a pause the user made -- unless the media is gone, in which case there is
        // no user pause to respect.
        if ((found.player.isPaused?.() || found.player.core?.paused) && !mediaIsTornDown()) {
            log('debug', 'skipping reload, the player is paused');
            return false;
        }
        const sinceLast = Date.now() - lastReloadAt;
        if (lastReloadAt && sinceLast < RELOAD_COOLDOWN_MS) {
            // A torn-down player has nothing to pause: it waits for the next reload instead.
            if (mediaIsTornDown()) {
                logOnce('reload-wait', 'debug', 'player still gone -- waiting for the next reload');
                return false;
            }
            // Repeating a reload that settled nothing is what turns a mitigation into a loop.
            log('warn', 'second reload requested ' + Math.round(sinceLast / 1000) + 's after the last one' +
                ' -- using pause/play instead, the reload is not settling the break');
            return pauseResumePlayer();
        }
        clearOnce('reload-wait');
        lastReloadAt = Date.now();
        State.counters.reloads++;
        log('info', 'reloading the player');
        try {
            found.controller.setSrc({
                isNewMediaPlayerInstance: true,
                refreshAccessToken: Config.RefreshTokenOnReload
            });
            playerCache = null;
        } catch (err) {
            log('warn', 'setSrc failed: ' + err);
            return false;
        }
        postToWorkers({ key: 'PlayerReloaded' });
        playPlayer(found.player, 'reload');
        verifyResumed(true);
        return true;
    }

    function pauseResumePlayer() {
        const found = ensurePlayerWired();
        if (!found || found.player.isPaused?.() || found.player.core?.paused) {
            return false;
        }
        try {
            found.player.pause();
        } catch (err) {
            log('warn', 'pause failed: ' + err);
            return false;
        }
        playPlayer(found.player, 'pause/play');
        verifyResumed(true);
        return true;
    }

    // Player-core recovers shallow underruns but never retries a player gone
    // outright. Held before acting: an ordinary load shows the same signature for a second or two.
    const DEAD_PLAYER_SECONDS = 12;

    function startDeadPlayerWatch() {
        if (!Config.RecoverDeadPlayer) {
            return;
        }
        let everHealthy = false;
        let deadSince = 0;
        let reported = false;
        setInterval(() => {
            try {
                if (!mediaIsTornDown()) {
                    // One healthy sample licenses the watcher: without it a destroyed player and a
                    // page still loading look the same.
                    everHealthy = true;
                    deadSince = 0;
                    reported = false;
                    return;
                }
                if (!everHealthy) {
                    return;
                }
                if (!deadSince) {
                    deadSince = Date.now();
                    return;
                }
                const downFor = Math.round((Date.now() - deadSince) / 1000);
                if (downFor < DEAD_PLAYER_SECONDS) {
                    return;
                }
                if (!reported) {
                    reported = true;
                    State.counters.deadPlayers++;
                    log('warn', 'the player is gone -- no media, no buffer, ' + downFor + 's' +
                        (State.adActive ? ' (during an ad break)' : '') +
                        '; reloading it');
                }
                deadSince = Date.now();
                if (reloadPlayer()) { State.counters.recoveries++; }
            } catch (err) {
                log('debug', 'dead-player watch error: ' + err);
            }
        }, 3000);
    }

    // Octagon with the raised hand cut out of it, as one filled path.
    const MARK_PATH = 'M7.775 0a1.8 1.8 0 0 0-1.273.527L.528 6.503A1.8 1.8 0 0 0 0 7.775v8.45c0 .' +
        '478.19.936.528 1.274l5.974 5.974A1.8 1.8 0 0 0 7.775 24h8.45a1.8 1.8 0 0 0 1.273-.527l5.' +
        '975-5.974A1.8 1.8 0 0 0 24 16.225v-8.45a1.8 1.8 0 0 0-.527-1.272L17.498.527A1.8 1.8 0 0 ' +
        '0 16.225 0zm4.427 3c1.02 0 .958 1.108.958 1.108v6.784s-.009.218.16.218c.188 0 .175-.226.' +
        '175-.226l-.002-5.63s-.05-.986.959-.986c1.01 0 .97.983.97.983v7.621s.014.158.141.158c.127' +
        ' 0 .944-2.122.944-2.122s.451-1.497 2.576-1.1c.038.008-.167.688-.167.688l-2.283 6.556S15.' +
        '69 20.7 11.714 20.7c-5.044 0-4.808-5.407-4.814-5.405V7.562s-.016-.99.897-.99c.858 0 .849' +
        '.99.849.99l.007 3.583s-.004.172.167.172c.16 0 .141-.172.141-.172l.01-5.926s-.055-1.162.9' +
        '66-1.162c1.04 0 .983 1.142.983 1.142v5.611s-.005.204.152.204c.168 0 .154-.206.154-.206l.' +
        '01-6.693S11.18 3 12.202 3Z';

    // The script file is replaced by every update, so an edit to Config does not survive one.
    const BANNER_KEY = 'vaft2-banner';
    const BANNER_DEFAULTS = {
        ShowBanner: Config.ShowBanner,
        BlurBanner: Config.BlurBanner,
        SizeBanner: Config.SizeBanner,
        ColorBanner: Config.ColorBanner,
        HaloBanner: Config.HaloBanner
    };

    // A stored setting is honoured only while it still exists here and still holds the same kind
    // of value: one that has been renamed or repurposed is dropped rather than half-applied.
    function bannerPrefIsUsable(name, value) {
        return Object.prototype.hasOwnProperty.call(BANNER_DEFAULTS, name) &&
            typeof value === typeof BANNER_DEFAULTS[name];
    }

    function loadBannerPrefs() {
        let stored = null;
        try {
            stored = JSON.parse(localStorage.getItem(BANNER_KEY) || '{}');
        } catch (err) {
            log('debug', 'unreadable banner settings, staying on the defaults: ' + err);
            return;
        }
        if (!stored || typeof stored !== 'object') {
            return;
        }
        Object.keys(stored).forEach((name) => {
            if (bannerPrefIsUsable(name, stored[name])) {
                Config[name] = stored[name];
            }
        });
    }

    // Only what differs is written, and the key is removed once nothing does: a stored copy of
    // today's default would pin it against a later one.
    function saveBannerPrefs() {
        const kept = {};
        Object.keys(BANNER_DEFAULTS).forEach((name) => {
            if (Config[name] !== BANNER_DEFAULTS[name]) {
                kept[name] = Config[name];
            }
        });
        try {
            if (Object.keys(kept).length) {
                localStorage.setItem(BANNER_KEY, JSON.stringify(kept));
            } else {
                localStorage.removeItem(BANNER_KEY);
            }
        } catch (err) {
            log('debug', 'could not store the banner settings: ' + err);
        }
    }

    function updateBanner() {
        if (!Config.ShowBanner) {
            // Swept, not just skipped: the switch can be flipped through window.vaft2.config with
            // the overlay already up.
            try {
                document.querySelectorAll('.vaft2-overlay').forEach((el) => { el.remove(); });
            } catch (err) {
                log('debug', 'could not remove the banner: ' + err);
            }
            return;
        }
        const root = document.querySelector('.video-player');
        if (!root) {
            return;
        }
        let overlay = root.querySelector('.vaft2-overlay');
        if (!overlay) {
            overlay = document.createElement('div');
            overlay.className = 'vaft2-overlay';
            // Inline, not loaded: an <img> falls under the page's content policy, data: URIs
            // included, and currentColor lets one glyph serve every variant.
            overlay.innerHTML =
                '<div class="vaft2-mark" style="position:absolute;top:0;left:0;' +
                'padding:5px;transition:all 0.2s ease">' +
                '<svg viewBox="0 0 24 24" fill="currentColor" role="img"' +
                ' aria-label="ad blocked" style="display:block"><path d="' + MARK_PATH + '"/>' +
                '</svg></div>';
            overlay.style.display = 'none';
            root.appendChild(overlay);
        }
        // Re-read on every pass: the settings are reachable through window.vaft2.config with the
        // overlay already up.
        const mark = overlay.querySelector('.vaft2-mark');
        if (mark) {
            // drop-shadow traces the glyph's own alpha, not its box: an edge over a bright scene
            // without bringing back a panel. Blur first, so the halo follows the softened shape.
            mark.style.color = (typeof Config.ColorBanner === 'string' && Config.ColorBanner)
                ? Config.ColorBanner
                : 'white';
            mark.style.opacity = Config.BlurBanner ? '0.25' : '';
            const halo = (typeof Config.HaloBanner === 'string' && Config.HaloBanner)
                ? 'drop-shadow(0 0 2px ' + Config.HaloBanner + ')'
                : '';
            mark.style.filter = [Config.BlurBanner ? 'blur(1px)' : '', halo]
                .filter(Boolean).join(' ');
        }
        const glyph = overlay.querySelector('svg');
        if (glyph) {
            const side = Number(Config.SizeBanner) > 0 ? Number(Config.SizeBanner) : 20;
            glyph.style.width = side + 'px';
            glyph.style.height = side + 'px';
        }
        overlay.style.display = State.adActive && !State.adHeadLive ? 'block' : 'none';
    }

    // The head is live before the screen is: the backup already buffered plays out first, so the
    // banner goes off when playback passes the end of that buffer.
    let headLiveWait = null;

    function cancelHeadLiveWait() {
        if (headLiveWait) {
            clearInterval(headLiveWait);
            headLiveWait = null;
        }
    }

    // Once per break: at the screen's handover, or at the close when there was none.
    function reportBreakFinished() {
        if (State.exitReported) {
            return;
        }
        State.exitReported = true;
        log('info', 'ad break finished -- watched at ' + describePlayback());
        if (Config.TraceContinuity) {
            // Read at the handover, so a latency step can be placed in the break or in the swap.
            State.latencyAtHandover = readLiveLatency();
            Stalls.exits++;
            Stalls.lastExitAt = (typeof performance !== 'undefined' ? performance.now() : Date.now());
            reportExitBuffer();
        }
    }

    function bannerOffAfterBuffer() {
        cancelHeadLiveWait();
        const sample = readBufferedRanges();
        const until = sample && sample.tail !== null ? sample.tail : null;
        const done = () => {
            cancelHeadLiveWait();
            State.adHeadLive = true;
            log('info', 'live stream on screen again -- banner off');
            updateBanner();
            reportBreakFinished();
        };
        if (until === null || sample.at >= until) {
            done();
            return;
        }
        // Polled rather than timed, so a stall holds it; capped, so a replaced <video> cannot.
        const deadline = Date.now() + (until - sample.at) * 1000 + 5000;
        headLiveWait = setInterval(() => {
            if (!State.adActive) {
                cancelHeadLiveWait();
                return;
            }
            const video = document.getElementsByTagName('video')[0];
            if (!video || video.currentTime >= until || Date.now() > deadline) {
                done();
            }
        }, 250);
    }

    // Switching channel replaces the stream without a reload, and the playlist that would report
    // the end of the break stops being polled. Nothing expires on its own.
    const Navigation = { channel: null, left: null };

    // A late response for the channel being left can repopulate it. Narrow on purpose: embed
    // players have no channel in the location, and their breaks are real.
    function messageIsStale(data) {
        const channel = data.channel && String(data.channel).toLowerCase();
        if (!channel || channel === 'simulation' || !Navigation.left) {
            return false;
        }
        return channel === Navigation.left && channel !== Navigation.channel;
    }

    // Not exhaustive on purpose: a page mistaken for a channel still reads as a change on the way out.
    const NOT_A_CHANNEL = {
        directory: 1, videos: 1, settings: 1, subscriptions: 1, wallet: 1, drops: 1,
        friends: 1, downloads: 1, jobs: 1, turbo: 1, prime: 1, search: 1, u: 1, p: 1, '': 1
    };

    function channelFromLocation() {
        try {
            const parts = document.location.pathname.split('/').filter(Boolean);
            if (!parts.length) {
                return null;
            }
            if (parts[0] === 'popout' || parts[0] === 'moderator') {
                return parts[1] ? parts[1].toLowerCase() : null;
            }
            return NOT_A_CHANNEL[parts[0]] ? null : parts[0].toLowerCase();
        } catch (err) {
            log('debug', 'could not read a channel from the location: ' + err);
            return null;
        }
    }

    function resetForChannelChange(previous, next, how) {
        const carried = State.adActive;
        const afterAd = State.adHeadLive;
        Navigation.left = previous;
        cancelHeadLiveWait();
        State.adActive = false;
        State.adHeadLive = false;
        State.exitReported = false;
        State.adIsMidroll = false;
        State.activeBackupPlayerType = null;
        State.playerAdEvent = null;
        // Re-armed by default: the next channel is asked about on its own, and until it answers
        // the playlist machinery runs as usual.
        State.subAdFree = null;
        State.subAskedFor = null;
        // Buffer depth belongs to the playback that measured it.
        State.depthAtBreak = null;
        State.latencyAtBreak = null;
        State.latencyAtHandover = null;
        Stalls.lastExitAt = null;
        Stalls.prevEl = null;
        Stalls.prevCt = null;
        Stalls.frozen = 0;
        Stalls.inStall = false;
        clearOnce('blocking');
        clearOnce('leak');
        // The quality saved for a break belongs to the channel left.
        qualityBeforeBreak = null;

        // Releases the worker's copy of the break.
        postToWorkers({ key: 'ChannelChanged', value: previous });

        // Swept, not left to updateBanner: that only reaches the overlay under the current
        // .video-player, and React may have replaced it.
        try {
            document.querySelectorAll('.vaft2-overlay').forEach((el) => { el.style.display = 'none'; });
        } catch (err) {
            log('debug', 'could not hide the banner after a channel change: ' + err);
        }
        updateBanner();

        // No pause/play and no reload: Twitch is already rebuilding the stream.
        if (carried) {
            log('info', afterAd ? 'left the channel after the ad, before the break was closed -- state cleared'
                : 'left the channel mid-break -- state cleared');
        } else {
            log('debug', 'channel changed (nothing carried) via ' + how);
        }
    }

    // Keyed on history rather than on anything of Twitch's: pushState, replaceState and popstate are
    // the only ways a single-page app changes the URL, and they do not get renamed in a rebuild.
    function installNavigationWatch() {
        Navigation.channel = channelFromLocation();
        // how is logged: every change arriving as 'poll' means the history hooks are not reached.
        const onNavigate = (how) => {
            try {
                const next = channelFromLocation();
                if (next === Navigation.channel) {
                    return;
                }
                const previous = Navigation.channel;
                Navigation.channel = next;
                playerCache = null;
                resetForChannelChange(previous, next, how);
            } catch (err) {
                log('debug', 'navigation watch error: ' + err);
            }
        };
        ['pushState', 'replaceState'].forEach((name) => {
            const original = history[name];
            if (typeof original !== 'function') {
                return;
            }
            history[name] = function () {
                const result = original.apply(this, arguments);
                // After the call: the location only updates once the original has run.
                onNavigate(name);
                return result;
            };
        });
        window.addEventListener('popstate', () => onNavigate('popstate'));
        // Backstop for a navigation landing through neither: two seconds of stale banner at worst,
        // against the state staying stuck for the session.
        setInterval(() => onNavigate('poll'), 2000);
    }

    // Keys on the one effect no implementation can avoid: the video getting smaller than its
    // container. Recorded into a rolling buffer -- by the time it is noticed the DOM is clean.
    const OverlayAds = {
        pbypInstance: null,
        pbypSkips: 0,
        buffer: [],
        bufferLimit: 180,
        anomalyActive: false,
        seen: 0,
        styleEl: null,
        hidden: [],
        strip: null
    };

    // One sweep every 10s (20 ticks of the 500ms poll) while the mini-player is absent.
    const PBYP_LOOKUP_EVERY = 20;

    function findPictureByPictureContext() {
        const rootNode = document.querySelector('#root');
        const key = rootNode && Object.keys(rootNode).find((x) => x.startsWith('__reactContainer'));
        if (!key) {
            return null;
        }
        const seen = new Set();
        let found = null;
        (function walk(node, depth) {
            if (!node || found || depth > 4000 || seen.has(node)) {
                return;
            }
            seen.add(node);
            const state = node.stateNode && node.stateNode.state;
            if (state && typeof state === 'object' &&
                ('isShowingMirrorPbyPAdPod' in state || 'mirrorPbyPAdMetadata' in state)) {
                found = node.stateNode;
                return;
            }
            let child = node.child;
            while (child && !found) {
                walk(child, depth + 1);
                child = child.sibling;
            }
        })(rootNode[key], 0);
        return found;
    }

    function sampleOverlayState() {
        const video = document.getElementsByTagName('video')[0];
        const container = document.querySelector('.video-player');
        const videoRect = video ? video.getBoundingClientRect() : null;
        const containerRect = container ? container.getBoundingClientRect() : null;
        const iframes = [...document.querySelectorAll('iframe')].map((f) => String(f.src).slice(0, 90));

        // The walk is the full fiber sweep and the mini-player is usually absent: once found it is
        // kept, while missing it is retried every PBYP_LOOKUP_EVERY ticks, well inside an ad pod.
        if (!OverlayAds.pbypInstance || !OverlayAds.pbypInstance.state) {
            if (OverlayAds.pbypSkips > 0) {
                OverlayAds.pbypSkips--;
            } else {
                OverlayAds.pbypInstance = findPictureByPictureContext();
                OverlayAds.pbypSkips = OverlayAds.pbypInstance ? 0 : PBYP_LOOKUP_EVERY;
            }
        }
        const pbyp = OverlayAds.pbypInstance && OverlayAds.pbypInstance.state;

        return {
            t: new Date().toISOString().slice(11, 19),
            vw: videoRect ? Math.round(videoRect.width) : null,
            vh: videoRect ? Math.round(videoRect.height) : null,
            cw: containerRect ? Math.round(containerRect.width) : null,
            ch: containerRect ? Math.round(containerRect.height) : null,
            // Normal playback sits at 1.
            ratio: videoRect && containerRect && containerRect.width
                ? Math.round((videoRect.width / containerRect.width) * 100) / 100
                : null,
            // Letterboxing shrinks the picture legitimately; a squeezeback keeps the two aspects
            // equal.
            videoAspect: videoRect && videoRect.height
                ? Math.round((videoRect.width / videoRect.height) * 100) / 100 : null,
            containerAspect: containerRect && containerRect.height
                ? Math.round((containerRect.width / containerRect.height) * 100) / 100 : null,
            iframes: iframes.length,
            adIframes: iframes.filter((s) => /amazon-adsystem|doubleclick|imasdk/.test(s)).length,
            iframeList: iframes,
            streamAd: State.adActive,
            playerState: (() => { try { return getPlayer()?.player?.getState?.(); } catch { return null; } })(),
            pbyp: pbyp ? {
                isShowing: pbyp.isShowing, showingMirrorPod: pbyp.isShowingMirrorPbyPAdPod,
                status: pbyp.status, rollType: pbyp.rollType, adSessionID: pbyp.adSessionID,
                hasMetadata: !!pbyp.mirrorPbyPAdMetadata
            } : null
        };
    }

    function pollOverlayAds() {
        try {
            const sample = sampleOverlayState();
            OverlayAds.buffer.push(sample);
            if (OverlayAds.buffer.length > OverlayAds.bufferLimit) {
                OverlayAds.buffer.shift();
            }
            // Iframe count is recorded, not a trigger. Aspect equality separates a squeezeback from
            // letterboxing.
            const sameAspect = sample.videoAspect !== null && sample.containerAspect !== null &&
                Math.abs(sample.videoAspect - sample.containerAspect) <= sample.containerAspect * 0.05;
            const shrunk = sample.ratio !== null && sample.ratio < 0.9 && sameAspect;
            // hasMetadata is out: it means metadata is loaded, not that an ad is on screen.
            const pbypActive = !!(sample.pbyp && (sample.pbyp.showingMirrorPod || sample.pbyp.isShowing ||
                sample.pbyp.rollType || sample.pbyp.adSessionID));
            const anomalous = shrunk || pbypActive;

            if (anomalous && !OverlayAds.anomalyActive) {
                OverlayAds.anomalyActive = true;
                OverlayAds.seen++;
                State.counters.overlayAds = OverlayAds.seen;
                log('warn', 'OVERLAY AD suspected (shrunk=' + shrunk +
                    ' pbypActive=' + pbypActive + ') -- ' + JSON.stringify(sample));
                log('debug', 'OVERLAY AD layout: ' + JSON.stringify(describeOverlayLayout()));
                const before = OverlayAds.buffer.slice(-21, -1);
                log('debug', 'OVERLAY AD preceding 20 samples: ' + JSON.stringify(before));
            } else if (!anomalous && OverlayAds.anomalyActive) {
                OverlayAds.anomalyActive = false;
                log('warn', 'OVERLAY AD ended -- ' + JSON.stringify(sample));
            }
        } catch (err) {
            log('debug', 'overlay-ad poll error: ' + err);
        }
    }

    // Observation only. Twitch's class names are hashed and change between builds, so this records
    // what was there rather than matching by name.
    function describeOverlayLayout() {
        const video = document.getElementsByTagName('video')[0];
        if (!video) {
            return { err: 'no video' };
        }
        const box = (el) => {
            const r = el.getBoundingClientRect();
            return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
        };
        const chain = [];
        for (let node = video, i = 0; node && node.tagName !== 'BODY' && i < 8; node = node.parentElement, i++) {
            chain.push(Object.assign({
                tag: node.tagName,
                cls: String(node.className || '').split(' ').slice(0, 3).join(' ').slice(0, 60),
                inline: (node.getAttribute('style') || '').slice(0, 140)
            }, box(node)));
        }
        return { chain };
    }

    // -- client-side ad manager ---------------------------------------------------------------
    // Found through webpack's module registry by its static method names, which minification keeps:
    // nothing hardcoded. The decline reason is Twitch's own, so it does not stand out.
    const AD_DECLINE_REASON = 'player_size';
    // 500ms apart. On a cold cache the bundle can be slow to arrive, so the budget is two minutes.
    const AD_DECLINE_ATTEMPTS = 240;
    const AdManager = { applied: false, attempts: 0, reason: null, moduleId: null };

    function webpackRequire() {
        const key = Object.keys(window).find((k) => /^webpackChunk/i.test(k));
        const queue = key ? window[key] : null;
        if (!queue || typeof queue.push !== 'function') {
            return null;
        }
        // The runtime callback fires synchronously, but only once webpack owns the array. Before
        // that this is a plain append, so the entry has to be taken back out.
        let req = null;
        const entry = [[Symbol('vaft2')], {}, (r) => { req = r; }];
        queue.push(entry);
        if (!req) {
            const at = queue.indexOf(entry);
            if (at !== -1) {
                queue.splice(at, 1);
            }
            return null;
        }
        return req;
    }

    function findAdManagerClass(req) {
        const factories = req.m || {};
        for (const id of Object.keys(factories)) {
            let source;
            try {
                source = Function.prototype.toString.call(factories[id]);
            } catch { continue; }
            // Both markers: the component that calls startProcessingRequests matches the first
            // alone and does not hold the class.
            if (source.indexOf('startProcessingRequests') === -1 || source.indexOf('declineReason') === -1) {
                continue;
            }
            let exports;
            try {
                exports = req(id);
            } catch { continue; }
            if (!exports) {
                continue;
            }
            for (const name of Object.keys(exports)) {
                let value;
                try {
                    value = exports[name];
                } catch { continue; }
                if (typeof value === 'function'
                    && typeof value.startProcessingRequests === 'function'
                    && typeof value.decline === 'function') {
                    return { id, name, manager: value };
                }
            }
        }
        return null;
    }

    function declineClientSideAds() {
        const req = webpackRequire();
        if (!req) {
            return false;
        }
        const found = findAdManagerClass(req);
        if (!found) {
            return false;
        }
        AdManager.moduleId = found.id + '.' + found.name;
        if (found.manager.declineReason) {
            // Twitch got there first -- turbo, an experiment, a savant flag. Logged apart only so
            // the reason is attributable.
            AdManager.applied = true;
            AdManager.reason = String(found.manager.declineReason);
            log('info', 'client-side ad manager was already declined by Twitch (' + AdManager.reason + ')');
            return true;
        }
        // {sendEvent:false} is their own switch for not reporting the decline. Faking hasTurbo
        // reaches the same gate but is echoed back on every pageview.
        found.manager.decline(AD_DECLINE_REASON, { sendEvent: false });
        AdManager.reason = String(found.manager.declineReason || '');
        AdManager.applied = !!AdManager.reason;
        if (!AdManager.applied) {
            log('warn', 'ad manager found at ' + AdManager.moduleId + ' but decline did not take');
            return false;
        }
        log('info', 'client-side ad manager declined at ' + AdManager.moduleId
            + ' (' + AdManager.reason + ') -- display ads will not be requested');
        return true;
    }

    function startAdManagerDecline() {
        if (!Config.DeclineClientSideAds) {
            return;
        }
        // Applying before Twitch calls startProcessingRequests() is the point: the queue checks
        // declineReason when it drains, so the first request of the session never leaves either.
        (function attempt() {
            AdManager.attempts++;
            let done = false;
            try {
                done = declineClientSideAds();
            } catch (err) {
                log('debug', 'ad manager lookup failed: ' + (err?.message || err));
            }
            if (done) {
                return;
            }
            if (AdManager.attempts >= AD_DECLINE_ATTEMPTS) {
                log('warn', 'client-side ad manager not found after ' + AdManager.attempts
                    + ' attempts -- display ads are NOT blocked');
                return;
            }
            setTimeout(attempt, 500);
        })();
    }

    // Apart from the ads stitched into the playlist (see rewriteVodToken), a VOD player asks the ad
    // edge for a VAST and plays it apart. An empty VAST is the answer Twitch gives when it has
    // nothing to sell, and the VOD starts at once.
    const VOD_AD_REQUEST = /^https:\/\/edge\.ads\.twitch\.tv\/[^?]*\/3p\/ads\?/;
    const EMPTY_VAST = 'data:text/xml;charset=utf-8,' + encodeURIComponent('<VAST version="3.0"/>');

    function isVodAdRequest(url) {
        if (!VOD_AD_REQUEST.test(url)) {
            return false;
        }
        try {
            // v is the video's broadcast type (archive, highlight, upload, premiere); absent on a live stream.
            const type = JSON.parse(new URL(url).searchParams.get('pj') || '{}').v;
            return typeof type === 'string' && type !== '';
        } catch {
            return false;
        }
    }

    function installVodAdHook() {
        if (!Config.DeclineClientSideAds) {
            return;
        }
        const open = XMLHttpRequest.prototype.open;
        XMLHttpRequest.prototype.open = function (method, url) {
            if (isVodAdRequest(String(url))) {
                logOnce('vod-ad', 'info', 'VOD ad request answered with an empty VAST');
                const args = Array.from(arguments);
                args[1] = EMPTY_VAST;
                return open.apply(this, args);
            }
            return open.apply(this, arguments);
        };
    }

    // VOD tokens only: live tokens go through rewriteGqlBody. A VOD token asked as web carries
    // server-side ad insertion; asked as ps4 it has none and keeps the full quality ladder.
    const VOD_TOKEN_PLATFORM = 'ps4';

    function rewriteVodToken(init, realFetch) {
        if (!init || typeof init.body !== 'string' || !init.body.includes('isVod')) {
            return null;
        }
        let parsed;
        try {
            parsed = JSON.parse(init.body);
        } catch {
            return null;
        }
        const operations = Array.isArray(parsed) ? parsed : [parsed];
        let rewritten = false;
        operations.forEach((op) => {
            if (op?.variables?.isVod === true && op.variables.platform === 'web') {
                op.variables.platform = VOD_TOKEN_PLATFORM;
                rewritten = true;
            }
        });
        return rewritten ? askVodToken(init, parsed, realFetch) : null;
    }

    // A refused or broken answer falls back to the player's own request.
    function askVodToken(init, parsed, realFetch) {
        const gql = 'https://gql.twitch.tv/gql';
        const asIs = () => realFetch(gql, init);
        return realFetch(gql, { ...init, body: JSON.stringify(parsed) }).then(async (response) => {
            if (response.status === 200) {
                const answer = await response.clone().json().catch(() => null);
                const answers = Array.isArray(answer) ? answer : [answer];
                if (answers.some((a) => a?.data?.videoPlaybackAccessToken?.signature)) {
                    log('info', 'VOD token asked as ' + VOD_TOKEN_PLATFORM +
                        ' -- no server-side ads');
                    return response;
                }
            }
            log('warn', 'VOD token refused as ' + VOD_TOKEN_PLATFORM +
                ' -- asking as the player did');
            return asIs();
        }).catch((err) => {
            log('warn', 'VOD token request failed, sending it untouched: ' + err);
            return asIs();
        });
    }

    function startOverlayAdWatch() {
        if (!Config.WatchOverlayAds) {
            return;
        }
        // 500ms: fast enough that a shrink transition lands in the buffer, and it costs two
        // getBoundingClientRect calls.
        setInterval(pollOverlayAds, 500);
        pollOverlayAds();
    }

    // Generous against the two a page actually runs.
    const WORKER_KEEP = 8;

    // The page's login and device, for the subscription check only.
    const GQL = {
        clientId: 'kimne78kx3ncx6brgo4mv6wki5h1ko',
        deviceId: null,
        authorization: undefined
    };

    log('info', backupRequest ? 'backup requests go through GM_xmlhttpRequest'
        : 'GM_xmlhttpRequest is not available -- backup requests use the page\'s fetch');

    async function performWorkerFetch(request) {
        if (backupRequest) {
            return backupRequest(request);
        }
        try {
            const response = await window.__vaft2RealFetch(request.url, request.options);
            return {
                id: request.id,
                status: response.status,
                statusText: response.statusText,
                headers: Object.fromEntries(response.headers.entries()),
                body: await response.text()
            };
        } catch (err) {
            return { id: request.id, error: err?.message || String(err) };
        }
    }

    function postToWorkers(message) {
        State.workers.forEach((worker) => {
            try {
                worker.postMessage(message);
            } catch (err) {
                log('debug', 'could not post to a worker: ' + err);
            }
        });
    }

    // fetch takes a string, a URL or a Request, and Twitch uses all three. A Request carries its
    // body inside, readable only through a clone.
    function urlOfRequest(input) {
        try {
            if (typeof input === 'string') { return input; }
            if (typeof URL !== 'undefined' && input instanceof URL) { return input.href; }
            if (input && typeof input.url === 'string') { return input.url; }
        } catch {}
        return '';
    }

    function installFetchHook() {
        const realFetch = window.fetch;
        window.__vaft2RealFetch = realFetch;

        window.fetch = function (input, init) {
            // Not async on purpose: anything thrown here escapes synchronously into Twitch's own
            // code, so every access below has to tolerate the shape it is given.
            const caller = this;
            const original = arguments;
            try {
                const url = urlOfRequest(input);
                if (url.includes('gql.twitch.tv')) {
                    captureGqlHeaders(init && init.headers ? init : input);
                    if (init && typeof init.body === 'string') {
                        const rewritten = rewriteVodToken(init, realFetch) ||
                            rewriteGqlBody(init, realFetch);
                        if (rewritten) {
                            return rewritten;
                        }
                    } else if (input && typeof input.clone === 'function' && typeof input.text === 'function') {
                        // Reading a Request body consumes it, so the clone is not optional. On any
                        // failure the original call goes through untouched.
                        return input.clone().text().then((body) => {
                            // The method is carried: the batch-splice path re-sends this object,
                            // and without it fetch defaults to GET and the player's own token
                            // request fails.
                            const shim = { method: input.method, body, headers: input.headers };
                            const rewritten = rewriteVodToken(shim, realFetch) ||
                                rewriteGqlBody(shim, realFetch);
                            if (rewritten) {
                                return rewritten;
                            }
                            return realFetch.apply(caller, original);
                        }).catch(() => realFetch.apply(caller, original));
                    }
                }
            } catch (err) {
                log('warn', 'fetch hook error, passing the request through untouched: ' + err);
            }
            return realFetch.apply(this, arguments);
        };
    }

    function readHeader(headers, name) {
        if (!headers) {
            return undefined;
        }
        // Headers.get is case-insensitive, a plain object is not, so neither shape can be handled
        // by bracket access alone.
        if (typeof headers.get === 'function') {
            return headers.get(name) ?? undefined;
        }
        if (headers[name] !== undefined) {
            return headers[name];
        }
        const lower = name.toLowerCase();
        const key = Object.keys(headers).find((x) => x.toLowerCase() === lower);
        return key === undefined ? undefined : headers[key];
    }

    function captureGqlHeaders(init) {
        const headers = init && init.headers;
        if (!headers) {
            return;
        }
        const deviceId = readHeader(headers, 'X-Device-Id') ?? readHeader(headers, 'Device-ID');
        const authorization = readHeader(headers, 'Authorization');
        if (typeof deviceId === 'string') { GQL.deviceId = deviceId; }
        if (typeof authorization === 'string') { GQL.authorization = authorization; }
        // Earliest point the check can carry the page's credentials. Logged out it is never asked:
        // there is no subscription to find.
        if (GQL.authorization) {
            detectSubscription(channelFromLocation());
        }
    }

    // AdRequestHandling carries the viewer's relationship with the channel. Asked alone: Twitch's
    // own batch answers after the master playlist is requested, too late to stand anything down.
    const AD_REQUEST_HANDLING_HASH = '61a5ecca6da3d924efa9dbde811e051b8a10cb6bd0fe22c372c2f4401f3e88d1';

    // Null self, null subscriptionBenefit, or a product that is not ad-free all fall to false:
    // every way of not knowing leaves us armed.
    function subscriptionIsAdFree(answer) {
        return answer?.data?.user?.self?.subscriptionBenefit?.product?.hasAdFree === true;
    }

    function detectSubscription(channel) {
        if (!Config.DetectSubscription || !channel || State.subAskedFor === channel) {
            return;
        }
        State.subAskedFor = channel;
        const realFetch = window.__vaft2RealFetch || window.fetch;
        const headers = { 'Client-ID': GQL.clientId, 'Content-Type': 'text/plain;charset=UTF-8' };
        if (GQL.authorization) { headers['Authorization'] = GQL.authorization; }
        if (GQL.deviceId) { headers['X-Device-Id'] = GQL.deviceId; }
        // isVOD, not isVod: PlaybackAccessToken spells the same idea with a lowercase d and the
        // two documents do not accept each other's spelling.
        const body = [{
            operationName: 'AdRequestHandling',
            variables: { isLive: true, login: channel, isVOD: false, vodID: '', isCollection: false, collectionID: '' },
            extensions: { persistedQuery: { version: 1, sha256Hash: AD_REQUEST_HANDLING_HASH } }
        }];
        realFetch('https://gql.twitch.tv/gql', { method: 'POST', headers, body: JSON.stringify(body) })
            .then((response) => (response.ok ? response.json() : null))
            .then((json) => {
                const answer = Array.isArray(json) ? json[0] : json;
                // The answer describes the channel it was asked about, not the one being watched
                // now: a fast channel change would otherwise stand back on the wrong stream.
                if (!answer || channel !== channelFromLocation() || !subscriptionIsAdFree(answer)) {
                    return;
                }
                State.subAdFree = channel;
                log('info', 'ad-free subscription here:' +
                    ' standing back from playlist handling for this visit');
                postToWorkers({ key: 'StandBack', value: channel });
            })
            .catch((err) => {
                // Not retried: staying armed is the safe answer, and a retry loop on a failing
                // endpoint would ask once per playlist poll.
                log('debug', 'subscription check failed: ' + err);
            });
    }

    function rewriteGqlBody(init, realFetch) {
        if (!init || typeof init.body !== 'string' || !init.body.includes('PlaybackAccessToken')) {
            return null;
        }
        let parsed;
        try {
            parsed = JSON.parse(init.body);
        } catch {
            log('debug', 'unreadable PlaybackAccessToken body, left alone');
            return null;
        }
        const operations = Array.isArray(parsed) ? parsed : [parsed];
        const isPictureByPicture = (op) => typeof op?.variables?.playerType === 'string' &&
            op.variables.playerType.includes('picture-by-picture');

        // Mini player above chat. Denied locally rather than by sending something the server will
        // reject: a rejection shaped like an error is the kind Twitch retries.
        if (operations.length > 0 && operations.every(isPictureByPicture)) {
            const denied = () => ({ data: { streamPlaybackAccessToken: null, videoPlaybackAccessToken: null } });
            const body = Array.isArray(parsed) ? operations.map(denied) : denied();
            // At info: the only record that this defence runs at all.
            log('info', 'denied a picture-by-picture token locally');
            return Promise.resolve(new Response(JSON.stringify(body), {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
            }));
        }
        if (Array.isArray(parsed) && operations.some(isPictureByPicture)) {
            // Responses match by position: the batch goes out without the mini-player entries and
            // their denials are spliced back. Emptying the body would take the player's token down
            // too.
            const denyAt = [];
            const kept = [];
            operations.forEach((op, i) => { (isPictureByPicture(op) ? denyAt : kept).push(i); });
            log('debug', 'picture-by-picture batched with ' + kept.length + ' other operation(s)' +
                ' -- denying position(s) ' + denyAt.join(',') + ' and passing the rest');
            const trimmed = kept.map((i) => operations[i]);
            const outgoing = { ...init, body: JSON.stringify(trimmed) };
            return realFetch('https://gql.twitch.tv/gql', outgoing).then(async (response) => {
                if (response.status !== 200) { return response; }
                const answers = await response.json();
                const array = Array.isArray(answers) ? answers : [answers];
                const recomposed = [];
                let k = 0;
                operations.forEach((op, i) => {
                    recomposed[i] = isPictureByPicture(op)
                        ? { data: { streamPlaybackAccessToken: null, videoPlaybackAccessToken: null } }
                        : array[k++];
                });
                return new Response(JSON.stringify(recomposed), {
                    status: 200, headers: { 'Content-Type': 'application/json' }
                });
            }).catch((err) => {
                log('warn', 'splicing the picture-by-picture batch failed, sending it untouched: ' + err);
                return realFetch('https://gql.twitch.tv/gql', init);
            });
        }

        // No playerType rewrite here on purpose: it adds latency and no player type is ad-free.
        return null;
    }

    // Authored as worker code, not page functions put through toString(), so there is no hidden
    // dependency on page scope. No template literals below: this block is itself inside one.
    const WORKER_SOURCE = `
'use strict';

// VAFT2_INIT is prepended as a JSON literal rather than posted: Twitch's wasm worker reads every
// message to the worker and throws on ours. Anything still sent is hidden from it below.
var CONFIG = VAFT2_INIT.config;
var GQLState = VAFT2_INIT.gql;

var streamsByChannel = Object.create(null);
var streamsByPlaylistUrl = Object.create(null);
var adSegments = new Map();
var pendingFetches = new Map();
var lastReloadAt = 0;
// Channels the page told us are subscribed with an ad-free product. Keyed by channel because a
// visit can leave and come back, and the answer belongs to the channel it was asked about.
var standBack = Object.create(null);
var onceMessages = new Map();

// Zero bytes: we never learn the SourceBuffer's codec, and an avc1 frame is fatal on hevc (Error
// #3000). MSE treats an empty append as a no-op and the player still gets its 200.
function emptySegmentResponse() {
    return new Response(new ArrayBuffer(0), {
        status: 200,
        statusText: 'OK',
        headers: { 'Content-Type': 'video/mp4', 'Content-Length': '0' }
    });
}

function wlog(level, message) {
    self.postMessage({ key: 'Log', level: level, message: message });
}

function wlogOnce(key, level, message) {
    if (onceMessages.get(key) === message) { return; }
    onceMessages.set(key, message);
    wlog(level, message);
}

function parseAttributes(line) {
    var out = Object.create(null);
    var parts = line.split(/(?:^|,)((?:[^=]*)=(?:"[^"]*"|[^,]*))/).filter(Boolean);
    for (var i = 0; i < parts.length; i++) {
        var idx = parts[i].indexOf('=');
        if (idx < 0) { continue; }
        var key = parts[i].substring(0, idx);
        var raw = parts[i].substring(idx + 1);
        var num = Number(raw);
        out[key] = Number.isNaN(num) ? (raw.charAt(0) === '"' ? JSON.parse(raw) : raw) : num;
    }
    return out;
}

// Both dialects tried regardless of the URL: the flag may come from a URL other than this text's.
function readServerTime(text) {
    var v2 = text.match(/#EXT-X-SESSION-DATA:DATA-ID="SERVER-TIME",VALUE="([^"]+)"/);
    if (v2 && v2.length > 1) { return v2[1]; }
    var v1 = text.match(/SERVER-TIME="([0-9.]+)"/);
    return v1 && v1.length > 1 ? v1[1] : null;
}

function writeServerTime(text, serverTime) {
    if (!serverTime) { return text; }
    if (text.indexOf('#EXT-X-SESSION-DATA:DATA-ID="SERVER-TIME"') >= 0) {
        return text.replace(/(#EXT-X-SESSION-DATA:DATA-ID="SERVER-TIME",VALUE=")[^"]+(")/, '$1' + serverTime + '$2');
    }
    return text.replace(/(SERVER-TIME=")[0-9.]+"/, 'SERVER-TIME="' + serverTime + '"');
}

// Every backup request is made by the page, which sends it as a viewer of its own.
function pageFetch(url, options) {
    return new Promise(function (resolve, reject) {
        var id = Math.random().toString(36).substring(2, 15);
        pendingFetches.set(id, { resolve: resolve, reject: reject });
        self.postMessage({
            key: 'FetchRequest',
            value: { id: id, url: url, options: options }
        });
    });
}

function gqlRequest(body) {
    return pageFetch('https://gql.twitch.tv/gql',
        { method: 'POST', body: JSON.stringify(body), headers: { 'Client-ID': GQLState.clientId } });
}

// An optimisation: Twitch's own client sends the full document, so a refusal just switches
// the session over to it.
var PERSISTED_HASH = 'ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9';
var TOKEN_QUERY = 'query PlaybackAccessToken($login: String!, $isLive: Boolean!, $vodID: ID!, $isVod: Boolean!, $playerType: String!, $platform: String!) {' +
    ' streamPlaybackAccessToken(channelName: $login, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) { value signature }' +
    ' videoPlaybackAccessToken(id: $vodID, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isVod) { value signature }' +
    ' }';

// Player types that belong to a mobile client and are asked for with its platform.
var PLATFORM_MOBILE = { autoplay: 1, mobile_feed: 1 };

// 'type/platform' asks for a type on an explicit platform.
function backupPlatform(playerType) {
    var slash = playerType.indexOf('/');
    if (slash > 0) { return playerType.slice(slash + 1); }
    return PLATFORM_MOBILE[playerType] ? 'android' : 'web';
}

function requestAccessToken(channel, playerType) {
    var variables = {
        isLive: true, login: channel, isVod: false, vodID: '',
        playerType: playerType.split('/')[0], platform: backupPlatform(playerType)
    };
    var body = { operationName: 'PlaybackAccessToken', variables: variables };
    if (CONFIG.tokenMode === 'persisted') {
        body.extensions = { persistedQuery: { version: 1, sha256Hash: PERSISTED_HASH } };
    } else {
        body.query = TOKEN_QUERY;
    }
    return gqlRequest(body).then(function (response) {
        if (response.status !== 200) {
            throw new Error('token request returned ' + response.status);
        }
        return response.json();
    }).then(function (json) {
        if (json && json.data && json.data.streamPlaybackAccessToken) {
            return json.data.streamPlaybackAccessToken;
        }
        if (CONFIG.tokenMode === 'persisted') {
            CONFIG.tokenMode = 'document';
            self.postMessage({ key: 'TokenModeChanged', value: 'document' });
            wlog('debug', 'the persisted-query hash was refused; falling back to the full GQL document');
            return requestAccessToken(channel, playerType);
        }
        var errors = json && json.errors ? json.errors.map(function (e) { return e.message; }).join(', ') : 'no token in the response';
        throw new Error(errors);
    });
}

function buildUsherUrl(stream, token, platform) {
    var base = new URL(stream.usherBase);
    var url = new URL(base.origin + base.pathname);
    url.searchParams.set('allow_source', 'true');
    // Carries the prefetch hints the player times its low-latency buffer on.
    url.searchParams.set('fast_bread', 'true');
    if (platform) { url.searchParams.set('platform', platform); }
    url.searchParams.set('sig', token.signature);
    url.searchParams.set('token', token.value);
    return url.href;
}

// hev1 and hvc1 are both HEVC and interchangeable here; everything else is compared on the part
// before the first dot, which is what distinguishes the decoders.
function codecFamily(codecs) {
    if (!codecs) { return null; }
    var base = String(codecs).split(',')[0].trim().split('.')[0].toLowerCase();
    if (base === 'hev1' || base === 'hvc1') { return 'hevc'; }
    if (base.indexOf('avc') === 0) { return 'avc'; }
    if (base.indexOf('av0') === 0) { return 'av1'; }
    return base;
}

function ladderFamilies(masterText) {
    var out = [];
    var re = /CODECS="([^"]+)"/g, m;
    while ((m = re.exec(masterText))) {
        var f = codecFamily(m[1]);
        if (f && out.indexOf(f) < 0) { out.push(f); }
    }
    return out;
}

// Same codec is mandatory: handing an avc1 playlist to a player decoding hev1 stops it dead until
// the page is reloaded by hand. No compatible variant means null: the caller has the player switch codec.
function pickVariant(masterText, want) {
    var lines = masterText.replace(/\\r/g, '').split('\\n');
    var all = [];
    for (var i = 0; i < lines.length - 1; i++) {
        if (lines[i].indexOf('#EXT-X-STREAM-INF') !== 0 || lines[i + 1].indexOf('.m3u8') < 0) { continue; }
        var attrs = parseAttributes(lines[i]);
        if (!attrs['RESOLUTION']) { continue; }
        all.push({ url: lines[i + 1], resolution: attrs['RESOLUTION'], frameRate: attrs['FRAME-RATE'], codecs: attrs['CODECS'] });
    }
    if (!all.length) { return null; }

    var pool = all;
    var wantFamily = want && codecFamily(want.codecs);
    if (wantFamily) {
        pool = all.filter(function (v) { return codecFamily(v.codecs) === wantFamily; });
        if (!pool.length) {
            wlogOnce('codec', 'info', 'backup ladder carries no ' + wantFamily + ' variant while the player is decoding ' + wantFamily + ' - asking the player to switch for the break');
            return null;
        }
    }

    var wantPixels = 0;
    if (want && want.resolution) {
        var wh = want.resolution.split('x');
        wantPixels = Number(wh[0]) * Number(wh[1]);
    }
    // Ranked, not chosen: renditions are usually stitched together, but one more playlist fetch is
    // cheaper than abandoning a ladder already paid for.
    var ranked = pool.slice().map(function (v) {
        var parts = v.resolution.split('x');
        var px = Number(parts[0]) * Number(parts[1]);
        var sameRes = want && v.resolution === want.resolution;
        var sameFps = want && String(v.frameRate) === String(want.frameRate);
        return { url: v.url, resolution: v.resolution, rank: (sameRes && sameFps) ? -2 : (sameRes ? -1 : 1),
                 delta: Math.abs(px - wantPixels) };
    });
    ranked.sort(function (a, b) { return a.rank - b.rank || a.delta - b.delta; });
    return ranked;
}


// The substring Twitch puts in a stitched break. A fact about their playlist format, not a
// preference: any other value silently stops every detection in this file.
var AD_SIGNIFIER = 'stitched';

function hasAdMarkers(text) {
    return text.indexOf(AD_SIGNIFIER) >= 0;
}

// Whether the newest segment is live content: the break is over on screen well before its
// segments leave the window.
function headIsLive(text) {
    var i = text.lastIndexOf('#EXTINF');
    if (i < 0) { return false; }
    var end = text.indexOf('\\n', i);
    var line = text.slice(i, end < 0 ? text.length : end).replace('\\r', '');
    return line.slice(-5) === ',live';
}

// Removes ad segments, the low-latency prefetch hints while an ad is running, and the DATERANGEs
// that light Twitch's own ad UI.
function stripAds(text, stream) {
    var lines = text.replace(/\\r/g, '').split('\\n');
    var stripped = false;
    for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        // The overlay comes up from the marker alone. These two DATERANGE classes are the only ones
        // exclusive to a break; the ad URL and click-tracking ride on the stitched-ad line.
        if (line.indexOf('#EXT-X-DATERANGE') === 0 &&
            (line.indexOf('CLASS="twitch-stitched-ad"') >= 0 ||
             line.indexOf('CLASS="twitch-ad-quartile"') >= 0)) {
            lines[i] = '';
            continue;
        }
        if (i < lines.length - 1 && line.indexOf('#EXTINF') === 0 && line.indexOf(',live') < 0) {
            // Cached, not removed: an all-ad playlist with no media goes to Ended and Twitch shows
            // the channel offline. Kept, they are answered with an empty body.
            adSegments.set(lines[i + 1], Date.now());
            stripped = true;
        }
    }
    if (stripped) {
        // Prefetch hints do get removed: a prefetched ad segment is displayed before we ever see
        // the playlist entry that would have let us cache it.
        for (var j = 0; j < lines.length; j++) {
            if (lines[j].indexOf('#EXT-X-TWITCH-PREFETCH:') === 0) { lines[j] = ''; }
        }
    }
    var cutoff = Date.now() - 120000;
    adSegments.forEach(function (at, key) { if (at < cutoff) { adSegments.delete(key); } });
    return lines.filter(function (l) { return l !== ''; }).join('\\n');
}

// Twitch stitches a break into the sessions it is already serving, so a backup session (token plus
// usher master) is opened ahead and read only inside a break. Once read it is spent.
var BACKUP_RECOVER_LIMIT = 3;
// Unread sessions are renewed too, so the one read at a break is never an old one.
var BACKUP_SESSION_MAX_AGE_MS = 600000;

function fetchBackupMaster(stream, playerType) {
    if (stream.backupMasters[playerType]) {
        return Promise.resolve(stream.backupMasters[playerType]);
    }
    if (stream.backupPending[playerType]) { return stream.backupPending[playerType]; }
    var pending = requestAccessToken(stream.channel, playerType)
        .then(function (token) {
            return pageFetch(buildUsherUrl(stream, token, backupPlatform(playerType)), {});
        })
        .then(function (response) {
            if (response.status !== 200) { throw new Error('usher returned ' + response.status); }
            return response.text();
        })
        .then(function (text) {
            delete stream.backupPending[playerType];
            stream.backupMasters[playerType] = text;
            stream.backupOpenedAt[playerType] = Date.now();
            stream.backupGen[playerType] = (stream.backupGen[playerType] || 0) + 1;
            delete stream.backupUsed[playerType];
            return text;
        }, function (err) {
            delete stream.backupPending[playerType];
            throw err;
        });
    stream.backupPending[playerType] = pending;
    return pending;
}

function dropBackupSession(stream, playerType) {
    delete stream.backupMasters[playerType];
    delete stream.backupOpenedAt[playerType];
    delete stream.backupUsed[playerType];
}

// Outside a break: drops every spent or aged session and keeps a fresh, unread one ready.
function refreshBackupSession(stream) {
    var now = Date.now();
    for (var pt in stream.backupMasters) {
        if (stream.backupUsed[pt] || now - stream.backupOpenedAt[pt] > BACKUP_SESSION_MAX_AGE_MS) {
            dropBackupSession(stream, pt);
        }
    }
    if (!CONFIG.backupPlayerTypes.length || standBack[stream.channel]) { return; }
    fetchBackupMaster(stream, CONFIG.backupPlayerTypes[0]).catch(function () {});
}

function workerSleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

function onMasterPlaylist(url, text) {
    var match = new URL(url).pathname.match(/([^\\/]+)(?=\\.\\w+$)/);
    if (!match) {
        wlog('warn', 'could not read a channel name from ' + url);
        return text;
    }
    var channel = match[0];
    var stream = streamsByChannel[channel];
    if (!stream) {
        stream = streamsByChannel[channel] = {
            channel: channel, usherBase: null, variants: Object.create(null), currentVariant: null,
            adActive: false, adHead: null,
            backupMasters: Object.create(null), backupOpenedAt: Object.create(null),
            backupUsed: Object.create(null), backupPending: Object.create(null),
            backupGen: Object.create(null),
            backupRecovered: 0, adEndedAt: 0
        };
    }
    var usher = new URL(url);
    usher.searchParams.delete('parent_domains');
    usher.searchParams.delete('sig');
    usher.searchParams.delete('token');
    stream.usherBase = usher.href;

    var lines = text.replace(/\\r/g, '').split('\\n');
    for (var i = 0; i < lines.length - 1; i++) {
        if (lines[i].indexOf('#EXT-X-STREAM-INF') !== 0 || lines[i + 1].indexOf('.m3u8') < 0) { continue; }
        var attrs = parseAttributes(lines[i]);
        if (!attrs['RESOLUTION']) { continue; }
        var info = { resolution: attrs['RESOLUTION'], frameRate: attrs['FRAME-RATE'], codecs: attrs['CODECS'] };
        stream.variants[lines[i + 1]] = info;
        streamsByPlaylistUrl[lines[i + 1]] = stream;
    }
    // Warm the token and backup master before the first media playlist: a preroll lands on an empty
    // ledger and would have nothing to serve.
    if (CONFIG.backupPlayerTypes.length && !standBack[channel]) {
        fetchBackupMaster(stream, CONFIG.backupPlayerTypes[0])
            .catch(function () {});
    }
    return text;
}

// Reads back what we served, for the continuity trace only. What we serve is numbered by the
// ledger below, not by shifting this.
var SEQ_TAG = '#EXT-X-MEDIA-SEQUENCE:';

function seqRead(text) {
    var at = text.indexOf(SEQ_TAG);
    if (at < 0) { return null; }
    var end = text.indexOf('\\n', at);
    var value = parseInt(text.substring(at + SEQ_TAG.length, end < 0 ? text.length : end), 10);
    return isNaN(value) ? null : value;
}

var LIVE_SEQ_TAG = '#EXT-X-TWITCH-LIVE-SEQUENCE:';

// ---- live-sequence ledger -----------------------------------------------------------------
// EXT-X-TWITCH-LIVE-SEQUENCE numbers the segment that follows and is global to the broadcast, so it
// survives the session reset an ad causes: it matches sources segment for segment, and a segment
// with no live number is not stream content.
//
// A DISCONTINUITY ends the run; only a new LIVE-SEQUENCE restarts it, or ad segments would take the
// live numbers they displaced.

var PDT_TAG = '#EXT-X-PROGRAM-DATE-TIME:';
var INF_TAG = '#EXTINF:';
var MAP_TAG = '#EXT-X-MAP:';
var PREFETCH_TAG = '#EXT-X-TWITCH-PREFETCH:';
var MEDIA_SEQ_TAG = '#EXT-X-MEDIA-SEQUENCE:';
var DISC_TAG = '#EXT-X-DISCONTINUITY';
var TARGET_DUR_TAG = '#EXT-X-TARGETDURATION:';
var ENDLIST_TAG = '#EXT-X-ENDLIST';
// The window Twitch publishes, and a bound on the served one, not a segment count: the
// cadence is the stream's to choose.
var WINDOW_SECONDS = 30;

function parsePlaylist(text) {
    var out = { version: null, targetDur: null, ended: false, items: [], ok: false };
    if (typeof text !== 'string' || text.indexOf('#EXTM3U') < 0) { return out; }
    out.ok = true;
    var lines = text.replace(/\\r/g, '').split('\\n');
    var seq = null, map = null, pdt = null, dur = null, title = null;
    for (var i = 0; i < lines.length; i++) {
        var L = lines[i];
        if (!L) { continue; }
        if (L.charAt(0) !== '#') {
            out.items.push({ seq: seq, url: L, dur: dur, title: title, pdt: pdt, map: map, hint: false });
            if (seq !== null) { seq++; }
            pdt = null; dur = null; title = null;
            continue;
        }
        if (L.indexOf(LIVE_SEQ_TAG) === 0) {
            var n = parseInt(L.substring(LIVE_SEQ_TAG.length), 10);
            if (!isNaN(n)) { seq = n; }
        } else if (L.indexOf(TARGET_DUR_TAG) === 0) {
            out.targetDur = parseInt(L.substring(TARGET_DUR_TAG.length), 10);
        } else if (L.indexOf(ENDLIST_TAG) === 0) {
            out.ended = true;
        } else if (L.indexOf('#EXT-X-VERSION:') === 0) {
            out.version = parseInt(L.substring(15), 10);
        } else if (L.indexOf(MAP_TAG) === 0) {
            map = L.substring(MAP_TAG.length);
        } else if (L.indexOf(PDT_TAG) === 0) {
            pdt = L.substring(PDT_TAG.length);
        } else if (L.indexOf(DISC_TAG) === 0) {
            seq = null;
        } else if (L.indexOf(INF_TAG) === 0) {
            var body = L.substring(INF_TAG.length), comma = body.indexOf(',');
            dur = parseFloat(comma < 0 ? body : body.substring(0, comma));
            title = comma < 0 ? '' : body.substring(comma + 1);
        } else if (L.indexOf(PREFETCH_TAG) === 0) {
            out.items.push({ seq: seq, url: L.substring(PREFETCH_TAG.length), dur: null,
                             title: null, pdt: null, map: map, hint: true });
            if (seq !== null) { seq++; }
        }
    }
    return out;
}


function newLedger() {
    return { bySeq: {}, hint: {}, dur: {}, first: null, last: null, version: null,
             targetDur: {}, ended: {}, floor: null };
}

// Every source writes into the same table. Which URL is served is decided in servePlaylist,
// not by whoever answered first.
function ledgerAbsorb(ledger, model, source) {
    if (model.version && (!ledger.version || model.version > ledger.version)) { ledger.version = model.version; }
    // Kept as each source declares it: a rounded-up ceiling the player times its reloads off, and
    // the backup's is not ours.
    if (model.targetDur && ledger.targetDur[source] === undefined) {
        ledger.targetDur[source] = model.targetDur;
    }
    for (var i = 0; i < model.items.length; i++) {
        var it = model.items[i];
        if (it.seq === null) { continue; }
        // Below the floor it has already been served and pruned: re-adding it would grow the
        // table again from the other end.
        if (ledger.floor !== null && it.seq < ledger.floor) { continue; }
        // Per source: first writer wins would hand the player the backup's URL whenever its poll
        // got there first, and the look-ahead is the row the player fetches.
        if (it.hint) {
            if (ledger.hint[it.seq] === undefined) { ledger.hint[it.seq] = { urls: {}, maps: {} }; }
            var hn = ledger.hint[it.seq];
            if (hn.urls[source] === undefined) { hn.urls[source] = it.url; }
            // Recorded, never announced: a MAP in the look-ahead is a decoder-facing change.
            if (it.map && hn.maps[source] === undefined) { hn.maps[source] = it.map; }
            continue;
        }
        if (ledger.bySeq[it.seq] === undefined) {
            ledger.bySeq[it.seq] = { urls: {}, maps: {}, pdts: {} };
        }
        var e = ledger.bySeq[it.seq];
        if (e.urls[source] === undefined) { e.urls[source] = it.url; }
        if (it.map && e.maps[source] === undefined) { e.maps[source] = it.map; }
        // Per source: the two sessions stamp the same number differently, and the first answer
        // would put a foreign clock in the timeline.
        if (it.pdt && e.pdts[source] === undefined) { e.pdts[source] = it.pdt; }
        if (it.dur && ledger.dur[it.seq] === undefined) { ledger.dur[it.seq] = it.dur; }
        if (ledger.first === null || it.seq < ledger.first) { ledger.first = it.seq; }
        if (ledger.last === null || it.seq > ledger.last) { ledger.last = it.seq; }
    }
    // After the loop: the closing playlist carries its own tail, and servePlaylist emits the end
    // tag only once the window reaches it.
    if (model.ended && ledger.ended[source] === undefined) {
        ledger.ended[source] = ledger.last;
    }
}

// The longest run ending at the highest number held; a hole truncates it. Stops at the floor:
// walking the whole contiguous ledger on every playlist would grow with the session.
function ledgerTail(ledger) {
    if (ledger.last === null) { return null; }
    var floor = (ledger.floor === null) ? 0 : ledger.floor;
    var lo = ledger.last;
    while (lo > floor && ledger.bySeq[lo - 1] !== undefined) { lo--; }
    return { lo: lo, hi: ledger.last };
}

// Everything below the window we just served will never be asked for again.
var LEDGER_KEEP = 64;
// How far the stamped clock is carried over a hole before a source PDT is read instead.
var PDT_BRIDGE_MAX = 8;
// The largest forward correction the page's clock is allowed to apply to the carried one.
var PDT_RESYNC_MAX_MS = 2000;

function ledgerPrune(ledger, lo) {
    var floor = lo - LEDGER_KEEP;
    if (floor <= (ledger.floor === null ? -1 : ledger.floor)) { return; }
    for (var k in ledger.bySeq) { if (+k < floor) { delete ledger.bySeq[k]; } }
    for (var d in ledger.dur)   { if (+d < floor) { delete ledger.dur[d]; } }
    for (var h in ledger.hint)  { if (+h < floor) { delete ledger.hint[h]; } }
    ledger.floor = floor;
    if (ledger.first === null || ledger.first < floor) { ledger.first = floor; }
}

function newServeState() { return { from: null, pdt: {}, url: {}, hint: {}, top: null }; }

function ledgerDur(ledger, seq) {
    var d = ledger.dur[seq];
    return (typeof d === 'number' && d > 0) ? d : 2;
}

function isoTime(ms) { return new Date(ms).toISOString().replace(/(\\.\\d{3})\\d*Z$/, '$1Z'); }

// One clock, ours. A live number is stamped once: the two sessions' PDTs differ, so copying jumps
// the timeline at every handover and recomputing moves it under the player.
function mainPdt(e) {
    return (e && e.pdts['main'] !== undefined) ? e.pdts['main'] : null;
}

// The page's own clock is the reference; a backup's is only better than nothing.
function anchorPdt(e) {
    if (!e) { return null; }
    var m = mainPdt(e);
    if (m !== null) { return m; }
    for (var k in e.pdts) { return e.pdts[k]; }
    return null;
}

function stampPdt(ledger, state, lo, hi) {
    for (var s = lo; s <= hi; s++) {
        if (state.pdt[s] !== undefined) { continue; }
        var prev = state.pdt[s - 1], t, k;
        if (prev !== undefined) {
            t = prev + Math.round(ledgerDur(ledger, s - 1) * 1000);
        } else if (state.top && s > state.top.seq && s - state.top.seq <= PDT_BRIDGE_MAX) {
            // A short hole is spanned on our own clock rather than re-read from a source: every
            // break ends in one, and re-anchoring there adopts that source's offset for good.
            t = state.top.t;
            for (k = state.top.seq; k < s; k++) { t += Math.round(ledgerDur(ledger, k) * 1000); }
        } else {
            t = Date.parse(anchorPdt(ledger.bySeq[s]));
            if (isNaN(t)) { t = Date.now(); }
            // Past the bridge the carried clock is guesswork, so a real PDT is worth its offset.
            // The timeline may stretch, never fold back.
            if (state.top && s > state.top.seq) {
                var floorT = state.top.t + Math.round(ledgerDur(ledger, state.top.seq) * 1000);
                if (t < floorT) { t = floorT; }
            }
        }
        // A stitch shifts the live clock forward by less than a segment, which only main's PDT
        // records. Forward only and at most one segment, so a wrong value cannot become a jump.
        if (prev !== undefined) {
            var truth = Date.parse(mainPdt(ledger.bySeq[s]));
            if (!isNaN(truth) && truth > t && truth - t <= PDT_RESYNC_MAX_MS) { t = truth; }
        }
        state.pdt[s] = t;
        if (!state.top || s > state.top.seq) { state.top = { seq: s, t: t }; }
    }
}

// Builds the playlist to serve, or null without enough contiguous content. preferHint is separate:
// inside a break only the backup publishes a look-ahead.
function servePlaylist(ledger, state, prefer, preferHint) {
    // Omitting it must not fall back to whoever answered first: that is the defect itself.
    if (preferHint === undefined) { preferHint = prefer; }
    var run = ledgerTail(ledger);
    if (!run) { return null; }
    var hi = run.hi, lo = hi, acc = ledgerDur(ledger, hi);
    // acc counts lo..hi inclusive, so the next segment is priced before it is taken.
    while (lo > run.lo && acc + ledgerDur(ledger, lo - 1) <= WINDOW_SECONDS) {
        acc += ledgerDur(ledger, lo - 1); lo--;
    }
    // MEDIA-SEQUENCE never goes backward: undershoot is the one error the player cannot recover.
    if (state.from !== null && lo < state.from) { lo = state.from; }
    if (lo > hi) { return null; }
    stampPdt(ledger, state, lo, hi);

    var needMap = false, ver = 3, s, e;
    for (s = lo; s <= hi; s++) {
        e = ledger.bySeq[s];
        for (var k in (e && e.maps) || {}) { needMap = true; break; }
    }
    if (ledger.version && ledger.version > ver) { ver = ledger.version; }
    if (needMap && ver < 6) { ver = 6; }

    var maxDur = 0;
    for (s = lo; s <= hi; s++) { var d = ledgerDur(ledger, s); if (d > maxDur) { maxDur = d; } }
    // The page's session declares it, the backup's is a fallback. Never below a segment served: it
    // is a ceiling, and that is the one way it can be wrong.
    var declared = ledger.targetDur['main'];
    if (declared === undefined) { declared = ledger.targetDur[firstKey(ledger.targetDur)]; }
    var target = Math.max(declared || 0, Math.ceil(maxDur || 2));

    var parts = ['#EXTM3U', '#EXT-X-VERSION:' + ver,
                 TARGET_DUR_TAG + target,
                 MEDIA_SEQ_TAG + lo, LIVE_SEQ_TAG + lo];
    var lastMap = null;
    for (s = lo; s <= hi; s++) {
        e = ledger.bySeq[s];
        // Frozen on first serve: a live number the player has read must not change URL under it.
        if (state.url[s] === undefined) {
            var src = (prefer && e.urls[prefer] !== undefined) ? prefer : firstKey(e.urls);
            state.url[s] = src;
        }
        var src2 = state.url[s];
        var mp = e.maps[src2] || null;
        if (mp && mp !== lastMap) {
            // A new init segment redefines the tracks. Announcing it inside a window declared
            // continuous asks the decoder for two incompatible things.
            if (lastMap !== null) { parts.push(DISC_TAG); }
            parts.push(MAP_TAG + mp);
            lastMap = mp;
        }
        parts.push(PDT_TAG + isoTime(state.pdt[s]));
        parts.push(INF_TAG + ledgerDur(ledger, s).toFixed(3) + ',live');
        parts.push(e.urls[src2]);
    }
    // Twitch's look-ahead; without it the player sits further from the edge. Never fewer than the
    // sources cover: the player buys buffer instead and keeps the latency for the session.
    for (var h = hi + 1; h <= hi + 2; h++) {
        if (ledger.bySeq[h] !== undefined) { continue; }
        var hint = ledger.hint[h];
        if (!hint) { break; }
        // Frozen on first serve: the player fetches a look-ahead row as soon as it reads it, and
        // moving it to the other source downloads the number twice.
        if (state.hint[h] === undefined) {
            state.hint[h] = (preferHint && hint.urls[preferHint] !== undefined)
                ? preferHint : firstKey(hint.urls);
        }
        parts.push(PREFETCH_TAG + hint.urls[state.hint[h]]);
    }
    // The page's own session decides the end; the backup stops on its own clock. Without it the
    // player keeps polling a frozen window instead of showing the offline screen.
    var endedAt = ledger.ended['main'];
    if (endedAt !== undefined && endedAt !== null && hi >= endedAt) {
        parts.push(ENDLIST_TAG);
    }
    parts.push('');

    state.from = lo;
    for (var p in state.pdt) { if (+p < lo - LEDGER_KEEP) { delete state.pdt[p]; delete state.url[p]; } }
    // On its own key, not with the PDTs: a number hinted but never published never gets one.
    for (var q in state.hint) { if (+q < lo - LEDGER_KEEP) { delete state.hint[q]; } }
    ledgerPrune(ledger, lo);
    return { text: parts.join('\\n'), from: lo, to: hi, head: state.url[hi] || null };
}

function firstKey(o) { for (var k in o) { return k; } return null; }

// ---- backup lane --------------------------------------------------------------------------
// One ledger per rendition, fed by the page's playlist and, inside a break, by a backup session
// read from the break's start. Its first playlist already carries the window the ad displaced.

var LANE_HOT_MS = 12000;
// After a break the backup is still read for one window: main can come back past a hole.
var LANE_EXIT_TAIL_MS = WINDOW_SECONDS * 1000;
// Covers the whole backup chain on a cold channel: token, usher master, first playlist.
var LANE_WAIT_MS = 3000;
var LANE_WAIT_STEP_MS = 100;
// Consecutive non-200s from the backup before its master is treated as stale.
var LANE_MISS_LIMIT = 5;
// Re-mints allowed before the lane is declared down rather than re-minted again.
var LANE_REMINT_LIMIT = 2;
// How long a lane that found nothing stands down, or every media playlist would reopen the chain.
var LANE_RETRY_MS = 30000;

function laneWanted(stream) {
    return stream.adActive || (stream.adEndedAt > 0 && Date.now() - stream.adEndedAt < LANE_EXIT_TAIL_MS);
}

function laneFor(stream, url) {
    if (!stream.lanes) { stream.lanes = {}; }
    var lane = stream.lanes[url];
    if (!lane) {
        lane = stream.lanes[url] = { ledger: newLedger(), state: newServeState(), seen: 0,
                                     backupUrl: null, playerType: null, resolution: null,
                                     polling: false, misses: 0, reminted: 0, coldUntil: 0,
                                     srcHead: null, srcHeadAt: 0, bridged: 0, stallBridged: 0 };
    }
    lane.seen = Date.now();
    // Only inside a break or its exit tail. A no-op while still polling.
    if (laneWanted(stream)) { laneOpenBackup(stream, url, lane); }
    return lane;
}

// Resolves the backup variant for this rendition and polls it while the page asks for it.
// pickVariant enforces the codec family.
function laneOpenBackup(stream, url, lane) {
    if (lane.polling || Date.now() < lane.coldUntil) { return; }
    lane.polling = true;
    var types = CONFIG.backupPlayerTypes.slice();
    var want = stream.variants[url] || null;

    function attempt() {
        if (!types.length) {
            if (lane.codecMissing) {
                wlogOnce('lane:' + url, 'info', 'no backup in the codec of this rendition -- the player is moved to one that has it');
            } else {
                wlogOnce('lane:' + url, 'warn', 'no backup lane for this rendition -- ads will pass,' +
                    ' retrying every ' + (LANE_RETRY_MS / 1000) + 's');
            }
            lane.polling = false;
            lane.coldUntil = Date.now() + LANE_RETRY_MS;
            return;
        }
        var playerType = types.shift();
        fetchBackupMaster(stream, playerType)
            .then(function (masterText) {
                var candidates = pickVariant(masterText, want);
                if (!candidates || !candidates.length) {
                    var families = ladderFamilies(masterText);
                    if (want && families.length) {
                        lane.codecMissing = true;
                        self.postMessage({ key: 'BackupCodecMissing', channel: stream.channel, families: families });
                    }
                    throw new Error('no comparable variant');
                }
                lane.backupUrl = candidates[0].url;
                lane.playerType = playerType;
                lane.sessionGen = stream.backupGen[playerType];
                lane.resolution = candidates[0].resolution || null;
                wlogOnce('lane:' + url, 'debug', 'backup lane via ' + playerType + ' at ' +
                    (candidates[0].resolution || '?'));
                poll();
            })
            .catch(function () { attempt(); });
    }

    // A cached master outlives its session: once Twitch rotates it the playlist 404s for good.
    // After enough misses the lane stands down and reopens from the top; a good body clears the
    // count.
    function poll() {
        if (Date.now() - lane.seen > LANE_HOT_MS || !laneWanted(stream)) { lane.polling = false; return; }
        stream.backupUsed[lane.playerType] = true;
        pageFetch(lane.backupUrl, {})
            .then(function (r) { return r.status === 200 ? r.text() : null; })
            .then(function (t) {
                if (t && hasAdMarkers(t)) { return laneRecover(); }
                if (t) {
                    lane.misses = 0;
                    lane.reminted = 0;
                    ledgerAbsorb(lane.ledger, parsePlaylist(t), 'backup');
                    return true;
                }
                lane.misses++;
                if (lane.misses < LANE_MISS_LIMIT) { return true; }
                lane.misses = 0;
                lane.polling = false;
                lane.backupUrl = null;
                delete stream.backupMasters[lane.playerType];
                if (lane.reminted >= LANE_REMINT_LIMIT) {
                    lane.reminted = 0;
                    lane.coldUntil = Date.now() + LANE_RETRY_MS;
                    wlog('warn', 'backup lane is not answering -- standing down for ' +
                        (LANE_RETRY_MS / 1000) + 's');
                    return false;
                }
                lane.reminted++;
                wlog('warn', 'backup lane stopped answering -- re-minting the master');
                laneOpenBackup(stream, url, lane);
                return false;
            })
            .catch(function () { return true; })
            .then(function (avanti) {
                if (avanti === false) { return; }
                return workerSleep(1000).then(poll);
            });
    }

    // The backup brought ads of its own (its opening ad, or a break it was read into): try a fresh one.
    function laneRecover() {
        lane.polling = false;
        lane.backupUrl = null;
        // Every rendition reads the same session: only the first to find it spent counts and drops
        // it, the others just move to the fresh one.
        var first = lane.sessionGen === stream.backupGen[lane.playerType] && !stream.backupPending[lane.playerType];
        if (first && stream.backupRecovered >= BACKUP_RECOVER_LIMIT) {
            if (stream.backupRecovered === BACKUP_RECOVER_LIMIT) {
                stream.backupRecovered++;
                wlog('warn', 'backup carries ads after ' + BACKUP_RECOVER_LIMIT +
                    ' fresh sessions -- this break is not covered');
            }
            lane.coldUntil = Date.now() + LANE_RETRY_MS;
            return false;
        }
        if (first) {
            stream.backupRecovered++;
            wlog('info', 'backup session carries ads -- opening a fresh one (' +
                stream.backupRecovered + '/' + BACKUP_RECOVER_LIMIT + ')');
            dropBackupSession(stream, lane.playerType);
        }
        laneOpenBackup(stream, url, lane);
        return false;
    }

    attempt();
}


// MEDIA-SEQUENCE and LIVE-SEQUENCE are served equal. The original's own gap is no target: it is
// session-relative and grows at every break, and reaching it would read as minutes behind live.

// A session restart needs no special case: the floor raises the numbering. Never serve the original
// raw on a detector: a variant switch looks the same and the numbering would drop back.


// -- continuity trace ---------------------------------------------------------------------------
// What we served, by the url the player will fetch. Bounded: the player never reaches back past one
// window.
var TRACE_MAX = 400;
var tracedSegments = {};
var tracedOrder = [];
var traceLastRequest = {};
var traceSegDur = {};

function traceServed(playlistUrl, servedText) {
    if (!CONFIG.traceContinuity) { return; }
    var seq = seqRead(servedText);
    if (seq === null) { return; }
    var lines = servedText.replace(/\\r/g, '').split('\\n'), n = seq;
    // Duration from the EXTINFs, not TARGETDURATION: that is a rounded-up ceiling (5 or 6 on 2.000s
    // segments) and would turn a long absence into an invented splice.
    var durSum = 0, durN = 0;
    for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        if (line.charAt(0) === '#') {
            var xi = /^#EXTINF:([0-9.]+)/.exec(line);
            if (xi) { var xv = parseFloat(xi[1]); if (xv > 0) { durSum += xv; durN++; } }
        }
        if (!line || line.charAt(0) === '#') { continue; }
        if (tracedSegments[line] === undefined) {
            tracedSegments[line] = { n: n, playlist: playlistUrl };
            tracedOrder.push(line);
        }
        n++;
    }
    if (durN > 0) { traceSegDur[playlistUrl] = durSum / durN; }
    while (tracedOrder.length > TRACE_MAX) { delete tracedSegments[tracedOrder.shift()]; }
}

// Called on every segment the player actually fetches. The only place in this script that observes
// the player instead of predicting it.
function traceRequested(url) {
    var hit = tracedSegments[url];
    if (!hit) { return; }
    var now = Date.now();
    var last = traceLastRequest[hit.playlist];
    traceLastRequest[hit.playlist] = { n: hit.n, at: now };
    if (last === undefined) { return; }
    if (hit.n === last.n + 1) { return; }
    // The cursor lives as long as the channel, so a rendition left and resumed shows a large
    // distance. A real splice gains media without spending wall clock; an absence costs both.
    var gap = hit.n - last.n - 1;
    if (gap > 0) {
        var dur = traceSegDur[hit.playlist] || 0;
        if (dur > 0) {
            // Media and clock drift slightly apart over a long absence, so the margin is one
            // segment plus half a percent of the wait.
            var media = gap * dur, wall = (now - last.at) / 1000;
            if (media - wall <= dur + wall * 0.005) { return; }
        }
    }
    var stream = streamsByPlaylistUrl[hit.playlist];
    var where = stream && stream.adActive ? 'during a break' : 'in the clear';
    self.postMessage({ key: 'ContinuityBreak', channel: stream ? stream.channel : null,
        from: last.n, to: hit.n, delta: gap, where: where,
        wall: Math.round((now - last.at) / 100) / 10 });
}

function onMediaPlaylist(url, text) {
    var stream = streamsByPlaylistUrl[url];
    if (!stream) { return Promise.resolve(text); }
    if (standBack[stream.channel]) {
        // Read, never rewritten, so a wrong stand-down is visible. The ledger is cold: this break
        // is lost, the ones after it are re-armed.
        if (!hasAdMarkers(text)) { return Promise.resolve(text); }
        delete standBack[stream.channel];
        wlog('warn', 'a stitched body arrived while standing back:' +
            ' re-arming, this break is not covered');
        self.postMessage({ key: 'StandBackBroken', channel: stream.channel });
    }
    stream.currentVariant = stream.variants[url] || stream.currentVariant;

    var stitched = hasAdMarkers(text);
    if (!stitched && stream.adActive) {
        stream.adActive = false;
        stream.adEndedAt = Date.now();
        self.postMessage({ key: 'AdEnded', channel: stream.channel });
    } else if (stitched && !stream.adActive) {
        stream.adActive = true;
        stream.adHead = null;
        stream.backupRecovered = 0;
        self.postMessage({ key: 'AdStarted', channel: stream.channel,
            isMidroll: text.indexOf('"MIDROLL"') >= 0 || text.indexOf('"midroll"') >= 0 });
    }
    if (stream.adActive) {
        // Live only after an ad was at the head: a break is announced before its first segment.
        var head = headIsLive(text) ? (stream.adHead ? 'live' : null) : 'ad';
        if (head && head !== stream.adHead) {
            if (stream.adHead) {
                self.postMessage({ key: 'AdHeadLive', channel: stream.channel, value: head === 'live' });
            }
            stream.adHead = head;
        }
    }
    if (!laneWanted(stream)) { refreshBackupSession(stream); }

    var lane = laneFor(stream, url);
    ledgerAbsorb(lane.ledger, parsePlaylist(text), 'main');

    // Preferring 'main' keeps ordinary playback on the page's own session; the backup only fills
    // the live numbers the ad took away.
    return laneServe(stream, lane, text, stitched, LANE_WAIT_MS);
}

// Floor for how long both sources may be quiet inside a break before it is bridged.
var LANE_STALL_MS = 4000;

// The longest live segment near the head: the stream's own cadence, which sets how quiet is
// ordinary. Bridged numbers carry no duration and are skipped.
function laneSegMs(ledger) {
    var d = 0;
    for (var s = ledger.last, k = 0; s !== null && k < LEDGER_KEEP; s--, k++) {
        var v = ledger.dur[s];
        if (typeof v === 'number' && v > d) { d = v; }
    }
    return (d > 0 ? d : 2) * 1000;
}

// Both sources can go quiet inside a break and the head stops: the player sees a dead origin. The
// ad segments, answered empty, stand in for the displaced live numbers, forward from the head. At
// most one per ad segment bar the last, and one short of the numbers due since the head stopped: a
// hole heals from above, an overshoot would cover real content with an empty body.
function laneBridge(lane, text, due) {
    var ledger = lane.ledger;
    if (ledger.last === null) { return 0; }
    var lines = text.replace(/\\r/g, '').split('\\n');
    var urls = [];
    for (var i = 0; i < lines.length - 1; i++) {
        if (lines[i].indexOf('#EXTINF') === 0 && lines[i].indexOf(',live') < 0) {
            adSegments.set(lines[i + 1], Date.now());
            urls.push(lines[i + 1]);
        }
    }
    var want = urls.length - 1, added = 0;
    for (var n = lane.bridged; n < want && lane.stallBridged < due; n++) {
        var seq = ledger.last + 1;
        // Never over a number a source has already filled.
        if (ledger.bySeq[seq] !== undefined) { break; }
        // No map and no PDT: an ad init segment must never be announced to the decoder, and the
        // clock stays the one stampPdt is already carrying.
        ledger.bySeq[seq] = { urls: { bridge: urls[n] }, maps: {}, pdts: {} };
        ledger.last = seq;
        lane.bridged = n + 1;
        lane.stallBridged++;
        added++;
    }
    // Carried, so only main or the backup can clear the stall this armed.
    lane.srcHead = ledger.last;
    return added;
}

// Never hand a stitched playlist over: its DATERANGEs light Twitch's ad UI. A preroll lands on an
// empty ledger, so the answer is to wait for the backup.
function laneServe(stream, lane, text, stitched, budget) {
    // The head the two real sources have reached. laneBridge carries it forward with the ledger,
    // so a stall is only ever cleared by main or the backup.
    if (lane.srcHead !== lane.ledger.last) {
        lane.srcHead = lane.ledger.last;
        lane.srcHeadAt = Date.now();
        lane.stallBridged = 0;
    }
    // Two segments: one long segment between two playlist reads is ordinary, not a dead source.
    var segMs = laneSegMs(lane.ledger);
    var quiet = Date.now() - lane.srcHeadAt;
    if (!stitched) {
        lane.bridged = 0;
    } else if (lane.srcHeadAt && quiet > Math.max(LANE_STALL_MS, 2 * segMs)) {
        if (laneBridge(lane, text, Math.floor(quiet / segMs) - 1)) {
            wlogOnce('lane:bridge:' + stream.channel, 'warn',
                'no clean source for this break -- bridging it on the original, picture frozen');
        }
    }

    // The segments stay on the page's own session; only the look-ahead follows the break, because
    // a hint main published just before the pod names a live number the pod has displaced.
    var out = servePlaylist(lane.ledger, lane.state, 'main', stitched ? 'backup' : 'main');
    if (out) {
        // Reported from the newest segment: older ones in the window describe a source that may be
        // gone.
        if (stitched && (out.head === 'backup' || out.head === 'bridge')) {
            self.postMessage({ key: 'AdBlocked', channel: stream.channel,
                playerType: out.head === 'backup' ? lane.playerType : null,
                resolution: out.head === 'backup' ? (lane.resolution || null) : null });
        }
        return Promise.resolve(out.text);
    }
    if (!stitched) { return Promise.resolve(text); }
    if (budget <= 0) {
        // A rendition left for lack of codec is not starving: the player is on its way out of it.
        if (!lane.codecMissing) {
            wlogOnce('lane:starve:' + stream.channel, 'warn',
                'backup did not arrive in time -- serving the break stripped');
        }
        return Promise.resolve(stripAds(text, stream));
    }
    return workerSleep(LANE_WAIT_STEP_MS).then(function () {
        return laneServe(stream, lane, text, stitched, budget - LANE_WAIT_STEP_MS);
    });
}

function installFetchHook() {
    var realFetch = self.fetch;
    self.fetch = function (input, options) {
        if (typeof input !== 'string') {
            return realFetch.apply(this, arguments);
        }
        var url = input.trimEnd();

        if (adSegments.has(url)) {
            return Promise.resolve(emptySegmentResponse());
        }

        if (CONFIG.traceContinuity && tracedSegments[url] !== undefined) {
            traceRequested(url);
        }

        if (url.indexOf('/channel/hls/') >= 0 && url.indexOf('picture-by-picture') < 0) {
            // parent_domains is how the backend decides the player is embedded, and it is what
            // produces the embed-shaped fake ads.
            var stripped = new URL(url);
            stripped.searchParams.delete('parent_domains');
            url = stripped.href;
            return realFetch(url, options).then(function (response) {
                if (response.status !== 200) { return response; }
                return response.text().then(function (text) {
                    var serverTime = readServerTime(text);
                    var out = onMasterPlaylist(url, text);
                    return new Response(writeServerTime(out, serverTime), { status: 200 });
                });
            });
        }

        if (url.endsWith('m3u8')) {
            return realFetch(url, options).then(function (response) {
                if (response.status !== 200) { return response; }
                return response.text()
                    .then(function (text) { return onMediaPlaylist(url, text); })
                    .then(function (out) { traceServed(url, out); return new Response(out, { status: 200 }); });
            });
        }

        return realFetch.apply(this, arguments);
    };
}

var OUR_MESSAGE_KEYS = {
    PlayerReloaded: 1, FetchResponse: 1,
    ChannelChanged: 1, StandBack: 1
};

// Registered before Twitch's worker loads, so our messages never reach its onmessage, which throws
// on anything it did not send and leaves the player dead during startup.
self.addEventListener('message', function (e) {
    var data = e.data || {};
    if (OUR_MESSAGE_KEYS[data.key]) {
        e.stopImmediatePropagation();
    }
    if (data.key === 'ChannelChanged') {
        // A playlist left stops being polled and its break would never end. Lanes and spent backup
        // sessions are dropped: coming back the player is a new session.
        delete standBack[data.value];
        var left = data.value && streamsByChannel[data.value];
        if (left) {
            left.adActive = false;
            left.adHead = null;
            left.adEndedAt = 0;
            left.lanes = {};
            for (var pt in left.backupUsed) { dropBackupSession(left, pt); }
            // traceLastRequest lives outside the stream, keyed by playlist url: release what
            // belonged to its renditions, or it stays attached to urls nobody will ask for again.
            var urls = left.variants ? Object.keys(left.variants) : [];
            for (var u = 0; u < urls.length; u++) { delete traceLastRequest[urls[u]]; delete traceSegDur[urls[u]]; }
        }
        return;
    }
    if (data.key === 'StandBack') {
        standBack[data.value] = true;
        // Release whatever the lane already opened: holding a warm lane we will never use is the
        // cost this check exists to avoid.
        var quiet = streamsByChannel[data.value];
        if (quiet) { quiet.lanes = {}; }
        // At debug: this message is broadcast to every hooked worker, so an info line here says
        // the same thing once per worker. The page announces the decision once, on its own.
        wlog('debug', 'standing back: ad-free subscription');
        return;
    }
    if (data.key === 'PlayerReloaded') { lastReloadAt = Date.now(); return; }
    if (data.key === 'FetchResponse') {
        var payload = data.value;
        var pending = pendingFetches.get(payload.id);
        if (!pending) { return; }
        pendingFetches.delete(payload.id);
        if (payload.error) {
            pending.reject(new Error(payload.error));
        } else {
            pending.resolve(new Response(payload.body, { status: payload.status, statusText: payload.statusText, headers: payload.headers }));
        }
    }
});

// Load Twitch's worker only once the hook is in. importScripts first; the synchronous XHR plus eval
// is for environments that refuse a blob URL here.
function loadTwitchWorker(url) {
    try {
        self.importScripts(url);
        return;
    } catch (err) {
        wlog('debug', 'importScripts failed (' + err + '), falling back to XHR');
    }
    var request = new XMLHttpRequest();
    request.open('GET', url, false);
    request.overrideMimeType('text/javascript');
    request.send();
    (0, eval)(request.responseText);
}

installFetchHook();
`;

    function installWorkerHook() {
        const NativeWorker = window.Worker;

        class HookedWorker extends NativeWorker {
            constructor(scriptUrl, options) {
                let isTwitchWorker = false;
                try {
                    isTwitchWorker = new URL(scriptUrl).origin.endsWith('.twitch.tv');
                } catch {}
                if (!isTwitchWorker) {
                    super(scriptUrl, options);
                    return;
                }

                // Embedded, not posted: see the top of WORKER_SOURCE.
                const init = {
                    config: {
                        backupPlayerTypes: Config.BackupPlayerTypes.slice(),
                        traceContinuity: Config.TraceContinuity !== false,
                        tokenMode: State.gqlTokenMode
                    },
                    gql: { clientId: GQL.clientId }
                };
                const source = 'var VAFT2_INIT = ' + JSON.stringify(init) + ';\n' +
                    WORKER_SOURCE + '\nloadTwitchWorker(' + JSON.stringify(scriptUrl) + ');\n';
                super(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })), options);

                // A terminated Worker still accepts postMessage, so dead ones cannot be told apart.
                // Bounded: a page runs two, and every reload leaves one behind.
                State.workers.push(this);
                while (State.workers.length > WORKER_KEEP) { State.workers.shift(); }
                log('debug', 'wrapped Twitch worker #' + State.workers.length);

                this.addEventListener('message', async (event) => {
                    const data = event.data || {};
                    if (messageIsStale(data)) {
                        log('debug', 'ignoring a late ' + data.key + ' for a channel that has been left');
                        return;
                    }
                    switch (data.key) {
                        case 'Log':
                            log(data.level || 'info', data.message);
                            break;
                        case 'FetchRequest':
                            this.postMessage({ key: 'FetchResponse', value: await performWorkerFetch(data.value) });
                            break;
                        case 'TokenModeChanged':
                            State.gqlTokenMode = data.value;
                            break;
                        case 'AdStarted':
                            State.counters.breaks++;
                            State.adActive = true;
                            cancelHeadLiveWait();
                            State.adHeadLive = false;
                            State.exitReported = false;
                            // Baseline for the exit line below: without a reading from before
                            // the break, the one after it has nothing to be compared against.
                            State.latencyAtBreak = readLiveLatency();
                            State.depthAtBreak = (function () {
                                const b = readBufferedRanges();
                                return (b && b.tail !== null) ? b.tail - b.at : null;
                            })();
                            State.adIsMidroll = !!data.isMidroll;
                            // Codec belongs here: the backup ladder's codec match decides which
                            // path a break takes.
                            log('info', 'ad break started' +
                                (data.isMidroll ? ' (midroll)' : '') + ' -- ' + describePlayback());
                            if (Config.CrossCheckAdEvents && State.playerAdEvent !== 'start') {
                                log('debug', 'we saw the ad before the player reported stitchedadstart');
                            }
                            updateBanner();
                            break;
                        case 'BackupCodecMissing':
                            if (State.adActive) { switchToBackupCodec(data.families || []); }
                            break;
                        case 'AdBlocked':
                            State.activeBackupPlayerType = data.playerType;
                            logOnce('blocking', 'info', data.playerType
                                ? 'serving a clean stream via ' + data.playerType +
                                    (data.resolution ? ' at ' + data.resolution : '')
                                : 'no clean stream, bridging the break -- picture frozen');
                            updateBanner();
                            break;
                        case 'StandBackBroken':
                            State.subAdFree = null;
                            // Not re-asked: the answer was believed once and was wrong, so the
                            // rest of the visit runs armed.
                            log('warn', 'stood back, but the stream is stitched' +
                                ' after all -- armed again');
                            break;
                        case 'ContinuityBreak':
                            // The player asked for a number that is not the next one we served: our
                            // own numbering, read back from its request.
                            log('warn', '[TRACE] continuity break ' + data.where +
                                ': player went ' + data.from + ' -> ' + data.to +
                                ' (' + (data.delta > 0
                                    ? data.delta + ' segment(s) of video SKIPPED'
                                    : (-data.delta) + ' segment(s) REPEATED') +
                                ', ' + data.wall + 's of wall clock)');
                            State.counters.continuityBreaks++;
                            break;
                        case 'AdHeadLive':
                            if (data.value) {
                                bannerOffAfterBuffer();
                                break;
                            }
                            cancelHeadLiveWait();
                            State.adHeadLive = false;
                            State.exitReported = false;
                            log('info', 'another ad at the head -- banner on');
                            updateBanner();
                            break;
                        case 'AdEnded':
                            State.adActive = false;
                            cancelHeadLiveWait();
                            State.adHeadLive = false;
                            State.activeBackupPlayerType = null;
                            clearOnce('blocking');
                            clearOnce('leak');
                            reportBreakFinished();
                            restoreQualityAfterBreak();
                            updateBanner();
                            // The exit touches nothing: the numbering is re-anchored before this
                            // fires, and a stuck player is caught by the recovery watchers.
                            break;
                        default:
                            break;
                    }
                });
            }
        }

        Object.defineProperty(window, 'Worker', {
            configurable: true,
            get() { return HookedWorker; },
            set() { log('debug', 'refused an attempt to replace window.Worker'); }
        });
    }

    // Status surface
    // A report that says "ads are getting through" is not actionable. This is.
    window.vaft2 = {
        config: Config,
        status() {
            const found = getPlayer();
            const player = found?.player;
            let quality = null;
            try {
                const q = player?.getQuality?.();
                quality = q && (q.name || q.group);
            } catch {}
            return {
                version: VERSION,
                adActive: State.adActive,
                adIsMidroll: State.adIsMidroll,
                backupPlayerType: State.activeBackupPlayerType,
                playerAdEvent: State.playerAdEvent,
                subAdFree: State.subAdFree,
                tokenMode: State.gqlTokenMode,
                counters: Object.assign({}, State.counters),
                layers: {
                    hideVisibility: Visibility.installed,
                    adManagerDeclined: AdManager.applied,
                    adManagerReason: AdManager.reason,
                    adManagerModule: AdManager.moduleId,
                    adManagerAttempts: AdManager.attempts,
                    pinHighestQuality: Config.PinHighestQuality,
                    qualityFlagInStorage: (() => { try { return localStorage.getItem(QUALITY_KEY); } catch { return 'unreadable'; } })()
                },
                player: {
                    found: !!player,
                    state: (() => { try { return player?.getState?.(); } catch { return null; } })(),
                    quality,
                    autoQualityMode: player?.core?.state?.autoQualityMode ?? null,
                    reallyHidden: Visibility.isReallyHidden()
                },
                workers: State.workers.length
            };
        },
        // The last 90 seconds of overlay-ad sampling: call it right after seeing one.
        overlayBuffer() {
            return OverlayAds.buffer.slice();
        },
        overlayLayout: describeOverlayLayout,
        setLogLevel(level) {
            if (!(level in LEVELS)) {
                console.log('[VAFT2] log levels: ' + Object.keys(LEVELS).join(', '));
                return;
            }
            Config.LogLevel = level;
        },
        reloadPlayer,
        // Changes how the mark looks and stores it: a plain config assignment is applied but not
        // stored. No argument reads the settings, null restores the defaults.
        banner(changes) {
            if (changes === null) {
                Object.assign(Config, BANNER_DEFAULTS);
            } else if (changes) {
                const rejected = Object.keys(changes)
                    .filter((name) => !bannerPrefIsUsable(name, changes[name]));
                if (rejected.length) {
                    console.log('[VAFT2] not a banner setting, or not the kind of value it takes: ' +
                        rejected.join(', '));
                    return undefined;
                }
                Object.assign(Config, changes);
            }
            saveBannerPrefs();
            updateBanner();
            const current = {};
            Object.keys(BANNER_DEFAULTS).forEach((name) => { current[name] = Config[name]; });
            return current;
        },
        // Turns PinHighestQuality on or off and stores it; the player reads it at its next load. No
        // argument reads it, null restores the default.
        quality(pin) {
            if (pin !== undefined) {
                if (pin !== null && typeof pin !== 'boolean') {
                    console.log('[VAFT2] quality() takes true, false or null');
                    return undefined;
                }
                Config.PinHighestQuality = pin === null ? PIN_DEFAULT : pin;
                saveQualityPref();
                applyQualityPreference(Config.PinHighestQuality);
            }
            return { PinHighestQuality: Config.PinHighestQuality };
        },
        // Read off the object, so a new entry point cannot be added and forgotten here. Names in
        // full: a bare 'status()' is not something you can paste into a console.
        help() {
            const names = Object.keys(window.vaft2)
                .map((k) => 'window.vaft2.' + k + (typeof window.vaft2[k] === 'function' ? '()' : ''))
                .sort();
            console.log(['[VAFT2] v2 active -- ' + VERSION].concat(names).join('\n'));
        }
    };

    // Bootstrap
    // Fetch hook first: the worker bridge calls back through __vaft2RealFetch, so it has to exist
    // before any worker can be wrapped
    installFetchHook();
    installWorkerHook();
    loadQualityPref();
    applyQualityPreference(Config.PinHighestQuality);
    loadBannerPrefs();

    // Whether the tab was already hidden at document-start decides if the one-shot
    // visibilitychange allowance is needed at all.
    try {
        Visibility.allowNextVisibilityChange = document.visibilityState === 'hidden';
    } catch {}
    installVisibilityLayer();
    // At document-start: the first channel has to be recorded before any navigation can happen.
    installNavigationWatch();
    // Not in onReady: the first ad request of a session can be issued before DOMContentLoaded, and
    // the retry loop costs nothing while the bundle is still loading.
    startAdManagerDecline();
    installVodAdHook();

    function onReady() {
        ensurePlayerWired();
        startStallCensus();
        startDeadPlayerWatch();
        startOverlayAdWatch();
        // The player instance is replaced on every reload, and there is no event for that, so
        // re-wire on the cheap signals we already get rather than polling for it.
        document.addEventListener('click', () => ensurePlayerWired(), true);
        setTimeout(function rewire() {
            ensurePlayerWired();
            setTimeout(rewire, 5000);
        }, 5000);
    }

    if (document.readyState === 'complete' || document.readyState === 'interactive') {
        onReady();
    } else {
        window.addEventListener('DOMContentLoaded', onReady);
    }

    // Printed straight to the console rather than through log(), so raising LogLevel to warn does
    // not hide the one line that says how to lower it again.
    window.vaft2.help();

}

// The userscript manager's side. Twitch stitches its ads only into requests that look like a
// browser's: the backup lane's requests go out through GM_xmlhttpRequest with a non-browser
// User-Agent and no cookies.
(function () {
    'use strict';
    const BACKUP_USER_AGENT = 'node';
    const gm = (typeof GM_xmlhttpRequest === 'function') ? GM_xmlhttpRequest
        : (typeof GM !== 'undefined' && GM && typeof GM.xmlHttpRequest === 'function') ? GM.xmlHttpRequest : null;
    const version = (typeof GM_info !== 'undefined' && GM_info && GM_info.script && GM_info.script.version) || '';

    function send(request, done) {
        const options = request.options || {};
        gm({
            method: options.method || 'GET',
            url: request.url,
            headers: Object.assign({}, options.headers, { 'User-Agent': BACKUP_USER_AGENT }),
            data: options.body,
            anonymous: true,
            responseType: 'text',
            onload: (r) => done({ id: request.id, status: r.status, statusText: r.statusText || '', headers: {}, body: r.responseText }),
            onerror: () => done({ id: request.id, error: 'GM_xmlhttpRequest failed' }),
            ontimeout: () => done({ id: request.id, error: 'GM_xmlhttpRequest timed out' })
        });
    }

    const isolated = typeof unsafeWindow !== 'undefined' && unsafeWindow !== window;
    if (!isolated) {
        vaftMain(gm ? (request) => new Promise((resolve) => send(request, resolve)) : null, version);
        return;
    }

    // Isolated world: the page side is injected as a script and reaches GM through DOM events.
    const channel = 'vaft2-' + Math.random().toString(36).slice(2);
    if (gm) {
        document.addEventListener(channel + '-req', (e) => {
            send(JSON.parse(e.detail), (answer) => {
                document.dispatchEvent(new CustomEvent(channel + '-res', { detail: JSON.stringify(answer) }));
            });
        });
    }
    const pageBridge = gm ? `(function () {
        var pending = new Map();
        document.addEventListener('${channel}-res', function (e) {
            var answer = JSON.parse(e.detail);
            var resolve = pending.get(answer.id);
            if (resolve) { pending.delete(answer.id); resolve(answer); }
        });
        return function (request) {
            return new Promise(function (resolve) {
                pending.set(request.id, resolve);
                document.dispatchEvent(new CustomEvent('${channel}-req', { detail: JSON.stringify(request) }));
            });
        };
    })()` : 'null';
    const script = document.createElement('script');
    script.textContent = '(' + vaftMain + ')(' + pageBridge + ', ' + JSON.stringify(version) + ');';
    (document.head || document.documentElement).appendChild(script);
    script.remove();
})();
