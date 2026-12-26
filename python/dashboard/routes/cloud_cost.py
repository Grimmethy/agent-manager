"""GET /api/cloud-cost: the API-equivalent cost estimate of the cloud lanes (feature cloud-agent-pool, FF-5/5a). Display only, never used to throttle or decide anything.

Gateways are read with cloud_dial_rates.read_meters (the same reader the dial uses); the per-hour figure uses the token rate the cloud-dial panel's RateRing has measured
(routes/cloud_dial.RING: null until the dial has been read twice). Prices come from python/dashboard/cloud-prices.json (owner-editable). See cloud_cost.py for the arithmetic.
"""
import time

from flask import Blueprint, jsonify

import cloud_cost
import cloud_dial_rates
from routes.cloud_meter import _http_get_json

cloud_cost_bp = Blueprint("cloud-cost-bp", __name__)


def build_payload(lane_defs, fetch, ring, now_s, prices_path=cloud_cost.PRICES_PATH):
    got = cloud_dial_rates.read_meters(lane_defs, fetch)
    prices, error = cloud_cost.load_prices(prices_path)
    payload = cloud_cost.estimate(list(got["meters"].values()), ring.rates(now_s)["tokensPerHour"], prices, error)
    payload["unavailable"] = got["unavailable"]
    return payload


@cloud_cost_bp.route("/api/cloud-cost")
def api_cloud_cost():
    """API-equivalent estimate: perHour, today, monthToDate, prices, note. See the module header."""
    from app import worker_lane_defs
    from routes.cloud_dial import RING
    return jsonify(build_payload(worker_lane_defs(), _http_get_json, RING, time.time()))
