# 새 direct(D) 실측 (2026-12-07): lean direct + 기본 bash timeout + main 오케스트레이터와 A/B/C/F 비교

요청: "실측 검증". orche `764cab86`(lean direct, main 기본 bash timeout 120 s, 모델 주도 context 관리, direct `--profile`/`--effort`,
direct `orche_spawn`)을 새 runtime label `direct-lean-2026-12-07`로 동결하고, arm `D`로 `abc-2026-12-06`
(`docs/stage-eval-abc-2026-12-06.md`)·`freehand-2026-12-06`(`docs/stage-eval-freehand-2026-12-06.md`)과 같은 8과제 × 3회를
같은 프롬프트·모델·effort·proxy·SWE 환경·grader·120분 guard·동시성 8로 측정했다. 결과 디렉터리는
`results/stage-eval/direct-lean-2026-12-07/`(smoke: `results/stage-eval/direct-lean-2026-12-07-smoke/`)이다. 기존 `main/`,
`abc-2026-12-06/`, `freehand-2026-12-06/`은 읽기만 했다. 비용은 사용자 카탈로그 단가 기준 추정치이고 구독 청구액이 아니다.
성공은 A/B/C/F와 같은 **primary success** = terminal `done` ∧ 독립 grader 통과 ∧ 기존 테스트 무결성 위반 없음이다.

## 1. 결론

- **성공률**: D 14/24. A 순수 Pi 15/24, 이전 B(orche direct) 10/24, C(orche single) 9/24, F(FreeHand) 11/24.
  - B→D +16.7pp [0.0, 41.7] (나은 과제 2, 나쁜 과제 0): d8 r2/r3(기본 bash timeout)와 youssofal 2회.
  - A→D −4.2pp [−12.5, 0.0] (sqlfluff 한 회차만 차이), F→D +12.5pp [0.0, 29.2], C→D +20.8pp [−4.2, 50.0].
  - 8과제 표본이라 어느 차이도 sign test에서 유의하지 않다(p ≥ 0.5).
- **비용**: D 총 $10.21, 성공당 $0.729. A $0.724와 거의 같고, B $1.19, C $2.88, F $0.80보다 낮다.
  - run당 비용 비율: A→D 0.94, B→D 0.86, C→D 0.39(CI 전부 0 아래), F→D 1.17(F가 더 쌈).
- **시간**: wall 평균 182 s(A 208, B 844, C 387, F 155), run당 요청 16.0회(A 16.6, B 19.5, C 31.0, F 12.6).
  - wall 비율: A→D 0.87, B→D 0.22, C→D 0.47, F→D 1.18.
- **첫 요청 크기**(wire, 중앙값): D 11.7 KB. B 15.9 KB에서 4.2 KB 줄었고 A 8.8 KB, F 6.8 KB보다는 크다.
  차이의 대부분은 `orche_spawn` schema(압축형)와 direct 규칙 문장이다.
- **원인별 효과**:
  - **기본 bash timeout**: D에서 정확히 2번 발동했다. d8 r2·r3에서 새 테스트를 원래 코드에 돌리는 명령(B를 120분 guard까지
    멈추게 한 패턴)이 120 s에 끊겼고, 두 run 모두 이어서 성공했다(B: `Pff` → D: `PPP`).
  - **Pi 네이티브 edit**: edit 51회 중 거부 0회(B 76회 중 14회, A 55회 중 2회).
  - **orche_spawn**: 호출 0회. 과제가 작아 모델이 나누지 않았고 schema만 비용이 됐다.
  - **context_prune**: 호출 0회, `context_edit` 0개, compaction 0회. 최대 입력은 69k tokens로 notice 수준(한도의 80%)에 한참
    못 미쳐 도구가 선언되지도 않았다(설계대로).
- **요약**: 새 direct는 이번 표본에서 순수 Pi와 성공률·비용이 사실상 같고(14 vs 15, $0.729 vs $0.724), 이전 direct보다
  성공 +4, 비용 −14%, 시간 −78%다. 이전 B의 손실 원인(무한 bash, anchored edit 재시도, 불필요 schema)은 모두 해소됐다.

## 2. 설계

| 항목 | D (이번) | A/B/C (`abc-2026-12-06`), F (`freehand-2026-12-06`) |
|---|---|---|
| 하네스 | Pi 1.8.0 + orche runtime `direct-lean-2026-12-07` (HEAD `764cab86`, dirty 없음, digest `657810ba…`) | Pi 1.8.0 + orche `3c709542`(B/C), FreeHand 0.1.3(F) |
| orche 설정 | `protocol.ts orcheConfig("direct")` 그대로: `mainMode: direct`, `mainCompaction: 0.8`(direct 기본 `model`), `single.maxSubWorkers: 8`(spawn on), `models.orchestrator` thinking `"main"` | B와 같은 orche 설정 |
| 모델 | `--model cliproxyapi/claude-opus-5-5 --thinking high`. direct의 profile tier는 CLI 선택을 유지한다(모델·thinking 각각) | 같음 |
| Pi 설정 | `env.ts` overlay 그대로(Pi auto-compaction은 기본값, A/B/C/F와 같음). 어떤 run도 compaction하지 않았다 | 같음 |
| SWE 환경 | `abc-2026-12-06` venv cache 재사용. BUILD.json 동일, source digest 동일(`env-reuse.json`). `validate.ts` 8과제 `VALIDATION OK`(`env-validation.json`) | 같은 cache |
| 일정 | plan `experiments/stage-eval/plans/direct-lean-2026-12-07.json`, D 단독 24 단위, 동시성 8, infra 재시도 0회 사용 | A/B/C 72 단위, F 24 단위 |

사전 smoke(`plans/direct-lean-2026-12-07-smoke.json`, stravalib D 1회): wire 5요청 모두 HTTP 200, `claude-opus-5-5`, effort
`high`, 도구 `read, bash, edit, write, orche_spawn, grep`(find/ls/ast/diagnostics 없음), `message_stop`, grade 통과($0.11, 33 s).
기본 bash timeout은 모델이 넘긴 원래 인자가 로그에 남으므로(Pi는 `tool_call` 변경 전 인자를 `tool_execution_start`에 기록),
같은 runtime·실제 `pi` CLI·같은 모델로 따로 확인했다(`direct-lean-2026-12-07-smoke/live-bash-timeout-check/`): `bashTimeout` 5 s에서
timeout 없는 `sleep 60`이 `Command timed out after 5 seconds`와 orche의 기본 timeout 안내로 끝났다.

본 실행 24 run 전체 wire 385요청: 모두 HTTP 200, `claude-opus-5-5`, effort `high`, `message_stop`, 같은 6개 도구, wire 이상 0건.

## 3. 결과 (`results/stage-eval/direct-lean-2026-12-07/summary.md`, `summary.json`)

| arm | runs | success | grade pass | terminals | cost $ | $/success | wall mean s | wall/succ s | req/run | integrity viol. |
|---|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|
| A 순수 Pi | 24 | 15 | 15 | done 24 | 10.85 | 0.724 | 208 | 333 | 16.6 | 0 |
| B 이전 orche direct | 24 | 10 | 10 | done 22, harness-timeout 2 | 11.89 | 1.189 | 844 | 2025 | 19.5 | 0 |
| C orche single | 24 | 9 | 13 | done 24 | 25.94 | 2.883 | 387 | 1033 | 31.0 | 4 |
| **D 새 direct** | 24 | **14** | 14 | done 24 | **10.21** | **0.729** | 182 | 312 | 16.0 | **0** |
| F FreeHand | 24 | 11 | 11 | done 24 | 8.75 | 0.796 | 155 | 338 | 12.6 | 0 |

짝지은 과제 단위 비교(Y − X, 과제 8개 bootstrap 10,000회 95% CI, sign test):

| X → Y | Δ success [CI] | 나음/나쁨 | sign p | Δ 비용 $/run [CI] | 비용 비율 | Δ wall s/run [CI] | wall 비율 |
|---|---|---|---:|---|---:|---|---:|
| A → D | −4.2pp [−12.5, 0.0] | 0/1 | 1.000 | −0.027 [−0.083, 0.030] | 0.94 | −26 [−79, 14] | 0.87 |
| B → D | +16.7pp [0.0, 41.7] | 2/0 | 0.500 | −0.070 [−0.144, 0.006] | 0.86 | −662 [−1808, −16] | 0.22 |
| C → D | +20.8pp [−4.2, 50.0] | 3/1 | 0.625 | −0.656 [−0.884, −0.442] | 0.39 | −205 [−289, −126] | 0.47 |
| F → D | +12.5pp [0.0, 29.2] | 2/0 | 0.500 | +0.061 [0.039, 0.084] | 1.17 | +27 [13, 42] | 1.18 |

과제별 회차 결과(`P` 성공, `f` 실패, `g` grader 통과지만 primary 아님):

| 과제 | A | B | C | D | F |
|---|---|---|---|---|---|
| d1-transactional-outbox | fff | fff | fff | fff | fff |
| d8-build-graph | PPP | Pff | PPP | PPP | PfP |
| pypa__build-1027 | PPP | PPP | ggg | PPP | PPP |
| scientific-python__docstub-123 | fff | fff | fff | fff | fff |
| sqlfluff__sqlfluff-7615 | fPf | fff | fPf | fff | fff |
| stravalib__stravalib-709_interface | PPP | PPP | PPP | PPP | PPP |
| tox-dev__tox-3904 | PPP | PPP | PgP | PPP | PPP |
| youssofal__mtplx-21 | fPP | fff | fff | PfP | fff |

전송 중립 지표(`comparable-metrics.json`, 같은 스크립트): 전체 prompt 대비 cache hit A 0.934, B 0.951, C 0.954, F 0.910, D 0.938.
성공당 비용(cache write를 input 단가로 계산) A $0.679, B $1.117, C $2.716, F $0.742, D $0.686. 성공당 fresh(write 포함) token
A 44.4k, B 72.3k, C 166.6k, F 53.7k, D 43.3k.

direct 행동 지표(`direct-metrics.json`, `experiments/stage-eval/direct-lean-metrics.py`):

| 지표 | A | B | C | F | D |
|---|---:|---:|---:|---:|---:|
| 첫 요청 bytes 중앙값 (최소–최대) | 8,764 (6,905–55,370) | 15,943 (14,084–62,549) | 43,571 | 6,824 | 11,713 (9,854–58,319) |
| bash 호출 | 316 | 285 | 4 | — | 290 |
| bash timeout (orche 기본값) | 0 | 0 | 0 | — | 2 (2) |
| edit 호출 / 거부 | 55 / 2 | 76 / 14 | 0 | — | 51 / 0 |
| orche_spawn 호출 / sub-worker | — | — | — | — | 0 / 0 |
| context_prune 호출 / context_edit | — | — | — | — | 0 / 0 |
| compaction | 0 | 0 | 0 | 0 | 0 |
| 요청 수 | 398 | 468 | 745 | 303 | 385 |

F의 bash 호출은 FreeHand 고유 로그 형식이라 이 스크립트로 세지 않았다(`—`). 최대 단일 요청 입력은 D에서 69k tokens(tox r2)였다.

## 4. 해석과 한계

- 표본은 8과제 × 3회다. D와 A의 차이(sqlfluff 1회)는 잡음 범위이고, B→D 개선도 CI 하한이 0이다. "순수 Pi와 동등, 이전
  direct보다 낫다"까지만 말할 수 있다.
- D는 다른 시간대(2026-12-06T18:25–18:37Z = KST 2026-12-07 03:25–03:37, 단독)에 실행됐다. A/B/C는 함께, F는 단독으로 2026-12-06에 실행했다. upstream 지연이
  wall time에 섞일 수 있다.
- `orche_spawn`과 `context_prune`은 이 과제군에서 쓰이지 않았다. 그 효과(병렬 분할, 긴 세션의 문맥 정리)는 이번 측정으로
  판단할 수 없고, 단위·통합 테스트(`test/extension/direct-orchestrator.test.ts`)로만 검증됐다. 그 비용은 첫 요청 약 1.5–2 KB다.
- Pi auto-compaction은 모든 arm에서 Pi 기본값이었다(어떤 run도 compaction하지 않았다). 사용자 일상 설정은
  `compaction.enabled: false`로 바꿨지만, 이번 과제 크기에서는 결과에 영향이 없다.

## 5. 재현

```bash
# runtime 동결 (clean HEAD 764cab86)
npx tsx experiments/stage-eval/driver.ts freeze results/stage-eval/direct-lean-2026-12-07 direct-lean-2026-12-07
# SWE 환경 검증 (abc cache 재사용)
ADVISOR_BENCH_SWE_CACHE=<abc swe-cache> TMPDIR=<scratch> npx tsx experiments/ultra-ab/validate.ts results/stage-eval/direct-lean-2026-12-07/env-validation.json <8 ids>
# smoke, 본 실행
npx tsx experiments/stage-eval/driver.ts run experiments/stage-eval/plans/direct-lean-2026-12-07-smoke.json
npx tsx experiments/stage-eval/driver.ts run experiments/stage-eval/plans/direct-lean-2026-12-07.json
# 분석
npx tsx experiments/stage-eval/analyze.ts results/stage-eval/abc-2026-12-06 results/stage-eval/freehand-2026-12-06 results/stage-eval/direct-lean-2026-12-07 --pairs A:D,B:D,C:D,F:D,A:B,A:F --out results/stage-eval/direct-lean-2026-12-07/summary.json --md results/stage-eval/direct-lean-2026-12-07/summary.md
python3 experiments/stage-eval/direct-lean-metrics.py results/stage-eval/abc-2026-12-06 results/stage-eval/freehand-2026-12-06 results/stage-eval/direct-lean-2026-12-07 > results/stage-eval/direct-lean-2026-12-07/direct-metrics.json
python3 results/stage-eval/direct-lean-2026-12-07/comparable-metrics.py results/stage-eval/direct-lean-2026-12-07 D
```
