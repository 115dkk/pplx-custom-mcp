# Perplexity MCP — Cloudflare Workers 배포 가이드

이 프로젝트는 빌드 검증 완료된 상태입니다. 아래 3단계만 수행하면 배포됩니다.

---

## 1단계: 의존성 설치 및 Cloudflare 로그인

```bash
npm install
npx wrangler login          # 브라우저가 열림 → 승인 클릭
```

## 2단계: 시크릿 등록

```bash
npx wrangler secret put PERPLEXITY_API_KEY
# 프롬프트가 뜨면 Perplexity API 키(pplx-...)를 붙여넣기
# 키 발급: https://www.perplexity.ai/settings/api
```

## 3단계: 배포

```bash
npx wrangler deploy
```

배포 완료 시 출력 예시:
```
Published perplexity-mcp (X.XX sec)
  https://perplexity-mcp.<계정명>.workers.dev
```

## 4단계: 동작 확인

```bash
# 헬스 체크
curl https://perplexity-mcp.<계정명>.workers.dev/health

# MCP 초기화 테스트
curl -X POST https://perplexity-mcp.<계정명>.workers.dev/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}'
```

## 5단계: Claude.ai 커넥터 등록

1. Claude.ai → Settings → Connectors → Add custom connector
2. URL 입력: `https://perplexity-mcp.<계정명>.workers.dev/mcp`
3. 연결 후 대화에서 아래 도구가 노출되는지 확인 (v1.6.0 기준):
   - perplexity_search: 비공식 웹 검색 (제목, URL, 스니펫 미리보기)
   - perplexity_fetch: URL 본문 직접 추출 + 잡음 정제
   - perplexity_fetch_image: 이미지와 디시콘 URL을 이미지 블록으로 받기 (움짤은 장면 시트로 변환)
   - perplexity_fetch_many: 여러 URL 본문 일괄 추출
   - perplexity_search_fetch: 검색 후 상위 결과 자동 fetch
4. 간단한 검색 쿼리로 실제 동작 테스트

---

## 6단계: ChatGPT Work 개인 플러그인 등록

ChatGPT 웹은 Codex의 로컬 MCP 설정을 읽지 않습니다. 대신 원격 MCP를 개인 플러그인으로 연결할 수 있습니다.

1. ChatGPT → Settings → Security and login → Developer mode 켜기
2. [ChatGPT Plugins](https://chatgpt.com/plugins)에서 `+` 선택
3. MCP 서버 URL에 `https://perplexity-mcp.<계정명>.workers.dev/mcp` 입력 후 개인 플러그인 생성
4. [Personal plugins](https://chatgpt.com/plugins?view=personal)에서 생성한 플러그인 설치
5. ChatGPT 홈에서 **Chat**이 아니라 **Work** 탭을 열고, 입력창에서 `@`로 플러그인을 선택해 호출

공식 절차: [OpenAI Plugins quickstart](https://developers.openai.com/plugins/quickstart)

---

## 7단계: Codex에 직접 등록

```bash
codex mcp add perplexity --url https://perplexity-mcp.<계정명>.workers.dev/mcp
codex mcp get perplexity
```

Codex 앱·CLI·IDE 확장은 같은 MCP 설정을 공유합니다. 등록 후 클라이언트를 재시작하고 `/mcp`에서 `perplexity`가 활성화됐는지 확인합니다.

공식 절차: [OpenAI MCP configuration](https://learn.chatgpt.com/docs/extend/mcp)

---

## 아키텍처 참고

- **Stateless**: `agents/mcp`의 `createLegacyMcpHandler` 사용 (Durable Object 불필요, 무료 티어 호환). 서버가 MCP SDK v1이라서 이 처리기를 씁니다. agents 다음 메이저 버전에서 SDK v1 지원이 빠지기 전에 `@modelcontextprotocol/server`(SDK v2)로 옮겨야 합니다
- **MCP SDK ≥1.26.0 호환**: 요청마다 새 McpServer 인스턴스 생성
- **5개 도구** (v1.6.0):
  - `perplexity_search` — Perplexity `/search` 호출, source_profile/dedupe/date signals 지원, ~$0.005/회
  - `perplexity_fetch` — Worker 직접 fetch + JS 우회 + 단순 확인 form 자동 제출 + Steam 성인 연령 확인 처리 + 잡음 정제 + page 기반 본문 페이지네이션. 직접 경로가 막히면 Perplexity `fetch_url`, 이어서 동일 문서 검증 검색 폴백 사용. 나무위키 `/raw/`는 동일 `rev`의 `/w/` 읽기 URL과 공식 `Perplexity-User` UA로 Worker가 먼저 직접 확인. 디시 글은 본문 이미지와 움짤, 디시콘을 자동 첨부하고, 다른 사이트는 `include_images=true`로 이미지 블록과 출처 URL을 함께 반환. 움직이는 GIF는 번호를 붙인 장면 시트 PNG로 바꿔 보냄
  - `perplexity_fetch_image`: 이미지 URL 최대 6개를 이미지 블록으로 반환. `perplexity_fetch`가 목록으로만 남긴 디시콘을 받을 때 사용
  - `perplexity_fetch_many`: 여러 URL을 동시에 가져와 하나의 evidence pack으로 묶음
  - Hacker News·Stack Exchange는 공식 API, 막힌 Reddit 글은 Arctic Shift 아카이브로 가져오며, fetch 한 건은 40초·도구 호출은 50초 시간 예산 안에서 끝남
  - `perplexity_search_fetch` — 검색 + dedupe + 상위 K개 fetch 원샷 워크플로
  - 모든 도구는 `outputSchema`와 `structuredContent`를 제공

> 나무위키가 UA와 출구 IP를 함께 차단하면 현재판 본문은 실시간 미러 namu.moe(무료)에서 가져오고, 문서의 최근 수정 시각을 본문 헤더에 표시합니다. 미러에 문서가 없거나 미러가 응답하지 않으면 Wayback Machine 최신 캡처(무료)로 대체하고, 캡처 날짜는 본문과 경고에 표시합니다. 아카이브에 없는 문서·과거판(`rev=`)은 Workers와 Perplexity 폴백만으로 본문을 보장할 수 없어 실패로 명시됩니다.
- **CORS**: 모든 origin 허용 (Claude.ai 브라우저 클라이언트 지원)
- **비용**: Workers 무료. 직접 fetch는 무료. 막힌 페이지의 `fetch_url`은 도구 호출 $0.0005 + 모델 토큰 비용이며, 후속 검색 폴백은 호출당 $0.005.
