import { isDeepStrictEqual } from 'node:util';
import type { Candidate, CheckResult, CollectionItem, DocumentKind, Indicator, Publisher, SourceDocument, ToolActivity } from '../domain.ts';
import { discoverSource, extractDocument, fetchOfficial, OfficialFetchError, officialUrl, type Discovery, type OfficialCheck } from './sources.ts';
import { releaseKey } from './store.ts';

export interface CrawlResult {
  result: CheckResult;
  documents: SourceDocument[];
}

export type Discover = (publisher: Publisher) => Promise<Discovery>;
export type ReadRelease = (url: string, publisher: Publisher) => Promise<string>;

interface CollectionOptions {
  months: readonly string[];
  known: SourceDocument[];
  progress: (items: CollectionItem[]) => void;
  archive: (documents: SourceDocument[]) => Promise<void>;
  requests?: OfficialCheck;
}

type Attempt = { candidate: Candidate } & (
  { document: SourceDocument } | { state: 'fetch-error' | 'needs-review'; stage: 'fetch' | 'parse'; reason: string; temporary?: boolean }
);

const indicatorsByKind: Record<DocumentKind, readonly Indicator[]> = {
  cpi: ['CPI'], ppi: ['PPI'], money: ['M1', 'M2'], 'price-context': [],
};

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Unknown source error.';
}

export class OfficialCrawler {
  constructor(private discover?: Discover, private read?: ReadRelease) {}

  private async readCandidate(candidate: Candidate, publisher: Publisher, requests?: OfficialCheck, retry = false): Promise<Attempt> {
    let html: string;
    try {
      html = this.read ? await this.read(candidate.url, publisher)
        : await (requests?.read(candidate.url, publisher, undefined, false, 'GET', retry) ?? fetchOfficial(candidate.url, publisher));
    }
    catch (error) {
      return { candidate, state: 'fetch-error', stage: 'fetch', reason: errorMessage(error),
        temporary: error instanceof OfficialFetchError && error.temporary };
    }
    try {
      const document = extractDocument(candidate, html);
      if (candidate.referenceMonth && document.month !== candidate.referenceMonth) {
        throw new Error('The list and article give different reference months.');
      }
      return { candidate, document };
    } catch (error) {
      return { candidate, state: 'needs-review', stage: 'parse', reason: errorMessage(error) };
    }
  }

  async collect(publisher: Publisher, options: CollectionOptions): Promise<CrawlResult> {
    const checkedAt = new Date().toISOString();
    const activity: ToolActivity[] = [];
    const documents: SourceDocument[] = [];
    const known = options.known.filter((doc) => doc.publisher === publisher);
    const items = new Map<string, CollectionItem>();
    const key = (month: string, indicator: Indicator) => month + ':' + indicator;
    const knownReadings = new Map(known.flatMap((doc) => doc.observations.map(({ month, indicator, value }) =>
      [key(month, indicator), { url: doc.url, value, verifiedAt: doc.fetchedAt }] as const)));
    const kinds: DocumentKind[] = publisher === 'PBOC' ? ['money'] : ['cpi', 'ppi'];
    const monitored = new Set(options.months);
    const results = () => [...items.values()].sort((a, b) => b.month.localeCompare(a.month) || a.indicator.localeCompare(b.indicator));
    const set = (kind: DocumentKind, month: string | undefined, state: CollectionItem['state'],
      stage: CollectionItem['stage'], reason?: string, url?: string) => {
      if (!month || !monitored.has(month)) return;
      for (const indicator of indicatorsByKind[kind]) items.set(key(month, indicator), { indicator, month, state, stage, reason, url });
    };
    const verified = (doc: SourceDocument, reason?: string) => {
      for (const { indicator, month, value } of doc.observations) {
        if (monitored.has(month)) items.set(key(month, indicator), {
          indicator, month, value, state: 'verified', stage: 'stored', url: doc.url, reason,
        });
      }
    };
    for (const month of monitored) for (const kind of kinds) set(kind, month, 'checking', 'list');
    options.progress(results());

    let discovery: Discovery;
    try { discovery = await (this.discover?.(publisher) ?? discoverSource(publisher, options.requests?.read ?? fetchOfficial, options.months)); }
    catch (error) { discovery = { candidates: [], errors: [errorMessage(error)], listsChecked: 0 }; }
    const errors = [...discovery.errors];
    const candidates = [...new Map(discovery.candidates.map((candidate) => [candidate.url, {
      ...candidate, referenceMonth: candidate.referenceMonth ?? known.find((doc) => doc.url === candidate.url)?.month,
    }])).values()].filter(({ referenceMonth }) => !referenceMonth || monitored.has(referenceMonth));
    for (const candidate of candidates) set(candidate.kind, candidate.referenceMonth, 'checking', 'fetch', undefined, candidate.url);
    options.progress(results());

    const attempts = await Promise.all(candidates.map((candidate) => this.readCandidate(candidate, publisher, options.requests)));
    const groups = new Map<string, SourceDocument[]>();
    for (const attempt of attempts) {
      if (!('document' in attempt)) continue;
      const doc = attempt.document;
      if (!monitored.has(doc.month)) continue;
      const group = groups.get(releaseKey(doc)) ?? [];
      group.push(doc);
      groups.set(releaseKey(doc), group);
    }
    const conflicts = new Set<string>();
    for (const group of groups.values()) {
      const [first] = group;
      const readings = (doc: SourceDocument) => doc.observations.map(({ indicator, value, definition }) => ({ indicator, value, definition }));
      if (group.some((candidate) => !isDeepStrictEqual(readings(first), readings(candidate)))) {
        conflicts.add(releaseKey(first));
        const reason = 'Conflicting readings for ' + first.kind + ' in ' + first.month + '.';
        errors.push(reason);
        set(first.kind, first.month, 'needs-review', 'validation', reason);
      } else {
        documents.push(group.reduce((selected, doc) =>
          (doc.commentary?.length ?? 0) > (selected.commentary?.length ?? 0) ? doc : selected, first));
      }
    }

    if (documents.length) await options.archive(documents);
    const currentKeys = new Set(documents.map(releaseKey));
    for (const doc of documents) verified(doc);

    const retries = new Map<string, Candidate>();
    for (const attempt of attempts) {
      if ('document' in attempt) continue;
      const { candidate, state, stage, reason } = attempt;
      const month = candidate.referenceMonth;
      const target = candidate.kind + ':' + month;
      if (currentKeys.has(target) || conflicts.has(target)) {
        errors.push(candidate.url + ' — ' + reason);
        continue;
      }
      const missing = month && indicatorsByKind[candidate.kind].some((id) => !knownReadings.has(key(month, id)));
      if (state === 'fetch-error' && attempt.temporary && (missing || options.requests && !this.read) && month
        && officialUrl(candidate.url, publisher) && !retries.has(target)) {
        retries.set(target, candidate);
      } else {
        errors.push(candidate.url + ' — ' + reason);
        set(candidate.kind, month, state, stage, reason, candidate.url);
      }
    }

    for (const candidate of retries.values()) {
      set(candidate.kind, candidate.referenceMonth, 'retrying', 'fetch', 'Retrying the same official article once.', candidate.url);
    }
    options.progress(results());
    await Promise.all([...retries.values()].map(async (candidate) => {
      const calledAt = new Date().toISOString();
      const retry = await this.readCandidate(candidate, publisher, options.requests, true);
      if ('document' in retry) {
        await options.archive([retry.document]);
        documents.push(retry.document);
        verified(retry.document, 'Verified after one retry.');
      } else {
        errors.push(candidate.url + ' — ' + retry.reason);
        set(candidate.kind, candidate.referenceMonth, retry.state, retry.stage, retry.reason, candidate.url);
      }
      activity.push({ tool: 'collect_official_releases', month: candidate.referenceMonth!, publisher, calledAt,
        request: 'Retry ' + candidate.url, result: 'document' in retry ? 'Verified after one retry.' : retry.reason,
        sourceIds: 'document' in retry ? retry.document.observations.map(({ indicator }) => indicator) : [] });
      options.progress(results());
    }));

    for (const month of monitored) for (const kind of kinds) {
      for (const indicator of indicatorsByKind[kind]) {
        const id = key(month, indicator);
        const item = items.get(id);
        const stored = knownReadings.get(id);
        if (item && item.state !== 'checking') {
          if (stored && (item.state === 'fetch-error' || item.state === 'needs-review')) {
            items.set(id, { ...item, savedReading: stored });
          }
          continue;
        }
        const uncertainMonth = attempts.some((attempt) => !('document' in attempt)
          && attempt.candidate.kind === kind && !attempt.candidate.referenceMonth);
        items.set(id, stored ? { indicator, month, state: 'verified', stage: 'stored', value: stored.value, url: stored.url,
          previouslySaved: true, savedReading: stored,
          reason: 'Reading saved by an earlier check.' } : discovery.errors.length || !discovery.listsChecked
          ? { indicator, month, state: 'fetch-error', stage: 'list', reason: 'Cannot confirm availability because an official list could not be checked.' }
          : uncertainMonth ? { indicator, month, state: 'needs-review', stage: 'validation',
            reason: 'An article could not be verified and its reference month is unknown.' }
          : { indicator, month, state: 'waiting', stage: 'list', reason: 'No matching issue was found in the checked official lists.' });
      }
    }
    options.progress(results());
    return { documents, result: { publisher, checkedAt, articles: documents.length, errors, activity, collection: {
      state: errors.length ? (documents.length || discovery.listsChecked ? 'partial' : 'failed') : 'complete',
      items: results(),
    } } };
  }
}
