import logging
from datetime import timedelta
from urllib.parse import urlsplit, urlunsplit

import requests
from livekit.api import AccessToken, VideoGrants

from odoo import api, fields, models
from odoo.tools.misc import str2bool

_logger = logging.getLogger(__name__)

# A token is only presented when (re)joining the room: once connected, the
# LiveKit server refreshes it on its own. It is thus kept short-lived, and the
# client asks for a new one before joining again (see `_livekit_refresh_token`).
LIVEKIT_TOKEN_TTL = timedelta(minutes=10)
LIVEKIT_ADMIN_TOKEN_TTL = timedelta(seconds=30)
LIVEKIT_REQUEST_TIMEOUT = 3


class MailRtcSession(models.Model):
    _inherit = "discuss.channel.rtc.session"

    livekit_token = fields.Char()
    livekit_room_name = fields.Char()
    livekit_url = fields.Char()

    @api.model_create_multi
    def create(self, vals_list):
        livekit_params = self._get_livekit_config_params()

        result = super().create(vals_list)

        if not livekit_params.get("valid"):
            return result

        for session in result:
            session._generate_livekit_token(livekit_params)

        return result

    def unlink(self):
        # The session is what entitles its owner to be in the LiveKit room:
        # without it they have to leave the room as well, whatever their client
        # does with the notification that the session ended.
        participants = [
            (session.livekit_room_name, session._get_livekit_identity())
            for session in self
            if session.livekit_room_name
        ]
        result = super().unlink()
        if participants:
            self._livekit_remove_participants(participants)
        return result

    def _get_livekit_config_params(self):
        icp = self.env["ir.config_parameter"].sudo()
        raw_enabled = icp.get_param("mail_livekit.livekit_enabled", False)
        livekit_enabled = str2bool(
            raw_enabled if isinstance(raw_enabled, str) else "False"
        )
        livekit_url = icp.get_param("mail_livekit.livekit_server_url")
        api_key = icp.get_param("mail_livekit.livekit_api_key")
        api_secret = icp.get_param("mail_livekit.livekit_api_secret")

        valid = bool(
            livekit_enabled
            and isinstance(livekit_url, str)
            and livekit_url.strip()
            and isinstance(api_key, str)
            and api_key.strip()
            and isinstance(api_secret, str)
            and api_secret.strip()
        )

        if livekit_enabled and not valid:
            # The LiveKit frontend is not loaded with an incomplete
            # configuration either (see `livekit_assets_templates.xml`): calls
            # fall back to the native RTC of Odoo instead of failing.
            _logger.warning(
                "LiveKit integration is enabled but not properly configured:"
                " calls use the native RTC of Odoo."
            )

        return {
            "valid": valid,
            "enabled": livekit_enabled,
            "url": livekit_url,
            "api_key": api_key,
            "api_secret": api_secret,
        }

    def _get_livekit_identity(self):
        self.ensure_one()
        if self.partner_id:
            return f"partner:{self.partner_id.id}"
        return f"guest:{self.channel_member_id.id}"

    def _generate_livekit_token(self, livekit_params):
        self.ensure_one()
        room_name = f"odoo_channel_{self.channel_id.id}"
        grants = VideoGrants(
            room_join=True,
            room=room_name,
            can_publish=True,
            can_subscribe=True,
        )

        name = (
            self.partner_id.name
            if self.partner_id
            else "Guest " + str(self.channel_member_id.id)
        )

        token = (
            AccessToken(livekit_params.get("api_key"), livekit_params.get("api_secret"))
            .with_identity(self._get_livekit_identity())
            .with_name(name)
            .with_grants(grants)
            .with_ttl(LIVEKIT_TOKEN_TTL)
            .to_jwt()
        )

        self.livekit_token = token
        self.livekit_room_name = room_name
        self.livekit_url = livekit_params.get("url")

    def _livekit_refresh_token(self):
        """Give the session a new token, for its owner to join the room again."""
        self.ensure_one()
        livekit_params = self._get_livekit_config_params()
        if not livekit_params.get("valid"):
            return False
        self._generate_livekit_token(livekit_params)
        return True

    def _livekit_connection_data(self):
        """What it takes to join the LiveKit room as this session.

        The token is a credential: it lets its bearer act in the room as the
        owner of the session. It must only ever be handed to that owner, which
        is why it is not part of `_to_store` (whose result is also sent to the
        other members of the channel).
        """
        self.ensure_one()
        if not self.livekit_url:
            return {}
        return {
            "livekit_token": self.livekit_token,
            "livekit_room_name": self.livekit_room_name,
            "livekit_url": self.livekit_url,
        }

    @api.model
    def _livekit_api_url(self, livekit_url):
        """HTTP(S) endpoint of the server API, from the websocket URL."""
        parts = urlsplit((livekit_url or "").strip())
        scheme = {"wss": "https", "ws": "http"}.get(parts.scheme, parts.scheme)
        return urlunsplit((scheme, parts.netloc, parts.path.rstrip("/"), "", ""))

    @api.model
    def _livekit_remove_participants(self, participants):
        """Remove participants from their LiveKit room once the transaction is
        committed (a rolled back deletion must not disconnect anyone).

        :param participants: list of (room name, participant identity)
        """
        livekit_params = self._get_livekit_config_params()
        if not livekit_params.get("valid"):
            return
        api_url = self._livekit_api_url(livekit_params["url"])
        api_key = livekit_params["api_key"]
        api_secret = livekit_params["api_secret"]

        @self.env.cr.postcommit.add
        def remove_participants():
            with requests.Session() as session:
                for room_name, identity in participants:
                    admin_token = (
                        AccessToken(api_key, api_secret)
                        .with_grants(VideoGrants(room_admin=True, room=room_name))
                        .with_ttl(LIVEKIT_ADMIN_TOKEN_TTL)
                        .to_jwt()
                    )
                    try:
                        response = session.post(
                            f"{api_url}/twirp/livekit.RoomService/RemoveParticipant",
                            json={"room": room_name, "identity": identity},
                            headers={"Authorization": f"Bearer {admin_token}"},
                            timeout=LIVEKIT_REQUEST_TIMEOUT,
                        )
                        # 404: the participant already left the room
                        if response.status_code != 404:
                            response.raise_for_status()
                    except requests.exceptions.RequestException as error:
                        _logger.warning(
                            "Could not remove %s from LiveKit room %s: %s",
                            identity,
                            room_name,
                            error,
                        )
