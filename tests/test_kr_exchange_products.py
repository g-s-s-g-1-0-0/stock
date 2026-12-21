import json
from unittest import mock
import pytest
from calculator import build_stock_universe as universe
from calculator.sheet_sources import resolve_market, fetch_ohlcv


def listing(kind, *items):
    return {'resultCode':'success','result':{kind+'ItemList':list(items)}}


def test_fund_list_preserves_korean_names_codes_and_type():
    rows=universe.parse_kr_exchange_products(listing('etf',
        {'itemcode':'418660','itemname':'TIGER 미국나스닥100레버리지(합성)'},
        {'itemcode':'360750','itemname':'TIGER 미국S&P500'},
        {'itemcode':'0043B0','itemname':'신규 ETF'},
        {'itemcode':'wrong','itemname':'invalid'}),'etf')
    assert {r['ticker'] for r in rows}=={'418660','360750','0043B0'}
    assert all(r['market']=='KR' and r['etfFlag'] and r['instrumentType']=='ETF' for r in rows)
    shell=universe.stock_shell(rows[0],'2026-11-06')
    assert shell['instrumentType']=='ETF' and shell['etfFlag']


def test_failed_or_empty_listing_is_not_accepted():
    for value in [{'resultCode':'error'},listing('etf'),listing('etf',{'itemcode':'bad','itemname':'bad'})]:
        with pytest.raises(ValueError):universe.parse_kr_exchange_products(value,'etf')


def test_product_fetch_handles_korean_encoding_and_merges_equities(monkeypatch):
    def fetch(url):
        kind='etn' if '/etnItemList' in url else 'etf'
        code='530107' if kind=='etn' else '418660'
        return json.dumps(listing(kind,{'itemcode':code,'itemname':'한국 '+kind}),ensure_ascii=False).encode('euc-kr')
    monkeypatch.setattr(universe,'fetch_bytes',fetch)
    monkeypatch.setattr(universe,'load_kr_equities',lambda status:[{'ticker':'005930','name':'삼성전자','market':'KR'}])
    assert {r['ticker'] for r in universe.load_kr_stocks({})}=={'005930','418660','530107'}


def test_source_outage_preserves_previously_published_products(monkeypatch,tmp_path):
    p=tmp_path/'universe.json'
    p.write_text(json.dumps({'rows':[
        {'ticker':'418660','name':'TIGER','market':'KR','instrumentType':'ETF'},
        {'ticker':'530107','name':'삼성 ETN','market':'KR','instrumentType':'ETN'},
        {'ticker':'005930','name':'삼성전자','market':'KR'}]}))
    monkeypatch.setattr(universe,'OUTPUT_PATH',p)
    def failed(url):raise OSError('temporary outage')
    monkeypatch.setattr(universe,'fetch_bytes',failed)
    assert {r['ticker'] for r in universe.load_kr_exchange_products()}=={'418660','530107'}
    p.unlink()
    with pytest.raises(RuntimeError):universe.load_kr_exchange_products()


def test_new_alphanumeric_krx_codes_use_korean_price_provider():
    assert resolve_market('0043B0')=='KR'
    assert resolve_market('360750')=='KR'
    assert resolve_market('GOOGL')=='US'
    assert resolve_market('BRK-B')=='US'
    with mock.patch('calculator.sheet_sources.fetch_kr_ohlcv',return_value=[{'close':100}]) as kr:
        assert fetch_ohlcv('0043B0',count=20)==[{'close':100}]
        kr.assert_called_once_with('0043B0',count=20)


@pytest.mark.parametrize("blocked", [True, False])
def test_kind_outage_keeps_only_equities_and_refreshes_products(monkeypatch, tmp_path, blocked):
    from urllib.error import HTTPError

    path = tmp_path / "universe.json"
    equity = {"ticker": "005930", "name": "삼성전자", "market": "KR", "rawIndustry": "전자"}
    path.write_text(json.dumps({"rows": [
        equity,
        {"ticker": "AAPL", "name": "Apple", "market": "US"},
        {"ticker": "418660", "name": "old", "market": "KR", "etfFlag": True},
        {"ticker": "530107", "name": "old", "market": "KR", "instrumentType": "ETN"},
    ]}))
    monkeypatch.setattr(universe, "OUTPUT_PATH", path)

    def fetch(url):
        if url == universe.KRX_KIND_URL:
            if blocked:
                raise HTTPError(url, 403, "Forbidden", {}, None)
            return b""
        kind = "etn" if "/etnItemList" in url else "etf"
        code = "530108" if kind == "etn" else "360750"
        return json.dumps(listing(kind, {"itemcode": code, "itemname": kind})).encode()

    monkeypatch.setattr(universe, "fetch_bytes", fetch)
    status = {}
    rows = universe.load_kr_stocks(status)
    assert status["source"] == "cache"
    assert rows[0] == equity
    assert [row["ticker"] for row in rows] == ["005930", "360750", "530108"]


def test_kind_outage_without_equities_cannot_publish_partial_universe(monkeypatch, tmp_path):
    monkeypatch.setattr(universe, "OUTPUT_PATH", tmp_path / "missing.json")
    monkeypatch.setattr(universe, "fetch_bytes", mock.Mock(side_effect=TimeoutError()))
    with pytest.raises(RuntimeError, match="no cached KR equities"):
        universe.load_kr_equities({})


def test_kind_403_uses_three_kis_markets_without_preferred_or_funds(monkeypatch, tmp_path):
    from io import BytesIO
    from urllib.error import HTTPError
    from zipfile import ZipFile

    path = tmp_path / "universe.json"
    path.write_text(json.dumps({"rows": [
        {"ticker": "000000", "market": "KR", "name": "old", "products": "반도체"}
    ]}))
    monkeypatch.setattr(universe, "OUTPUT_PATH", path)

    def fetch(url):
        if url == universe.KRX_KIND_URL:
            raise HTTPError(url, 403, "Forbidden", {}, None)
        filename = url.split("/")[-1][:-4]
        market = filename.split("_")[0]
        start, count, offset = {"kospi": (0, 800, 219), "kosdaq": (1000, 1800, 214),
                                "konex": (3000, 100, None)}[market]

        def record(code, group=b"ST", preferred=b"0"):
            line = bytearray(f"{code:06d}".encode().ljust(21) + "한글".encode("cp949").ljust(40) + group)
            line.extend(b" " * 180)
            if offset:
                line[offset] = preferred[0]
            return line

        lines = [record(i) for i in range(start, start + count)]
        lines.append(record(4000, b"EF"))
        if offset:
            lines.append(record(4001, preferred=b"1"))
            suspended = record(4002)
            price = 102 if market == "kospi" else 97
            suspended[price:price + 9] = b"000000000"
            suspended[price + 19] = ord("Y")
            lines.append(suspended)
        stream = BytesIO()
        with ZipFile(stream, "w") as archive:
            archive.writestr(filename, b"\r\n".join(lines))
        return stream.getvalue()

    monkeypatch.setattr(universe, "fetch_bytes", fetch)
    status = {}
    rows = universe.load_kr_equities(status)
    assert status["source"] == "KIS" and status["count"] == 2700
    assert status["lastSuccessAt"]
    assert rows[0]["name"] == "한글" and rows[0]["products"] == "반도체"
    with pytest.raises(ValueError, match="Incomplete"):
        universe.validate_kr_equities(rows[:-100])


def test_stale_equities_keep_actual_date_and_block_verified_publish(monkeypatch, tmp_path):
    path = tmp_path / "list.json"
    old = "2026-11-06T00:00:00+09:00"
    path.write_text(json.dumps({
        "meta": {"updatedAt": "2026-12-20", "krEquities": {"lastSuccessAt": old}},
        "rows": [{"market": "KR", "ticker": "005930", "name": "삼성전자"}],
    }))
    monkeypatch.setattr(universe, "OUTPUT_PATH", path)
    monkeypatch.setattr(universe, "fetch_bytes", mock.Mock(side_effect=TimeoutError()))
    monkeypatch.setattr(universe, "load_us_stocks", lambda: [])
    monkeypatch.setattr(universe, "load_kr_exchange_products", lambda: [])
    payload = universe.build()
    assert payload["meta"]["krEquities"] == {"source": "cache", "lastSuccessAt": old, "count": 1}
    assert payload["rows"][0]["updatedAt"] == old
    monkeypatch.setenv("EXPECTED_LISTING_DIGEST", universe.listing_digest(payload["rows"]))
    with pytest.raises(RuntimeError, match="KR_EQUITIES_STALE"):
        universe.build()
