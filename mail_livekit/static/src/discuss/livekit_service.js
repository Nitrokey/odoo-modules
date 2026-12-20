const {Room, VideoPresets, RoomEvent} = window.LivekitClient;

// This script should be the only contact point with Livekit SDK

const Source = {
    CAMERA: window.LivekitClient.Track.Source.Camera,
    MICROPHONE: window.LivekitClient.Track.Source.Microphone,
    SCREEN: window.LivekitClient.Track.Source.ScreenShare,
};

Object.freeze(Source);

let debug = false;

function log(...args) {
    if (debug) {
        console.log("[LivekitService]", ...args);
    }
}

class LivekitService {
    room = null;
    infoChangeListeners = new Map();
    trackSubscribedListeners = new Map();
    trackMutedListeners = new Map();
    disconnectedListeners = new Map();
    containerElement = null;
    initiated = false;
    connected = false;
    // The session info last published, sent again to whoever joins later.
    lastInfo = null;
    // Connecting and disconnecting are asynchronous and share this singleton:
    // they are chained so that one never runs in the middle of the other.
    _queue = Promise.resolve();
    // Incremented by each request to disconnect
    _generation = 0;

    _enqueue(operation) {
        const result = this._queue.then(operation);
        this._queue = result.catch(() => {
            // The caller handles the failure, the chain carries on
        });
        return result;
    }

    /**
     * Drop every listener registered under `name`.
     */
    unsubscribe(name) {
        this.infoChangeListeners.delete(name);
        this.trackSubscribedListeners.delete(name);
        this.trackMutedListeners.delete(name);
        this.disconnectedListeners.delete(name);
    }

    subscribeToDisconnected(name, listener) {
        this.disconnectedListeners.set(name, listener);
    }

    _formAudioElementId(identity) {
        return `livekit-audio-${identity}`;
    }

    get audioElementClass() {
        return "livekit-audio-element";
    }

    _start() {
        const urlParams = new URLSearchParams(window.location.search);
        debug = urlParams.get("debug") !== null;
        log("LivekitService started with debug =", debug);
    }

    subscribeToTrackSubscribed(name, listener) {
        this.trackSubscribedListeners.set(name, listener);
    }

    handleTrackMuted(publication, participant) {
        log("Track muted", publication, participant);
        for (const listener of this.trackMutedListeners.values()) {
            listener(participant.identity, publication.source, publication.track, true);
        }
    }

    handleTrackUnmuted(publication, participant) {
        log("Track unmuted", publication, participant);
        for (const listener of this.trackMutedListeners.values()) {
            listener(
                participant.identity,
                publication.source,
                publication.track,
                false
            );
        }
    }

    handleTrackSubscribed(track, publication, participant) {
        if (
            this.room?.localParticipant &&
            participant.sid === this.room.localParticipant.sid
        ) {
            log("Ignoring own track subscription");
            return;
        }

        log("Track subscribed", track, publication, participant);

        let audioElement = null;

        if (track.kind === "audio") {
            const audioElementId = this._formAudioElementId(participant.identity);
            audioElement = document.getElementById(audioElementId);
            audioElement?.remove();

            audioElement = track.attach();
            audioElement.id = audioElementId;
            audioElement.classList.add(this.audioElementClass);
            document.body.appendChild(audioElement);
        }

        for (const listener of this.trackSubscribedListeners.values()) {
            listener(participant.identity, publication.source, track, audioElement);
        }
    }

    handleTrackUnsubscribed(track, publication, participant) {
        log("Track unsubscribed", track, publication, participant);
        track.detach();

        if (track.kind === "audio") {
            const audioElementId = this._formAudioElementId(participant.identity);
            const audioElement = document.getElementById(audioElementId);
            audioElement?.remove();
        }

        for (const listener of this.trackMutedListeners.values()) {
            listener(participant.identity, publication.source, publication.track, true);
        }
    }

    handleLocalTrackUnpublished(publication, participant) {
        log("Local track unpublished", publication, participant);
        publication.track?.detach();
    }

    handleActiveSpeakerChange(speakers) {
        log("Active speakers changed", speakers);
    }

    handleDisconnect(reason) {
        log("Disconnected from LiveKit room", reason);
        this.connected = false;
        for (const listener of this.disconnectedListeners.values()) {
            listener(reason);
        }
    }

    handleParticipantConnected(participant) {
        log("Participant connected", participant.identity);
        // Session info is only published when it changes: whoever joins later
        // would otherwise not know about a hand already raised, for instance.
        if (this.lastInfo) {
            this._sendInfo(this.lastInfo, [participant.identity]);
        }
    }

    handleParticpantDisconnected(participant) {
        log("Participant disconnected", participant.identity);

        const audioElementId = this._formAudioElementId(participant.identity);
        const audioElement = document.getElementById(audioElementId);
        audioElement?.remove();

        // A graceful disconnection unsubscribes every track first, but an
        // abrupt one does not: report all sources as gone so that nothing keeps
        // showing (or focusing on) the tracks of a participant who left.
        for (const source of [Source.CAMERA, Source.SCREEN, Source.MICROPHONE]) {
            for (const listener of this.trackMutedListeners.values()) {
                listener(participant.identity, source, null, true);
            }
        }
    }

    // Requires functions that accept info as parameter
    subscribeToInfoChange(name, listener) {
        log("Subscribing to info change:", name);
        this.infoChangeListeners.set(name, listener);
    }

    // Requires functions that accept info as parameter
    subscribeToTrackMuted(name, listener) {
        log("Subscribing to track muted:", name);
        this.trackMutedListeners.set(name, listener);
    }

    handleInfoChange(info) {
        log("Info change received:", info);
        for (const listener of this.infoChangeListeners.values()) {
            listener(info);
        }
    }

    // Add this method to the LivekitService class
    async rebindExistingTracks() {
        if (!this.room) {
            log("Cannot rebind - no LiveKit room");
            return;
        }

        log("Rebinding existing participant tracks");

        for (const [identity, participant] of this.room.remoteParticipants.entries()) {
            log(`Processing existing participant: ${identity}`);

            // Process audio tracks
            const audioTracks = Array.from(participant.audioTrackPublications.values());
            for (const publication of audioTracks) {
                if (publication.track && publication.isSubscribed) {
                    log(`Rebinding existing audio track for ${identity}`);
                    this.handleTrackSubscribed(
                        publication.track,
                        publication,
                        participant
                    );
                } else if (!publication.isSubscribed) {
                    log(`Requesting missing audio subscription for ${identity}`);
                    publication.setSubscribed?.(true);
                }
            }

            // Process video tracks
            const videoTracks = Array.from(participant.videoTrackPublications.values());
            for (const publication of videoTracks) {
                if (publication.track && publication.isSubscribed) {
                    log(`Rebinding existing video track for ${identity}`);
                    this.handleTrackSubscribed(
                        publication.track,
                        publication,
                        participant
                    );
                }
            }
        }
    }

    async connect(url, token) {
        // Queued after whatever is in progress: a connection of the previous
        // call that is still starting, or its room being closed.
        this.initiated = true;
        const generation = this._generation;
        try {
            await this._enqueue(() => this._connect(url, token, generation));
        } finally {
            this.initiated = false;
        }
    }

    async _connect(url, token, generation) {
        // A room left over from a connection that was lost
        await this._closeRoom();

        this._start();
        log("Connecting to LiveKit:", url);
        const room = new Room({
            adaptiveStream: true,
            dynacast: true,
            videoCaptureDefaults: {
                resolution: VideoPresets.h720.resolution,
            },
            disconnectOnPageLeave: false,
        });
        this.room = room;
        // A room keeps emitting events while it is being closed: only the
        // current one may reach the listeners, which belong to the current call.
        const ifCurrent =
            (handler) =>
            (...args) => {
                if (this.room === room) {
                    handler(...args);
                }
            };

        try {
            await room.prepareConnection(url, token);

            room.on(
                RoomEvent.TrackSubscribed,
                ifCurrent((...args) => this.handleTrackSubscribed(...args))
            )
                .on(
                    RoomEvent.TrackUnsubscribed,
                    ifCurrent((...args) => this.handleTrackUnsubscribed(...args))
                )
                .on(
                    RoomEvent.ActiveSpeakersChanged,
                    ifCurrent((...args) => this.handleActiveSpeakerChange(...args))
                )
                .on(
                    RoomEvent.Disconnected,
                    ifCurrent((...args) => this.handleDisconnect(...args))
                )
                .on(
                    RoomEvent.LocalTrackUnpublished,
                    ifCurrent((...args) => this.handleLocalTrackUnpublished(...args))
                )
                .on(
                    RoomEvent.DataReceived,
                    ifCurrent((payload, participant) =>
                        this.handleDataReceived(payload, participant)
                    )
                )
                .on(
                    RoomEvent.TrackMuted,
                    ifCurrent((...args) => this.handleTrackMuted(...args))
                )
                .on(
                    RoomEvent.TrackUnmuted,
                    ifCurrent((...args) => this.handleTrackUnmuted(...args))
                )
                .on(
                    RoomEvent.AudioPlaybackStatusChanged,
                    ifCurrent(() => {
                        if (!room.canPlaybackAudio) {
                            log("Issue with audio playback: requires UI interaction");
                        }
                    })
                )
                .on(
                    RoomEvent.Connected,
                    ifCurrent(() => {
                        log("Room connected - rebinding existing tracks");
                        setTimeout(() => {
                            if (this.room === room) {
                                this.rebindExistingTracks();
                            }
                        }, 100);
                    })
                )
                .on(
                    RoomEvent.ParticipantConnected,
                    ifCurrent((remoteParticipant) =>
                        this.handleParticipantConnected(remoteParticipant)
                    )
                )
                .on(
                    RoomEvent.ParticipantDisconnected,
                    ifCurrent((remoteParticipant) =>
                        this.handleParticpantDisconnected(remoteParticipant)
                    )
                );

            await room.connect(url, token);
            log("Connected to LiveKit room");
            // Asked to disconnect in the meantime: closing the room is next in
            // the queue, this connection must not be taken for a live one.
            this.connected = generation === this._generation;
        } catch (error) {
            log("Failed to connect to LiveKit room:", error);
            if (this.room === room) {
                this.room = null;
                this.connected = false;
            }
            try {
                await room.disconnect();
            } catch (e) {
                log("Error closing the room after a failed connection:", e);
            }
            throw error;
        }
    }

    handleDataReceived(payload, participant) {
        if (!participant || payload.byteLength === 0) {
            return;
        }
        let data = null;
        try {
            data = JSON.parse(new TextDecoder().decode(payload));
        } catch (error) {
            log("Ignoring data that is not JSON:", error);
            return;
        }
        if (data?.type === "info_change" && data.info) {
            this.handleInfoChange({[participant.identity]: data.info});
        }
    }

    /**
     * Leave the room. The listeners are left alone: they belong to whoever
     * subscribed them (see `unsubscribe`), which may already be the next call.
     */
    async disconnect() {
        // Synchronously, so that nothing takes this connection for a live one
        // while the steps below wait for their turn.
        this._generation++;
        this.connected = false;
        this.lastInfo = null;
        await this._enqueue(() => this._closeRoom());
    }

    async _closeRoom() {
        const room = this.room;
        this.room = null;
        this.connected = false;

        log("Removing all audio elements");
        document
            .querySelectorAll(`.${this.audioElementClass}`)
            .forEach((element) => element.remove());

        if (!room) {
            log("Already disconnected");
            return;
        }

        log("Disconnecting from LiveKit");

        // Unpublish and stop all local tracks before disconnecting
        if (room.localParticipant) {
            const localTracks = Array.from(
                room.localParticipant.trackPublications.values()
            );
            for (const publication of localTracks) {
                if (publication.track) {
                    log("Stopping and unpublishing track:", publication.source);
                    try {
                        publication.track.stop();
                        await room.localParticipant.unpublishTrack(publication.track);
                    } catch (e) {
                        log("Error unpublishing track:", e);
                    }
                }
            }
        }

        await room.disconnect();
    }

    async setTrackEnabled(source, enabled, mediaStreamTrack = null) {
        log("Setting track enabled:", source, enabled, this.room);
        if (!this.room?.localParticipant) {
            log("Cannot set track - no local participant");
            return;
        }
        const publication = this.room?.localParticipant.getTrackPublication(source);

        if (mediaStreamTrack && enabled) {
            await this._publishOrReplaceTrack(source, publication, mediaStreamTrack);
        } else if (!enabled && publication?.track) {
            if (source === Source.MICROPHONE) {
                log("Muting existing track for source:", source);
                await publication.track.mute();
            } else {
                await this.unpublishTrack(source);
            }
        }
    }

    /**
     * Firefox can crash when a capture track is stopped while a WebRTC sender
     * still encodes it, so a video track has to be unpublished before Odoo
     * stops it. Odoo owns the MediaStreamTrack: LiveKit must not stop it.
     */
    async unpublishTrack(source) {
        const publication = this.room?.localParticipant?.getTrackPublication(source);
        if (!publication?.track) {
            return;
        }
        log("Unpublishing track for source:", source);
        await this.room.localParticipant.unpublishTrack(publication.track, false);
    }

    async _publishOrReplaceTrack(source, publication, mediaStreamTrack) {
        if (!publication) {
            log("Publishing new track for source:", source);
            await this.room?.localParticipant.publishTrack(mediaStreamTrack, {
                source,
                simulcast: source !== Source.MICROPHONE,
            });
        } else if (publication.track) {
            log("Replacing track for source:", source);
            await publication.track.replaceTrack(mediaStreamTrack);
            if (
                publication.track.source !== Source.MICROPHONE ||
                mediaStreamTrack?.enabled
            ) {
                publication?.track?.unmute();
            }
        }
    }

    getTrack(participantId, source) {
        const participant = this.room?.remoteParticipants.get(participantId);
        if (participant) {
            const publication = participant.getTrackPublication(source);
            return publication?.track;
        }
        return null;
    }

    async publishInfo(info) {
        log("Publishing info change:", info);
        this.lastInfo = info;
        await this._sendInfo(info);
        try {
            // Odoo only lets the microphone through while the user is talking
            // (voice activation, push to talk) and neither muted nor deaf.
            // Publishing is asynchronous: apply the state as it is by now.
            const latest = this.lastInfo ?? info;
            await this.setMicrophoneMuted(
                latest.isSelfMuted,
                !latest.isSelfMuted && !latest.isDeaf && Boolean(latest.isTalking)
            );
        } catch (error) {
            log("Error updating the microphone:", error);
        }
    }

    /**
     * @param {Object} info
     * @param {String[]} [destinationIdentities] everyone in the room if not set
     */
    async _sendInfo(info, destinationIdentities) {
        try {
            const data = JSON.stringify({type: "info_change", info});
            const payload = new TextEncoder().encode(data);
            const options = {reliable: true};
            if (destinationIdentities) {
                options.destinationIdentities = destinationIdentities;
            }
            await this.room?.localParticipant.publishData(payload, options);
        } catch (error) {
            log("Error publishing info:", error);
        }
    }

    /**
     * @param {Boolean} muted
     * @param {Boolean} [enabled] whether Odoo wants the microphone to be sent
     *   once unmuted. LiveKit enables the underlying MediaStreamTrack whenever
     *   it unmutes a track, which would otherwise open the microphone of a user
     *   who is not talking (push to talk key released, voice below threshold).
     */
    async setMicrophoneMuted(muted, enabled) {
        log("Setting microphone mute to:", muted);
        const publication = this.room?.localParticipant.getTrackPublication(
            Source.MICROPHONE
        );
        const track = publication?.track;
        if (!track) {
            return;
        }
        if (track.isMuted !== muted) {
            if (muted) {
                await track.mute();
            } else {
                await track.unmute();
            }
        }
        if (!muted && enabled !== undefined && track.mediaStreamTrack) {
            track.mediaStreamTrack.enabled = enabled;
        }
    }

    async switchAudioInputDevice(deviceId) {
        log("Switching audio input device to:", deviceId);
        await this.room?.switchActiveDevice("audioinput", deviceId);
    }
}

export const livekitService = new LivekitService();

export {Source};
