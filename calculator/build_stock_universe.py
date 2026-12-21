"""Build the searchable KR/US stock universe for the web app."""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import re
import urllib.request
import zipfile
import zlib
from datetime import datetime, timedelta, timezone
from html import unescape
from io import BytesIO, StringIO
from pathlib import Path
from typing import Any

from .industry_classification import CATEGORY_VALUES, classify_stock, is_curated_ticker, looks_like_etf, summarize_industry
from .industry_review import reviewed_industry_is_fresh
from .sheet_sources import fetch_valuation, resolve_market

ROOT_DIR = Path(__file__).resolve().parents[1]
DATA_DIR = ROOT_DIR / "data"
OUTPUT_PATH = DATA_DIR / "search_universe.json"

NASDAQ_LISTED_URL = "https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt"
OTHER_LISTED_URL = "https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt"
KRX_KIND_URL = "https://kind.krx.co.kr/corpgeneral/corpList.do?method=download&searchType=13"
USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"


def now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def fetch_text(url: str) -> str:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.read().decode("utf-8", errors="ignore")


def fetch_bytes(url: str) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.read()


def share_class_label(name: str) -> str:
    """Keep Class A/B/C and preferred Series labels so sibling listings stay distinguishable."""

    class_match = re.search(r"\bClass\s+([A-Z])\b", name, flags=re.IGNORECASE)
    series_match = re.search(r"\bSeries\s+([A-Z0-9]+)\b", name, flags=re.IGNORECASE)
    preferred = bool(re.search(r"\bPreferred\b|\bMandatory Convertible\b|\bPref\b", name, flags=re.IGNORECASE))
    labels: list[str] = []
    if class_match:
        labels.append(f"Class {class_match.group(1).upper()}")
    if series_match and preferred:
        labels.append(f"Series {series_match.group(1).upper()} Pref")
    elif preferred and not class_match:
        labels.append("Preferred")
    return " ".join(labels)


def clean_us_name(name: str) -> str:
    original = name.strip()
    label = share_class_label(original)
    cleaned = original
    # Strip share-class phrases first; re-append a short label after boilerplate cleanup.
    cleaned = re.sub(r"\bClass\s+[A-Z]\b", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"\bSeries\s+[A-Z0-9]+\b", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"\bMandatory Convertible\b", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"\bPreferred Stock\b", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"\bPreferred\b", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"\bPref\b", "", cleaned, flags=re.IGNORECASE)
    for suffix in [
        " - Common Stock",
        " Common Stock",
        " Ordinary Shares",
        " - Capital Stock",
        " Capital Stock",
    ]:
        cleaned = cleaned.replace(suffix, "")
    cleaned = re.sub(r"\s+-\s*$", "", cleaned).strip()
    cleaned = re.sub(r"\s+-\s+\([^)]*\)$", "", cleaned).strip()
    cleaned = re.sub(r"\s+\([^)]*\)$", "", cleaned).strip()
    cleaned = re.sub(r"\s+Common Shares(?:\s+of\s+Beneficial\s+Interest)?$", "", cleaned, flags=re.IGNORECASE).strip()
    cleaned = re.sub(r"\s+American Depositary Shares.*$", "", cleaned, flags=re.IGNORECASE).strip()
    cleaned = re.sub(
        r"\s*-?\s*Depositary Shares(?:\s+representing.*)?$",
        "",
        cleaned,
        flags=re.IGNORECASE,
    ).strip()
    cleaned = re.sub(r"\s+Ordinary Share[s]?$", "", cleaned, flags=re.IGNORECASE).strip()
    cleaned = re.sub(r"\s+New$", "", cleaned, flags=re.IGNORECASE).strip()
    suffix_patterns = (
        r",?\s+Incorporated\.?$",
        r",?\s+Corporation\.?$",
        r",?\s+Corp\.?$",
        r",?\s+Limited\.?$",
        r",?\s+Ltd\.?$",
        r",?\s+Inc\.?$",
        r",?\s+PLC\.?$",
        r",?\s+N\.V\.?$",
        r",?\s+S\.A\.?$",
        r",?\s+Co\.?$",
    )
    changed = True
    while changed:
        changed = False
        for pattern in suffix_patterns:
            next_name = re.sub(pattern, "", cleaned, flags=re.IGNORECASE).strip(" ,-")
            if next_name != cleaned and next_name:
                cleaned = next_name
                changed = True
    cleaned = " ".join(cleaned.split()).strip(" -")
    if label and not re.search(re.escape(label), cleaned, flags=re.IGNORECASE):
        cleaned = f"{cleaned} {label}".strip()
    return cleaned


def load_us_stocks() -> list[dict[str, str]]:
    rows: dict[str, dict[str, str]] = {}

    nasdaq_text = fetch_text(NASDAQ_LISTED_URL)
    for row in csv.DictReader(StringIO(nasdaq_text), delimiter="|"):
        ticker = (row.get("Symbol") or "").strip()
        name = (row.get("Security Name") or "").strip()
        if not ticker or ticker.startswith("File Creation Time"):
            continue
        if row.get("Test Issue") == "Y":
            continue
        if "$" in ticker or ticker.endswith((".W", ".R", ".U")):
            continue
        next_row = {"ticker": ticker, "name": clean_us_name(name), "market": "US"}
        if (row.get("ETF") or "").strip().upper() == "Y":
            next_row["etfFlag"] = True
        rows[ticker] = next_row

    other_text = fetch_text(OTHER_LISTED_URL)
    for row in csv.DictReader(StringIO(other_text), delimiter="|"):
        ticker = (row.get("ACT Symbol") or "").strip()
        name = (row.get("Security Name") or "").strip()
        if not ticker or ticker.startswith("File Creation Time"):
            continue
        if row.get("Test Issue") == "Y":
            continue
        if "$" in ticker or ticker.endswith((".W", ".R", ".U")):
            continue
        next_row = {"ticker": ticker, "name": clean_us_name(name), "market": "US"}
        if (row.get("ETF") or "").strip().upper() == "Y":
            next_row["etfFlag"] = True
        existing = rows.get(ticker)
        if existing:
            if next_row.get("etfFlag"):
                existing["etfFlag"] = True
            continue
        rows[ticker] = next_row

    return sorted(rows.values(), key=lambda item: item["ticker"])


# KIS stock master fixed-width byte offsets (CP949). KONEX has no preferred flag.
KIS_MARKETS = {"kospi": ("유가", 219, 102), "kosdaq": ("코스닥", 214, 97), "konex": ("코넥스", None, None)}


def load_kr_stocks_from_kis() -> list[dict[str, str]]:
    rows = []
    for market, (exchange, preferred, price) in KIS_MARKETS.items():
        filename = f"{market}_code.mst"
        data = fetch_bytes(f"https://new.real.download.dws.co.kr/common/master/{filename}.zip")
        with zipfile.ZipFile(BytesIO(data)) as archive:
            info = archive.getinfo(filename)
            kst = timezone(timedelta(hours=9))
            age = datetime.now(kst) - datetime(*info.date_time, tzinfo=kst)
            if age > timedelta(days=7) or age < -timedelta(days=1):
                raise ValueError(f"Unexpected {market} master date {info.date_time}")
            lines = archive.read(info).splitlines()
        for line in lines:
            if len(line) <= (preferred or 63):
                raise ValueError(f"Truncated {market} master row")
            group = line[61:63]
            if group not in (b"ST", b"FS", b"DR", b"RT", b"IF", b"MF"):
                continue
            if group == b"ST" and preferred and line[preferred:preferred + 1] != b"0":
                continue
            # KIS can retain suspended merger remnants with no reference price.
            if price and line[price:price + 9] == b"000000000" and line[price + 19:price + 20] == b"Y":
                continue
            rows.append({"ticker": line[:9].decode("ascii").strip(),
                         "name": line[21:61].decode("cp949").strip(),
                         "market": "KR", "exchange": exchange})
    return rows


def validate_kr_equities(rows: list[dict[str, str]]) -> None:
    # Reject HTML error pages, missing markets and truncated downloads.
    counts = {"유가": 0, "코스닥": 0, "코넥스": 0}
    seen = set()
    for row in rows:
        code = row["ticker"]
        if not re.fullmatch(r"[0-9][0-9A-Z]{5}", code) or not row["name"] or code in seen:
            raise ValueError(f"Invalid or duplicate KR code {code!r}")
        seen.add(code)
        counts[row["exchange"]] += 1
    if counts["유가"] < 700 or counts["코스닥"] < 1500 or counts["코넥스"] < 70:
        raise ValueError(f"Incomplete KR listings {counts}")


def load_kr_equities(status: dict[str, Any]) -> list[dict[str, str]]:
    previous = json.loads(OUTPUT_PATH.read_text(encoding="utf-8")) if OUTPUT_PATH.exists() else {}
    cached = {
        row["ticker"]: row for row in previous.get("rows", [])
        if isinstance(row, dict) and row.get("market") == "KR"
        and row.get("ticker") and row.get("name")
        and not row.get("etfFlag") and row.get("instrumentType") not in ("ETF", "ETN")
    }
    meta = previous.get("meta", {})
    for source, loader in (("KIND", load_kr_stocks_from_kind), ("KIS", load_kr_stocks_from_kis)):
        try:
            rows = loader()
            validate_kr_equities(rows)
            if len(cached.keys() - {r["ticker"] for r in rows}) > len(cached) * 0.05:
                raise ValueError("Over 5% of previous KR listings missing")
        except (OSError, ValueError, KeyError, zipfile.BadZipFile, zlib.error, EOFError) as error:
            print(f"::warning::{source} KR listings unavailable: {error}")
            continue
        if source == "KIS":
            for row in rows:
                old = cached.get(row["ticker"], {})
                for field in ("rawIndustry", "products"):
                    if field in old:
                        row[field] = old[field]
        status.update(source=source, lastSuccessAt=now_iso(), count=len(rows))
        print(f"KR equities: {status}")
        return refresh_kr_display_names(rows) if source == "KIND" else rows

    if not cached:
        raise RuntimeError("KR_EQUITIES_STALE: no cached KR equities and both sources failed")
    last = meta.get("krEquities", {}).get("lastSuccessAt", meta.get("updatedAt"))
    status.update(source="cache", lastSuccessAt=last, count=len(cached))
    print(f"::error::KR_EQUITIES_STALE: KIND and KIS failed. Last successful collection: {last}")
    return list(cached.values())


def parse_kr_exchange_products(payload: dict[str, Any], kind: str) -> list[dict[str, Any]]:
    """Naver publishes exchange-traded funds/notes outside the KIND company list."""
    if not isinstance(payload, dict):
        raise ValueError("Invalid listed product response")
    if kind not in {"etf", "etn"}:
        raise ValueError("Unsupported listed product type")
    result = payload.get("result") if isinstance(payload, dict) else None
    items = result.get(f"{kind}ItemList") if isinstance(result, dict) else None
    if payload.get("resultCode") != "success" or not isinstance(items, list) or not items:
        raise ValueError(f"Missing KR {kind.upper()} listing")
    rows = {}
    for item in items:
        if not isinstance(item, dict):
            continue
        ticker = str(item.get("itemcode") or "").strip().upper()
        name = str(item.get("itemname") or "").strip()
        # New KRX short codes can contain letters (for example 0043B0).
        if not re.fullmatch(r"[0-9][0-9A-Z]{5}", ticker) or not name:
            continue
        rows[ticker] = {"ticker": ticker, "name": name, "market": "KR",
                        "etfFlag": True, "instrumentType": kind.upper(),
                        "rawIndustry": f"국내상장 {kind.upper()}", "products": name}
    if not rows:
        raise ValueError(f"No valid KR {kind.upper()} listings")
    return sorted(rows.values(), key=lambda row: row["ticker"])


def load_kr_exchange_products() -> list[dict[str, Any]]:
    rows = []
    for kind in ("etf", "etn"):
        try:
            raw = fetch_bytes(f"https://finance.naver.com/api/sise/{kind}ItemList.nhn")
            try:
                text = raw.decode("utf-8")
            except UnicodeDecodeError:
                text = raw.decode("euc-kr")
            rows.extend(parse_kr_exchange_products(json.loads(text), kind))
        except (OSError, ValueError) as error:
            # A transient listing outage must not delete already searchable products.
            previous = json.loads(OUTPUT_PATH.read_text(encoding="utf-8")) if OUTPUT_PATH.exists() else {}
            cached = [row for row in previous.get("rows", [])
                      if isinstance(row, dict) and row.get("market") == "KR"
                      and row.get("instrumentType") == kind.upper()]
            if not cached:
                raise RuntimeError(f"KR {kind.upper()} listing unavailable and no cached listings") from error
            print(f"KR {kind.upper()} listing unavailable; retaining {len(cached)} cached products: {error}")
            rows.extend(cached)
    return rows


def load_kr_stocks(status: dict[str, Any]) -> list[dict[str, Any]]:
    rows = {row["ticker"]: row for row in load_kr_equities(status)}
    rows.update({row["ticker"]: row for row in load_kr_exchange_products()})
    return sorted(rows.values(), key=lambda row: row["ticker"])


def refresh_kr_display_names(rows: list[dict[str, str]]) -> list[dict[str, str]]:
    try:
        from pykrx import stock
    except ImportError:
        return rows

    refreshed = []
    for row in rows:
        next_row = dict(row)
        try:
            name = stock.get_market_ticker_name(next_row["ticker"])
        except Exception:
            name = ""
        if name:
            next_row["name"] = name
        refreshed.append(next_row)
    return refreshed


def load_kr_stocks_from_kind() -> list[dict[str, str]]:
    html = fetch_bytes(KRX_KIND_URL).decode("euc-kr", errors="ignore")
    table_rows: dict[str, dict[str, str]] = {}
    for tr in re.findall(r"<tr[^>]*>([\s\S]*?)</tr>", html):
        cells = [
            " ".join(unescape(re.sub(r"<[^>]+>", "", cell)).split())
            for cell in re.findall(r"<t[dh][^>]*>([\s\S]*?)</t[dh]>", tr)
        ]
        if len(cells) < 3 or cells[0] == "회사명":
            continue
        name, market_name, ticker = cells[0], cells[1], cells[2]
        if not name or not ticker:
            continue
        table_rows[ticker] = {
            "ticker": ticker,
            "name": name,
            "market": "KR",
            "exchange": market_name,
            "rawIndustry": cells[3] if len(cells) > 3 and cells[3] else "-",
            "products": cells[4] if len(cells) > 4 and cells[4] else "-",
        }
    return sorted(table_rows.values(), key=lambda item: item["ticker"])


def stock_shell(row: dict[str, str], updated_at: str) -> dict[str, Any]:
    classification = classify_stock(row)
    payload = {
        "ticker": row["ticker"],
        "name": row["name"],
        "market": row["market"],
        "fairPrice": "-",
        "currentPrice": "-",
        "valuation": "보통",
        "opinion": "관망",
        "strategies": [],
        "category": classification["category"],
        "industry": classification["industry"],
        "rawIndustry": row.get("rawIndustry", "-"),
        "products": row.get("products", "-"),
        "updatedAt": updated_at,
    }
    if row.get("etfFlag") is True:
        payload["etfFlag"] = True
    if row.get("instrumentType") in {"ETF", "ETN"}:
        payload["instrumentType"] = row["instrumentType"]
    return payload


def valid_industry(value: Any) -> str:
    cleaned = str(value or "").strip()
    if cleaned in ("", "-"):
        return ""
    if "개별 사업영역 추가 확인 필요" in cleaned:
        return ""
    return cleaned


def has_stale_etf_industry(row: dict[str, Any]) -> bool:
    if looks_like_etf(row):
        return False
    industry = summarize_industry(row.get("industry"))
    if industry in ("", "-"):
        return False
    upper = industry.upper()
    return "ETF" in upper or "ETN" in upper or "상장지수" in industry


def enrich_stock_industry(row: dict[str, Any]) -> dict[str, Any]:
    ticker = str(row.get("ticker") or "").strip().upper()
    if not ticker:
        return row

    next_row = {**row, "ticker": ticker}
    if resolve_market(ticker) == "US":
        try:
            fetched_industry = valid_industry(fetch_valuation(ticker)[-1])
        except Exception:  # noqa: BLE001 - a single profile fetch should not block the universe refresh
            fetched_industry = ""
        if fetched_industry:
            next_row["rawIndustry"] = fetched_industry

    if looks_like_etf(next_row):
        next_row["etfFlag"] = True

    classification = classify_stock(next_row)
    if is_curated_ticker(ticker) or looks_like_etf(next_row) or has_stale_etf_industry(row):
        next_row["category"] = classification["category"]
        next_row["industry"] = classification["industry"]
        next_row.pop("industryReviewedAt", None)
        return next_row

    if reviewed_industry_is_fresh(row) and summarize_industry(row.get("industry")) not in ("", "-"):
        previous_category = str(row.get("category") or "").strip()
        next_row["category"] = previous_category if previous_category in CATEGORY_VALUES else classification["category"]
        next_row["industry"] = summarize_industry(row.get("industry"))
        next_row["industryReviewedAt"] = row.get("industryReviewedAt")
        return next_row

    next_row["category"] = classification["category"]
    next_row["industry"] = classification["industry"]
    next_row.pop("industryReviewedAt", None)
    return next_row


def enrich_industries(payload: dict[str, Any], tickers: list[str]) -> tuple[dict[str, Any], int]:
    targets = {
        str(ticker or "").strip().upper()
        for ticker in tickers
        if str(ticker or "").strip()
    }
    rows = payload.get("rows") if isinstance(payload, dict) else []
    if not targets or not isinstance(rows, list):
        return payload, 0

    changed = 0
    enriched_rows: list[Any] = []
    for row in rows:
        if not isinstance(row, dict):
            enriched_rows.append(row)
            continue
        ticker = str(row.get("ticker") or "").strip().upper()
        if ticker not in targets:
            enriched_rows.append(row)
            continue
        enriched = enrich_stock_industry(row)
        if enriched != row:
            changed += 1
        enriched_rows.append(enriched)

    if not changed:
        return payload, 0

    return {
        **payload,
        "meta": {
            **(payload.get("meta", {}) if isinstance(payload.get("meta"), dict) else {}),
            "industryEnrichedAt": now_iso(),
            "industryEnrichedTickers": changed,
        },
        "rows": enriched_rows,
    }, changed


def listing_digest(rows: list[dict[str, Any]]) -> str:
    codes = sorted((r["market"], r["ticker"], r.get("instrumentType", "")) for r in rows)
    return hashlib.sha256(json.dumps(codes).encode()).hexdigest()


def build() -> dict[str, Any]:
    updated_at = now_iso()
    status = {}
    kr = load_kr_stocks(status)
    rows = [stock_shell(row, updated_at) for row in [*kr, *load_us_stocks()]]
    expected = os.environ.get("EXPECTED_LISTING_DIGEST")
    if expected and (status["source"] == "cache" or listing_digest(rows) != expected):
        raise RuntimeError("KR_EQUITIES_STALE: listings differ from the verified snapshot")
    if status["source"] == "cache":
        for row in rows:
            if row["market"] == "KR" and not row.get("etfFlag"):
                row["updatedAt"] = status["lastSuccessAt"]
    return {
        "meta": {
            "kind": "search-universe",
            "krEquities": status,
            "updatedAt": updated_at,
            "markets": ["KR", "US"],
            "count": len(rows),
        },
        "rows": rows,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", default=str(OUTPUT_PATH))
    args = parser.parse_args()

    payload = build()
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"wrote {output}: {payload['meta']['count']} stocks")


if __name__ == "__main__":
    main()
