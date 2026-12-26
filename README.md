# 퍼플렉시티 커스텀 MCP

Cloudflare Workers 위에서 도는 MCP 서버입니다. Perplexity `/search` 검색과, **헤드리스 브라우저 없이** 동작하는 페이지 본문 추출기를 도구로 노출합니다.

일반 웹 검색으로는 잘 안 잡히는 곳(커뮤니티, 포럼, 게임 스토어, 댓글, 가볍게 막힌 페이지)을 읽으려고 만들었습니다.

- **런타임**: Cloudflare Workers 무료 티어 (Durable Object 불필요, stateless)
- **비용**: Workers 무료. `perplexity_fetch`의 직접 경로는 무료이며, 403·SPA 셸·문서 URL에서만 Perplexity `fetch_url`(도구 호출 $0.0005 + 모델 토큰)과 검색 폴백($0.005)을 순서대로 사용
- **라이선스**: MIT

---

## 설계 원칙: 브라우저를 띄우지 않는다

JS로 렌더링되는 콘텐츠를 헤드리스 브라우저로 뜯는 대신, **브라우저가 실제로 보내는 XHR을 그대로 재현**합니다. 콜드 스타트가 없고, Workers 무료 티어 안에서 끝나고, p95가 초 단위가 아니라 밀리초 단위입니다.

대표적인 예가 DCinside입니다. 본문은 서버 렌더링이지만 댓글은 `/board/comment/`로 나가는 별도 XHR로 실려옵니다. 평범한 fetch로는 댓글이 통째로 사라지므로, `e_s_n_o` 토큰을 페이지에서 뽑아 그 XHR을 직접 호출해 `## 댓글` 섹션으로 붙입니다.

---

## 도구 (v1.6.0)

다섯 개 모두 `outputSchema`를 선언하고 사람이 읽는 텍스트와 `structuredContent`를 함께 돌려줍니다.

### `perplexity_search`
Perplexity `/search` 기반 랭킹 검색 미리보기. `[1] [2] [3]` 번호가 붙어 나오므로 후속 `perplexity_fetch`에서 그대로 참조하면 됩니다.

- `query`(필수), `max_results`(1–20, 기본 10), `max_tokens_per_page`(256–2048, 기본 256)
- `source_profile`: `general` `community` `official` `academic` `reviews` `korean_forums` `news` `steam`
- `auto_source_profile`(기본 켜짐): 질의에 Reddit/디시/나무위키/Steam/YouTube/GitHub·등록된 언론사 이름이 보이면 해당 도메인·언어 필터를 자동 적용. 사용자가 명시한 필터는 절대 덮어쓰지 않음
- `dedupe`(기본 켜짐), `rerank`, `debug`, `country`, 언어/도메인/날짜 필터
- 비용: 호출당 약 $0.005

### `perplexity_fetch`
URL 하나를 직접 가져와 본문을 정제해 돌려줍니다. 직접 경로는 무료이고, 모든 직접 시도가 막힌 경우에만 Perplexity Agent API `fetch_url`을 사용한 뒤 필요하면 동일 문서가 맞는지 검증하는 검색 폴백을 사용합니다.

- `url`(필수), `max_chars`(기본 8000, 상한 32000), `page`(기본 1), `cleaning_mode`(`strict`/`balanced`/`raw-ish`)
- `site_preset`: `auto`가 URL로 사이트를 판별. `none`이면 사이트별 처리를 끔
- `metadata_only`(선별용), `include_links`(기본 켜짐), `include_comments`(기본 켜짐), `include_images`/`max_images`(기본 2), `include_dccons`/`max_dccons`(기본 6, 상한 12), `animation`(`frames`/`original`), `use_cache`/`cache_ttl_seconds`, `debug`
- 링크 주소의 한글 같은 비ASCII 문자는 `%EB%8C%80…` 대신 `https://namu.wiki/w/대한민국`처럼 읽을 수 있는 형태로 표시합니다. 표시만 바뀌므로 그 주소로 다시 요청해도 같은 문서가 열립니다. `%20`, `%2F` 같은 ASCII 이스케이프와 UTF-8이 아닌 옛 인코딩(EUC-KR 등), 풀면 보이지 않거나 방향을 바꾸는 문자는 그대로 둡니다. 나무위키 '대한민국' 문서 기준으로 링크를 켠 본문이 46% 줄어듭니다
- 디시인사이드 글은 본문 이미지와 본문 움짤, 디시콘이 자동 첨부됩니다. 다른 사이트에서 이미지, 스크린샷, 차트 같은 시각 정보가 필요하면 `include_images=true`를 주십시오. 성공한 이미지는 MCP 이미지 블록과 출처 URL, 구조화 메타데이터를 함께 반환하므로 이미지 블록을 표시하지 않는 클라이언트에서도 원본 링크가 남습니다. 이미지 블록마다 바로 앞에 그 이미지가 무엇인지 적은 짧은 텍스트 블록이 붙습니다.
- 디시콘은 본문과 댓글에서 모두 모읍니다. 댓글 텍스트의 `[디시콘 D2: 개추 (움짤)]` 표시와 첨부 목록의 `D2`는 같은 디시콘이고, 같은 디시콘이 여러 번 쓰여도 한 번만 받습니다. 현재 `page`의 텍스트에 표시가 나온 디시콘만 그 페이지에 첨부합니다. 그 페이지에서 `max_dccons`를 넘었거나 받지 못한 디시콘은 URL과 함께 목록으로 남으니, 필요하면 `perplexity_fetch_image`로 따로 받으십시오. 디시콘 서버는 `Referer`가 없으면 그림 대신 HTML을 주므로 디시 호스트에는 `https://gall.dcinside.com/`을 붙여 요청합니다.
- 움직이는 GIF(움짤, 움직이는 디시콘)는 기본적으로 **장면 시트**로 바꿔 보냅니다. 멀티모달 모델은 GIF의 첫 프레임만 보기 때문에, 재생 시간 전체에서 장면을 최대 9개 골라 번호를 붙인 격자 PNG 한 장으로 만듭니다. 장면 순서와 각 장면의 시각은 캡션에 적힙니다. 원본 GIF가 필요하면 `animation=original`을 주십시오. 디시가 움짤을 MP4로 재생하더라도 같은 주소에 GIF 판이 함께 있어서 그쪽을 받습니다.
- 움짤을 푸는 일은 CPU를 쓰므로 두 가지 한도를 둡니다. 도구 호출 하나에서 디코딩하는 GIF 픽셀(프레임 넓이의 합)은 800만 개까지이고(`ANIMATION_PIXEL_BUDGET`), `perplexity_fetch` 한 번에 만드는 장면 시트는 3장까지입니다(`ANIMATION_MAX_SHEETS_PER_FETCH`). 200x200 디시콘 25프레임이 100만 개 정도입니다. 픽셀 한도를 넘는 큰 움짤은 앞부분 장면만 넣고 캡션에 몇 초까지 들어갔는지 표시합니다. 한도가 바닥났거나 시트 수를 넘으면 원본 GIF를 보내며, 이때 모델은 첫 프레임만 볼 수 있으니 `perplexity_fetch_image`로 다시 받으십시오. 두 값은 `src/index.js`에 있고, 아직 Workers 무료 요금제에서 실측해 정한 값이 아닙니다. 유료 요금제라면 올려도 됩니다.
- 본문이 `max_chars`를 넘으면 같은 `url`/`max_chars`에 `page+1`로 다시 호출

사이트별 처리:

| 사이트 | 하는 일 |
|---|---|
| DCinside | 모바일 URL 변환, `dcinside.app` UA, 로그인과 광고 리다이렉트 싱크 차단, 댓글 XHR 재현(광고 댓글 '댓글돌이' 제외), 본문 이미지와 움짤, 디시콘 자동 첨부. Cloudflare 검사 페이지로 거부되면 UA를 바꿔 다시 요청하지 않고 폴백으로 넘어가며, 폴백도 실패하면 사용자에게 본문을 붙여 넣어 달라고 하는 등 AI가 할 수 있는 일을 안내 |
| Reddit | HTML이 봇 검증에 걸리면 공개 `.json?raw_json=1`로 폴백, 본문+댓글 트리 추출. Reddit은 Worker·Perplexity·Wayback을 모두 막으므로, 글 URL이면 유료 호출 전에 Arctic Shift 공개 아카이브(무료, 점수·댓글은 수집 시점 기준)에서 같은 모양의 JSON을 받아 같은 추출기로 처리 |
| Hacker News | HTML이 Worker에 419를 돌려주므로 항목(`/item?id=`)과 첫 페이지는 처음부터 Algolia 공식 API로 가져옴. 댓글 트리를 들여쓰기로 보존 |
| Stack Exchange | Stack Overflow 등 Stack Exchange 계열 질문(`/questions/<id>`, `/q/`, `/a/`)은 Cloudflare 챌린지 대신 공식 API로 질문과 투표순 답변 10개를 가져옴. 키 없는 API 몫은 IP 단위라 Cloudflare 공유 출구에서 자주 소진되므로(`throttle_violation`), 그때는 질문 Atom 피드(질문과 최근 30개 항목의 답변 본문·점수)로 대체 |
| YouTube | 시청 페이지의 `ytInitialPlayerResponse`에서 제목·채널·게시일·길이·조회수·설명을 추출. Worker가 429를 받으면 Wayback 캡처에서 같은 데이터를 읽음 |
| 나무위키 | VPN/IDC 공지, `[편집]` 마커, 분류·네비게이션 상자, 목차 제거. `/raw/`는 동일 `rev`의 `/w/` 읽기 URL로 바꾸고 공식 `Perplexity-User` UA로 Worker에서 직접 확인. Worker의 직접 요청이 차단되면 실시간 미러 namu.moe(무료, 현재판만), Wayback Machine 최신 캡처(무료), Agent·검색 폴백 순으로 시도 |
| MediaWiki | `mw-content-text` 추출, 목차·편집 링크·알림 상자·썸네일 캡션 제거 |
| SAGE Journals | 인용 메타 + 초록/전문 추출, 막히면 DOI로 PMC 오픈액세스 미러 폴백 |
| SourceForge | 봇 차단된 HTML 대신 Allura REST JSON에서 위키 본문 |
| 뉴스 | 국내외 주요 언론사 도메인 레지스트리, 레거시 한글 인코딩 디코딩, JSON-LD/Arc/일반 본문 추출, 공유·폰트·로그인·광고·관련기사 제거 |
| Steam | 성인 연령 확인 폼 자동 통과, 앱 ID/이름/출시일/가격/태그 구조화 |

그 외 공통: UA 로테이션(Chrome 157·iOS Safari 26, `sec-ch-ua`는 Chromium GREASE 규칙으로 계산), 단순 확인 버튼 폼 자동 제출, meta/JS 클라이언트 리다이렉트 추적(JS 리다이렉트는 본문이 거의 없는 중간 페이지에서만 따름), 문서(PDF 등) URL 감지, SPA 셸이면 `og:*`+JSON-LD+`<noscript>` 폴백, 쿠키 배너·뉴스레터·네비게이션 등 잡음 제거, Worker Cache 단기 재사용. 직접 fetch가 403·봇 차단·빈 SPA 셸로 끝나면 `fetch_url`로 정확한 URL의 본문을 요청하고, 거부·오류·타임아웃이면 기존 Perplexity 검색 폴백으로 이어집니다. 유료 경로까지 실패하면 Wayback Machine 최신 캡처를 무료 백스톱으로 시도합니다(나무위키는 유료 호출보다 먼저 실시간 미러와 아카이브 조회).

Worker의 직접 fetch는 `robots.txt`를 요청하거나 적용하지 않습니다. 크롤러가 아니라 사용자가 지목한 URL 하나를 확인하는 fetch 유틸이기 때문입니다. 나무위키 `/raw/`는 사이트가 과거판 경로를 별도로 차단하므로 동일 문서·동일 `rev`의 `/w/` 읽기 URL로 바꾼 뒤, 사용자 요청용 공식 `Perplexity-User` UA를 먼저 써서 Worker가 직접 가져옵니다. 직접 경로도 막힌 경우에만 Perplexity `fetch_url`과 동일 문서 검증 검색 폴백이 이어지며, 현재판이나 다른 `rev`가 돌아오면 폐기합니다.

나무위키 WAF는 IDC 대역을 차단하므로 Workers, Cloudflare Browser Run, Perplexity `fetch_url`의 요청을 모두 거절합니다(2026-11-01 기준 Workers 출구에서는 모든 UA가 403). 그래서 나무위키에 직접 요청이 실패하면 먼저 제3자 실시간 미러 `www.namu.moe`에서 같은 제목의 문서를 가져옵니다. 이 미러는 나무위키 편집을 몇 시간 안에 반영하고 Workers에서도 열리지만, 나무마크 틀의 조건문(`#!if`)을 해석하지 못합니다. 그 잔재는 추출기가 지우고, 문서의 최근 수정 시각은 본문 헤더에 표시합니다(`source: namu-mirror`). 본문 속 링크는 미러가 아니라 namu.wiki 원문 주소로 바꿔 돌려줍니다. 미러에는 현재판만 있으므로 `rev=` 과거판, `en.`/`ja.` 번역 사이트, 문서가 아닌 페이지(`/history/` 등)에는 미러를 쓰지 않습니다. 미러는 과거에도 갱신이 여러 번 멈췄다가 재개된 적이 있어서, 미러에 문서가 없거나 응답이 이상하면 다음 단계로 넘어갑니다.

미러가 실패하면 Wayback Machine의 최신 캡처를 무료 폴백으로 사용합니다: 나무위키 URL은 유료 호출보다 먼저 아카이브를 조회하고(그 외 사이트는 유료 경로가 최신본을 주므로 유료 실패 후의 백스톱), `id_` 플래그로 원본 마크업을 받아 나무위키 추출기를 그대로 적용하며, 캡처 날짜를 본문 헤더와 경고에 명시합니다. 캡처가 요청한 문서와 다르거나 캡처 자체가 차단 페이지면 폐기합니다. 아카이브에도 없는 문서(특히 `rev=` 과거판)는 현재판을 과거판인 것처럼 반환하지 않고 실패를 명시합니다.

### `perplexity_fetch_image`
이미지 URL을 최대 6개까지 받아 MCP 이미지 블록으로 돌려줍니다. `perplexity_fetch`가 첨부하지 않고 목록으로만 남긴 디시콘, 디시 본문의 `viewimage.php` 주소, 그 밖의 GIF, PNG, JPEG, WebP를 받을 때 씁니다.

- `urls`(필수), `animation`(`frames` 기본, `original`), `max_frames`(2–16, 기본 9), `referer`
- 움직이는 GIF는 `perplexity_fetch`와 같은 장면 시트로 바꿉니다. 디시 호스트에는 `Referer`를 자동으로 붙입니다.
- MP4와 HTML 응답은 이미지로 보낼 수 없으므로 `failed`에 이유와 함께 기록합니다.

### `perplexity_fetch_many`
알려진 URL을 최대 5개까지 동시에 가져와 URL별 섹션으로 나눠 돌려줍니다. 텍스트만 돌려주는 도구라 이미지와 디시콘은 받지 않습니다.

### `perplexity_search_fetch`
검색 → dedupe → 상위 K개 동시 fetch를 한 번에. 증거 묶음이 필요할 때.

### 글 복사 북마크 (`/clip`)

디시인사이드처럼 서버의 접근을 거부하는 사이트의 글을 AI에게 넘길 때 씁니다. `https://<워커주소>/clip`을 열어 '글 복사' 버튼을 북마크 도구 모음으로 끌어다 놓으십시오. 브라우저에서 글을 연 뒤 북마크를 누르면 본문과 화면에 있는 댓글을 정리한 창이 나타나고, '복사'를 눌러 AI 채팅에 붙여 넣을 수 있습니다.

- 정리는 브라우저 안에서만 하며 글을 서버로 보내지 않습니다. 사이트의 검사는 사용자가 직접 통과해야 합니다.
- 디시인사이드 PC 화면의 제목, 글쓴이, 본문, 댓글, 답글, 디시콘 이름을 정리합니다. 다른 사이트와 디시 모바일 화면에서는 선택한 글이나 본문의 텍스트를 그대로 복사합니다.
- 이미지는 `[이미지]`로만 표시합니다.

### 파이어폭스 확장 (`extension/`)

북마크를 쓰기 어려운 안드로이드와 이미지까지 넘겨야 하는 글에 씁니다. 모든 사이트에서 동작하며, 설치와 사용법은 [`extension/README.md`](extension/README.md)에 있습니다.

### Claude Code 플러그인 (`plugins/webread`)

MCP 서버 없이 에이전트의 컨테이너에서 직접 읽습니다. 글과 댓글, 이미지를 요약 없이 파일로 저장합니다. 자세한 내용은 [`plugins/webread/README.md`](plugins/webread/README.md)에 있습니다.

```
/plugin install webread --marketplace 115dkk/pplx-custom-mcp
```

### 시간 예산

MCP 클라이언트는 도구 호출 하나를 60초 안팎에서 끊습니다. 그래서 fetch 한 건은 직접 시도와 모든 폴백을 합쳐 40초, 도구 호출 하나는 이미지 수집까지 합쳐 50초 안에 끝나도록 단계마다 남은 시간으로 타임아웃을 정하고, 시간이 모자란 단계는 경고를 남기고 건너뜁니다. 연결 자체가 응답하지 않으면 다른 UA로 바꿔도 소용이 없으므로 첫 타임아웃에서 직접 시도를 멈추고 폴백으로 넘어갑니다. Perplexity API의 429는 `Retry-After` 또는 지수 백오프로 두 번까지 다시 시도합니다. `debug=true`이면 단계별 소요 시간(`stages:`)이 함께 나옵니다.

---

## 배포

[`DEPLOY-GUIDE.md`](DEPLOY-GUIDE.md)에 단계별로 있습니다. 요약하면:

```bash
npm install
npx wrangler login
npx wrangler secret put PERPLEXITY_API_KEY
npx wrangler deploy
```

배포 후 Claude.ai → Settings → Connectors → Add custom connector에 `https://<워커주소>/mcp`를 등록하면 됩니다.

CI에서 자동 배포하려면 저장소 시크릿에 `CLOUDFLARE_API_TOKEN`(필요하면 `CLOUDFLARE_ACCOUNT_ID`)을 넣어두면 `main` 푸시마다 테스트 통과 후 배포됩니다.

### 보안 메모

- `/mcp`에는 Cloudflare Rate Limiting binding으로 클라이언트당 분당 60회 제한이 적용됩니다.
- fetch 입력은 공개 `http`/`https` URL만 허용하며 localhost, 사설·링크로컬 IP, URL 내 자격증명을 거부합니다. 원격 텍스트 응답은 추출 전에 4 MiB로 제한됩니다.
- 현재 커넥터는 인증 없이 공개되어 있습니다. Rate limiting은 비용 폭주 완화책이지 인증이 아닙니다. 다중 사용자나 민감한 도구로 확장하기 전에는 MCP 표준 OAuth 2.1 보호 리소스 흐름을 추가해야 합니다.
- GitHub CI는 high/critical npm 경보를 배포 차단 조건으로 사용하며, CodeQL과 Dependabot이 주기적으로 재점검합니다.

---

## 개발

```bash
npm test        # 회귀 테스트 (네트워크 불필요, API 키 불필요)
npm run typecheck
npm run dev     # wrangler dev
```

### 구조

```
src/index.js     추출, 정제, 검색 로직 + MCP 도구 등록 (createServer)
src/animation.js GIF 디코더와 장면 시트 PNG 인코더 (순수 함수, 의존성 없음)
src/clipper.js   글 복사 북마크와 설치 페이지 (/clip)
src/worker.js    Workers 진입점. agents/mcp를 여기서만 import
test/          node --test 회귀 스위트
test/fixtures/ 사이트별 고정 HTML/JSON
```

`src/index.js`가 `agents/mcp`를 import하지 않는 것은 의도적입니다. 그 패키지가 `cloudflare:workers`를 끌어오면 일반 Node에서 모듈을 못 불러오고, 그러면 테스트를 workerd 위에서만 돌릴 수 있게 됩니다. Workers 전용 import를 `src/worker.js` 한 곳에 가둬 두면 나머지 전부를 `node --test`로 검증할 수 있습니다.

### 테스트가 보장하는 것

픽스처 기반이라 네트워크도 API 키도 필요 없고, 실패는 전부 결정적입니다. 특히 다음이 깨지면 무조건 RED입니다.

- 본문이 비거나 잘림 (모든 사이트 프리셋 + 일반 HTML)
- DCinside 댓글 누락, 대댓글 깊이 유실, 디시콘 표시와 첨부 목록의 번호 어긋남, 움직이는 디시콘 누락
- GIF 합성 오류(부분 프레임, 투명색, 처리 방식 2·3, 인터레이스), 장면 시트의 장면 순서와 시각
- 광고·공유 위젯·목차·관련기사·저작권 푸터가 본문에 새어 들어옴
- 링크 URL 유실, 페이지네이션·`metadata_only`·`include_links=false` 동작 변화
- 검색 dedupe/rerank/자동 프로필, `[N]` 인덱스 렌더링
- MCP 도구 이름·입출력 스키마·`structuredContent` 변경

실제 사이트가 개편되어 셀렉터가 어긋나는 것은 회귀가 아니라 드리프트이므로, 배포된 워커를 실제 URL로 두드리는 별도 워크플로(`live-smoke`)에서 확인합니다. 이쪽은 배포를 막지 않습니다.
