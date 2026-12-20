from unittest.mock import MagicMock, patch

import jwt

from odoo.tests import TransactionCase, tagged

from odoo.addons.mail.tools.discuss import Store

LIVEKIT_URL = "wss://livekit.example.com"
LIVEKIT_KEY = "test_api_key"
LIVEKIT_SECRET = "test_api_secret_which_is_long_enough_for_hs256"
SESSION_MODEL = "odoo.addons.mail_livekit.models.mail_rtc_session"


@tagged("post_install", "-at_install")
class TestMailLivekit(TransactionCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.icp = cls.env["ir.config_parameter"].sudo()
        cls.partner = cls.env["res.partner"].create({"name": "Livekit Partner"})
        cls.channel = cls.env["discuss.channel"].create(
            {"name": "Livekit Channel", "channel_type": "channel"}
        )
        cls.member = cls.env["discuss.channel.member"].create(
            {"channel_id": cls.channel.id, "partner_id": cls.partner.id}
        )

    def _configure(self, enabled="True", url=LIVEKIT_URL, key=LIVEKIT_KEY, secret=None):
        secret = LIVEKIT_SECRET if secret is None else secret
        self.icp.set_param("mail_livekit.livekit_enabled", enabled)
        self.icp.set_param("mail_livekit.livekit_server_url", url)
        self.icp.set_param("mail_livekit.livekit_api_key", key)
        self.icp.set_param("mail_livekit.livekit_api_secret", secret)

    def _create_session(self, member=None):
        return self.env["discuss.channel.rtc.session"].create(
            {"channel_member_id": (member or self.member).id}
        )

    def _decode(self, token):
        return jwt.decode(
            token,
            LIVEKIT_SECRET,
            algorithms=["HS256"],
            options={"verify_aud": False},
        )

    # config parameters

    def test_config_params_default(self):
        params = self.env["discuss.channel.rtc.session"]._get_livekit_config_params()
        self.assertFalse(params["enabled"])
        self.assertFalse(params["valid"])

    def test_config_params_valid(self):
        self._configure()
        params = self.env["discuss.channel.rtc.session"]._get_livekit_config_params()
        self.assertTrue(params["enabled"])
        self.assertTrue(params["valid"])
        self.assertEqual(params["url"], LIVEKIT_URL)
        self.assertEqual(params["api_key"], LIVEKIT_KEY)
        self.assertEqual(params["api_secret"], LIVEKIT_SECRET)

    def test_config_params_disabled_but_filled(self):
        self._configure(enabled="False")
        params = self.env["discuss.channel.rtc.session"]._get_livekit_config_params()
        self.assertFalse(params["enabled"])
        self.assertFalse(params["valid"])

    def test_config_params_enabled_incomplete(self):
        session_model = self.env["discuss.channel.rtc.session"]
        for kwargs in (
            {"url": "  "},
            {"key": ""},
            {"secret": " "},
        ):
            self._configure(**kwargs)
            with self.assertLogs(SESSION_MODEL, level="WARNING"):
                params = session_model._get_livekit_config_params()
            self.assertTrue(params["enabled"])
            self.assertFalse(params["valid"])

    def test_config_params_enabled_missing(self):
        self.icp.set_param("mail_livekit.livekit_enabled", "True")
        session_model = self.env["discuss.channel.rtc.session"]
        with self.assertLogs(SESSION_MODEL, level="WARNING"):
            params = session_model._get_livekit_config_params()
        self.assertTrue(params["enabled"])
        self.assertFalse(params["valid"])

    # session creation / tokens

    def test_session_without_livekit(self):
        session = self._create_session()
        self.assertFalse(session.livekit_token)
        self.assertFalse(session.livekit_room_name)
        self.assertFalse(session.livekit_url)

    def test_session_disabled_with_incomplete_config(self):
        self._configure(enabled="False", url="")
        session = self._create_session()
        self.assertFalse(session.livekit_token)

    def test_session_enabled_but_misconfigured(self):
        # Calls fall back to the native RTC instead of failing
        self._configure(key="")
        with self.assertLogs(SESSION_MODEL, level="WARNING"):
            session = self._create_session()
        self.assertFalse(session.livekit_token)
        self.assertFalse(session.livekit_url)

    def test_session_token_is_short_lived(self):
        self._configure()
        session = self._create_session()
        claims = self._decode(session.livekit_token)
        self.assertLessEqual(claims["exp"] - claims["nbf"], 15 * 60)

    def test_refresh_token(self):
        self._configure()
        session = self._create_session()
        with patch(f"{SESSION_MODEL}.AccessToken") as access_token:
            builder = access_token.return_value
            for method in ("with_identity", "with_name", "with_grants", "with_ttl"):
                getattr(builder, method).return_value = builder
            builder.to_jwt.return_value = "refreshed.jwt.token"
            self.assertTrue(session._livekit_refresh_token())
        self.assertEqual(session.livekit_token, "refreshed.jwt.token")

    def test_refresh_token_without_livekit(self):
        session = self._create_session()
        self.assertFalse(session._livekit_refresh_token())
        self.assertFalse(session.livekit_token)

    def test_session_token_partner(self):
        self._configure()
        session = self._create_session()
        self.assertEqual(session.livekit_room_name, f"odoo_channel_{self.channel.id}")
        self.assertEqual(session.livekit_url, LIVEKIT_URL)
        self.assertTrue(session.livekit_token)
        claims = self._decode(session.livekit_token)
        self.assertEqual(claims["iss"], LIVEKIT_KEY)
        self.assertEqual(claims["sub"], f"partner:{self.partner.id}")
        self.assertEqual(claims["name"], self.partner.name)
        video = claims["video"]
        self.assertTrue(video["roomJoin"])
        self.assertEqual(video["room"], session.livekit_room_name)
        self.assertTrue(video["canPublish"])
        self.assertTrue(video["canSubscribe"])

    def test_session_token_guest(self):
        self._configure()
        guest = self.env["mail.guest"].create({"name": "Some Guest"})
        member = self.env["discuss.channel.member"].create(
            {"channel_id": self.channel.id, "guest_id": guest.id}
        )
        session = self._create_session(member)
        claims = self._decode(session.livekit_token)
        self.assertEqual(claims["sub"], f"guest:{member.id}")
        self.assertEqual(claims["name"], f"Guest {member.id}")

    def test_generate_token_mocked(self):
        session = self._create_session()
        token_builder = MagicMock()
        token_builder.with_identity.return_value = token_builder
        token_builder.with_name.return_value = token_builder
        token_builder.with_grants.return_value = token_builder
        token_builder.with_ttl.return_value = token_builder
        token_builder.to_jwt.return_value = "fake.jwt.token"
        with patch(
            f"{SESSION_MODEL}.AccessToken", return_value=token_builder
        ) as access_token:
            session._generate_livekit_token(
                {"api_key": "k", "api_secret": "s", "url": "wss://x"}
            )
        access_token.assert_called_once_with("k", "s")
        token_builder.with_identity.assert_called_once_with(
            f"partner:{self.partner.id}"
        )
        token_builder.with_name.assert_called_once_with(self.partner.name)
        self.assertEqual(session.livekit_token, "fake.jwt.token")
        self.assertEqual(session.livekit_url, "wss://x")
        self.assertEqual(session.livekit_room_name, f"odoo_channel_{self.channel.id}")

    # store serialization

    def test_to_store_without_livekit(self):
        session = self._create_session()
        store = Store()
        session._to_store(store)
        data = store.get_result()["discuss.channel.rtc.session"][0]
        self.assertNotIn("livekit_token", data)
        self.assertNotIn("livekit_url", data)

    def test_to_store_never_holds_the_token(self):
        # `_to_store` also feeds what is sent to the other channel members
        self._configure()
        session = self._create_session()
        for extra in (False, True):
            store = Store()
            session._to_store(store, extra=extra)
            data = store.get_result()["discuss.channel.rtc.session"][0]
            self.assertEqual(data["id"], session.id)
            self.assertNotIn("livekit_token", data)

    def test_join_call_gives_own_token_only(self):
        self._configure()
        other_partner = self.env["res.partner"].create({"name": "Other Attendee"})
        other_member = self.env["discuss.channel.member"].create(
            {"channel_id": self.channel.id, "partner_id": other_partner.id}
        )
        other_session = self._create_session(other_member)
        store = Store()
        self.member._rtc_join_call(store)
        session = self.member.rtc_session_ids
        data = {
            values["id"]: values
            for values in store.get_result()["discuss.channel.rtc.session"]
        }
        self.assertEqual(data[session.id]["livekit_token"], session.livekit_token)
        self.assertEqual(data[session.id]["livekit_url"], LIVEKIT_URL)
        self.assertEqual(
            data[session.id]["livekit_room_name"], session.livekit_room_name
        )
        self.assertNotIn("livekit_token", data[other_session.id])

    # leaving the room

    def test_api_url(self):
        session_model = self.env["discuss.channel.rtc.session"]
        self.assertEqual(
            session_model._livekit_api_url("wss://livekit.example.com/"),
            "https://livekit.example.com",
        )
        self.assertEqual(
            session_model._livekit_api_url("ws://localhost:7880"),
            "http://localhost:7880",
        )
        self.assertEqual(
            session_model._livekit_api_url("https://livekit.example.com"),
            "https://livekit.example.com",
        )

    def test_unlink_removes_participant_after_commit(self):
        self._configure()
        session = self._create_session()
        room_name = session.livekit_room_name
        with patch(f"{SESSION_MODEL}.requests.Session") as requests_session:
            post = requests_session.return_value.__enter__.return_value.post
            post.return_value.status_code = 200
            session.unlink()
            # Nothing leaves before the deletion is committed
            post.assert_not_called()
            self.env.cr.postcommit.run()
        post.assert_called_once()
        self.assertEqual(
            post.call_args.args[0],
            "https://livekit.example.com/twirp/livekit.RoomService/RemoveParticipant",
        )
        self.assertEqual(
            post.call_args.kwargs["json"],
            {"room": room_name, "identity": f"partner:{self.partner.id}"},
        )
        admin_token = post.call_args.kwargs["headers"]["Authorization"].split(" ")[1]
        video = self._decode(admin_token)["video"]
        self.assertTrue(video["roomAdmin"])
        self.assertEqual(video["room"], room_name)

    def test_unlink_without_livekit(self):
        session = self._create_session()
        with patch(f"{SESSION_MODEL}.requests.Session") as requests_session:
            session.unlink()
            self.env.cr.postcommit.run()
        requests_session.assert_not_called()

    # settings

    def test_res_config_settings_roundtrip(self):
        settings = self.env["res.config.settings"].create(
            {
                "livekit_enabled": True,
                "livekit_server_url": LIVEKIT_URL,
                "livekit_api_key": LIVEKIT_KEY,
                "livekit_api_secret": LIVEKIT_SECRET,
            }
        )
        settings.execute()
        self.assertEqual(self.icp.get_param("mail_livekit.livekit_enabled"), "True")
        get_param = self.icp.get_param
        self.assertEqual(get_param("mail_livekit.livekit_server_url"), LIVEKIT_URL)
        self.assertEqual(get_param("mail_livekit.livekit_api_key"), LIVEKIT_KEY)
        self.assertEqual(get_param("mail_livekit.livekit_api_secret"), LIVEKIT_SECRET)
        new_settings = self.env["res.config.settings"].create({})
        self.assertTrue(new_settings.livekit_enabled)
        self.assertEqual(new_settings.livekit_server_url, LIVEKIT_URL)
        self.assertEqual(new_settings.livekit_api_key, LIVEKIT_KEY)
