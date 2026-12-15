from datetime import datetime
from unittest.mock import patch

from odoo.exceptions import UserError
from odoo.tests import tagged

from . import common

TRACKING_URL = "https://track.dhl.test"
SLEEP = f"{common.MODELS}.delivery_carrier.time.sleep"


def _shipment(number, status_code, description, timestamp="2026-12-10T10:00:00+01:00"):
    return {
        "shipments": [
            {
                "id": number,
                "status": {
                    "statusCode": status_code,
                    "description": description,
                    "timestamp": timestamp,
                },
                "events": [
                    {
                        "timestamp": timestamp,
                        "statusCode": status_code,
                        "description": description,
                    }
                ],
            }
        ]
    }


@tagged("post_install", "-at_install")
class TestTracking(common.DhlCommon):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.account.dhl_tracking_api_url = TRACKING_URL
        cls.carrier.dhl_tracking_state_update_sync = True

    def _picking(self, ref):
        picking = self._make_picking()
        picking.carrier_tracking_ref = ref
        return picking

    def _update(self, pickings, *responses, cron=False):
        if cron:
            pickings = pickings.with_context(cron_id=1)
        with (
            patch(common.CARRIER_REQUEST, side_effect=list(responses)) as request,
            patch(SLEEP),
        ):
            pickings.tracking_state_update()
        return request

    def test_delivered(self):
        picking = self._picking("00340434312101941848")
        request = self._update(
            picking,
            common.mock_response(
                200, _shipment("00340434312101941848", "delivered", "Zugestellt")
            ),
        )

        kwargs = request.call_args.kwargs
        self.assertEqual(kwargs["method"], "GET")
        self.assertEqual(kwargs["url"], f"{TRACKING_URL}/shipments")
        self.assertEqual(kwargs["headers"]["DHL-API-Key"], "key")
        self.assertEqual(
            kwargs["params"],
            {
                "trackingNumber": "00340434312101941848",
                "service": "parcel-de",
                "recipientPostalCode": "10115",
            },
        )
        self.assertEqual(picking.delivery_state, "customer_delivered")
        self.assertEqual(picking.tracking_state, "Zugestellt")
        self.assertEqual(picking.date_delivered, datetime(2026, 12, 10, 9, 0))
        self.assertIn(
            "00340434312101941848 - Zugestellt", picking.tracking_state_history
        )
        self.assertIn("00340434312101941848", picking.tracking_json)

    def test_several_parcels_least_advanced(self):
        picking = self._picking("111,222,111")
        request = self._update(
            picking,
            common.mock_response(200, _shipment("111", "delivered", "Zugestellt")),
            common.mock_response(200, _shipment("222", "transit", "Unterwegs")),
        )

        self.assertEqual(request.call_count, 2)
        self.assertEqual(picking.delivery_state, "in_transit")
        self.assertEqual(picking.tracking_state, "222: Unterwegs")
        self.assertFalse(picking.date_delivered)
        self.assertIn("111 - Zugestellt", picking.tracking_state_history)
        self.assertIn("222 - Unterwegs", picking.tracking_state_history)

    def test_ups_number_skipped(self):
        picking = self._picking("1Z65X19V6893314364,333")
        request = self._update(
            picking,
            common.mock_response(200, _shipment("333", "failure", "Problem")),
        )

        self.assertEqual(request.call_count, 1)
        self.assertEqual(request.call_args.kwargs["params"]["trackingNumber"], "333")
        self.assertEqual(picking.delivery_state, "incident")

    def test_not_found_is_no_error(self):
        picking = self._picking("444")
        self._update(picking, common.mock_response(404, text="not found"))

        self.assertEqual(picking.delivery_state, "shipping_recorded_in_carrier")
        self.assertFalse(picking.pod_error)
        self.assertIn("444", picking.tracking_state_history)

    def test_other_error_raises(self):
        picking = self._picking("555")
        with self.assertRaises(UserError):
            self._update(picking, common.mock_response(500, text="boom"))

    def test_quota_stops_scheduled_run(self):
        pickings = self._picking("666") | self._picking("777")
        request = self._update(
            pickings, common.mock_response(429, text="quota"), cron=True
        )

        self.assertEqual(request.call_count, 1)
        self.assertFalse(any(pickings.mapped("delivery_state")))
        self.assertFalse(any(pickings.mapped("pod_error")))

    def test_quota_manual_raises(self):
        picking = self._picking("888")
        with self.assertRaises(UserError):
            self._update(picking, common.mock_response(429, text="quota"))

    def test_time_budget_leaves_rest_for_next_run(self):
        picking = self._picking("999")
        with patch(f"{common.MODELS}.delivery_carrier.DHL_TRACKING_TIME_BUDGET", 0):
            request = self._update(picking)

        request.assert_not_called()
        self.assertFalse(picking.delivery_state)

    def test_sync_disabled(self):
        self.carrier.dhl_tracking_state_update_sync = False
        picking = self._picking("123")
        request = self._update(picking)

        request.assert_not_called()
