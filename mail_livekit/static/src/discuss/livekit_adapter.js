import {Source, livekitService} from "./livekit_service";

let nextAdapterId = 1;

export class LiveKitAdapter {
    livekitService = null;
    _listeners = [];
    _isDisconnecting = false;
    _disconnected = false;
    _connecting = null;
    // `livekitService` is shared by every adapter: each one registers (and
    // removes) its listeners under its own name, so that closing the adapter of
    // a call never takes away the listeners of the next call.
    _listenerName = `adapter-${nextAdapterId++}`;

    getSfuConsumerStats() {
        return [];
    }

    addSfu() {
        return;
    }

    removeSfu() {
        return;
    }

    addEventListener(name, f) {
        this._listeners.push({name, f});
    }

    _emit(name, payload) {
        if (this._isDisconnecting || this._disconnected) return;
        for (const {f} of this._listeners) {
            f({detail: {name, payload}});
        }
    }

    async updateUpload(source, track) {
        if (this._disconnected) {
            return;
        }
        const livekitSource = Object.values(Source).includes(source)
            ? source
            : source === "audio"
              ? Source.MICROPHONE
              : source === "camera"
                ? Source.CAMERA
                : Source.SCREEN;
        await livekitService?.setTrackEnabled(livekitSource, Boolean(track), track);
    }

    updateDownload() {
        // Implement selective subscription if needed
    }

    updateInfo(info) {
        if (this._disconnected) {
            return;
        }
        livekitService.publishInfo(info);
    }

    handleTrackSubscribed(participantId, source, track, audioElement = null) {
        if (!track) {
            return;
        }
        if (track.kind === "audio") {
            return this._emit("setAudioVolume", {
                identity: participantId,
                element: audioElement,
            });
        }

        this._emit("trackSubscribed", {
            identity: participantId,
            type: source === Source.SCREEN ? "screen" : "camera",
            track: track,
        });
    }

    handleTrackMuted(participantId, source, track, muted) {
        console.debug("Track muted event:", participantId, source, track, muted);
        const type =
            source === Source.MICROPHONE
                ? "audio"
                : source === Source.SCREEN
                  ? "screen"
                  : "camera";
        if (muted) {
            return this._emit("track", {
                identity: participantId,
                type: type,
                track: track,
                active: false,
            });
        }
        return this.handleTrackSubscribed(participantId, source, track);
    }

    addLivekitListeners() {
        const name = this._listenerName;
        livekitService.subscribeToInfoChange(name, (info) => {
            console.debug("received Info change event:", info);
            this._emit("info_change", info);
        });
        livekitService.subscribeToTrackSubscribed(
            name,
            (participantId, source, track, audioElement = null) => {
                console.debug(
                    "received Track subscribed event:",
                    participantId,
                    source,
                    track
                );
                this.handleTrackSubscribed(participantId, source, track, audioElement);
            }
        );
        livekitService.subscribeToTrackMuted(
            name,
            (participantId, source, track, muted) => {
                console.debug(
                    "received Track muted event:",
                    participantId,
                    source,
                    track,
                    muted
                );
                this.handleTrackMuted(participantId, source, track, muted);
            }
        );
        livekitService.subscribeToDisconnected(name, (reason) => {
            console.debug("received Disconnected event:", reason);
            this._emit("disconnected", {reason});
        });
    }

    /**
     * @returns {Promise<Boolean>} false if the adapter was closed in the
     *   meantime: whatever got connected is (being) closed, it must not be used.
     */
    async connect(livekit_url, token) {
        if (this._disconnected) {
            return false;
        }
        // One connection at a time: a second request joins the one in progress
        this._connecting ??= this._connect(livekit_url, token).finally(() => {
            this._connecting = null;
        });
        return this._connecting;
    }

    async _connect(livekit_url, token) {
        this.addLivekitListeners();
        // On failure the service cleans up after itself. It must not be asked
        // to disconnect from here: by the time the failure is known, the room
        // of the service may already be the one of another call.
        await livekitService.connect(livekit_url, token);
        return !this._disconnected;
    }

    async disconnect() {
        if (this._disconnected) {
            return;
        }
        this._disconnected = true;
        this._isDisconnecting = true;
        livekitService.unsubscribe(this._listenerName);
        try {
            await livekitService?.disconnect();
        } finally {
            this._listeners = [];
            this._isDisconnecting = false;
        }
    }

    isConnected() {
        return !this._disconnected && livekitService.connected;
    }
}
