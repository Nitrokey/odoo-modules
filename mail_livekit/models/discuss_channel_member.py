from odoo import models


class DiscussChannelMember(models.Model):
    _inherit = "discuss.channel.member"

    def _rtc_join_call(self, store=None, check_rtc_session_ids=None, camera=False):
        result = super()._rtc_join_call(
            store=store, check_rtc_session_ids=check_rtc_session_ids, camera=camera
        )
        if store:
            # Only the member joining gets the token of their own session: this
            # store is the answer to their request, it is not broadcasted.
            for rtc_session in self.rtc_session_ids:
                connection_data = rtc_session._livekit_connection_data()
                if connection_data:
                    store.add(rtc_session, connection_data)
        return result
