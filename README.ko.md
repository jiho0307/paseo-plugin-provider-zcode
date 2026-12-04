# paseo-plugin-provider-zcode

[English](README.md) | 한국어

ZCode를 네이티브 에이전트 프로바이더로 추가하는 [Paseo](https://github.com/getpaseo/paseo)
플러그인입니다. ZCode Protocol V4를 사용해 stdio로 ZCode `app-server`와 직접 통신하며, 로컬
ZCode Desktop의 로그인 자격 증명을 재사용합니다.

## 요구 사항

| 구성 요소 | 버전                               |
| --------- | ---------------------------------- |
| Paseo     | >= 0.19.0                          |
| ZCode CLI | >= 0.18.3 (ZCode Desktop에 번들됨) |
| Node.js   | >= 22.16.0                         |

Paseo 데몬과 같은 호스트에 ZCode Desktop이 설치되어 있고 로그인된 상태여야 합니다. 기본값으로
플러그인은 `/usr/lib/zcode/glm/zcode.cjs app-server --stdio`를 실행합니다.

> [!NOTE]
> 이 플러그인은 Arch Linux의 AUR `zcode-bin` 패키지 환경에서만 개발 및 테스트되었습니다. 위 기본
> 경로 역시 해당 패키지 기준이며, 다른 배포판과 macOS, Windows에서는 테스트되지 않았습니다.

## 설치

```bash
git clone https://github.com/jiho0307/paseo-plugin-provider-zcode.git paseo-plugin-provider-zcode
cd paseo-plugin-provider-zcode
npm install
paseo plugin install "$PWD"
```

ZCode는 처음 설치할 때 사용한 방식으로 업데이트합니다. Arch Linux에서는 AUR의 `zcode-bin`
패키지를 업데이트합니다.

플러그인은 샌드박스 없이 데몬 사용자 권한으로 실행됩니다. 이 플러그인은 `app-server` 하위
프로세스 인증을 위해 ZCode의 로컬 자격 증명 및 설정 파일을 읽기 전용으로만 읽으며, 해당 파일을
수정하거나 클라이언트에 토큰을 반환하지 않습니다.

## 기능

- 기존 ZCode 세션 이어하기(resume) 및 가져오기(import)를 포함한 Paseo 에이전트 연동
- 권한 모드, 플랜 모드, 모델 및 사고(thinking) 설정 선택
- 이미지 첨부, 할 일(todos), 서브에이전트, 컨텍스트 압축 지원
- Paseo 및 ZCode MCP 서버를 세션에 전달
- Z.ai 사용량 리포팅

### Provider capability

Paseo 0.19.0이 정의한 provider capability와 이 플러그인의 지원 현황입니다. ❌ 항목의 비고에는
이 플러그인이 아직 구현하지 않은 것인지, ZCode Protocol V4가 지원하지 않는 것인지를 적었습니다.

일반 메시지를 보내려면 `prompt.message`가 필요합니다. 나머지는 선택 항목이며,
Paseo와 지원 여부를 협의한 뒤 해당 기능을 사용할 수 있습니다.

| Capability                    | 필수 여부 | 지원 | 비고                                                                                                                                                                                                                                      |
| ----------------------------- | --------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt.message`              | 필수      | ✅   |                                                                                                                                                                                                                                           |
| `prompt.command`              | 선택      | ✅   |                                                                                                                                                                                                                                           |
| `prompt.image`                | 선택      | ✅   | [비정상 종료 시 이미지 파일이 남을 수 있음](docs/known-limitations/image-files-after-abrupt-shutdown.md)                                                                                                                                  |
| `prompt.output_schema`        | 선택      | ❌   | [ZCode V4에 출력 스키마 필드가 없음](docs/known-limitations/prompt-output-schemas-unsupported.md)                                                                                                                                         |
| `prompt.steer`                | 선택      | ✅   |                                                                                                                                                                                                                                           |
| `session.archive`             | 선택      | ❌   | [CLI에서 ZCode 보관 상태를 변경할 수 없음](docs/known-limitations/zcode-session-archive-unsupported.md)                                                                                                                                   |
| `session.can_stop_runtime`    | 선택      | ❌   | 미구현: Paseo 기본 유휴 정책을 따름                                                                                                                                                                                                       |
| `session.configure`           | 선택      | ✅   |                                                                                                                                                                                                                                           |
| `session.launch_wrap`         | 선택      | ❌   | 미구현                                                                                                                                                                                                                                    |
| `session.list`                | 선택      | ✅   | [한 디렉터리에서만 가져올 수 있음](docs/known-limitations/session-import-limited-to-one-directory.md), [초기 인덱스에는 디렉터리당 최대 200개 세션이 포함됨](docs/known-limitations/session-import-cold-index-limited-to-200-sessions.md) |
| `session.metrics`             | 선택      | ✅   | 현재 런타임의 누적 토큰 사용량을 보고하고, 성공한 실시간 턴에 메트릭을 표시합니다.                                                                                                                                                        |
| `session.persistence`         | 선택      | ✅   | [세션 재개 시 Paseo MCP 서버가 누락됨](docs/known-limitations/paseo-mcp-servers-missing-after-resume.md)                                                                                                                                  |
| `session.revert.both`         | 선택      | ❌   | ZCode는 파일과 기록을 되돌린 뒤 편집한 최신 사용자 입력을 다시 실행합니다.                                                                                                                                                                |
| `session.revert.conversation` | 선택      | ❌   | ZCode는 최신 사용자 입력을 편집해 다시 실행할 때 기록을 잘라냅니다.                                                                                                                                                                       |
| `session.revert.files`        | 선택      | ❌   | ZCode는 한 턴의 파일 변경만 복원합니다.                                                                                                                                                                                                   |
| `session.subsession`          | 선택      | ✅   |                                                                                                                                                                                                                                           |
| `session.unarchive`           | 선택      | ❌   | [CLI에서 ZCode 보관 상태를 변경할 수 없음](docs/known-limitations/zcode-session-archive-unsupported.md)                                                                                                                                   |
| `permission`                  | 선택      | ✅   |                                                                                                                                                                                                                                           |
| `permission.tool_policy`      | 선택      | ✅   |                                                                                                                                                                                                                                           |
| `request.cancel`              | 선택      | ❌   | 미구현                                                                                                                                                                                                                                    |
| `timeline.plugin`             | 선택      | ❌   | 미구현                                                                                                                                                                                                                                    |

현재 제한 사항은 [docs/known-limitations](docs/known-limitations)를 참고하세요.

## 개발

```bash
npm run typecheck
npm run lint
npm run format:check
npm run test:unit   # 유닛 테스트만 실행
npm test            # 로컬 ZCode 설치 환경을 대상으로 E2E 테스트도 함께 실행
```

## 라이선스

[Apache-2.0](LICENSE)
