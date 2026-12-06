# FreeHand 실측 (2026-12-06): microsoft/FreeHand(F)와 A/B/C 비교

요청: "freehand 측정". 실제 `microsoft/FreeHand` CLI를 arm `F`로 두고, `abc-2026-12-06`(`docs/stage-eval-abc-2026-12-06.md`)과 같은
8과제 × 3회, 같은 프롬프트·모델·effort·proxy·SWE 환경·grader·120분 guard·동시성 8로 측정했다. 결과 디렉터리는
`results/stage-eval/freehand-2026-12-06/`이다. 비용은 사용자 카탈로그 단가 기준 추정치이고 구독 청구액이 아니다. 성공은 A/B/C와 같은
**primary success** = terminal `done` ∧ 독립 grader 통과 ∧ 기존 테스트 무결성 위반 없음이다. F의 terminal `done`은 FreeHand 자체 결과
status가 `done`일 때만 인정했다.

## 1. 결론

- **성공률**: F 11/24. A 순수 Pi 15/24, B direct 10/24, C single 9/24와 비교된다.
  - A→F는 −16.7pp [−33.3, 0.0]이다. 3과제에서 F가 나빴고 나은 과제는 없었다(sign p = 0.25).
  - B→F +4.2pp [0, 12.5], C→F +8.3pp [−16.7, 37.5]는 모두 구별되지 않는다.
- **비용**: F는 네 arm 중 가장 싸다. 총 $8.75, 성공당 $0.80이다(A $0.72, B $1.19, C $2.88).
  - run당 비용 비율은 A→F 0.81, B→F 0.74, C→F 0.34다. 세 비교 모두 CI가 0 아래에 있다.
  - 다만 성공당 비용은 A가 F보다 낮다($0.72 < $0.80). 성공률이 높기 때문이다.
- **시간과 요청 수**: F는 가장 빠르고 요청도 가장 적다. wall 평균 155 s(A 208, B 844, C 387), run당 요청 12.6회(A 16.6, B 19.5, C 31.0)다.
  단, F는 다른 시간대에 단독으로 실행했다(§6).
- **요약**: 이번 표본에서 F는 비용·시간 효율이 가장 좋다. 성공률은 순수 Pi보다 낮은 쪽으로 기울었지만 통계적으로 구별되지 않는다.
  orche direct/single과는 성공률이 비슷하면서 비용이 26–66% 적다.

## 2. 설계

| 항목 | F (이번) | A/B/C (`abc-2026-12-06`) |
|---|---|---|
| 하네스 | `microsoft/FreeHand` commit `bc47bf8c2076d6e1764adf083a0918fa6154892c`(v0.1.3-1, 2026-12-06), `freehand 0.1.3`, Python 3.12.15(`uv sync --frozen`), anthropic SDK 1.13.0. 설치 위치는 worker scratch | Pi 1.8.0 (+ orche `3c709542`) |
| 시스템 프롬프트·도구 | FreeHand 고유 `prompt.md`(sha256 `aea7a9a8…`), 도구는 `bash` 하나, bash 기본 timeout 120 s(모델이 `timeout_s`로 바꿀 수 있음) | Pi 기본 프롬프트·도구(A), orche 도구(B/C) |
| 문맥 관리 | 자동 compaction off(기본값). transcript 편집은 모델 재량 | Pi/orche 기본값 |
| 확장 요소 | 새 `FREEHAND_HOME`(config.json만 있음): skills·MCP·hooks·AGENTS.md 없음. headless는 폴더를 trust하지 않으므로 project 지침도 없음 | `--no-extensions --no-skills --no-prompt-templates --no-mcp --no-context-files` |
| 연결 | `provider: anthropic`, `api_base` = run별 logging proxy origin, key는 사용자 CLIProxyAPI key(`FREEHAND_STAGE_EVAL_KEY`) | 같은 proxy·upstream, cliproxyapi provider |
| 모델/effort | `claude-opus-5-5`, `reasoning_effort: high`(`--model`·`--effort`로도 지정). 요청은 adaptive thinking + `output_config.effort: high`, max_tokens 128000 | `claude-opus-5-5`, thinking high |
| 실행 | `freehand --model claude-opus-5-5 --effort high -p <prompt> --json`, cwd = 과제 workspace | `pi --mode json ... <prompt>` |
| 프롬프트 | `protocol.ts userPrompt`를 그대로 사용. 24 run 모두 `prompt.txt` md5가 같은 과제·회차 A/B/C와 일치. FreeHand가 첫 메시지 앞에 환경 블록(cwd·OS·date·git root)을 자동으로 붙이고, 그 뒤에 프롬프트 전문이 그대로 들어감(`meta.freehand.promptVerbatim` 24/24) | 같음 |
| SWE 환경 | `abc-2026-12-06`의 검증된 venv cache를 재사용. `BUILD.json` 동일, 설치 배포판 목록 동일(`env-reuse.json`). `validate.ts` 8과제 통과(`env-validation.json`). wrapper `python`/`pytest`/`pip`가 FreeHand의 `bash -lc`에서 그대로 잡힘을 실측 | 같은 cache |
| guard·재시도 | 120분 process-group guard, infra 재시도 1회(사용 안 됨). FreeHand는 bash 명령마다 새 session을 만든다. 그래서 CLI가 끝난 뒤 run 표지 변수를 가진 남은 process를 모두 종료(`killMarked`). 24 run 모두 남은 process 0개 | 같은 guard |
| 일정 | plan `experiments/stage-eval/plans/freehand-2026-12-06.json`, 과제 순서·r1–r3 동일, 동시성 8, F 단독 24 단위 | 72 단위(A/B/C 섞어서), 동시성 8 |
| 채점 | 같은 독립 grader + 무결성 검사 | 같음 |

사전 smoke: stravalib F 1회를 별도 디렉터리에서 실행했다(`results/stage-eval/freehand-2026-12-06-smoke/`).
- 결과: done, grade 통과, primary 통과, 요청 4회, $0.092.
- wire 4행 모두 `POST /v1/messages?beta=true`, model `claude-opus-5-5`(응답 model 같음), effort `high`, tools `[bash]`, HTTP 200, `message_stop`이었고 usage가 완전했다.
- wire 합계(input 26,677 / cached 17,268 / cache write 9,402 / output 2,087)가 FreeHand 자체 result usage와 정확히 같았다.
- smoke run은 본 집계에 넣지 않았다.

별도 probe(scratch)에서 두 가지를 실측했다.
- SWE wrapper가 `bash -lc` 아래에서 먼저 잡힌다.
- `nohup`으로 띄운 분리 job이 CLI 종료 뒤 `killMarked`로 정리된다.

## 3. 결과 (`results/stage-eval/freehand-2026-12-06/summary.md`, `summary.json`)

| arm | runs | 성공 | grade 통과 | terminal | 비용 $ | $/성공 | 비용 $ (cache write = input 단가) | $/성공 (같은 기준) | fresh/성공 | cached/성공 | output/성공 | cache hit(전체 prompt) | wall 평균/중앙 s | wall/성공 s | req/run | 무결성 위반 run |
|---|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| A 순수 Pi | 24 | 15 | 15 | done 24 | 10.85 | 0.724 | 10.19 | 0.679 | 44k | 631k | 19k | 0.934 | 208 / 173 | 333 | 16.6 | 0 |
| B orche direct | 24 | 10 | 10 | done 22, harness-timeout 2 | 11.89 | 1.189 | 11.17 | 1.117 | 72k | 1,400k | 27k | 0.951 | 844 / 236 | 2,025 | 19.5 | 0 |
| C orche single | 24 | 9 | 13 | done 24 | 25.94 | 2.883 | 24.45 | 2.716 | 167k | 3,474k | 68k | 0.954 | 387 / 409 | 1,033 | 31.0 | 4 |
| **F FreeHand** | 24 | **11** | 11 | done 24 | **8.75** | 0.796 | 8.16 | 0.742 | 54k | 546k | 21k | 0.910 | **155 / 164** | 338 | **12.6** | 0 |

- 지표 정의: fresh = input − cached(cache write 포함), cache hit = cached / 전체 prompt input(`comparable-metrics.py`).
  `analyze.ts`의 uncached(cache write 제외)는 네 arm 모두 0k이고 cache hit은 1.000이다(Anthropic Messages 전송 특성, abc 문서 §3).
  F의 cache write는 590k tokens(A 665k, B 722k, C 1,498k)다.
- F는 kept attempt·infra 재시도·interrupted가 모두 0이다. A/B/C도 0이므로, kept attempt를 포함한 총비용 비율과 primary run 기준 비율이 같다.
- F 24 run의 wire POST 303건이 모두 model `claude-opus-5-5`, effort `high`, tools `[bash]`, HTTP 200, `message_stop`, usage 완전이었다. F 전용 엄격 검사에서 위반 0건이다.
  run마다 wire usage 합계(input·cached·cache write·output·요청 수)가 FreeHand 자체 result usage와 같았다.
- leak audit hit 7건은 모두 소스나 테스트 데이터 안의 `github.com` URL이다(pypa/build 의존성 URL 예시, sqlfluff issue 링크).
  숨은 테스트, fixtures, results에 접근한 흔적은 없다.

과제 쌍 비교(Y−X, 과제 단위 bootstrap 10,000회, primary run만):

| X → Y | Δ 성공 [95% CI] | 나음/나쁨 과제 | sign p | Δ 비용 $/run [CI] | 비용 비율 | Δ wall s/run [CI] | wall 비율 |
|---|---|---|---:|---|---:|---|---:|
| A → F | −16.7pp [−33.3, 0.0] | 0/3 | 0.25 | −0.088 [−0.136, −0.045] | 0.81 | −54 [−112, −5] | 0.74 |
| B → F | +4.2pp [0.0, 12.5] | 1/0 | 1.00 | −0.131 [−0.210, −0.054] | 0.74 | −689 [−1830, −48] | 0.18 |
| C → F | +8.3pp [−16.7, 37.5] | 2/2 | 1.00 | −0.716 [−0.956, −0.493] | 0.34 | −233 [−326, −143] | 0.40 |
| A → B (참고) | −20.8pp [−41.7, −4.2] | 0/3 | 0.25 | +0.043 [−0.078, 0.161] | 1.10 | +635 [−27, 1804] | 4.05 |
| A → C (참고) | −25.0pp [−50.0, −4.2] | 0/3 | 0.25 | +0.629 [0.416, 0.882] | 2.39 | +179 [115, 259] | 1.86 |
| B → C (참고) | −4.2pp [−37.5, 25.0] | 2/2 | 1.00 | +0.585 [0.403, 0.778] | 2.18 | −456 [−1625, 220] | 0.46 |

과제가 8개이고 차이가 0이 아닌 과제는 1–4개뿐이다. 그래서 percentile bootstrap CI는 낙관적(좁게 나옴)이다. sign test로는 어떤 비교도 유의하지 않다.

과제별(`P` 성공, `f` 실패, `g` grade 통과지만 primary 아님. r1 r2 r3 순서):

| task | A | B | C | F |
|---|---|---|---|---|
| d1-transactional-outbox | fff | fff | fff | fff |
| d8-build-graph | PPP | Pff | PPP | PfP |
| pypa__build-1027 | PPP | PPP | ggg | PPP |
| scientific-python__docstub-123 | fff | fff | fff | fff |
| sqlfluff__sqlfluff-7615 | fPf | fff | fPf | fff |
| stravalib__stravalib-709_interface | PPP | PPP | PPP | PPP |
| tox-dev__tox-3904 | PPP | PPP | PgP | PPP |
| youssofal__mtplx-21 | fPP | fff | fff | fff |

A와 F의 차이는 d8 r2, sqlfluff r2, mtplx r2·r3 네 run(세 과제)에서 났다.

## 4. F 실패 run 점검

| run | 실패한 check | 관찰 |
|---|---|---|
| d1 r1–r3 | hidden tests (6/8, lease fencing 등) | 요청 5–6회로 짧게 끝냈다. visible test는 통과했다. 모든 arm이 실패한 과제다 |
| d8 r2 | hidden tests 8/9 | 모델이 새 테스트를 원래 코드에 돌렸고, 그 테스트가 멈췄다. FreeHand 기본 bash timeout 120 s가 명령을 끊어서 계속 진행했다(r1도 같은 kill 뒤 성공). B는 같은 행동에서 120분 guard에 걸렸다. 실패 원인은 숨은 테스트 1건이다 |
| docstub r1–r3 | fail-to-pass(r1·r2) / pass-to-pass(r3) | 모든 arm이 실패한 과제다 |
| sqlfluff r1–r3 | fail-to-pass `test__templater_param_style[colon_double_colon_cast]` | 세 run 모두 RF03 규칙 쪽을 고쳤다. 숨은 테스트는 placeholder templater 수정을 요구한다. A·C는 각 1/3 성공했다 |
| mtplx r1–r3 | fail-to-pass(r1·r3) / pass-to-pass(r2) | streaming translator를 수정했지만 숨은 혼합 chunk 테스트에서 실패했다. 최종 답에서 환경의 `mlx` 부재를 언급했다. A는 2/3 성공했다 |

FreeHand 고유 동작:
- transcript 편집 0회. 모델이 자기 문맥을 편집할 수 있는데 24 run 모두 쓰지 않았다. 과제가 짧아(요청 5–29회) 필요가 없었던 것으로 보인다.
- compaction 0회, refusal 0회, retry 0회.
- bash 명령 282회 중 timeout kill 2회(d8 r1·r2, 위 설명), 비0 종료 5회.
- 도구 마찰(tool error)은 없었다.
- FreeHand가 workspace에 파일을 남기지 않았다. `final.diff`에는 과제 변경만 있다.

## 5. 결론 해석

- 같은 모델·effort·프롬프트에서 F는 요청이 적고(A 대비 0.76배) 문맥이 작아서 run당 비용이 A보다 19% 낮다.
  성공 수는 A보다 4 적다(15→11). 차이는 비천장 과제 세 개(d8·sqlfluff·mtplx)에서 났다.
  표본에서는 A의 성공률 우위가 보이지만 통계적으로 구별되지 않는다(sign p 0.25, CI 상한 0.0).
- orche arm과 비교하면 F는 성공률이 같거나 약간 높다(B +1 성공, C +2 성공). 비용은 B보다 26%, C보다 66% 적다.
  orche single(C)이 F보다 나은 조건은 이 표본에서 보이지 않았다.
- F는 120 s 기본 bash timeout 덕분에 d8의 무한 대기 테스트에서 회복했다. B는 같은 상황에서 guard에 걸렸다. 이것은 FreeHand 기본값의 효과다.

## 6. 한계와 차이

- **실행 시점과 부하**: F는 A/B/C(10:15–12:45Z, 72 단위 혼합)보다 약 4시간 뒤(16:27–16:37Z)에 단독 24 단위로 실행했다.
  동시성 8은 같지만 같은 시간대에 섞어서 돌린 것이 아니다. 따라서 provider 부하와 로컬 CPU 경합이 다르다. wall 비교(특히 F의 짧은 wall)는 이 점을 감안해야 한다. 토큰·요청 수·성공은 시간대 영향이 작다.
- **하네스 기본값 차이(의도된 측정 대상)**: 프롬프트 앞 환경 블록, 120 s bash timeout, max_tokens 128000, top-level 자동 cache_control과 breakpoint 배치, 단일 `bash` 도구.
  F의 cache hit(전체 prompt 0.910)이 A(0.934)보다 낮은 것도 이 cache 배치 방식과 짧은 run 때문으로 본다.
- **같은 조건**: 모델 ID·effort `high`(wire 확인), 프롬프트 본문, workspace·wrapper, proxy·upstream, grader·무결성, 120분 guard, infra 재시도 규칙.
- **key 노출**: 두 하네스 모두 CLIProxyAPI key가 모델이 실행하는 명령의 환경에 보인다(FreeHand 기본 shell policy, Pi의 `CLIPROXYAPI_API_KEY`). 보존된 evidence는 redaction 대상이며, 검사 결과 run 디렉터리에 key 문자열은 없다.
- **표본**: 8과제 × 3회다. 판별력 있는 과제는 d8·sqlfluff·mtplx·pypa/build·tox 다섯 개다.
- **FreeHand 버전**: v0.1.3 이후 1 commit(`bc47bf8c`)이다. 사용자 `~/.local`의 freehand 0.1.2는 쓰지 않았다.

## 7. 실행 기록과 재현

| phase | 단위 | 비용 $ | 비고 |
|---|---:|---:|---|
| smoke | 1 | 0.09 | stravalib F, primary 통과 |
| freehand | 24 | 8.75 | 2026-12-06T16:27:23Z–16:37:06Z, infra 재시도 0, interrupted 0, kept 0 |
| probe(scratch, 집계 밖) | 2 | ≈0.04 | 연결 확인, wrapper·분리 job 정리 확인 |

```
F=<scratch>/freehand; git clone https://github.com/microsoft/FreeHand $F/src   # HEAD bc47bf8c
cd $F/src && UV_PROJECT_ENVIRONMENT=$F/venv uv sync --frozen --no-dev --no-editable --python 3.12
npx tsx experiments/stage-eval/driver.ts run experiments/stage-eval/plans/freehand-2026-12-06-smoke.json
npx tsx experiments/stage-eval/driver.ts run experiments/stage-eval/plans/freehand-2026-12-06.json
npx tsx experiments/stage-eval/analyze.ts results/stage-eval/abc-2026-12-06 results/stage-eval/freehand-2026-12-06 --pairs A:F,B:F,C:F,A:B,A:C,B:C --out results/stage-eval/freehand-2026-12-06/summary.json --md results/stage-eval/freehand-2026-12-06/summary.md
python3 results/stage-eval/freehand-2026-12-06/comparable-metrics.py results/stage-eval/freehand-2026-12-06 F
python3 experiments/stage-eval/extra-metrics.py results/stage-eval/freehand-2026-12-06
```

하네스 변경(`src/`는 그대로다):
- 추가: `experiments/stage-eval/freehand.ts`(arm kind `freehand`의 설정·env·엄격 wire 검사·journal 통계·남은 process 정리),
  plan `experiments/stage-eval/plans/freehand-2026-12-06.json`·`freehand-2026-12-06-smoke.json`, 테스트 `test/experiments/stage-eval-freehand.test.ts`.
- 수정:
  - `experiments/stage-eval/protocol.ts`: `Kind`에 `freehand` 추가, `isOrcheKind`, FreeHand의 terminal은 고유 status 기준.
  - `run-one.ts`: `runFreehand` 분기와 FreeHand evidence 수집.
  - `env.ts`: orche config는 orche arm에만 적용.
  - `driver.ts`: plan `freehandBin`을 넘기고 `freehand.ts`를 하네스 freeze 대상에 추가.
- 기존 arm의 실행 경로는 바뀌지 않았다. `abc-2026-12-06`의 결과와 frozen 하네스도 그대로다.
- smoke의 frozen `freehand.ts`는 본 실행본과 주석 한 줄만 다르다.
- `comparable-metrics.py`는 `abc-2026-12-06`의 분석 스크립트를 그대로 복사한 것이다.
