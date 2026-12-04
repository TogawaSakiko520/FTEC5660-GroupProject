import { isDeepStrictEqual } from 'node:util';
import type { Candidate, CheckResult, Publisher, SourceDocument } from '../domain.ts';
import { discoverSource, extractDocument, fetchOfficial } from './sources.ts';
import { releaseKey } from './store.ts';

export interface CrawlResult {
  result: CheckResult;
  documents: SourceDocument[];
}

export type Discover = (publisher: Publisher) => Promise<Candidate[]>;
export type ReadRelease = (url: string, publisher: Publisher) => Promise<string>;

export class OfficialCrawler {
  private active = new Map<Publisher, Promise<CrawlResult>>();

  constructor(private discover: Discover = discoverSource, private read: ReadRelease = fetchOfficial) {}

  collect(publisher: Publisher) {
    const pending = this.active.get(publisher);
    if (pending) return pending;
    const run = this.collectSource(publisher).finally(() => this.active.delete(publisher));
    this.active.set(publisher, run);
    return run;
  }

  private async collectSource(publisher: Publisher): Promise<CrawlResult> {
    const result: CheckResult = { publisher, checkedAt: new Date().toISOString(), articles: 0, errors: [] };
    const grouped = new Map<string, SourceDocument[]>();
    try {
      const candidates = await this.discover(publisher);
      const articles = await Promise.allSettled(candidates.map(async (candidate) =>
        extractDocument(candidate, await this.read(candidate.url, publisher))));
      for (const [index, article] of articles.entries()) {
        if (article.status === 'rejected') {
          result.errors.push(candidates[index].url + ' — ' + errorMessage(article.reason));
          continue;
        }
        const document = article.value;
        const key = releaseKey(document);
        const group = grouped.get(key) ?? [];
        group.push(document);
        grouped.set(key, group);
      }
    } catch (error) {
      result.errors.push(errorMessage(error));
    }

    const documents: SourceDocument[] = [];
    for (const group of grouped.values()) {
      const [first] = group;
      const readings = (doc: SourceDocument) => doc.observations.map(({ indicator, value, definition }) =>
        ({ indicator, value, definition }));
      if (group.some((candidate) => !isDeepStrictEqual(readings(first), readings(candidate)))) {
        result.errors.push('Conflicting readings for ' + first.kind + ' in ' + first.month + '.');
      } else {
        const best = group.reduce((selected, doc) =>
          (doc.commentary?.length ?? 0) > (selected.commentary?.length ?? 0) ? doc : selected, first);
        documents.push(best);
      }
    }
    result.articles = documents.length;
    return { result, documents };
  }
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Unknown source error.';
}
