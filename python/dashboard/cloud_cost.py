"""API-cost estimate for the cloud lanes (feature cloud-agent-pool, FF-5/5a). The lanes run on the Claude subscription, so nothing is billed; this answers the owner's question
"what would this load cost on the metered API". Display only: nothing reads it to throttle, pin or decide anything.

Pure apart from reading the price file; the gateway meters and the token rate are passed in (routes/cloud_cost.py reads them with cloud_dial_rates.read_meters and the dial's RateRing).

Price file: cloud-prices.json next to this module, owner-editable:
  {"models": {"<model id>": {"inPerMTok": float, "outPerMTok": float, "cacheReadPerMTok": float, "longPromptMultiplier": n, "longPromptThreshold": n, "source": "..."}}}
Only inPerMTok and outPerMTok are used: plain input and output tokens x price, no cache discount and no long-prompt multiplier (the note says so).
A model with no price entry gives a null cost for every block it appears in. An unreadable or malformed file gives every cost null and a `pricesError` reason, never an exception.
"""
import json
from pathlib import Path

PRICES_PATH = Path(__file__).with_name("cloud-prices.json")
NOTE = "API-equivalent estimate, not billed; plain input/output tokens x price, no cache discount or long-prompt multiplier"


def _num(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0 else None


def load_prices(path=PRICES_PATH):
    """-> (models, error). models: {model id: {"inPerMTok", "outPerMTok", ...}} with both prices numbers >= 0; error: None or a short reason."""
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}, f"price file missing: {path}"
    except (OSError, ValueError) as exc:
        return {}, f"price file unreadable: {exc.__class__.__name__}"
    models = data.get("models") if isinstance(data, dict) else None
    if not isinstance(models, dict):
        return {}, "price file has no 'models' object"
    good = {}
    for model, price in models.items():
        if isinstance(price, dict) and _num(price.get("inPerMTok")) is not None and _num(price.get("outPerMTok")) is not None:
            good[str(model)] = price
    return good, None


def tokens_cost(input_tokens, output_tokens, price):
    """USD for plain input/output tokens at `price` (per million tokens), rounded to cents; None when the price or a count is unusable."""
    tin, tout = _num(input_tokens), _num(output_tokens)
    if not isinstance(price, dict) or tin is None or tout is None:
        return None
    pin, pout = _num(price.get("inPerMTok")), _num(price.get("outPerMTok"))
    if pin is None or pout is None:
        return None
    return round(tin / 1e6 * pin + tout / 1e6 * pout, 2)


def block_cost(meters, key, prices):
    """Sum one meter block ('today' or 'monthToDate') over every gateway meter. -> {"usd", "inputTokens", "outputTokens", "unpricedModels"}; usd is None when any gateway's model
    has no price (a partial sum would understate the figure)."""
    tin = tout = 0
    usd = 0.0
    unpriced = []
    for meter in meters:
        block = meter.get(key) if isinstance(meter, dict) else None
        if not isinstance(block, dict):
            continue
        bin_, bout = _num(block.get("inputTokens")), _num(block.get("outputTokens"))
        if bin_ is None or bout is None:
            continue
        tin += bin_
        tout += bout
        model = str(meter.get("model") or "")
        cost = tokens_cost(bin_, bout, prices.get(model))
        if cost is None:
            if model not in unpriced:
                unpriced.append(model)
        else:
            usd += cost
    return {"usd": None if unpriced else round(usd, 2), "inputTokens": tin, "outputTokens": tout, "unpricedModels": unpriced}


def per_hour(tokens_per_hour, meters, prices):
    """USD per hour at the last-10-minute token rate. The rate counts input and output together, so it is split by today's input/output share across the meters; None when the
    rate is unknown, today has no tokens, or a model has no price."""
    rate = _num(tokens_per_hour)
    if rate is None:
        return None
    today = block_cost(meters, "today", prices)
    total = today["inputTokens"] + today["outputTokens"]
    if total == 0 or today["unpricedModels"]:
        return None
    models = {str(m.get("model") or "") for m in meters if isinstance(m, dict)}
    if len(models) != 1:
        return None   # several models: the combined rate cannot be priced honestly
    price = prices.get(models.pop())
    share_in = today["inputTokens"] / total
    return tokens_cost(rate * share_in, rate * (1 - share_in), price)


def estimate(meters, tokens_per_hour, prices, prices_error=None):
    """The GET /api/cloud-cost answer."""
    meters = [m for m in (meters or []) if isinstance(m, dict)]
    return {
        "estimate": True,
        "perHour": per_hour(tokens_per_hour, meters, prices),
        "today": block_cost(meters, "today", prices),
        "monthToDate": block_cost(meters, "monthToDate", prices),
        "prices": prices,
        "pricesError": prices_error,
        "note": NOTE,
    }
