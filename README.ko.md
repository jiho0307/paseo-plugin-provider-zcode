<h1 align="center">ZCode Provider Plugin for Paseo</h1>

<p align="center">
  <a href="https://github.com/jiho0307/paseo-plugin-provider-zcode/actions/workflows/ci.yml"><img src="https://github.com/jiho0307/paseo-plugin-provider-zcode/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI on main"></a>
  <a href="https://github.com/jiho0307/paseo-plugin-provider-zcode/releases/latest"><img src="https://img.shields.io/github/v/release/jiho0307/paseo-plugin-provider-zcode" alt="Latest GitHub release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="Apache-2.0 license"></a>
</p>

<p align="center">
  ZCode Desktop 로그인으로 ZCode 에이전트를 실행하는 비공식 <a href="https://github.com/getpaseo/paseo">Paseo</a> 플러그인입니다.
</p>

<p align="center"><a href="README.md">English</a> · 한국어</p>

<p align="center">
  <a href="#빠른-시작">설치</a> · <a href="#주요-기능">주요 기능</a> · <a href="docs/known-limitations/README.md">알려진 제한 사항</a>
</p>

## 빠른 시작

플러그인은 Paseo 데몬 호스트에 설치된 ZCode Desktop의 런타임과 로그인 정보를 사용합니다.

1. Paseo 데몬이 실행되는 호스트에 ZCode Desktop을 설치하고 로그인하세요.
2. 해당 데몬의 **Settings → Plugins → Enable plugins**를 켠 뒤 플러그인을 설치하세요.

   ```bash
   paseo plugin install git:jiho0307/paseo-plugin-provider-zcode
   ```

3. Paseo에서 새 에이전트를 만들고 프로바이더로 **ZCode**를 선택하세요.

| 구성 요소                        | 최소 버전 |
| -------------------------------- | --------- |
| Paseo                            | 0.20.0    |
| ZCode CLI (ZCode Desktop에 포함) | 0.18.4    |

> [!NOTE]
> 전체 로그인과 모델 세션 동작은 Linux(Paseo 0.20.2, ZCode Desktop 4.2.0 / CLI 0.18.4)에서 검증했습니다. macOS와 Windows는 [CI](https://github.com/jiho0307/paseo-plugin-provider-zcode/actions/workflows/install-check.yml)에서 공식 패키지 설치와 키링 접근을 확인했으며, 플랫폼 관련 문제가 있으면 이슈로 제보해 주세요.

플러그인은 Paseo 데몬을 실행하는 Node로 ZCode를 띄우므로 ZCode가 자체 Node.js를 설치할 필요는 없습니다. 플러그인 설치에는 여전히 데몬 호스트에 npm이 필요하며, [개발](#개발) 절에서 설명합니다.

ZCode가 프로바이더 목록에 보이지 않으면 `paseo plugin ls`로 대상 데몬에서 플러그인이
실행 중인지 확인하세요. 같은 호스트에서 ZCode Desktop에 로그인했는지도 확인하세요.

로그인했는데도 계정 모델이 목록에 보이지 않으면, ZCode Desktop이 로그인 정보를 봉인할 때 쓴 키를 플러그인이 읽지 못한 것입니다. 이 키는 OS 키링에 있고, ZCode Desktop이 첫 로그인 때 쓸 수 있는 키링을 찾지 못했으면 `credentials.json` 옆의 비공개 파일 `credential-secret`에 있습니다. `paseo plugin logs paseo-plugin-provider-zcode` 명령으로 불러오지 못한 키링 바인딩과 읽지 못한 키링, ZCode가 거부하는 비밀 파일이나 실행 설정을 확인할 수 있습니다.

턴이 `No zcode-api-key found`로 끝나면 로그인한 뒤 ZCode Desktop에서 프롬프트를 아직 한 번도 보내지 않았기 때문입니다. `zcode-api-key`는 ZCode Desktop이 첫 프롬프트를 보내면서 토큰을 요청할 때 만들어집니다. 플러그인은 이 키로 토큰을 요청하기만 하고, 키를 새로 만들지는 않습니다. ZCode Desktop에서 프롬프트를 한 번 보낸 뒤 다시 시도하세요. 자세한 내용은 [알려진 제한 사항](docs/known-limitations/account-models-need-a-prompt-in-zcode-desktop.md)을 참고하세요.

### 플러그인이 ZCode를 찾는 위치

표준 위치에 설치한 ZCode Desktop은 설정 없이 찾습니다.

| 플랫폼  | 순서대로 찾는 위치                                                                                                                                                               |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS   | `/Applications/ZCode.app`, `~/Applications/ZCode.app`                                                                                                                            |
| Windows | `%LOCALAPPDATA%\Programs\ZCode`, `%ProgramFiles%\ZCode`, 그다음은 설치 프로그램이 레지스트리에 적은 설치 디렉터리                                                                |
| Linux   | `/opt/ZCode`(공식 .deb, .rpm, pacman 패키지), `/usr/share/zcode`, `/usr/lib/zcode`(AUR `zcode-bin`), 그다음 `~/.zcode/runtime/current`(소스 빌드 또는 ZCode `install.sh`로 설치) |

찾는 시점은 플러그인이 로드될 때 한 번입니다. ZCode를 나중에 설치했다면 `paseo plugin reload paseo-plugin-provider-zcode`를 실행하세요. 열려 있는 연결은 시작할 때의 ZCode 릴리스로 계속 실행되므로 ZCode를 업데이트한 뒤에도 같은 명령을 실행하세요. 플러그인을 다시 로드하면 이 플러그인으로 실행 중인 모든 에이전트의 ZCode 프로세스와 백그라운드 작업·서브에이전트가 함께 종료되므로 진행 중인 작업이 끝난 뒤 실행하세요. 자세한 내용은 [알려진 제한 사항](docs/known-limitations/plugin-reload-ends-running-work.md)을 참고하세요.

### 다른 설치본 사용하기

AppImage, 독립 CLI, ZCode Preview처럼 위 위치에 없는 설치본은 `~/.paseo/config.json`에서 명령을 바꿔 지정합니다. 이 설정은 명령 전체를 바꾸므로 인자를 모두 적어야 합니다.

```json
{
  "agents": {
    "providers": {
      "zcode": {
        "command": ["node", "/path/to/ZCode/resources/glm/zcode.cjs", "app-server", "--stdio"]
      }
    }
  }
}
```

플러그인은 `command`가 지정하는 첫 JavaScript 파일을 ZCode의 진입점으로 삼고, 내장 provider 설정과 Desktop 버전, 키링 바인딩을 그 진입점의 `glm` 폴더가 있는 디렉터리에서 읽습니다. 그래서 명령은 ZCode Desktop 설치본의 `zcode.cjs`를 가리켜야 합니다. JavaScript 파일을 지정하지 않는 명령은 `env`에 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`을 지정해야 합니다.

CLI에서 `paseo daemon config set`은 값을 먼저 JSON으로 읽습니다. 다만 `agents.providers` 아래의 각 프로바이더 이름은 동적 키라서 이 명령으로 프로바이더 하나를 지정할 수 없으므로, 그 프로바이더를 담는 객체를 넘기세요. 이 명령은 객체를 통째로 바꾸므로 먼저 `paseo daemon config get agents.providers`로 읽은 뒤 다른 프로바이더의 항목을 그대로 남기세요.

```bash
paseo daemon config set agents.providers '{"zcode":{"command":["node","/path/to/zcode.cjs","app-server","--stdio"]}}'
```

### 환경 변수

`agents.providers.zcode.env`는 관리 비밀을 지정하는 두 변수를 빼고 ZCode 프로세스에 전달됩니다. 테스트나 다른 계정을 내 ZCode 데이터와 격리할 때 씁니다.

```json
{
  "agents": {
    "providers": {
      "zcode": {
        "env": { "ZCODE_DATA_BASE_DIR": "/path/to/isolated/data" }
      }
    }
  }
}
```

| 변수                                  | 역할                                                                                                                                                                                                                          |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ZCODE_DATA_BASE_DIR`                 | 홈 디렉터리 대신 `.zcode`가 들어 있는 디렉터리입니다. 사용자 MCP 설정은 ZCode와 마찬가지로 `~/.zcode/cli/config.json`에서 읽습니다.                                                                                           |
| `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`  | ZCode 설치에 들어 있는 `config/provider/zcode-builtin.json` 대신 읽을 내장 provider 설정입니다.                                                                                                                               |
| `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` | `.zcode/v2/provider_config.json` 대신 읽을 personal provider 설정입니다.                                                                                                                                                      |
| `ZCODE_APP_VERSION`                   | ZCode Desktop 설치본의 버전 대신 모델 요청에 붙일 버전입니다.                                                                                                                                                                 |
| `ZCODE_CREDENTIAL_SECRET`             | `enc:v2:env:` 항목을 봉인하는 ZCode의 관리 비밀입니다. `enc:v1:` 항목도 이 비밀로 먼저 열고, 이어서 플랫폼과 홈 디렉터리, 사용자에서 만든 값으로 엽니다.                                                                      |
| `ZCODE_CREDENTIAL_SECRET_FILE`        | 관리 비밀이 든 파일입니다. 자격 증명 파일 옆의 `credential-secret` 대신 이 파일을 읽습니다. 두 변수를 모두 설정했거나 이 파일에 32바이트에서 4096바이트 사이의 비밀이 들어 있지 않으면 ZCode는 자격 증명 저장소를 거부합니다. |

> [!NOTE]
> `ZCODE_CREDENTIAL_SECRET`과 `ZCODE_CREDENTIAL_SECRET_FILE`은 플러그인만 씁니다. ZCode는 자기 프로세스의 환경 변수를 실행하는 MCP 서버와 도구 셸에 그대로 넘기므로, 플러그인은 이 두 변수를 빼고 ZCode를 띄웁니다. 자격 증명의 봉인과 해제는 플러그인이 ZCode를 대신해서 처리하므로 ZCode는 비밀이 필요하지 않습니다.

### 업데이트와 로그 확인

플러그인을 업데이트하거나 데몬에서 플러그인 로그를 확인하려면 아래 명령을 사용하세요.

```bash
paseo plugin update paseo-plugin-provider-zcode
paseo plugin logs paseo-plugin-provider-zcode
```

<p align="center">
  <img src="assets/screenshot.png" width="700" alt="Paseo에서 ZCode 모델 선택과 컨텍스트 및 사용량을 보여주는 화면">
</p>

## 주요 기능

- 새 ZCode 세션을 시작하거나 기존 세션을 이어서 작업할 수 있습니다. [기존 세션을 가져올 수도 있습니다](docs/known-limitations/session-import-across-directories-is-limited.md).
- 모델, 사고 수준, 권한 모드, 플랜 모드를 선택할 수 있습니다.
- 이미지 첨부, 할 일 목록, 서브에이전트, 컨텍스트 압축을 지원합니다. [세션이 유휴 상태이면 `/compact <지시>`로 압축 지시를 전달할 수 있습니다](docs/known-limitations/compact-with-instructions-requires-idle.md). 첨부한 이미지는 모델에 전달되며 [가져온 세션에서는 타임라인에 표시되지 않습니다](docs/known-limitations/imported-session-images-not-in-timeline.md).
- 메시지 입력창에서 [백그라운드 작업을 확인하고 중지할 수 있습니다](docs/decisions/0008-background-work-pill.md).
- 새 세션과 재개한 세션에서 Paseo와 ZCode의 MCP 서버를 사용할 수 있습니다. 복원 방식은 [V4 구독 전 MCP 복원](docs/decisions/0010-restore-mcp-before-v4-subscription.md)을 참고하세요. [프로젝트 설정이 선언한 서버는 세션에서 신뢰할 수 있습니다](docs/decisions/0023-trust-a-workspace-mcp-server-from-paseo.md). [여전히 ZCode에서 승인해야 하는 경우](docs/known-limitations/workspace-mcp-servers-need-trust-in-zcode.md)도 있습니다.
- ZCode Desktop에서 로그인한 Z.ai 또는 BigModel Coding Plan 계정을 사용할 수 있습니다.
- Paseo에서 Z.ai 사용량을 확인할 수 있습니다.

### 기존 ZCode 세션 가져오기

세션을 시작했던 디렉터리의 Paseo 워크스페이스에서 **세션 가져오기**를 여세요.
전체 디렉터리 보기에는 최근에 수정된 세션 200개만 표시되며, 마지막 응답의 미리보기도 표시되지
않습니다. [세션 가져오기 범위](docs/known-limitations/session-import-across-directories-is-limited.md)

가져온 세션은 ZCode에서 쓰던 설정이 아니라 작성란에 보이는 모델, 사고 수준, 모드로 시작합니다.
이전과 같게 쓰려면 첫 메시지 전에 작성란에서 골라야 합니다.
[가져온 세션의 설정](docs/known-limitations/imported-session-takes-the-composer-settings.md)

자세한 제약은 [알려진 제한 사항](docs/known-limitations/README.md)을 참고하세요.

<details>
<summary>프로바이더 지원 항목</summary>

Paseo 0.20.0이 정의한 provider capability와 이 플러그인의 지원 현황입니다. ❌ 항목의 비고에는
이 플러그인이 아직 구현하지 않은 것인지, ZCode Protocol V4가 지원하지 않는 것인지를 적었습니다.

일반 메시지를 보내려면 `prompt.message`가 필요합니다. 나머지는 선택 항목이며,
Paseo와 지원 여부를 협의한 뒤 해당 기능을 사용할 수 있습니다.

| Capability                    | 필수 여부 | 지원 | 비고                                                                                                                                                                                                                                                          |
| ----------------------------- | --------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt.message`              | 필수      | ✅   |                                                                                                                                                                                                                                                               |
| `prompt.command`              | 선택      | ✅   |                                                                                                                                                                                                                                                               |
| `prompt.image`                | 선택      | ✅   | 인라인 이미지를 ZCode V4로 업로드합니다. 이미지당 최대 20 MiB를 지원합니다.                                                                                                                                                                                   |
| `prompt.output_schema`        | 선택      | ❌   | [ZCode V4에 출력 스키마 필드가 없음](docs/known-limitations/prompt-output-schemas-unsupported.md)                                                                                                                                                             |
| `prompt.steer`                | 선택      | ✅   | ZCode는 이미지나 파일이 첨부된 메시지를 큐에 넣어 별도 턴에서 처리합니다.                                                                                                                                                                                     |
| `session.archive`             | 선택      | ❌   | [CLI에서 ZCode 보관 상태를 변경할 수 없음](docs/known-limitations/zcode-session-archive-unsupported.md)                                                                                                                                                       |
| `session.can_stop_runtime`    | 선택      | ✅   | ZCode에 실행 중인 백그라운드 작업, 대기 중인 입력, 활성 목표(goal)가 있으면 런타임을 유지합니다. 오류 이후 활성 상태로 남은 목표는 일시 중지할 때까지 런타임을 유지합니다.                                                                                    |
| `session.configure`           | 선택      | ✅   |                                                                                                                                                                                                                                                               |
| `session.launch_wrap`         | 선택      | ❌   | Paseo는 세션별 프로세스를 시작할 때 래퍼를 적용합니다. 같은 연결의 모든 세션은 ZCode app-server 프로세스 하나를 공유하므로 세션별로 래퍼를 적용할 수 없습니다. 플러그인이 세션별 프로세스 구조로 바뀌지 않는 한 다시 검토하지 않습니다.                       |
| `session.list`                | 선택      | ✅   | [전체 디렉터리 보기에는 최대 200개 세션이 표시됨](docs/known-limitations/session-import-across-directories-is-limited.md), [초기 인덱스에는 디렉터리당 최대 200개 세션이 포함됨](docs/known-limitations/session-import-cold-index-limited-to-200-sessions.md) |
| `session.metrics`             | 선택      | ✅   | 현재 런타임의 누적 토큰 사용량과 마지막 모델 응답의 캐시 적중률을 보고하고, 성공한 실시간 턴에 메트릭을 표시합니다.                                                                                                                                           |
| `session.persistence`         | 선택      | ✅   | [세션 재개 시 MCP 복원](docs/decisions/0010-restore-mcp-before-v4-subscription.md)                                                                                                                                                                            |
| `session.revert.both`         | 선택      | ❌   | [ZCode는 파일과 기록을 되돌린 뒤 편집한 최신 사용자 입력을 다시 실행함](docs/known-limitations/session-revert-unsupported.md)                                                                                                                                 |
| `session.revert.conversation` | 선택      | ❌   | [ZCode는 최신 사용자 입력을 편집해 다시 실행할 때 기록을 잘라냄](docs/known-limitations/session-revert-unsupported.md)                                                                                                                                        |
| `session.revert.files`        | 선택      | ❌   | [ZCode는 한 턴의 파일 변경만 복원함](docs/known-limitations/session-revert-unsupported.md)                                                                                                                                                                    |
| `session.subsession`          | 선택      | ✅   |                                                                                                                                                                                                                                                               |
| `session.unarchive`           | 선택      | ❌   | [CLI에서 ZCode 보관 상태를 변경할 수 없음](docs/known-limitations/zcode-session-archive-unsupported.md)                                                                                                                                                       |
| `permission`                  | 선택      | ✅   |                                                                                                                                                                                                                                                               |
| `permission.tool_policy`      | 선택      | ✅   |                                                                                                                                                                                                                                                               |
| `request.cancel`              | 선택      | ❌   | 카탈로그 조회와 런타임 종료 가능 여부 확인은 동기적으로 처리하므로 실행 중에 취소할 수 없습니다. 두 작업이 취소 가능해지면 다시 검토합니다.                                                                                                                   |
| `timeline.plugin`             | 선택      | ❌   | 유일한 사용자 정의 타임라인 항목인 큐 입력 폐기 알림은 Paseo 에이전트 타임라인에 직접 추가합니다. Paseo는 재개한 세션을 구독하기 전에 provider가 보낸 항목을 버리기 때문입니다. 세션이 준비되었다고 보고하기 전에 Paseo가 구독하게 되면 다시 검토합니다.      |

ZCode 도구 호출은 Paseo 타임라인에서 다음과 같이 표시됩니다.

| ZCode 도구                                                            | Paseo 표시                     |
| --------------------------------------------------------------------- | ------------------------------ |
| `Bash`, `Shell`                                                       | 셸 카드                        |
| `Read`                                                                | 파일 읽기 카드                 |
| `Edit`                                                                | 편집 카드                      |
| `Write`                                                               | 파일 쓰기 카드                 |
| `Grep`, `Glob`, `WebSearch`                                           | 검색 카드                      |
| `WebFetch`, `webReader`                                               | fetch 카드                     |
| `Agent`, `Task`                                                       | 서브에이전트 카드              |
| `ExitPlanMode`                                                        | 계획 승인 카드                 |
| `Skill`, `AskUserQuestion`, `TaskOutput`, `TaskStop`, `analyze_image` | 라벨과 본문이 있는 텍스트 카드 |
| `TodoWrite`                                                           | 할 일 목록 아이템              |
| MCP 도구                                                              | 입력 JSON과 결과               |
| 그 밖의 도구                                                          | 입력과 출력 JSON               |

</details>

## 개발

플러그인은 설치된 ZCode Desktop의 `zcode.cjs`를 데몬 프로세스의 런타임으로 실행해 `app-server --stdio`를 띄우고,
stdio를 통해 주로 ZCode Protocol V4로 통신합니다. [세션 전체에서 ZCode Cron 도구를 숨기고](docs/decisions/0007-hide-the-zcode-cron-tools.md)
[세션을 재개할 때 MCP를 복원하기 위해](docs/decisions/0010-restore-mcp-before-v4-subscription.md) V3의 `session/create`와
`session/resume`을 사용하고, [압축 지시를 전달할 때](docs/decisions/0011-forward-custom-compaction-instructions.md)는
V3의 `session/compact`를 사용합니다. [목표를 지울 때](docs/decisions/0021-clear-goals-through-v3.md)는 V3의
`session/goal`을, [모든 디렉터리의 세션을 나열할 때](docs/decisions/0022-list-all-directories-through-v3.md)는 V3의
`session/list`를 사용합니다.
Paseo는 설치 시 데몬 호스트에서 `npm ci`로 런타임 의존성을 설치합니다.

플러그인은 샌드박스 없이 데몬 사용자 권한으로 실행됩니다. `app-server` 인증에 사용하는 ZCode 로컬
자격 증명과 설정은 읽기 전용으로 접근합니다. 또한 ZCode Desktop이 쓰는 키, 즉 OS 키링의 키나 비공개 파일 `credential-secret`의 비밀로 그 하위 프로세스의
자격 증명 값을 [암호화하고 복호화합니다](docs/decisions/0013-serve-the-credential-cipher-that-app-server-delegates-to-its-host.md)([결정 기록 16](docs/decisions/0016-take-the-key-of-enc-v2-env-values-from-the-managed-secret-of-zcode.md)).
ZCode가 거부하는 저장소는 플러그인도 거부하며, 그 이유는 플러그인 로그에 남습니다.
키링과 그 파일, 자격 증명 파일은 쓰지 않습니다. 토큰은 데몬 호스트에 머뭅니다. OS 키링은 비동기로 요청하고, 키링이 답한 내용은 프로세스가 종료될 때까지 기억합니다([결정 기록 14](docs/decisions/0014-ask-the-os-keyring-asynchronously-and-remember-its-key.md)).

저장소를 클론한 뒤 체크아웃 경로에서 설치하세요.

```bash
git clone https://github.com/jiho0307/paseo-plugin-provider-zcode.git paseo-plugin-provider-zcode
cd paseo-plugin-provider-zcode
npm install
paseo plugin install "$PWD"
```

```bash
npm run typecheck
npm run lint
npm run format:check
npm run test:unit   # 유닛 테스트만 실행
npm test            # 로컬 ZCode 설치 환경을 대상으로 E2E 테스트도 함께 실행
```

V4 통신, MCP 설정 병합, 백그라운드 작업 표시에 관한 내용은
[설계 결정](docs/decisions/README.md)을 참고하세요.

## 라이선스

[Apache-2.0](LICENSE)
