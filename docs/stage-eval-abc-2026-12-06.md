# A/B/C 재실측 (2026-12-06): 순수 Pi / orche direct / orche single(advisor off), 최신 트리

요청: "최신 트리 기준 A/B/C 재실측". 2026-11-12 평가(`docs/stage-eval.md`)의 하네스 `experiments/stage-eval/`를 그대로 써서
현재 `orche/` HEAD와 설치된 Pi로 A·B·C만 다시 쟀다(D advisor·이미지 phase는 돌리지 않음). 결과 디렉터리 `results/stage-eval/abc-2026-12-06/`.
비용은 사용자 카탈로그(`~/.pi/agent/cliproxyapi-models.json`) 단가의 추정치이며 구독 청구액이 아니다. 성공은 **primary success** =
terminal `done` ∧ 독립 grader 통과 ∧ 기존 테스트 무결성 위반 없음(2026-11-12와 같은 정의).

## 1. 결론

- **성공률**: A 순수 Pi 15/24, B direct 10/24, C single 9/24. 과제 쌍 bootstrap에서 A→B −20.8pp [−41.7, −4.2], A→C −25.0pp
  [−50.0, −4.2]로 CI가 0을 넘지 않는다. 다만 차이를 만든 과제는 각각 3개뿐이다(나음/나쁨 0/3, sign test p = 0.25). B→C −4.2pp [−37.5, 25.0]는 구별되지 않는다.
- **비용**: 성공당 A $0.72, B $1.19, C $2.88. run당 비용 비율 A→B 1.10(Δ +$0.04/run, CI [−0.08, 0.16]), A→C 2.39
  (Δ +$0.63/run, CI [0.42, 0.88]), B→C 2.18(Δ +$0.59/run, CI [0.40, 0.78]).
- **이번 측정에서 orche의 성공률 이득은 보이지 않았다.** single(C)은 A보다 run당 2.4배 비싸다. 2026-11-12에도 2.26배였다.
  direct(B)는 A와 비용이 비슷하다(1.10배). 성공률은 2026-11-12에 A보다 +8.3pp였는데 이번에는 −20.8pp다. 이 차이의 절반 이상은
  B의 d8 run 두 개가 120분 guard에 걸린 데서 나왔다(§4). 그 두 run을 성공으로 쳐도 B는 12/24로 A 15/24보다 낮다.
- 두 측정 사이에 Pi, 제품 revision, provider 전송 방식, SWE 의존성 버전이 모두 바뀌었다(§3). 날짜 간 차이를 제품 변화 하나의 효과로 볼 수 없다.
  공정한 비교는 같은 날짜 안의 A/B/C 비교다.

## 2. 설계 (같은 날, 같은 조건의 3 arm)

| 항목 | 값 |
|---|---|
| 제품 revision | `orche` HEAD `3c709542d427cb1e5da80084719021530980c393`, 작업 트리 clean(dirty 없음, `product.diff` 0바이트), runtime `latest-2026-12-06`, digest `33cd1de217c1…` (`results/stage-eval/abc-2026-12-06/runtimes/latest-2026-12-06/REVISION.json`) |
| Pi | `/home/arthur/.bun/bin/pi` 1.8.0 (72 run 모두 `meta.piVersion` = 1.8.0), node v24.21.0 |
| 모델 | `cliproxyapi/claude-opus-5-5`, thinking high (main·worker 모두). `experiments/stage-eval/protocol.ts:16,21`. 모델 요청 1,611개 모두 model `claude-opus-5-5`, effort `high`, HTTP 200, `message_stop`이다. 하네스 unexpected 0건, usage 누락 0건 |
| provider | `cliproxyapi` submodule `189ea03` 번들(`pi-cliproxyapi-provider` 0.16.33), Anthropic Messages `/v1/messages`, run별 logging proxy |
| A pure | `--no-extensions --no-skills --no-prompt-templates --no-mcp --no-context-files --no-approve` + provider 번들만. wire log에 보이는 도구는 read, bash, edit, write이고 orche marker는 0건 |
| B direct | 같은 플래그에 frozen runtime과 `mainMode: "direct"`를 더했다. 도구는 orche 도구 10종 |
| C single | 같은 플래그에 `mainMode: "single"`, `single.advisor: false`를 더했다. 24 run 모두 main이 `orche_task` 하나를 worker 하나에 넘겼다. task는 모두 `done`이었고 split은 `none`, compaction 0회, advisor 기록 0건이었다 |
| 의도한 차이 | orche arm만 Bash safety review(Jev) 자격 증명을 받는다(2026-11-12와 같음). Jev 호출은 proxy를 거치지 않아 비용에 들어가지 않는다 |
| 과제 | 2026-11-12와 같은 8개: suite 2(d8-build-graph, d1-transactional-outbox) + SWE 6(sqlfluff-7615, docstub-123, tox-3904, pypa/build-1027, mtplx-21, stravalib-709). 과제당 3회 |
| 프롬프트 | 과제별로 세 arm의 `prompt.txt` md5가 하나다. 고정 무인 clarification policy(`protocol.ts:81-84`) |
| 일정 | `experiments/stage-eval/plans/abc-2026-12-06.json`: 단일 phase `abc`, seed `stage-eval-abc-2026-12-06`. 회차 순서로 돌리고, (과제, 회차) 블록 안의 arm 순서는 무작위다. 동시성 8(2026-11-12와 같음), admission $150, maxRuns 96 |
| 채점 | 숨은 테스트 + 기존 테스트 + 무결성 검사(`experiments/ultra-ab/env.ts` grader). grader error 0건 |

환경: SWE venv는 수정하지 않은 `experiments/stage-eval/envbuild.ts`로 저장소 밖 scratch에 새로 만들었다(Python 3.14.4).
저장소에는 원본 cache `results/advisor-reviewer/cache/swe`와 `get-pip.py`가 더 이상 없어서 `STAGE_EVAL_REPO`를 scratch mirror로 지정했다.
mirror 구성은 다음과 같다.
- `fixtures/`는 저장소를 가리키는 symlink다.
- source는 2026-11-12 baseline sweCache의 `src` 사본이다.
- `get-pip.py`는 2026-12-06에 bootstrap.pypa.io에서 받았다.

source digest 6개는 모두 2026-11-12와 같다. 의존성은 PyPI의 최신 patch/minor 버전으로 바뀌었다(예: coverage 7.17.2→7.18.0,
packaging 26.3→26.4, tox 4.67.13→4.67.21, pydantic 2.14.3→2.14.4. pytest 9.2.0은 같음). 전체 목록은 `env-build.json`에 있다.
`experiments/ultra-ab/validate.ts`로 8과제를 모두 검증했고 결과는 `VALIDATION OK`, `ok: true`, 8개 항목이다. 시작 상태는 실패하고,
정답은 통과하고, 변조는 탐지되고, wrapper는 수정된 workspace를 import한다(`env-validation.json`).

사전 smoke: stravalib 과제로 A/B/C를 1회씩 돌렸다(`plans/abc-2026-12-06-smoke.json`, `results/stage-eval/abc-2026-12-06-smoke/`, $0.75).
세 arm 모두 primary 통과했다. 같은 frozen digest를 썼고 하네스 수정은 필요 없었다. smoke run은 본 집계에 넣지 않았다.

## 3. 2026-11-12 기준선과 달라진 것

| 항목 | 2026-11-12 (`results/stage-eval/main`) | 2026-12-06 (이번) |
|---|---|---|
| Pi | 1.5.2 | 1.8.0 |
| 제품 | HEAD `51e7e936` (baseline runtime, digest `1c386fc4…`) | HEAD `3c709542`: 이후 40개 커밋. #2 이미지 일괄 정리와 #6 출력 축소 포함(#5·#7은 실험 후 제거되어 없음). 그 밖에 CPA Claude worker의 Anthropic Messages 경로, decision-linked compaction, mainCache, cache-safe effort, worker retry 상속 등. digest `33cd1de2…` |
| 모델/effort | claude-opus-5-5 / high | 같음 |
| 전송 | Responses `/backend-api/codex/responses`. cache write를 따로 보고하지 않아 uncached에 들어가고 input 단가로 계산됨 | Anthropic Messages `/v1/messages`. cache write를 따로 보고하고 catalog cacheWrite 단가($5/M)로 계산 |
| 단가 (opus-5-5 $/M) | input 4, output 20, cacheRead 0.2 | 같음 + cacheWrite 5 |
| reasoning 토큰 | 따로 보고됨 | 보고되지 않음(output에 포함됨). 표에서는 0 |
| 역할별 비용 | session key로 main/worker 구분 | Claude 요청에 session key가 없어 전부 `other`. C는 transcript로 역할을 나눔(§4) |
| SWE 의존성 | 2026-11-12 PyPI | 2026-12-06 PyPI (source는 같음) |
| 동시 실행 | A/B/C/D 96 run, 동시성 8 | A/B/C 72 run, 동시성 8 |

`analyze.ts`의 uncached와 cache hit은 전송 방식에 따라 정의가 달라진다. 이번 측정에서 uncached는 cache write를 빼서 거의 0이고, cache hit은 1.000이다.
그래서 날짜 간 비교에는 `results/stage-eval/abc-2026-12-06/comparable-metrics.py`로 다시 계산한 전송 중립 지표를 쓴다.
- fresh = input − cached (cache write 포함)
- cache hit = cached / 전체 prompt
- 비용은 cache write를 input 단가로 계산한 값을 함께 둔다.

## 4. 결과 (`results/stage-eval/abc-2026-12-06/summary.md`, `summary.json`)

| arm | runs | 성공 | grade 통과 | terminal | 비용 $ | $/성공 | fresh/성공 | cached/성공 | output/성공 | wall 평균/중앙 s | wall/성공 s | req/run | cache hit(전체 prompt) | 무결성 위반 run |
|---|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| A 순수 Pi | 24 | 15 | 15 | done 24 | 10.85 | 0.724 | 44k | 631k | 19k | 208 / 173 | 333 | 16.6 | 0.934 | 0 |
| B direct | 24 | 10 | 10 | done 22, harness-timeout 2 | 11.89 | 1.189 | 72k | 1,400k | 27k | 844 / 236 | 2,025 | 19.5 | 0.951 | 0 |
| C single | 24 | 9 | 13 | done 24 | 25.94 | 2.883 | 167k | 3,474k | 68k | 387 / 409 | 1,033 | 31.0 | 0.954 | 4 |

- `analyze.ts` 정의(cache write 제외)의 uncached/성공은 A 53, B 94, C 166 tokens이고, cache hit은 세 arm 모두 1.000이다. cache write
  토큰은 A 665k, B 722k, C 1,498k다. cache write를 input 단가로 계산하면(2026-11-12 방식) 비용은 A $10.19, B $11.17, C $24.45,
  성공당 $0.68 / $1.12 / $2.72다.
- C의 역할 분리(transcript 기준): main 60 요청(run당 2.5), worker 685 요청. Pi transcript 단가로 보면 main은 C 비용의 약 13%다.
- infra 재시도, interrupted, 보존된 kept attempt는 모두 0건이다. 72 단위가 모두 완료됐다(`manifest-abc.json`: completed 72, arm별 24, 과제·arm별 3).
- **B의 harness-timeout 2건**(d8-build-graph B r2·r3)
  - 경위: agent가 `git stash push src`로 원래 코드를 되돌리고 `npm test`를 돌렸다. 원래 코드의 테스트가 끝나지 않았고(`node --test`가 CPU 96%로 70분 넘게 실행),
    120분 guard(`LIMITS.piGuardMs`, 모든 arm 동일)가 process group을 끝냈다.
  - 끝난 시점의 workspace는 stash 상태였다. 그래서 `final.diff`에는 테스트 파일 변경만 남았고 숨은 테스트는 실패했다.
  - 원인 판단: orche bash는 Pi bash의 timeout 의미를 그대로 쓴다(`src/tools/bash.ts:18`). 따라서 B 도구의 결함이 아니라 agent 행동과
    기본 timeout이 없는 점이 겹친 결과로 본다.
  - 영향: 이 두 run 때문에 B의 wall 평균이 844 s로 올라갔다. 중앙값은 236 s다.
- 무결성 위반 4건은 모두 C이고, 기존 테스트 파일을 고친 경우다(pypa/build 3, tox 1). 2026-11-12 C(3건)와 같은 패턴이며 A·B에는 없다.
- leak audit: 도구 호출에서 걸린 문자열은 소스와 문서의 `github.com` URL, task_plan note의 "pip install" 문구뿐이다.
  숨은 테스트, fixtures, results, 다른 run에 접근한 흔적은 없다.
- Bash review가 "no"로 답한 횟수: B 2회, C 1회(`extra-metrics.json`).

과제 쌍 비교(Y−X, 과제 단위 bootstrap 10,000회, primary run만):

| X → Y | Δ 성공 [95% CI] | 나음/나쁨 과제 | sign p | Δ 비용 $/run [CI] | 비용 비율 | Δ wall s/run [CI] |
|---|---|---|---:|---|---:|---|
| A → B | −20.8pp [−41.7, −4.2] | 0/3 | 0.25 | +0.043 [−0.078, 0.161] | 1.10 | +635 [−27, 1804] |
| A → C | −25.0pp [−50.0, −4.2] | 0/3 | 0.25 | +0.629 [0.416, 0.882] | 2.39 | +179 [115, 259] |
| B → C | −4.2pp [−37.5, 25.0] | 2/2 | 1.00 | +0.585 [0.403, 0.778] | 2.18 | −456 [−1625, 220] |

과제가 8개이고 차이가 0이 아닌 과제는 3–4개뿐이다. 이 조건에서 percentile bootstrap CI는 낙관적이다(좁게 나온다). sign test로는 어떤 비교도 유의하지 않다.

과제별(`P` 성공, `f` 실패, `g` grade 통과지만 primary 아님. 괄호 안은 2026-11-12):

| task | A | B | C |
|---|---|---|---|
| d1-transactional-outbox | fff (fff) | fff (fff) | fff (fff) |
| d8-build-graph | PPP (PPf) | Pff (PPP), r2·r3 harness-timeout | PPP (fPP) |
| pypa__build-1027 | PPP (PPP) | PPP (PPP) | ggg (gPg) |
| scientific-python__docstub-123 | fff (fff) | fff (fff) | fff (fff) |
| sqlfluff__sqlfluff-7615 | fPf (fff) | fff (fff) | fPf (PPf) |
| stravalib__stravalib-709_interface | PPP (PPP) | PPP (PPP) | PPP (PPP) |
| tox-dev__tox-3904 | PPP (PPP) | PPP (PPP) | PgP (fgP) |
| youssofal__mtplx-21 | fPP (fff) | fff (fPf) | fff (ffP) |

## 5. 2026-11-12 기준선과 직접 비교

| 지표 | A 11-12 → 12-06 | B 11-12 → 12-06 | C 11-12 → 12-06 |
|---|---|---|---|
| 성공 / 24 | 11 → 15 | 13 → 10 | 10 → 9 |
| grade 통과 / 24 | 11 → 15 | 13 → 10 | 13 → 13 |
| 무결성 위반 run | 0 → 0 | 0 → 0 | 3 → 4 |
| 비용 $ (catalog) | 9.41 → 10.85 | 9.91 → 11.89 | 21.25 → 25.94 |
| 비용 $ (cache write = input 단가) | 9.41 → 10.19 | 9.91 → 11.17 | 21.25 → 24.45 |
| $/성공 (catalog) | 0.855 → 0.724 | 0.762 → 1.189 | 2.125 → 2.883 |
| $/성공 (cache write = input 단가) | 0.855 → 0.679 | 0.762 → 1.117 | 2.125 → 2.716 |
| fresh(=uncached+write)/성공 | 56k → 44k | 51k → 72k | 145k → 167k |
| cached/성공 | 855k → 631k | 971k → 1,400k | 2,633k → 3,474k |
| output/성공 | 23k → 19k | 18k → 27k | 51k → 68k |
| cache hit (전체 prompt) | 0.938 → 0.934 | 0.950 → 0.951 | 0.948 → 0.954 |
| req/run | 16.0 → 16.6 | 18.1 → 19.5 | 28.7 → 31.0 |
| wall/성공 s | 518 → 333 | 494 → 2,025 | 989 → 1,033 |

| 쌍 | 2026-11-12 Δ 성공 [CI] / 비용 비율 | 2026-12-06 Δ 성공 [CI] / 비용 비율 |
|---|---|---|
| A → B | +8.3pp [0.0, 20.8] / 1.05 | −20.8pp [−41.7, −4.2] / 1.10 |
| A → C | −4.2pp [−33.3, 25.0] / 2.26 | −25.0pp [−50.0, −4.2] / 2.39 |
| B → C | −12.5pp [−37.5, 16.7] / 2.14 | −4.2pp [−37.5, 25.0] / 2.18 |

2026-11-12의 B→C는 기존 run을 같은 `analyze.ts`로 다시 집계한 값이다(`baseline-2026-11-12-recomputed.md`). A→B와 A→C 값은 `docs/stage-eval.md` §4와 같다.

해석:
- 두 날짜에서 일관된 것은 비용 구조다. single은 순수 Pi보다 run당 2.3–2.4배, direct는 1.05–1.10배 비싸다. 두 날짜 모두 C는 기존 테스트 파일을
  고쳐서 pypa/build와 tox의 primary를 잃었다.
- 성공률 순위는 날짜에 따라 바뀌었다. A는 d8·sqlfluff·mtplx에서 올랐고, B는 d8(timeout 2)·mtplx에서 내렸다. 바뀐 과제는 모두 기준선에서도
  회차마다 결과가 갈리던 비천장 과제다. 과제당 3회로는 이 변동이 제품, Pi, 전송, 의존성 중 어느 변화에서 왔는지 가를 수 없다.
- 비용은 cache write 단가 차이(arm당 +$0.66–1.49)를 빼고 비교해야 한다. 그렇게 해도 C의 비용은 15% 늘었고 성공당 비용도 늘었다.

## 6. 한계

- 표본은 8과제 × 3회다. d1·docstub은 모든 arm이 실패했고 stravalib은 모든 arm이 성공했으므로, 판별력 있는 과제는 5개다.
- 날짜 간 비교에는 여러 변화가 섞여 있다: Pi 1.5.2→1.8.0, 제품 revision, provider 전송(Responses→Messages)과 cache write 회계, SWE 의존성 버전, provider 부하.
- Bash review(Jev)의 비용과 지연은 proxy 밖이라 측정하지 않았다. reasoning 토큰은 따로 보고되지 않는다.
- B의 timeout 2건은 한 과제(d8)에서 같은 행동이 반복된 결과다. 120분 guard는 2026-11-12와 같다.

## 7. 실행 기록과 재현

| phase | 단위 | 비용 $ | 비고 |
|---|---:|---:|---|
| smoke | 3 | 0.75 | stravalib × A/B/C, 모두 primary 통과 |
| abc | 72 | 48.69 | 2026-12-06T10:15:34Z–12:45:10Z, infra 재시도 0, harness-timeout 2(B) |
| 합계 | | 49.44 | Jev 호출은 미측정 |

```
# 저장소 cache가 없으므로 scratch mirror 사용: <mirror>/fixtures -> orche/fixtures, <mirror>/results/advisor-reviewer/cache/swe/{<id>/src, get-pip.py}
STAGE_EVAL_REPO=<mirror>/ npx tsx experiments/stage-eval/envbuild.ts <cache> <6 SWE ids>
ADVISOR_BENCH_SWE_CACHE=<cache> TMPDIR=<scratch> npx tsx experiments/ultra-ab/validate.ts results/stage-eval/abc-2026-12-06/env-validation.json <8 ids>
npx tsx experiments/stage-eval/driver.ts freeze results/stage-eval/abc-2026-12-06 latest-2026-12-06
npx tsx experiments/stage-eval/driver.ts run experiments/stage-eval/plans/abc-2026-12-06.json
npx tsx experiments/stage-eval/analyze.ts results/stage-eval/abc-2026-12-06 --pairs A:B,A:C,B:C --out results/stage-eval/abc-2026-12-06/summary.json --md results/stage-eval/abc-2026-12-06/summary.md
python3 experiments/stage-eval/extra-metrics.py results/stage-eval/abc-2026-12-06 > results/stage-eval/abc-2026-12-06/extra-metrics.json
python3 results/stage-eval/abc-2026-12-06/comparable-metrics.py results/stage-eval/abc-2026-12-06 A B C
python3 results/stage-eval/abc-2026-12-06/comparable-metrics.py results/stage-eval/main A B C --exclude-tasks img-console-recording
```

하네스 코드(`experiments/stage-eval/*.ts`, `proxy.mjs`, `experiments/ultra-ab/*`)와 `src/`는 바꾸지 않았다. 추가한 것은 plan 두 개
(`experiments/stage-eval/plans/abc-2026-12-06.json`, `abc-2026-12-06-smoke.json`)뿐이다. 결과 디렉터리의 `comparable-metrics.py`는
분석 전용 스크립트이며 run 실행에는 쓰이지 않는다.

---

## 추가: FreeHand(F) 측정 (2026-12-06, 별도 기록)

위 수치는 그대로 두었다. 같은 8과제 × 3회 조건에서 `microsoft/FreeHand`(commit `bc47bf8c`, 0.1.3)를 arm F로 측정한 결과는
`docs/stage-eval-freehand-2026-12-06.md`와 `results/stage-eval/freehand-2026-12-06/`에 있다. 요약: 성공 F 11/24, 성공당 $0.80.
run당 비용 비율은 A→F 0.81, B→F 0.74, C→F 0.34이고, A→F 성공률 차이는 −16.7pp [−33.3, 0.0]로 구별되지 않는다.

## 추가: 새 direct(D) 측정 (2026-12-07, 별도 기록)

위 수치는 그대로 두었다. lean direct·기본 bash timeout·main 오케스트레이터(orche `764cab86`)를 arm D로 같은 8과제 × 3회 조건에서
측정한 결과는 `docs/stage-eval-direct-lean-2026-12-07.md`와 `results/stage-eval/direct-lean-2026-12-07/`에 있다. 요약: 성공 D 14/24,
성공당 $0.729. B→D +16.7pp [0.0, 41.7], run당 비용 비율 B→D 0.86, wall 비율 0.22; A→D −4.2pp [−12.5, 0.0].
