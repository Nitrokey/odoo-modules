from odoo import http
from odoo.http import request

from odoo.addons.mail.models.discuss.mail_guest import add_guest_to_context
from odoo.addons.mail.tools.discuss import Store


class LivekitController(http.Controller):
    @http.route(
        "/mail_livekit/session/refresh_token",
        methods=["POST"],
        type="json",
        auth="public",
    )
    @add_guest_to_context
    def session_refresh_token(self, session_id):
        """Hand a new LiveKit token to the owner of a RTC session, to join the
        room again after the connection was lost.

        :param int session_id: id of the RTC session of the current user
        """
        # sudo: discuss.channel.rtc.session - only for the session of the current user
        session_sudo = (
            request.env["discuss.channel.rtc.session"]
            .sudo()
            .browse(int(session_id))
            .exists()
        )
        if not session_sudo:
            return {}
        if request.env.user._is_public():
            guest = request.env["mail.guest"]._get_guest_from_context()
            if not guest or session_sudo.guest_id != guest:
                return {}
        elif session_sudo.partner_id != request.env.user.partner_id:
            return {}
        if not session_sudo._livekit_refresh_token():
            return {}
        store = Store()
        store.add(session_sudo, session_sudo._livekit_connection_data())
        return store.get_result()
