"""Display-friendly stock category and industry classification."""

from __future__ import annotations

import re
from typing import Any

from .ticker_aliases import canonical_ticker

CATEGORY_VALUES = ("가치주", "혼합주", "성장주", "스윙주")
MAX_INDUSTRY_ITEMS = 5
UNKNOWN_INDUSTRY_LABELS = {
    "해외 보통주, 개별 사업영역 추가 확인 필요",
    "상장기업, 개별 사업영역 추가 확인 필요",
}
INVERSE_ETF_ISSUERS = (
    "direxion",
    "proshares",
    "kodex",
    "tiger",
    "rise",
    "kosef",
    "plus",
    "ace",
    "sol",
)
GENERIC_ETF_CATEGORY = "스윙주"
GENERIC_ETF_INDUSTRY = "ETF, 테마·지수형 상장상품"
ETF_ISSUER_TOKENS = (
    "invesco",
    "ishares",
    "spdr",
    "vanguard",
    "proshares",
    "direxion",
    "vaneck",
    "wisdomtree",
    "global x",
    "first trust",
    "pacer",
    "roundhill",
    "graniteshares",
    "yieldmax",
    "kraneshares",
    "amplify",
    "innovator",
    "simplify",
)
KR_ETF_NAME_RE = re.compile(
    r"^(kodex|tiger|ace|sol|rise|kosef|plus|hanaro|kindex|timefolio)\b",
    re.IGNORECASE,
)
ETF_WORD_RE = re.compile(r"\b(etfs?|etns?)\b", re.IGNORECASE)

CURATED_BY_TICKER: dict[str, tuple[str, str]] = {
    "000150": ("성장주", "AI 인프라, 전자소재 CCL, 데이터센터 전력, 피지컬 AI·로보틱스, 연료전지"),
    "000660": ("성장주", "반도체, 메모리, HBM, AI 메모리, DRAM"),
    "SKHY": ("성장주", "반도체, 메모리, HBM, AI 메모리, DRAM"),
    "SKHYV": ("성장주", "반도체, 메모리, HBM, AI 메모리, DRAM"),
    "005930": ("혼합주", "반도체, 메모리·파운드리, 스마트폰, 소비자 가전"),
    "277810": ("성장주", "협동로봇, 자동화, AI 로보틱스"),
    "034020": ("성장주", "원전, 에너지, SMR, 가스터빈"),
    "015760": ("가치주", "원전·에너지, 전력망, AI 기반 전력수요 관리"),
    "005380": ("가치주", "자동차, 피지컬 AI, 자율주행·SDV, 로보틱스, 전기차"),
    "012450": ("성장주", "방산, 항공엔진, K-방산, 우주 산업·발사체"),
    "042660": ("성장주", "조선, 방산, LNG선, 잠수함"),
    "042700": ("성장주", "반도체 장비, HBM 패키징, TC본더, 열압착 본딩"),
    "096770": ("성장주", "정유, 전기차 배터리, 데이터센터 냉각·전력 인프라"),
    "009150": ("혼합주", "AI 반도체 기판, MLCC, FC-BGA, 글라스 기판, AI 서버 부품"),
    "000270": ("가치주", "자동차, 전기차, PBV"),
    "247540": ("성장주", "2차전지, 양극재, NCM"),
    "376900": ("성장주", "바이오, 3D 바이오프린팅, 재생의료"),
    "004020": ("성장주", "철강, 자동차강판, 후판, 건설·조선용 강재"),
    "329180": ("성장주", "조선, 해양 플랜트, 엔진·기계"),
    "375500": ("성장주", "건설, 플랜트(EPC), 토목·주택"),
    "086280": ("성장주", "종합물류, 해운, 완성차 운송, 3PL·SCM"),
    "000720": ("성장주", "건설, 토목·인프라, 주택·건축, 원전·신재생"),
    "353200": ("성장주", "반도체 패키지기판, PCB, 서버·네트워크, 전장"),
    "011070": ("성장주", "AI 반도체 기판, FC-BGA, 카메라 모듈, 자동차 전장, RF-SiP"),
    "039030": ("성장주", "반도체 레이저 장비, HBM·AI 반도체, 레이저 어닐링, 그루빙·다이싱"),
    "278470": ("성장주", "글로벌 K-뷰티, 뷰티테크, 홈 뷰티 디바이스, D2C·소셜커머스"),
    "079550": ("성장주", "AI 방산, 유도무기, 레이더, 무인체계·드론, 우주·위성"),
    "HOOD": ("성장주", "핀테크, 리테일 브로커리지, 암호화폐 거래"),
    "AVGO": ("혼합주", "반도체, 네트워크·AI 인프라, ASIC, 광트랜시버"),
    "AMD": ("성장주", "반도체, CPU·GPU, AI 가속기, 데이터센터 GPU"),
    "A": ("성장주", "생명과학·분석 장비, 계측, 진단·실험실 장비"),
    "AAPL": ("혼합주", "스마트폰, 소비자 전자, 서비스, 자체 반도체"),
    "MSFT": ("혼합주", "소프트웨어·클라우드, AI, Azure, Copilot"),
    "GOOG": ("혼합주", "AI, 광고, 클라우드, Waymo, TPU, Gemini"),
    "GOOGL": ("혼합주", "AI, 광고, 클라우드, Waymo, TPU, Gemini"),
    "NVDA": ("성장주", "반도체, AI GPU, 데이터센터, CUDA"),
    "TSLA": ("성장주", "전기차, 에너지, AI, FSD, 로보택시, 로봇(Optimus)"),
    "MU": ("혼합주", "반도체, 메모리, DRAM, NAND, HBM"),
    "MRVL": ("성장주", "반도체, 데이터센터 ASIC, 네트워크·스토리지 반도체, 광인터커넥트"),
    "ALAB": ("성장주", "반도체, AI 데이터센터 연결, PCIe·CXL 인터커넥트, 리타이머"),
    "LRCX": ("혼합주", "반도체 장비, 식각·증착"),
    "ON": ("성장주", "반도체, 전력·자동차용, SiC 전력반도체"),
    "SNDK": ("가치주", "반도체, 플래시 스토리지, NAND, SSD"),
    "ASTS": ("성장주", "우주 산업, 위성통신, LEO 위성, D2D 통신"),
    "SPCX": ("성장주", "우주 산업, 발사체, 위성통신, Starlink"),
    "AVAV": ("성장주", "방산, 드론·무인기(UAS), 자율무기"),
    "IONQ": ("성장주", "양자컴퓨팅, 이온트랩, 양자 네트워크"),
    "RKLB": ("성장주", "우주 산업, 소형 발사체, 위성 배포"),
    "PLTR": ("성장주", "AI·빅데이터·방산, AIP, 정부계약, AI 플랫폼"),
    "APP": ("성장주", "모바일 광고·AI, 애드테크, AI 최적화 엔진"),
    "QQQ": ("스윙주", "나스닥100 지수 ETF(1배), 대형 기술·성장주 묶음"),
    "QLD": ("스윙주", "나스닥100 지수 2배 레버리지 ETF(일일 2배)"),
    "USD": ("스윙주", "다우존스 미국 반도체 지수 2배 레버리지 ETF(일일 2배)"),
    "SOXL": ("스윙주", "NYSE 반도체 지수 3배 레버리지 ETF(일일 3배)"),
    "HOOG": ("스윙주", "Robinhood(HOOD) 단일종목 2배 레버리지 ETF(일일 2배)"),
    "TSLL": ("스윙주", "테슬라(TSLA) 2배 레버리지 ETF(일일 2배), 전기차·AI 테마"),
    "TE": ("성장주", "에너지, 태양광 모듈·배터리 저장, AI 데이터센터 전력"),
    "ONDS": ("성장주", "방산·드론, 산업용 무선통신, 철도 자동화"),
    "BE": ("성장주", "AI 인프라, 에너지, 연료전지·수소, 데이터센터 전력"),
    "PL": ("성장주", "우주 산업, 위성 지구관측 데이터, 위성 이미지"),
    "VRT": ("성장주", "AI 인프라, 데이터센터 전력·냉각, 액침냉각, UPS"),
    "LITE": ("성장주", "광통신·데이터센터용 광부품, 트랜시버, 광송수신기"),
    "TER": ("혼합주", "반도체 테스트 장비, 자동화 테스트, 협동로봇"),
    "ANET": ("혼합주", "네트워크, 데이터센터 스위칭, AI 네트워킹, 이더넷 스위치"),
    "ETN": ("혼합주", "전력관리, 전기장비, 데이터센터 전력 인프라, 항공·차량 전장"),
    "IREN": ("성장주", "AI 컴퓨팅·비트코인 채굴, 데이터센터, GPU 클라우드, HPC"),
    "WULF": ("성장주", "AI 컴퓨팅·비트코인 채굴, 저탄소 데이터센터, HPC"),
    "CIFR": ("성장주", "AI 컴퓨팅·비트코인 채굴, 데이터센터, HPC"),
    "NBIS": ("성장주", "AI 인프라, AI 클라우드, GPU 클러스터, 데이터센터"),
    "LPTH": ("성장주", "광학·포토닉스, 적외선·열화상 부품, 방산 광학"),
    "CONL": ("스윙주", "코인베이스(COIN) 2배 레버리지 ETF(일일 2배), 가상화폐·핀테크"),
    "GLW": ("성장주", "광통신 인프라, 특수유리, 광케이블, AI 데이터센터 광섬유"),
    "VST": ("성장주", "전력 발전, 원전·가스, AI 데이터센터 전력수요, AI 인프라"),
    "ASX": ("성장주", "반도체 후공정, 패키징·테스트·EMS, 첨단패키징"),
    "CRCL": ("성장주", "가상화폐, 핀테크, 스테이블코인, USDC"),
    "SGML": ("성장주", "리튬, 2차전지 원자재, EV 배터리 소재"),
    "AEHR": ("성장주", "반도체, 반도체 테스트 장비, 후공정 검사"),
    "MP": ("성장주", "희토류, EV 모터 소재, 자석 원료"),
    "PLAB": ("성장주", "반도체, 포토마스크, 첨단 노드, 파운드리 공급망"),
    "SKYT": ("성장주", "미국 파운드리, 특수공정, 국방·AI 엣지 반도체"),
    "SMTC": ("성장주", "광인터커넥트, 데이터센터 통신, AI 연결성"),
    "COHR": ("성장주", "광학·레이저, 광인터커넥트, AI 데이터센터 부품"),
    "CIEN": ("성장주", "광네트워크, 장거리 전송, 데이터센터 연결"),
    "FORM": ("성장주", "반도체 테스트·계측, 프로브 카드·장비"),
    "CRDO": ("성장주", "데이터센터, AI 인프라, 고속 인터커넥트"),
    "ACLS": ("성장주", "반도체 장비, 이온주입기"),
    "ONTO": ("성장주", "반도체 공정 제어·검사, 메트롤로지, 첨단 패키징"),
    "INTC": ("성장주", "반도체, 데이터센터·AI 서버 칩, 파운드리, 네트워크·5G"),
    "STX": ("성장주", "AI 인프라, 대용량 HDD, 스토리지, 데이터센터 저장장치"),
}

CURATED_BY_NAME: tuple[tuple[str, tuple[str, str]], ...] = (
    ("삼성전자", ("혼합주", "반도체, 메모리·파운드리, 스마트폰, 소비자 가전")),
    ("SK하이닉스", ("성장주", "반도체, 메모리, HBM, AI 메모리, DRAM")),
    ("SK hynix", ("성장주", "반도체, 메모리, HBM, AI 메모리, DRAM")),
    ("레인보우로보틱스", ("성장주", "협동로봇, 자동화, AI 로보틱스")),
    ("두산에너빌리티", ("성장주", "원전, 에너지, SMR, 가스터빈")),
    ("한국전력", ("가치주", "원전·에너지, 전력망, AI 기반 전력수요 관리")),
    ("현대차", ("가치주", "자동차, 피지컬 AI, 자율주행·SDV, 로보틱스, 전기차")),
    ("한화에어로스페이스", ("성장주", "방산, 항공엔진, K-방산, 우주 산업·발사체")),
    ("한화오션", ("성장주", "조선, 방산, LNG선, 잠수함")),
    ("한미반도체", ("성장주", "반도체 장비, HBM 패키징, TC본더, 열압착 본딩")),
    ("SK이노베이션", ("성장주", "정유, 전기차 배터리, 데이터센터 냉각·전력 인프라")),
    ("Samsung", ("혼합주", "반도체, 메모리·파운드리, 스마트폰, 소비자 가전")),
    ("NVIDIA", ("성장주", "반도체, AI GPU, 데이터센터, CUDA")),
    ("Tesla", ("성장주", "전기차, 에너지, AI, FSD, 로보택시, 로봇(Optimus)")),
    ("Alphabet", ("혼합주", "AI, 광고, 클라우드, Waymo, TPU, Gemini")),
    ("Microsoft", ("혼합주", "소프트웨어·클라우드, AI, Azure, Copilot")),
    ("Broadcom", ("혼합주", "반도체, 네트워크·AI 인프라, ASIC, 광트랜시버")),
    ("Direxion Daily Semiconductor", ("스윙주", "반도체 지수 3배 레버리지 ETF(일일 3배)")),
    ("2X Ether", ("스윙주", "이더리움 2배 레버리지 ETF(일일 2배)")),
    ("Solana", ("스윙주", "솔라나 2배 레버리지 ETF(일일 2배)")),
)

KEYWORD_RULES: tuple[tuple[tuple[str, ...], tuple[str, str]], ...] = (
    (("신탁", "집합투자", "리츠"), ("가치주", "리츠·인프라펀드, 부동산·대체투자")),
    (("은행", "보험", "증권", "금융", "지주", "신용카드", "카드론", "리스"), ("가치주", "금융, 은행·보험·증권, 지주회사")),
    (("데이터센터", "AI 인프라", "AI솔루션", "냉각", "UPS", "광통신", "광트랜시버", "광섬유", "광송수신기"), ("성장주", "AI 인프라, 데이터센터 전력·냉각, 광통신")),
    (("HBM", "DRAM", "NAND", "메모리"), ("성장주", "반도체, 메모리, DRAM, NAND, HBM")),
    (("반도체", "파운드리", "포토마스크", "패키지기판", "웨이퍼", "PCB", "인쇄회로기판", "레이저 어닐링", "레이저마커"), ("성장주", "반도체, 반도체 장비·소재, 첨단 패키징")),
    (("전선", "전력선", "초고압선", "해저케이블", "절연선"), ("성장주", "전력 인프라, 전선·케이블, 전력망")),
    (("전동기", "발전기", "전기 변환", "전기변환", "전력변환", "변압기", "배전반", "수배전반", "중전기", "개폐기", "차단기", "인버터"), ("성장주", "전력 인프라, 전기장비, 변압기·배전, 전력망")),
    (("원전", "SMR", "가스터빈", "풍력발전", "발전설비"), ("성장주", "원전·에너지, 전력 인프라, 발전 설비")),
    (("로봇", "로보틱스", "협동로봇", "지능형로봇", "휴머노이드", "스마트팩토리", "공장자동화", "자동화공정", "자동화 장치"), ("성장주", "로봇, 자동화, AI 로보틱스")),
    (("방산", "무기", "유도무기", "정밀유도", "레이더", "항공엔진", "무인기", "무인체계", "드론쇼", "정찰드론", "공격드론"), ("성장주", "방산, 항공우주, 드론·무인체계")),
    (("항공기", "우주선", "인공위성", "위성", "발사체", "SAR"), ("성장주", "우주항공, 위성·발사체, 항공기 부품")),
    (("전기차", "배터리", "양극재", "2차전지", "리튬", "수소승용", "수소차", "충전기"), ("성장주", "2차전지, 전기차 배터리, 배터리 소재")),
    (("이륜차", "오토바이", "자전거", "렌터카", "카셰어링", "모빌리티", "PBV", "완성차", "자동차 신품 부품", "자동차부품"), ("가치주", "자동차, 전기차, 모빌리티")),
    (("바이오", "의약품", "재생의료", "헬스케어", "의료기기", "의료용 기기", "진단기기", "면역진단", "분자진단", "환자 감시장치"), ("성장주", "바이오, 제약·헬스케어")),
    (("화장품", "뷰티", "건기식", "피부미용", "스킨케어"), ("성장주", "뷰티테크, 화장품·건기식, D2C 브랜드")),
    (("소프트웨어", "정보보안", "사이버보안", "인증", "클라우드", "인공지능 플랫폼", "AI 플랫폼"), ("성장주", "소프트웨어·클라우드, 보안, AI 플랫폼")),
    (("케미컬", "화학", "합성고무", "플라스틱", "기초 화학"), ("성장주", "화학, 소재, 합성수지·정밀화학")),
    (("비철금속", "구리", "알루미늄", "금속"), ("성장주", "비철금속, 구리·알루미늄, 산업 소재")),
    (("신발", "의류", "패션"), ("혼합주", "소비재, 패션·의류, 브랜드·OEM")),
    (("식품", "음료", "푸드", "소매"), ("혼합주", "소비재, 식품·유통, 브랜드 커머스")),
    (("조선", "LNG", "선박", "잠수함"), ("성장주", "조선, LNG선, 해양 플랜트, 방산 선박")),
    (("자동차", "운송장비 제조업"), ("가치주", "자동차, 전기차, 모빌리티")),
    (("건설", "토목", "플랜트", "EPC", "주택"), ("성장주", "건설, 토목·인프라, 플랜트")),
    (("철강", "후판", "강재"), ("성장주", "철강, 자동차강판, 조선·건설용 강재")),
    (("물류", "해운", "화물 운송", "여객 운송", "운송관련", "택배", "SCM"), ("성장주", "종합물류, 해운, 3PL·SCM")),
    (("REIT", "리츠"), ("가치주", "리츠, 부동산 임대, 배당형 자산")),
    (("ETF", "ETN", "2X", "3X"), ("스윙주", "레버리지·테마 ETF")),
    (("Acquisition", "SPAC", "Warrant", "Rights", "Units"), ("스윙주", "스팩·권리증권, 이벤트성 상장상품")),
    (("Bitcoin", "Ether", "Crypto", "Coin", "Solana", "블록체인", "가상화폐"), ("스윙주", "가상화폐, 핀테크, 블록체인")),
    (("Digital Infrastructure", "Data Center", "Datacenter", "AI Infrastructure"), ("성장주", "AI 인프라, 데이터센터 전력·냉각, 광통신")),
    (("Battery", "Lithium", "EVgo", "ChargePoint"), ("성장주", "2차전지, 전기차 배터리, 배터리 소재")),
    (("Aviation", "Aerospace", "AerCap", "Airlines", "Airways", "Aircraft", "Archer Aviation"), ("성장주", "우주항공, 항공기·항공 서비스, 도심항공모빌리티")),
    (("Utilities", "Utility", "Power", "Electric", "Ameren", "Renewable", "Clean Technologies"), ("성장주", "전력 인프라, 유틸리티, 신재생·청정에너지")),
    (("Industrial", "Industries", "Machinery", "Equipment", "Manufacturing", "Automation", "Applied Industrial"), ("혼합주", "산업재, 장비·제조, 자동화")),
    (("Retail", "Outfitters", "Apparel", "Foods", "Food", "Ingredients", "Brands", "Restaurant", "Grocery", "Beverage", "Ambev"), ("혼합주", "소비재, 식품·유통, 브랜드 커머스")),
    (("Laboratories", "Laboratory", "Diagnostics", "Healthcare", "HomeCare", "Neuroscience", "Cognition", "Immune"), ("성장주", "바이오, 제약·헬스케어")),
    (("Software", "Cloud", "AI", "Artificial Intelligence"), ("성장주", "소프트웨어·클라우드, AI 플랫폼")),
    (("Semiconductor", "Micro Devices", "Optoelectronics", "Photonics"), ("성장주", "반도체, 광전자·포토닉스, 데이터센터")),
    (("Energy", "Solar", "Fuel Cell", "Hydrogen"), ("성장주", "에너지, 신재생·수소, 데이터센터 전력")),
    (("Electric", "Auto", "Motor"), ("성장주", "전기차, 자동차, 모빌리티")),
    (("Pharma", "Therapeutics", "Biologics", "Bio", "Medical", "Health", "AbbVie"), ("성장주", "바이오, 제약·헬스케어")),
    (("Bancorp", "Bank", "Financial", "Capital", "Asset Management", "AllianceBernstein", "Investment", "Mortgage", "Guaranty", "Aegon", "AFLAC", "Assurant"), ("가치주", "금융, 은행·자산운용·증권")),
    (("Insurance", "American Corporation"), ("가치주", "보험·금융, 배당형 가치주")),
    (("REIT", "Realty", "Assets Trust", "Properties", "Apartment", "Real Estate", "Hospitality Trust"), ("가치주", "리츠, 부동산 임대, 배당형 자산")),
    (("Gold", "Silver", "Mining", "Minerals", "Materials", "Alcoa"), ("성장주", "원자재, 광산·금속 소재, 배터리 공급망")),
    (("Education", "Creativity"), ("성장주", "교육 서비스, 에듀테크")),
)


def _clean(value: Any) -> str:
    return str(value or "").strip()


def _valid(value: Any) -> str:
    cleaned = _clean(value)
    return "" if cleaned in ("", "-", *UNKNOWN_INDUSTRY_LABELS) else cleaned


def summarize_industry(value: Any, max_items: int = MAX_INDUSTRY_ITEMS) -> str:
    cleaned = _valid(value)
    if not cleaned:
        return "-"

    parts: list[str] = []
    for part in cleaned.replace("，", ",").split(","):
        item = part.strip()
        if not item:
            continue
        item = item.replace(" 등 제조 및 판매", "")
        item = item.replace(" 등 제조/판매", "")
        item = item.replace(" 제조 및 판매", "")
        item = item.replace(" 제조/판매", "")
        item = item.replace(" 개발/운영 서비스 등", "")
        item = item.replace(" 개발·운영 서비스 등", "")
        item = item.replace(" 서비스 등", "")
        item = item.replace(" 사업 등", "")
        item = item.removesuffix(" 등").strip()
        if item and item not in parts:
            parts.append(item)
        if len(parts) >= max_items:
            break

    return ", ".join(parts) if parts else cleaned


def is_curated_ticker(ticker: str | None) -> bool:
    return canonical_ticker(_clean(ticker)) in CURATED_BY_TICKER


def _curated(row: dict[str, Any]) -> tuple[str, str] | None:
    ticker = canonical_ticker(_clean(row.get("ticker")))
    name = _clean(row.get("name"))
    if ticker in CURATED_BY_TICKER:
        return CURATED_BY_TICKER[ticker]
    for keyword, classification in CURATED_BY_NAME:
        if keyword.lower() in name.lower():
            return classification
    return None


def _rule_based(row: dict[str, Any]) -> tuple[str, str] | None:
    haystack = " ".join(
        _clean(row.get(key))
        for key in ("name", "rawIndustry", "products", "market")
    )
    lower_haystack = haystack.lower()
    for keywords, classification in KEYWORD_RULES:
        bounded = keywords[0] in {"ETF", "ETN", "2X", "3X"}
        matched = False
        for keyword in keywords:
            if bounded:
                if re.search(rf"\b{re.escape(keyword)}\b", haystack, flags=re.IGNORECASE):
                    matched = True
                    break
            elif keyword.lower() in lower_haystack:
                matched = True
                break
        if matched:
            return classification
    return None


def _is_inverse_etf(row: dict[str, Any]) -> bool:
    name = _clean(row.get("name")).lower()
    explicit_inverse = bool(re.search(r"\b(bear|inverse|ultrashort)\b|(?:^|\s)-[1-4]x\b", name)) or any(
        token in name for token in ("인버스", "곱버스", "숏")
    )
    exchange_traded_product = (
        _etf_flag(row)
        or "etf" in name
        or "etn" in name
        or "ultrapro short" in name
        or any(issuer in name for issuer in INVERSE_ETF_ISSUERS)
    )
    leveraged_short = bool(
        re.search(r"(?:-[123]x?|double|ultrapro)\s+short\b", name)
    )
    if re.search(r"\bshort[- ]+(?:term|duration|maturity)\b", name) and not explicit_inverse and not leveraged_short:
        return False
    issuer_directional_short = bool(
        re.search(r"^proshares\s+(?:ultra(?:pro)?\s+)?short\b", name)
    )
    directional_short = leveraged_short or issuer_directional_short or (
        bool(
            re.search(
                r"\bshort\s+(?!term\b|duration\b|maturity\b|municipal\b|muni\b|income\b|bond\b|government\b|high\s+yield\b|investment\s+grade\b)",
                name,
            )
        )
        and not bool(re.search(r"\blong\s*/?\s*short\b", name))
    )
    return (explicit_inverse or directional_short) and exchange_traded_product


def _inverse_industry(row: dict[str, Any], industry: str) -> str:
    if not _is_inverse_etf(row) or "인버스" in industry:
        return industry
    name = _clean(row.get("name")).lower()
    product_type = "ETN" if re.search(r"\betns?\b", name) else "ETF"
    leveraged = bool(re.search(r"(?:^|\s)[+-]?[23]x\b", name)) or any(
        token in name for token in ("ultra", "leveraged", "레버리지", "곱버스")
    )
    if industry in {GENERIC_ETF_INDUSTRY, "레버리지·테마 ETF"}:
        return f"인버스 {'레버리지 ' if leveraged else ''}{product_type}"
    if "레버리지 ETF" in industry:
        return industry.replace("레버리지 ETF", f"인버스 레버리지 {product_type}", 1)
    if "ETF" in industry:
        return industry.replace("ETF", f"인버스 {product_type}", 1)
    return f"인버스 {'레버리지 ' if leveraged else ''}{product_type}"


def _industry_has_etf(industry: str) -> bool:
    text = _clean(industry)
    upper = text.upper()
    return "ETF" in upper or "ETN" in upper or "상장지수" in text


def _etf_flag(row: dict[str, Any]) -> bool:
    value = row.get("etfFlag", row.get("etf"))
    if value is True:
        return True
    return str(value or "").strip().upper() in {"Y", "YES", "TRUE", "1"}


def looks_like_etf(row: dict[str, Any]) -> bool:
    if _etf_flag(row):
        return True
    if _is_inverse_etf(row):
        return True
    haystack = " ".join(
        _clean(row.get(key))
        for key in ("name", "rawIndustry", "products")
    )
    lower = haystack.lower()
    if ETF_WORD_RE.search(lower):
        return True
    if "exchange traded fund" in lower or "exchange traded note" in lower:
        return True
    if "상장지수" in haystack:
        return True
    if "index fund" in lower:
        return True
    name = _clean(row.get("name")).lower()
    if KR_ETF_NAME_RE.search(name):
        return True
    if any(token in lower for token in ("reit", "realty", "부동산")):
        return False
    issuer_hit = any(token in name for token in ETF_ISSUER_TOKENS)
    return issuer_hit and bool(re.search(r"\b(trust|fund|shares|index)\b", name))


def _etf_classification(row: dict[str, Any]) -> tuple[str, str]:
    name = _clean(row.get("name"))
    source = " ".join(_clean(row.get(key)) for key in ("name", "rawIndustry", "products"))
    lower = source.lower()
    product = "ETN" if re.search(r"\betns?\b", lower) else "ETF"
    multiplier = re.search(r"(?:^|\s)[+-]?([234])x\b", lower)
    inverse = _is_inverse_etf(row)
    leverage = f"{multiplier.group(1)}배 " if multiplier else ""
    if inverse:
        leverage += "인버스 "
    if multiplier or (inverse and re.search(r"\bultra|\bleveraged\b|레버리지|곱버스", lower)):
        leverage += "레버리지 "

    underlying_rules = (
        (("qqq", "nasdaq 100", "nasdaq-100"), "나스닥100 지수"),
        (("semiconductor", "semiconductors", "반도체"), "반도체 지수"),
        (("s&p 500", "s&p500", "sp500"), "S&P500 지수"),
        (("russell 2000", "iwm"), "러셀2000 지수"),
        (("bitcoin", "btc", "비트코인"), "비트코인"),
        (("ethereum", "ether", "eth", "이더리움"), "이더리움"),
        (("solana", "sol", "솔라나"), "솔라나"),
        (("treasury", "국채", "bond", "채권"), "채권·국채"),
        (("gold", "금"), "금"),
        (("silver", "은"), "은"),
    )
    underlying = next(
        (label for tokens, label in underlying_rules if any(token in lower for token in tokens)),
        "테마·지수",
    )
    if underlying == "테마·지수" and inverse:
        underlying = ""
    elif underlying == "테마·지수" and name:
        stripped = re.sub(
            r"\b(?:daily|bull|bear|ultra|proshares|direxion|shares|trust|fund|etf|etn|leveraged|inverse)\b",
            "",
            name,
            flags=re.IGNORECASE,
        )
        stripped = re.sub(r"\s+", " ", stripped).strip(" -")
        if stripped:
            underlying = stripped[:40]
    return GENERIC_ETF_CATEGORY, f"{underlying} {leverage}{product}".replace("  ", " ").strip()


def classify_stock(row: dict[str, Any]) -> dict[str, str]:
    curated = _curated(row)
    if curated:
        category, industry = curated
    elif looks_like_etf(row):
        category, industry = _etf_classification(row)
    else:
        classification = _rule_based(row)
        if classification:
            category, industry = classification
        else:
            category = "성장주" if row.get("market") == "KR" else "혼합주"
            industry = _valid(row.get("products")) or _valid(row.get("rawIndustry"))
            if not industry:
                candidate = _valid(row.get("industry"))
                if candidate and not _industry_has_etf(candidate):
                    industry = candidate
            if not industry and row.get("market") == "US":
                name = _clean(row.get("name"))
                if any(token in name for token in ("Warrant", "Rights", "Units")):
                    category = "스윙주"
                    industry = "스팩·권리증권, 이벤트성 상장상품"
                else:
                    industry = "-"
    industry = _inverse_industry(row, industry)
    if category not in CATEGORY_VALUES:
        category = "성장주"
    return {
        "category": category,
        "industry": summarize_industry(industry),
    }
