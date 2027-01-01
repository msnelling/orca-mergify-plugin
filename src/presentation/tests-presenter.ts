// The tests of a repository, as the panel is told of them.
import type { BacklogView } from '../application/test-backlog.ts'
import { pullRequestKey, pullRequestUrl, type RepositoryRef, repositoryKey } from '../domain/queue.ts'
import { latestChange, latestFailure, type TestFacts } from '../domain/test-facts.ts'
import { readTestName } from '../domain/test-name.ts'
import { flatten } from '../domain/text.ts'
import { isIn, mayLift, mayQuarantine, placeText, type Quarantine, type TestFilter, type TrackedTest } from '../domain/tracked-test.ts'
import type { FactsRow, Figure, FixState, QuarantineRow, TestFigures, TrackedTestRow } from './protocol.ts'
import { cut } from './text.ts'

export type FixOffer = { key: string; canFix: boolean; fix: FixState }

const MESSAGE_LINES = 6
const MESSAGE_LIMIT = 400

/** Whether the plan of the repository is known not to include quarantine. */
export function lacksQuarantine({ availability, quarantineProblem }: BacklogView): boolean {
  return availability === 'quarantine-not-in-plan' || quarantineProblem?.code === 'quarantine-not-in-plan'
}

export function figuresOf({ tests, truncated, healthy, quarantineProblem }: BacklogView): TestFigures {
  const figure = (kind: TestFilter, isMore: boolean): Figure => ({ count: tests.filter((test) => isIn(test, kind)).length, isMore })
  return {
    broken: figure('broken', truncated.unhealthy),
    flaky: figure('flaky', truncated.unhealthy),
    quarantined: quarantineProblem ? null : figure('quarantined', truncated.quarantined),
    dormant: truncated.dormant === null ? null : figure('dormant', truncated.dormant),
    healthy
  }
}

function coverOf({ pipeline, job }: Quarantine): string | null {
  if (job === null) return pipeline
  return placeText({ pipeline: pipeline ?? 'every pipeline', job })
}

function quarantineRow(quarantine: Quarantine): QuarantineRow {
  const { byHand, at, reason, endsWhenHealthy } = quarantine
  return { byHand, at, reason: flatten(reason), endsWhenHealthy, covers: coverOf(quarantine) }
}

function firstLines(message: string): string {
  const lines = message.trimEnd().split('\n')
  const kept = lines.slice(0, MESSAGE_LINES).join('\n')
  return cut(lines.length > MESSAGE_LINES ? `${kept}…` : kept, MESSAGE_LIMIT)
}

function factsRow(repository: RepositoryRef, facts: TestFacts): FactsRow {
  const { profile, changes, failures } = facts
  const cause = latestChange(facts)?.pullRequest ?? null
  const failure = latestFailure(facts)
  const ref = cause && { repository, number: cause.number }
  return {
    failureRate: profile?.failureRate ?? null,
    lastFailureAt: profile?.lastFailureAt ?? null,
    lastSuccessAt: profile?.lastSuccessAt ?? null,
    since: cause && ref && { key: pullRequestKey(ref), number: cause.number, title: cause.title, url: pullRequestUrl(ref) },
    changes: changes.map(({ at, health }) => ({ at, health })),
    failure: failure && { type: failure.exceptionType, message: firstLines(failure.message), count: failure.count },
    otherFailures: Math.max(0, failures.length - 1)
  }
}

export function trackedTestRow(view: BacklogView, test: TrackedTest, offer: FixOffer): TrackedTestRow {
  const { repository } = view
  const { testId, name, health, impact, since, places, state, quarantines } = test
  const { short, file, group } = readTestName(name)
  const facts = view.facts.get(testId) ?? null
  return {
    ...offer,
    repository: repositoryKey(repository),
    testName: name,
    testId,
    shortName: short,
    file,
    group,
    health,
    impact,
    since,
    places: places.map(placeText),
    state,
    quarantines: quarantines.map(quarantineRow),
    canQuarantine: mayQuarantine(test) && !lacksQuarantine(view),
    canLift: mayLift(test),
    facts: facts === null || facts === 'unreadable' ? facts : factsRow(repository, facts)
  }
}
