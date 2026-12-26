# webread

웹 페이지의 글, 댓글, 이미지를 요약 없이 파일로 저장해 에이전트가 직접 읽게 하는 Claude Code 플러그인입니다. MCP 서버를 거치지 않고 에이전트가 있는 컴퓨터나 컨테이너에서 바로 실행합니다.

## 설치

```
/plugin install webread --marketplace 115dkk/pplx-custom-mcp
```

처음 실행할 때 GitHub 릴리스에서 실행 파일을 내려받아 체크섬을 확인합니다. Linux, Windows, macOS의 amd64와 arm64를 지원합니다. macOS용 실행 파일은 배포하지만 자동 시험은 하지 않습니다.

## 할 수 있는 일

- `webread fetch --out DIR URL`은 본문과 댓글 전체를 `page.md`로 저장합니다. `--images`를 붙이면 이미지와 디시콘도 모두 저장하고, 움직이는 GIF는 장면 시트를 함께 만듭니다.
- 디시인사이드, Reddit, Hacker News, Stack Exchange, 나무위키, 위키백과, 뉴스 사이트 등은 사이트에 맞게 정리합니다.
- `webread search`는 `PERPLEXITY_API_KEY`가 있을 때만 쓸 수 있습니다. 읽기에는 키가 필요 없습니다.

## 읽지 못하는 페이지

이 도구는 자기 이름을 밝히고 요청하며, 사이트가 봇 검사로 막으면 우회하지 않고 멈춥니다. 그때는 공개 API와 아카이브에서 사본을 찾고, 없으면 읽지 못했다고 알립니다. 로그인해야 보이는 글도 읽지 못합니다. 이런 글은 이 저장소의 [파이어폭스 확장](../../extension/README.md)으로 직접 넘겨 주십시오.

## 개발

소스는 [`cli/`](../../cli)에 있습니다. 직접 빌드한 파일을 쓰려면 `WEBREAD_BIN`에 경로를 지정하십시오.

### 배포

1. `plugin.json`과 `bin/webread`의 버전을 함께 올려 main에 머지하십시오. 첫 배포라면 그대로 두십시오.
2. GitHub 저장소의 Actions에서 [webread](https://github.com/115dkk/pplx-custom-mcp/actions/workflows/webread.yml)를 열고 'Run workflow'를 누르십시오. 브랜치는 main이어야 합니다.

시험을 통과하면 태그와 릴리스가 만들어집니다. `webread-v<버전>` 태그를 직접 푸시해도 됩니다.
