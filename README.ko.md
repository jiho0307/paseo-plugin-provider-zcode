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

| Capability                    | 지원 | 비고                                                                                                                                          |
| ----------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt.message`              | ✅   |                                                                                                                                               |
| `prompt.command`              | ✅   |                                                                                                                                               |
| `prompt.image`                | ✅   | [비정상 종료 시 이미지 파일이 남을 수 있음](docs/known-limitations/image-files-after-abrupt-shutdown.md)                                      |
| `prompt.steer`                | ✅   |                                                                                                                                               |
| `prompt.output_schema`        | ❌   | ZCode 미지원: V4 프롬프트에 출력 스키마를 지정할 수 없음                                                                                      |
| `session.persistence`         | ✅   | [이어하기 시 MCP 서버](docs/known-limitations/mcp-servers-on-resume.md)                                                                       |
| `session.list`                | ✅   | [디렉터리 범위](docs/known-limitations/session-import-directory-scope.md), [인덱스 크기](docs/known-limitations/session-import-index-size.md) |
| `session.configure`           | ✅   |                                                                                                                                               |
| `session.can_stop_runtime`    | ❌   | 미구현: Paseo 기본 유휴 정책을 따름                                                                                                           |
| `session.archive`             | ❌   | ZCode 미지원: V4에 보관(archive) 명령이 없음                                                                                                  |
| `session.unarchive`           | ❌   | ZCode 미지원: V4에 보관(archive) 명령이 없음                                                                                                  |
| `session.launch_wrap`         | ❌   | 미구현                                                                                                                                        |
| `session.metrics`             | ❌   | 미구현: 컨텍스트 사용량은 `session.usage`로 보고함                                                                                            |
| `session.revert.files`        | ❌   | 미구현: ZCode에 `applyFileRewind` 명령이 있음                                                                                                 |
| `session.revert.conversation` | ❌   | 미구현: ZCode는 메시지를 편집할 때만 기록을 잘라냄(`editUserQuery`)                                                                           |
| `session.revert.both`         | ❌   | 미구현                                                                                                                                        |
| `session.subsession`          | ❌   | 미구현: 서브에이전트는 부모 타임라인에 도구 호출로 표시됨                                                                                     |
| `permission`                  | ✅   |                                                                                                                                               |
| `permission.tool_policy`      | ✅   |                                                                                                                                               |
| `request.cancel`              | ❌   | 미구현                                                                                                                                        |
| `timeline.plugin`             | ❌   | 미구현                                                                                                                                        |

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
