import {CONNECTION_TYPES, Rtc, rtcService} from "@mail/discuss/call/common/rtc_service";
import {Deferred} from "@web/core/utils/concurrency";
import {LiveKitAdapter} from "./livekit_adapter";
import {PeerToPeer} from "@mail/discuss/call/common/peer_to_peer";
import {RtcSession} from "@mail/discuss/call/common/rtc_session_model";
import {Source} from "./livekit_service";
import {_t} from "@web/core/l10n/translation";
import {browser} from "@web/core/browser/browser";
import {patch} from "@web/core/utils/patch";
import {rpc} from "@web/core/network/rpc";

// How long an event of the room waits for the session of its participant
const LIVEKIT_SESSION_TIMEOUT = 120_000;
// How long leaving a call waits for the room to be closed
const LIVEKIT_LEAVE_TIMEOUT = 2_000;

patch(RtcSession, {
    _insert() {
        const session = super._insert(...arguments);
        const rtc = this.store.rtc;
        if (rtc?._livekitAwaitedSessions?.size) {
            // In a microtask: the member and the persona that tell whose
            // session this is may come later in the very same batch of data.
            Promise.resolve().then(() => rtc._livekitResolveAwaitedSessions());
        }
        return session;
    },
});

patch(RtcSession.prototype, {
    livekit_token: undefined,
    livekit_room_name: undefined,
    livekit_url: undefined,

    setup() {
        super.setup(...arguments);
        // Store LiveKit tracks separately from MediaStreams
        this.livekitTracks = new Map();
    },
});

patch(PeerToPeer.prototype, {
    async handleNotification() {
        console.debug("message intercepted");
    },

    _dataChannelupdateInBroadcast() {
        console.debug("message intercepted");
    },
});

patch(Rtc.prototype, {
    setup() {
        super.setup(...arguments);
        /**
         * Events of the LiveKit room that are waiting for the Odoo session of
         * their participant, by LiveKit identity.
         *
         * @type {Map<string, {deferred: Deferred, timeout: number}>}
         */
        this._livekitAwaitedSessions = new Map();
    },

    start() {
        super.start();

        browser.addEventListener("pagehide", () => {
            if (this.state.channel) {
                const data = JSON.stringify({
                    params: {channel_id: this.state.channel.id},
                });
                const blob = new Blob([data], {type: "application/json"});
                browser.navigator.sendBeacon("/mail/rtc/channel/leave_call", blob);
                this.network?.disconnect();
            }
        });
    },

    /**
     * @param {String} identity LiveKit identity, as given by the server:
     *   `partner:<partner id>` or `guest:<channel member id>`
     * @returns {import("models").RtcSession|undefined} the session of that
     *   participant in the current call, if this client knows about it
     */
    _livekitFindSession(identity) {
        const channel = this.state.channel;
        if (!channel || typeof identity !== "string") {
            return undefined;
        }
        const [kind, rawId] = identity.split(":");
        const id = parseInt(rawId, 10);
        for (const session of channel.rtcSessions) {
            const member = session.channelMember;
            if (kind === "partner") {
                const persona = member?.persona;
                if (persona?.type === "partner" && persona.id === id) {
                    return session;
                }
            } else if (kind === "guest" && member?.id === id) {
                return session;
            }
        }
        return undefined;
    },

    /**
     * The LiveKit room and the Odoo bus are two independent channels: what a
     * participant publishes in the room may get here before their session does.
     *
     * @param {String} identity
     * @returns {Promise<import("models").RtcSession|undefined>} resolved once
     *   the session is known, with nothing if it does not show up or if the
     *   call ends in the meantime
     */
    async _livekitWaitForSession(identity) {
        const session = this._livekitFindSession(identity);
        if (session || !this.state.channel) {
            return session;
        }
        let awaited = this._livekitAwaitedSessions.get(identity);
        if (!awaited) {
            const deferred = new Deferred();
            const timeout = browser.setTimeout(() => {
                this._livekitAwaitedSessions.delete(identity);
                deferred.resolve();
            }, LIVEKIT_SESSION_TIMEOUT);
            awaited = {deferred, timeout};
            this._livekitAwaitedSessions.set(identity, awaited);
        }
        return awaited.deferred;
    },

    /**
     * @param {Object} [param0]
     * @param {Boolean} [param0.abandon] stop waiting, whatever is known
     */
    _livekitResolveAwaitedSessions({abandon = false} = {}) {
        for (const [identity, awaited] of [...this._livekitAwaitedSessions]) {
            const session = abandon ? undefined : this._livekitFindSession(identity);
            if (session || abandon) {
                browser.clearTimeout(awaited.timeout);
                this._livekitAwaitedSessions.delete(identity);
                awaited.deferred.resolve(session);
            }
        }
    },

    identityToSessionId(identity) {
        return this._livekitFindSession(identity)?.id ?? identity;
    },

    /**
     * Turn the LiveKit identities of an event into Odoo session ids, waiting
     * for the sessions that did not reach this client yet.
     */
    async fixEventIds(eventdata) {
        const detail = eventdata.detail;
        const payload = detail.payload;
        if (!payload) {
            return;
        }
        if (detail.name === "info_change") {
            const fixedPayload = {};
            for (const [key, info] of Object.entries(payload)) {
                if (!key.includes(":")) {
                    fixedPayload[key] = info;
                    continue;
                }
                const session = await this._livekitWaitForSession(key);
                if (session) {
                    fixedPayload[session.id] = info;
                }
            }
            detail.payload = fixedPayload;
            return;
        }
        if (payload.identity && !payload.sessionId) {
            const session = await this._livekitWaitForSession(payload.identity);
            payload.sessionId = session?.id;
        }
    },

    async _handleNetworkUpdates(eventdata) {
        console.debug("LIVEKIT: Network update received", eventdata);
        // The adapter notifies every listener of every event, so the ones that
        // have a handler of their own are filtered out.
        const {name} = eventdata.detail;
        if (name === "trackSubscribed" || name === "setAudioVolume") {
            return;
        }
        if (name === "disconnected") {
            // The periodic `call()` joins the room again
            if (this.selfSession) {
                this.selfSession.connectionState = "disconnected";
            }
            return;
        }
        const network = this.network;
        await this.fixEventIds(eventdata);
        if (this.network !== network) {
            // The call ended while waiting for the session
            return;
        }
        if (name === "track" && !eventdata.detail.payload.sessionId) {
            return;
        }
        return super._handleNetworkUpdates(eventdata);
    },

    async setAudioVolume(sessionId, element = null) {
        if (!element || !sessionId) {
            return;
        }
        const rtcSession = await this.store.RtcSession.getWhenReady(sessionId);
        if (!rtcSession) {
            return;
        }
        // `RtcSession.volume` reads back from `audioElement`, so the saved
        // volume has to be resolved before the element is bound to the session,
        // otherwise it resolves to the element's own default.
        element.volume = this.store.settings.getVolume(rtcSession);
        // LiveKit attaches the element on its own, after the fact, so it has to
        // catch up with a deafening that already happened.
        element.muted = Boolean(this.selfSession?.isDeaf);
        rtcSession.audioElement = element;
    },

    async handleSetAudioVolume(eventdata) {
        // The adapter notifies every listener of every event, so the ones that
        // are not meant for this handler have to be filtered out.
        if (eventdata.detail.name !== "setAudioVolume") {
            return;
        }
        console.debug("LIVEKIT: Set audio volume event received", eventdata);
        const {element} = eventdata.detail.payload;
        if (element) {
            // The element already plays: being deaf must not wait for the
            // session of the attendee to be known.
            element.muted = Boolean(this.selfSession?.isDeaf);
        }
        const network = this.network;
        await this.fixEventIds(eventdata);
        if (this.network !== network) {
            return;
        }
        return this.setAudioVolume(eventdata.detail.payload.sessionId, element);
    },

    async handleTrackSubscribed(eventdata) {
        if (eventdata.detail.name !== "trackSubscribed") {
            return;
        }
        console.debug("LIVEKIT: Track subscribed event received", eventdata);
        const network = this.network;
        // Waits for the session of an attendee who published before their
        // session reached this client.
        await this.fixEventIds(eventdata);
        const {identity, type, track, sessionId} = eventdata.detail.payload;
        const rtcSession = sessionId && this.store.RtcSession.get(sessionId);
        if (!rtcSession || this.network !== network || !this.state.channel) {
            return;
        }

        console.debug(
            `Track subscribed for session ${sessionId}, type ${type}. Triggering rebind.`
        );

        // Store LiveKit track separately
        rtcSession.livekitTracks.set(type, track);

        // Create dummy MediaStream for UI rendering (hasVideo check)
        const dummyStream = new window.MediaStream();
        rtcSession.videoStreams.set(type, dummyStream);
        await rtcSession.updateStreamState(type, true);

        // Raise the focus view on an incoming screen share, the way the
        // standard `handleRemoteTrack` does for the other connection types.
        this.updateActiveSession(rtcSession, type, {addVideo: true});

        // Trigger bus event to notify CallParticipantVideo to attach track
        this.store.env.bus.trigger("LIVEKIT:TRACK:REBIND", {
            sessionId: rtcSession.id,
            type: type,
            identity: identity,
        });
    },

    /**
     * LiveKit reports the end of a track (screen share stopped, camera turned
     * off, participant gone) as an inactive track instead of an actual
     * MediaStreamTrack, so the standard handler cannot be used to remove it.
     */
    async handleRemoteTrack({session, type, active = true}) {
        if (active) {
            return super.handleRemoteTrack(...arguments);
        }
        session.updateStreamState(type, false);
        if (type === "camera" || type === "screen") {
            session.livekitTracks?.delete(type);
            this.removeVideoFromSession(session, {type, cleanup: false});
        }
    },

    async toggleVideo(type, force) {
        const sending =
            type === "camera" ? this.state.sendCamera : this.state.sendScreen;
        if (!(force ?? !sending)) {
            // Odoo stops the capture track before updating the upload: it has
            // to leave the room first (see `livekitService.unpublishTrack`).
            // This must not be delayed by an `await`: when the browser ends a
            // screen share, LiveKit would otherwise unpublish it on its own and
            // stop the track while it is still being sent.
            await this.network?.updateUpload(type, null);
        }
        return super.toggleVideo(...arguments);
    },

    async _initConnection() {
        // Which stream is on display is a local viewing preference, not call
        // state: joining starts on the tiles, so that a focus left over from a
        // previous call cannot point at a stream this client no longer holds.
        // An attendee already sharing their screen focuses it back on rebind.
        if (this.state.channel) {
            this.state.channel.activeRtcSession = undefined;
            for (const session of this.state.channel.rtcSessions) {
                session.mainVideoStreamType = undefined;
            }
        }
        this.selfSession.connectionState = "selecting network type";
        await this.network?.disconnect();
        this.network = new LiveKitAdapter();
        this.state.connectionType = CONNECTION_TYPES.SERVER;

        this.network.addEventListener("update", this._handleNetworkUpdates.bind(this));
        this.network.addEventListener(
            "updateTrack",
            this.handleTrackSubscribed.bind(this)
        );
        this.network.addEventListener(
            "setAudioVolume",
            this.handleSetAudioVolume.bind(this)
        );

        if (this.state.channel) {
            // Publishes the local tracks once connected
            await this.call();
        }
    },

    async updateUpload() {
        console.debug("Updating uploads for tracks...");
        await this.network?.updateUpload(Source.MICROPHONE, this.state.audioTrack);
        await this.network?.updateUpload(
            Source.CAMERA,
            this.state.sendCamera ? this.state.cameraTrack : null
        );
        await this.network?.updateUpload(
            Source.SCREEN,
            this.state.sendScreen ? this.state.screenTrack : null
        );

        // Trigger rebind for local tracks after upload
        if (this.selfSession) {
            this.store.env.bus.trigger("LIVEKIT:TRACK:REBIND", {
                sessionId: this.selfSession.id,
                type: "local",
            });
        }
    },

    /**
     * A token only lives for a few minutes, enough to join the room once: a new
     * one is needed to join again after the connection was lost.
     */
    async _livekitRefreshToken(session) {
        try {
            const data = await rpc(
                "/mail_livekit/session/refresh_token",
                {session_id: session.id},
                {silent: true}
            );
            if (data) {
                this.store.insert(data);
            }
        } catch (error) {
            console.warn("Failed to refresh the LiveKit token:", error);
        }
    },

    /**
     * Join the LiveKit room, unless that is already the case. Also called at a
     * regular interval, which makes it the way back into the room after the
     * connection was lost.
     */
    async call() {
        const network = this.network;
        const session = this.selfSession;
        if (!network || !session || network.isConnected()) {
            return;
        }
        // The call may end (or be replaced by another one) while any of the
        // steps below is waiting.
        const isCurrent = () =>
            this.network === network && Boolean(this.selfSession?.eq(session));
        try {
            if (network.livekitConnectionAttempted) {
                await this._livekitRefreshToken(session);
                if (!isCurrent()) {
                    return;
                }
            }
            network.livekitConnectionAttempted = true;
            console.debug("Connecting to LiveKit server...");
            const connected = await network.connect(
                session.livekit_url,
                session.livekit_token
            );
            if (!connected || !isCurrent()) {
                return;
            }
            session.connectionState = "connected";
        } catch (error) {
            console.error("Failed to connect to LiveKit server:", error);
            if (isCurrent()) {
                session.connectionState = "failed";
            }
            return;
        }
        // A new connection starts with nothing published: this is also what
        // puts the microphone and the videos back after joining again.
        await this.updateUpload();
        if (isCurrent()) {
            network.updateInfo(this.formatInfo());
        }
    },

    /**
     * Leaving the call deletes the RTC session, which makes the server remove
     * its participant from the LiveKit room. The room is left first, so that
     * the server does not cut a connection the client still takes for a live
     * one (which the LiveKit SDK reports as data channel errors).
     */
    async rpcLeaveCall(channel) {
        const network = this.network;
        if (network && this.state.channel && channel?.eq(this.state.channel)) {
            let timeout = null;
            try {
                // Closing the room waits for a connection that is still
                // starting: telling the server must not wait that long.
                await Promise.race([
                    network.disconnect(),
                    new Promise((resolve) => {
                        timeout = browser.setTimeout(resolve, LIVEKIT_LEAVE_TIMEOUT);
                    }),
                ]);
            } catch (error) {
                console.warn("Failed to leave the LiveKit room:", error);
            } finally {
                browser.clearTimeout(timeout);
            }
        }
        return super.rpcLeaveCall(...arguments);
    },

    async _loadSfu() {
        // No-op
    },

    _handleSfuClientStateChange() {
        // No-op
    },

    async _upgradeConnection() {
        // No-op
    },

    async _downgradeConnection() {
        // No-op
    },

    updateActiveSession(session, videoType, {addVideo = false} = {}) {
        this.state.channel ??= session.channel;
        const channel = this.state.channel;
        if (
            !addVideo &&
            session.eq(channel?.activeRtcSession) &&
            session.mainVideoStreamType === videoType
        ) {
            // The stream on display is over: everyone goes back to the tile
            // view, instead of falling back to another stream of the same
            // participant (a screen share ending would otherwise leave everyone
            // focused on the sharer's camera).
            channel.activeRtcSession = undefined;
            session.mainVideoStreamType = undefined;
            return;
        }
        return super.updateActiveSession(session, videoType, {addVideo});
    },

    _clearRemoteLiveKitTracks(channel) {
        for (const session of channel.rtcSessions) {
            if (session.livekitTracks) {
                // Detach all tracks before clearing
                for (const track of session.livekitTracks.values()) {
                    track?.detach?.();
                }
                session.livekitTracks.clear();
            }
        }
    },

    _clearLocalLiveKitTracks() {
        if (this.selfSession?.livekitTracks) {
            // Detach all tracks before clearing
            for (const track of this.selfSession.livekitTracks.values()) {
                track?.detach?.();
            }
            this.selfSession.livekitTracks.clear();
        }
    },

    clear() {
        this.network?.disconnect();
        this._livekitResolveAwaitedSessions({abandon: true});
        if (this.state.channel) {
            this._clearRemoteLiveKitTracks(this.state.channel);
        }
        this._clearLocalLiveKitTracks();
        return super.clear();
    },
});

patch(rtcService, {
    dependencies: [
        "bus_service",
        "discuss.p2p",
        "discuss.ptt_extension",
        "mail.sound_effects",
        "mail.store",
        "notification",
    ],
    start(env, services) {
        const store = env.services["mail.store"];
        const rtc = store.rtc;

        rtc.bus = services.bus_service;
        rtc.p2pService = services["discuss.p2p"];
        rtc.p2pService.acceptOffer = async () => {
            // Always reject P2P offers when LiveKit is enabled
            return false;
        };
        services.bus_service.subscribe(
            "discuss.channel.rtc.session/sfu_hot_swap",
            async () => {
                // Ignore SFU hot-swap for LiveKit
            }
        );
        services.bus_service.subscribe(
            "discuss.channel.rtc.session/ended",
            ({sessionId}) => {
                if (rtc.selfSession?.id === sessionId) {
                    rtc.endCall();
                    services.notification.add(
                        _t("Disconnected from the RTC call by the server"),
                        {
                            type: "warning",
                        }
                    );
                }
            }
        );
        services.bus_service.subscribe("res.users.settings.volumes", (payload) => {
            if (payload) {
                rtc.store.Volume.insert(payload);
            }
        });
        services.bus_service.subscribe(
            "discuss.channel.rtc.session/update_and_broadcast",
            (payload) => {
                const {data} = payload;
                // Apply updates even for active channel since LiveKit does not use P2P for real-time
                rtc.store.insert(data);
            }
        );
        return rtc;
    },
});
