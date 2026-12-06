import { StrictMode, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Activity, ArrowUpRight, BookOpen, ChartNoAxesCombined, Check, ChevronDown, ChevronUp, CircleAlert, Clock3,
  Database, Download, FileText, LayoutDashboard, Play, RefreshCw,
} from 'lucide-react';
import {
  analysisLead, dataVersionMessage, displayPublished, evidenceRevisionDate, formatSigned, interpretationParts, methodLabel, monthLabel, paragraphLimit,
  livePublishers, publicationName, publisherNames,
  researchSections, seriesDefinitions, shiftMonth, signalLabels,
  type CheckResult, type CollectionItem, type CollectionProgress, type CollectionReading, type Interpretation, type LivePublisher, type Mode, type NoteDetail,
  type MonthRange, type Paragraph, type ReleaseRow, type ReplayResult, type ReportSeries, type SavedReplay, type SupportingQuote,
} from '../domain.ts';
import { chinaDate, endOfMonth, macroBasis, macroIndicators, macroPeriodLabel, macroTitle, macroValueLabel,
  monthlyRequired, type MacroView } from '../macro.ts';
import { MacroReadings, MissingMacroReadings } from './macro.tsx';
import { KeyReadings, PrintableReport, SpreadChart, TrendSources } from './report.tsx';
import './styles.css';

type Page = 'releases' | 'sources';
type RecentReleases = {
  rows: ReleaseRow[]; checks: CheckResult[]; checking: boolean; replayMonths: string[]; macroMonths: string[]; monthlyReportMonths: string[];
  collectionProgress: CollectionProgress[]; analyzing: boolean;
  demoSources?: LivePublisher[];
  collectionRange?: MonthRange;
};
const emptyReleases: RecentReleases = {
  rows: [], checks: [], checking: false, replayMonths: [], macroMonths: [], monthlyReportMonths: [],
  collectionProgress: [], analyzing: false,
};
const sourceLinks = {
  NBS: 'https://www.stats.gov.cn/sj/zxfb/',
  PBOC: 'https://www.pbc.gov.cn/diaochatongjisi/116219/116225/index.html',
  MOF: 'https://gks.mof.gov.cn/tongjishuju/',
  SAFE: 'https://www.safe.gov.cn/safe/whcb/index.html',
  CFETS: 'https://www.chinamoney.com.cn/english/bmkidxrud/',
  CHINABOND: 'https://yield.chinabond.com.cn/cbweb-pbc-web/pbc/more?locale=en_US',
};
const sourceCoverage: Record<LivePublisher, string> = {
  NBS: 'Consumer and producer prices, PMI, retail sales, investment and trade',
  PBOC: 'Money supply, aggregate financing and policy operations',
  MOF: 'Government budget revenue and spending',
  SAFE: 'Official foreign exchange reserves and commentary',
  CFETS: 'Exchange rates, the RMB index, loan prime rates and repo rates',
  CHINABOND: 'Government bond yield curves',
};

const reportDescriptions = {
  prices: { category: 'Flash note · Inflation', purpose: 'See how producer and consumer inflation diverged and what costs and demand may explain.',
    action: 'Open price flash' },
  money: { category: 'Flash note · Money and credit', purpose: 'Read the M1–M2 gap alongside financing to understand how funding conditions are changing.',
    action: 'Open money flash' },
  macro: { category: 'Monthly synthesis', purpose: 'Connect activity, fiscal policy, exchange rates, credit, prices and interest rates across the month.',
    action: 'Open monthly review' },
} satisfies Record<ReportSeries, { category: string; purpose: string; action: string }>;

class ServerUnavailable extends Error {
  constructor() {
    super('Cannot reach the local Macro Flash server. Run npm start in the project folder.');
  }
}

function fetchLocal(path: string, options?: RequestInit) {
  return fetch(path, options).catch(() => { throw new ServerUnavailable(); });
}

async function api<T>(path: string, request: { method?: string; body?: unknown } = {}): Promise<T> {
  const result = await fetchLocal(path, {
    method: request.method,
    headers: request.body === undefined ? undefined : { 'content-type': 'application/json' },
    body: request.body === undefined ? undefined : JSON.stringify(request.body),
  });
  const data = await result.json();
  if (!result.ok) throw new Error(data.error ?? 'The request could not be completed.');
  return data;
}

function statusOf(row: ReleaseRow) {
  return reportStatus(row.approved, row.noteId, row.method);
}

function reportStatus(approved: boolean, id: number | null, method?: NoteDetail['current']['interpretation']['method']) {
  return approved ? 'Approved' : method === 'Data version' ? 'Verified data' : id ? 'Research ready' : 'Waiting for data';
}

function Status({ label }: { label: string }) {
  const tone = ['Approved', 'Connected', 'Completed', 'Verified', 'Archive loaded'].includes(label) ? 'success'
    : label === 'Fetch error' ? 'error'
      : ['Research ready', 'Retrying', 'Needs review', 'Partial success'].includes(label) ? 'review' : 'waiting';
  return <span className={'status ' + tone}><i />{label}</span>;
}

function SeriesIcon({ series }: { series: ReportSeries }) {
  return <span className={'series-icon ' + series}>
    {series === 'prices' ? <ChartNoAxesCombined size={19} /> : series === 'money' ? <Database size={19} /> : <FileText size={19} />}
  </span>;
}

const collectionLabels: Record<CollectionItem['state'], string> = {
  checking: 'Checking', verified: 'Verified', waiting: 'Waiting for release', retrying: 'Retrying',
  'fetch-error': 'Fetch error', 'needs-review': 'Needs review',
};

function CollectionRows({ items = [], readings = [] }: { items?: CollectionItem[]; readings?: CollectionReading[] }) {
  const tracked = new Map(items.map((item) => [item.indicator + ':' + item.month, item]));
  const collectedKeys = new Set<string>();
  const collected = readings.map((reading) => {
    const period = macroPeriodLabel(reading);
    const key = reading.indicator + ':' + period;
    collectedKeys.add(key);
    return { ...reading, period, status: collectionLabels.verified, reason: tracked.get(key)?.reason };
  });
  const remaining = items.filter(({ indicator, month }) => !collectedKeys.has(indicator + ':' + month)).map((item) => ({
    ...item, period: item.month, periodEnd: endOfMonth(item.month),
    status: item.previouslySaved ? 'Previously saved' : collectionLabels[item.state],
  }));
  const rows = [...collected, ...remaining].sort((a, b) => b.periodEnd.localeCompare(a.periodEnd) || a.indicator.localeCompare(b.indicator));
  if (!rows.length) return null;
  return <div className="table-scroll collection-table"><table aria-label="Indicator results">
    <thead><tr><th scope="col">Indicator</th><th scope="col">Value</th><th scope="col">Reference period</th><th scope="col">Status</th></tr></thead>
    <tbody>{rows.map(({ indicator, value, period, url, status, reason }) => {
      const label = macroIndicators[indicator][0];
      const { unit, basis } = macroBasis(indicator);
      return <tr key={[indicator, period, value].join(':')}>
        <td>{url ? <a href={url} target="_blank" rel="noreferrer">{label}</a> : label}</td>
        <td>{value === undefined ? '—' : macroValueLabel({ value, unit })}</td>
        <td>{period}<small>{basis}</small></td>
        <td><Status label={status} />{reason && <small>{reason}</small>}</td>
      </tr>;
    })}</tbody>
  </table></div>;
}

function HeadlineReadings({ publisher, check, current, archive }: {
  publisher: LivePublisher; check?: CheckResult; current?: CollectionProgress; archive: boolean;
}) {
  if (publisher !== 'NBS' && publisher !== 'PBOC') return null;
  const indicators = publisher === 'NBS' ? ['CPI', 'PPI'] as const : ['M1', 'M2'] as const;
  const collection = check?.collection;
  const items = current?.items ?? collection?.items ?? [];
  const older = current ? collection?.readings : collection?.lastVerified?.readings;
  return <div className="headline-source-readings" aria-label="Core readings">
    {indicators.map((indicator) => {
      const status = items.filter((item) => item.indicator === indicator).sort((a, b) => b.month.localeCompare(a.month))[0];
      const readings = (current ? [] : collection?.readings ?? []).filter((reading) => reading.indicator === indicator)
        .sort((a, b) => b.periodEnd.localeCompare(a.periodEnd));
      const matching = readings.find((reading) => reading.periodEnd.slice(0, 7) === status?.month);
      const latest = readings[0];
      const primary = status && (!latest || status.month >= latest.periodEnd.slice(0, 7)) ? status : undefined;
      const currentReading = primary ? matching : latest;
      const value = primary?.value ?? currentReading?.value;
      const period = primary?.month ?? currentReading?.periodEnd.slice(0, 7);
      const former = value === undefined ? [...readings, ...(older ?? []).filter((reading) => reading.indicator === indicator)]
        .sort((a, b) => b.periodEnd.localeCompare(a.periodEnd))[0] : undefined;
      const savedItem = primary?.savedReading ? primary : value === undefined
        ? items.filter((item) => item.indicator === indicator && item.savedReading).sort((a, b) => b.month.localeCompare(a.month))[0]
        : undefined;
      const saved = savedItem?.savedReading;
      const badge = primary?.previouslySaved ? 'Previously saved' : primary ? collectionLabels[primary.state]
        : value !== undefined ? collectionLabels.verified : archive ? 'Not in this archive' : current ? 'Checking' : 'Awaiting data';
      return <section key={indicator}>
        <strong>{indicator}</strong>
        <span>{value === undefined ? '—' : macroValueLabel({ value, unit: '%' })}{period && <small>{monthLabel(period)}</small>}</span>
        <Status label={badge} />
        {saved && savedItem ? <small className="headline-previous"><a href={saved.url} target="_blank" rel="noreferrer">Last verified</a>
          {value === undefined && (' ' + monthLabel(savedItem.month) + ' · ' + macroValueLabel({ value: saved.value, unit: '%' }))}
          <span>{displayPublished(saved.verifiedAt)}</span></small>
          : former && <small className="headline-previous">Last verified {monthLabel(former.periodEnd.slice(0, 7))}
            {' · '}{macroValueLabel({ value: former.value, unit: '%' })}</small>}
      </section>;
    })}
  </div>;
}

function SourceHealth({ checks, progress, demoSources, analyzing, range, archive = false }: {
  checks: CheckResult[]; progress: CollectionProgress[]; demoSources?: LivePublisher[]; analyzing: boolean; archive?: boolean; range?: MonthRange;
}) {
  return <section className="panel source-panel">
    <div className="panel-header"><div><h2>{archive ? 'Official archives' : 'Official sources'}</h2><p>{archive
      ? 'Official readings saved for the selected month.' : demoSources
      ? 'October price flash demonstration. The participating source lists its website and archived inputs below.'
      : 'See what each publisher provides and what the latest collection check found.'}</p>
      {range && <p role="status">Checking {monthLabel(range.from)} to {monthLabel(range.to)}</p>}
      {analyzing && <p role="status">Collection complete. Report analysis is running.</p>}</div></div>
    {livePublishers.map((publisher) => {
      const outsideDemo = demoSources && !demoSources.includes(publisher);
      const check = checks.find((item) => item.publisher === publisher);
      const current = progress.find((item) => item.publisher === publisher);
      const previous = check?.collection;
      const state = previous?.state;
      return <div className="source-row" key={publisher}>
        <div className="source-url">
          <a href={sourceLinks[publisher]} target="_blank" rel="noreferrer">{publisherNames[publisher]} <ArrowUpRight size={15} /></a>
          <Status label={archive ? previous?.readings?.length ? 'Archive loaded' : 'No archived readings'
            : outsideDemo ? 'Outside this demo' : current ? current.phase === 'saving' ? 'Saving results' : 'Checking'
            : state === 'failed' ? 'Fetch error' : state === 'partial' ? 'Partial success' : state === 'complete' ? 'Completed'
              : !check ? 'Awaiting first check' : check.errors.length ? 'Needs attention' : 'Completed'} />
        </div>
        <p>{sourceCoverage[publisher]}</p>
        {!outsideDemo && <>
          <HeadlineReadings publisher={publisher} check={check} current={current} archive={archive} />
          {current && <p>Current check started {displayPublished(current.startedAt)}</p>}
          {check && <p>{archive ? 'Latest archived reading saved ' : (current ? 'Previous' : 'Latest') + ' check started '}{displayPublished(check.checkedAt)}
            {' · '}{check.articles} relevant {check.articles === 1 ? 'release' : 'releases'} read</p>}
          {!archive && check?.range && <p>Checked {monthLabel(check.range.from)} to {monthLabel(check.range.to)}</p>}
          {(current || check) && <details className="collection-details">
            <summary>{current ? 'Current indicator results' : previous?.readings
              ? 'Collected readings (' + previous.readings.length + ')' : 'Indicator results'}</summary>
            {current ? <>
              <CollectionRows items={current.items} />
              <p>Readings from the full check will appear once collection finishes.</p>
            </> : <>
              <CollectionRows items={previous?.items} readings={previous?.readings} />
              {!previous?.readings && <p>Run a new check to capture indicator values.</p>}
              {previous?.readings?.length === 0 && <p>No readings were collected in this check.</p>}
            </>}
          </details>}
          {current && (!!previous?.items.length || !!previous?.readings?.length) && <details className="collection-details">
            <summary>Previous check results</summary><CollectionRows items={previous?.items} readings={previous?.readings} />
          </details>}
          {!!check?.errors.length && <details><summary>{check.errors.length} source issue{check.errors.length > 1 ? 's' : ''}</summary>
            <ul>{check.errors.map((error, index) => <li key={index}>{error}</li>)}</ul>
          </details>}
          {!current && !!check?.errors.length && previous?.lastVerified && <details className="collection-details">
            <summary>Previous verified readings</summary><p>Checked {displayPublished(previous.lastVerified.checkedAt)}</p>
            <CollectionRows readings={previous.lastVerified.readings} />
          </details>}
          {!!check?.collection?.inputs?.length && <details open><summary>Demonstration inputs</summary>
            <ul>{check.collection.inputs.map(({ label, url, origin, reason }) => <li key={url}>
              <a href={url} target="_blank" rel="noreferrer">{label}</a>
              {' · '}{origin === 'website' ? 'Official website' : 'Official archive'}{reason && (' · ' + reason)}
            </li>)}</ul></details>}
        </>}
      </div>;
    })}
  </section>;
}

const researchToolNames: Partial<Record<NonNullable<Interpretation['activity']>[number]['tool'], string>> = {
  load_skill: 'Load report Skill',
  get_readings: 'Read verified data',
  search_evidence: 'Search archived evidence',
  lookup_official_context: 'Check official context',
  get_context: 'Read context',
};

function ResearchActivity({ interpretation }: { interpretation: Interpretation }) {
  const activity = (interpretation.activity ?? []).filter(({ tool }) => researchToolNames[tool]);
  const review = interpretation.attributionReview;
  if (!activity.length && !review) return null;
  return <details className="research-activity">
    <summary>Research activity</summary>
    <p>Steps recorded while preparing this report version.</p>
    <ol>{activity.map((entry, index) => <li key={index}>
      <strong>{researchToolNames[entry.tool]}</strong> <code>{entry.tool}</code>
      <div>{entry.request} · {entry.result}</div>
      {!!entry.sourceIds.length && <div>Sources returned: {entry.sourceIds.join(', ')}</div>}
      <small>Recorded at {displayPublished(entry.calledAt)}</small>
    </li>)}
    {review && <li><strong>Independent citation review</strong>
      <div>{review.status === 'completed' ? review.retained + ' of ' + review.checked + ' official explanations retained'
        + (review.narrowed ? ' (' + review.narrowed + ' narrowed)' : '') : 'Review unavailable'}
        {' · '}{(review.elapsedMs / 1_000).toFixed(2)} s</div>
      <small>Recorded at {displayPublished(review.recordedAt)}</small>
    </li>}</ol>
  </details>;
}

function MacroMonitor({ current, error }: { current?: MacroView; error?: string }) {
  return <section className="panel macro-monitor">
    <div className="panel-header">
      <div><h2>Macro indicators</h2><p>{current
        ? (monthlyRequired.length - current.missing.length) + ' of ' + monthlyRequired.length + ' required readings available'
        : 'Track published readings by reference month'}</p></div>
    </div>
    {error && <p className="notice" role="alert">{error}</p>}
    {current && <div className="macro-content">
      <MissingMacroReadings indicators={current.missing} />
      <MacroReadings readings={current.groups.flatMap(({ readings }) => readings)} />
    </div>}
  </section>;
}

function MonthPicker({ label, month, months, onMonth }: { label: string; month: string; months: string[]; onMonth: (month: string) => void }) {
  const index = months.indexOf(month);
  return <div className="replay-month-picker">
    <select aria-label={label} value={month} onChange={(event) => onMonth(event.target.value)}>
      {months.map((value) => <option key={value} value={value}>{monthLabel(value)}</option>)}
    </select>
    <div className="month-arrows">
      <button type="button" className="button secondary compact" aria-label="Newer month" title="Newer month"
        disabled={index <= 0} onClick={() => onMonth(months[index - 1])}><ChevronUp size={16} /></button>
      <button type="button" className="button secondary compact" aria-label="Older month" title="Older month"
        disabled={index < 0 || index >= months.length - 1} onClick={() => onMonth(months[index + 1])}><ChevronDown size={16} /></button>
    </div>
  </div>;
}

function ReportOverview({ mode, month, rows, macro, ready, openNote }: {
  mode: Mode; month: string; rows: ReleaseRow[]; macro?: MacroView; ready: boolean; openNote: (id: number) => void;
}) {
  return <div className="report-grid">
    {(['prices', 'money', 'macro'] as const).map((series) => {
      const monthly = series === 'macro';
      const row = rows.find((entry) => entry.month === month && entry.series === series);
      const note = monthly ? macro : row;
      const { category, purpose, action } = reportDescriptions[series];
      const status = monthly && !macro && ready ? 'Loading coverage' : ready
        ? monthly && mode === 'replay' && !macro?.noteId ? 'No monthly review in this archive'
          : reportStatus(Boolean(note?.approved), note?.noteId ?? null, note?.method) : 'Loading archive';
      return <section className={'summary-card report-card' + (monthly ? ' monthly-report-card' : '')} key={series}>
        <div className="summary-top"><SeriesIcon series={series} /><Status label={status} /></div>
        <p className="report-category">{category}</p>
        <h2>{monthly ? macroTitle : seriesDefinitions[series].title}</h2>
        <p className="report-purpose">{purpose}</p>
        {monthly ? <p className="report-metric">{macro
          ? <><strong>{monthlyRequired.length - macro.missing.length} of {monthlyRequired.length}</strong> required readings</>
          : 'Coverage appears when the readings load.'}</p>
          : <p className="report-metric"><span>{seriesDefinitions[series].formula}</span>{row?.gap != null
            && <strong>{formatSigned(row.gap)} pp</strong>}</p>}
        <div className="report-card-footer">
          {note?.noteId && <button type="button" className={'button compact ' + (monthly ? 'primary' : 'secondary')}
            onClick={() => openNote(note.noteId!)}>{action}</button>}
        </div>
      </section>;
    })}
  </div>;
}

function Review({ note, setNote, onBack, onChange, onDisconnect }: {
  note: NoteDetail; setNote: (note: NoteDetail) => void; onBack: () => void; onChange: () => Promise<void>;
  onDisconnect: (error: ServerUnavailable) => void;
}) {
  const { current } = note;
  const { facts, interpretation } = current;
  const dataOnly = interpretation.method === 'Data version';
  const [paragraphs, setParagraphs] = useState<Paragraph[]>(interpretation.paragraphs);
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const [selection, setSelection] = useState<{ id?: string; quote?: SupportingQuote }>({ id: facts.evidence[0]?.id });
  const quoteView = useRef<HTMLElement>(null);
  const setSelectedSource = (id: string) => setSelection({ id });
  const evidencePanel = useRef<HTMLElement>(null);
  const showReadingSource = (id: string) => {
    setSelectedSource(id);
    evidencePanel.current?.scrollIntoView({ block: 'nearest' });
  };
  const [exporting, setExporting] = useState('');
  const [editing, setEditing] = useState(false);
  const [historyLimit, setHistoryLimit] = useState(3);
  const source = facts.evidence.find((item) => item.id === selection.id) ?? facts.evidence[0];
  const quotePosition = selection.quote;
  const supportingQuote = source && quotePosition?.evidenceId === source.id && quotePosition.start >= 0
    && quotePosition.end <= source.excerpt.length && quotePosition.start < quotePosition.end
    ? source.excerpt.slice(quotePosition.start, quotePosition.end) : undefined;
  const excerptLanguage = source && /\p{Script=Han}/u.test(source.excerpt) ? 'zh-CN' : 'en';
  const revised = source && evidenceRevisionDate(source);
  const currentVersion = note.history[0].id === current.id;
  const canEdit = currentVersion && !dataOnly;
  const canApprove = currentVersion && !current.approvedAt;
  const dirty = JSON.stringify(paragraphs) !== JSON.stringify(interpretation.paragraphs);
  useEffect(() => {
    if (selection.quote) quoteView.current?.scrollIntoView({ block: 'nearest' });
  }, [selection]);

  useEffect(() => {
    if (!dataOnly || !current.analysisState || current.analysisState === 'unavailable') return;
    let active = true;
    const timer = setInterval(() => {
      void api<NoteDetail>('/api/notes/' + note.id + '?versionId=' + current.id)
        .then((next) => { if (active) setNote(next); }).catch(() => {});
    }, 6_000);
    return () => { active = false; clearInterval(timer); };
  }, [note.id, current.id, current.analysisState, dataOnly, setNote]);

  function showError(error: unknown) {
    if (error instanceof ServerUnavailable) onDisconnect(error);
    else setMessage((error as Error).message);
  }

  async function openVersion(id: number) {
    try {
      const next = await api<NoteDetail>('/api/notes/' + note.id + '?versionId=' + id);
      setNote(next);
    } catch (error) { showError(error); }
  }

  async function update(approve: boolean) {
    setSaving(true);
    setMessage('');
    try {
      const next = await api<NoteDetail>('/api/notes/' + note.id + (approve ? '/approve' : ''), {
        method: approve ? 'POST' : 'PATCH',
        body: { versionId: current.id, revision: current.revision, ...(approve ? {} : { paragraphs }) },
      });
      setNote(next);
      await onChange();
    } catch (error) { showError(error); }
    finally { setSaving(false); }
  }

  async function download(format: 'pdf' | 'markdown') {
    setExporting(format);
    setMessage('');
    try {
      const response = await fetchLocal('/api/notes/' + note.id + '/export?versionId=' + current.id
        + '&revision=' + current.revision + '&format=' + format);
      if (!response.ok) throw new Error((await response.json()).error);
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') ?? '')?.[1] ?? 'flash-note';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } catch (error) { showError(error); }
    finally { setExporting(''); }
  }

  return <>
    <button type="button" className="back-link" onClick={onBack}>Release monitor</button>
    <header className="page-title review-title">
      <div><div className="caption"><SeriesIcon series={note.series} /> {monthLabel(note.month)}</div>
        <h1>{facts.series === 'macro' ? macroTitle : seriesDefinitions[facts.series].title}</h1>
        <p className="report-category">{reportDescriptions[note.series].category}</p>
        <p><strong>{publicationName(note.mode, interpretation.method, current.publicationReason)}</strong>
          {' · '}{displayPublished(current.createdAt)}</p>
        {facts.asOf && <p>{facts.series === 'macro' ? 'Evidence' : 'Context'} available through {displayPublished(facts.asOf)}</p>}</div>
      <div className="research-actions">
        <div className="action-row">
          {!currentVersion && <Status label="Earlier publication" />}
          {current.approvedAt && <Status label="Approved" />}
        </div>
        <div className="action-row">
          <button className="button primary" disabled={!!exporting} onClick={() => void download('markdown')}>
            <Download size={16} /> {exporting === 'markdown' ? 'Preparing Markdown…' : 'Download Markdown'}
          </button>
          <button className="button secondary" disabled={!!exporting} onClick={() => void download('pdf')}>
            <Download size={16} /> {exporting === 'pdf' ? 'Preparing PDF…' : 'Download PDF'}
          </button>
        </div>
      </div>
    </header>
    {message && <div className="notice" role="alert"><CircleAlert size={18} />{message}</div>}
    <div className="review-grid">
      <section className="panel review-main">
        {facts.series !== 'macro' && <>
          <div className="panel-header"><div><h2>Key readings</h2><p>Official year-over-year rates and calculated spread</p></div></div>
          <KeyReadings facts={facts} />
          {facts.signal && <p className="rule-signal" title={facts.signal.summary}>
            <strong>Rule signal</strong> · {signalLabels[facts.signal.code]}
          </p>}
        </>}
        {dataOnly ? <section className="analysis-status">
          <h2>Analysis status</h2>
          <p>{dataVersionMessage(current)}</p>
          {current.analysisVersionId && <button className="text-button" type="button"
            onClick={() => void openVersion(current.analysisVersionId!)}>View analysis for these readings</button>}
        </section> : <div className="interpretation">
          <div className="interpretation-title"><h2>Interpretation</h2>
            <span className="method" title={interpretation.fallbackReason}>{methodLabel(interpretation.method)}
              {interpretation.generationMs !== undefined && ' · ' + (interpretation.generationMs / 1000).toFixed(2) + ' s'}</span></div>
          {paragraphs.map((paragraph, index) => <div className="paragraph" key={index}>
            {interpretation.format === 'research' && <h3>{researchSections[index]}</h3>}
            {facts.series !== 'macro' && interpretation.format === 'research' && !interpretation.skill && index === 0
              && <p className="assessment-lead">{analysisLead(facts)}</p>}
            {editing ? <textarea aria-label={'Interpretation paragraph ' + (index + 1)} rows={4} maxLength={paragraphLimit} value={paragraph.text}
              onChange={(event) => setParagraphs((all) => all.map((entry, position) => position === index ? { ...entry, text: event.target.value } : entry))} />
              : interpretationParts(interpretation, index).map((part, partIndex) => <div key={partIndex}>
                <p>{part.text}</p>
                <div className="evidence-tags">{part.supportingQuote
                  ? <button type="button" aria-controls="source-evidence" aria-pressed={quotePosition === part.supportingQuote}
                    onClick={() => setSelection({ id: part.supportingQuote!.evidenceId, quote: part.supportingQuote })}>
                    View supporting quote</button>
                  : part.evidenceIds.map((id) => <button key={id} onClick={() => setSelectedSource(id)}>{id}</button>)}</div>
              </div>)}
          </div>)}
        </div>}
        {facts.series !== 'macro' && <section className="graph-section"><h2>Six-month spread</h2><SpreadChart facts={facts} />
          <details className="trend-details"><summary>Trend data and sources</summary><TrendSources facts={facts} /></details>
        </section>}
        {facts.series === 'macro' ? <section className="review-macro">
          <h2>Monthly indicators</h2><MissingMacroReadings indicators={facts.missing} />
          <MacroReadings readings={facts.readings} onEvidence={showReadingSource} />
        </section> : !!facts.macroReadings?.length && <details className="review-macro">
          <summary>Supporting macro indicators</summary><MacroReadings readings={facts.macroReadings} onEvidence={showReadingSource} />
        </details>}
        <section className="report-tools">
          <ResearchActivity interpretation={interpretation} />
          {note.history.length > 1 && <details className="publication-history">
            <summary>Publication history</summary>
            <ul>{note.history.slice(0, historyLimit).map((version) => <li key={version.id}>
              <button type="button" className="text-button" disabled={version.id === current.id} onClick={() => void openVersion(version.id)}>
                {publicationName(note.mode, version.method, version.publicationReason)}
              </button>
              {' · '}{displayPublished(version.createdAt)}{version.approvedAt && ' · Approved'}
              {version.summary && <div>{version.summary}</div>}
            </li>)}</ul>
            {historyLimit < note.history.length && <button type="button" className="text-button"
              onClick={() => setHistoryLimit(historyLimit + 3)}>Show earlier publications</button>}
          </details>}
          {(canEdit || canApprove) && <details className="review-controls" open={editing || undefined}>
            <summary>Review actions</summary>
            <div className="action-row review-actions">
              {editing ? <>
                <button className="button primary" disabled={!dirty || saving} onClick={() => void update(false)}>Save changes</button>
                <button className="button secondary" disabled={saving}
                  onClick={() => { setParagraphs(interpretation.paragraphs); setEditing(false); }}>Cancel</button>
              </> : <>
                {canEdit && <button className="button secondary" disabled={saving} onClick={() => setEditing(true)}>Edit interpretation</button>}
                {canApprove && <button className="button secondary" disabled={saving} onClick={() => void update(true)}><Check size={17} /> Approve version</button>}
              </>}
            </div>
            {dirty && <p className="muted">Downloads use the saved version.</p>}
          </details>}
        </section>
      </section>
      <aside className="panel evidence-panel" id="source-evidence" ref={evidencePanel}>
        <div className="panel-header"><div><h2>Source evidence</h2><p>Time-scoped evidence retrieval · original excerpts</p></div><BookOpen size={19} /></div>
        {source ? <><div className="evidence-tabs">
          {facts.evidence.map(({ id }) => <button key={id} aria-pressed={source.id === id} onClick={() => setSelectedSource(id)}>{id}</button>)}
        </div>
        <div className="evidence-body">
          <h3>{publisherNames[source.publisher]}</h3>
          <p className="muted">{displayPublished(source.publishedAt)}</p>
          {revised && <p className="muted">Revision confirmed {revised}</p>}
          <p className="evidence-locator">{source.locator}</p>
          {source.summary && <p className="evidence-locator">{source.summary}</p>}
          {supportingQuote && <section className="supporting-quote" ref={quoteView} aria-live="polite">
            <h4>Supporting quote</h4>
            <blockquote lang={excerptLanguage}>{supportingQuote}</blockquote>
          </section>}
          {supportingQuote && <h4>Full source passage</h4>}
          <blockquote lang={excerptLanguage}>{supportingQuote && quotePosition ? <>
            {source.excerpt.slice(0, quotePosition.start)}<mark>{supportingQuote}</mark>{source.excerpt.slice(quotePosition.end)}
          </> : source.excerpt}</blockquote>
          <a className="source-original" href={source.url} target="_blank" rel="noreferrer">Open official release <ArrowUpRight size={16} /></a>
        </div></> : <p className="evidence-body muted">No archived excerpts are available for this publication.</p>}
        {!!interpretation.figureChecks?.some(({ status }) => status !== 'located') && <details open className="figure-checks">
          <summary>Figure checks</summary>
          <ul>{interpretation.figureChecks.filter(({ status }) => status !== 'located').map((entry, index) => <li key={index}>
            {facts.evidence.some(({ id }) => id === entry.evidenceId)
              ? <button type="button" onClick={() => setSelectedSource(entry.evidenceId)}>{entry.evidenceId}</button>
              : <strong>{entry.evidenceId}</strong>}
            {' '}{entry.status === 'corrected' ? entry.draftValue + ' corrected to ' + entry.value
              : entry.draftValue + ' · Source not located'}
          </li>)}</ul>
        </details>}
      </aside>
    </div>
  </>;
}

interface ReplayLoad {
  data?: SavedReplay;
  loading?: boolean;
  error?: Error;
}

function App() {
  const [mode, setMode] = useState<Mode>('live');
  const activeMode = useRef(mode);
  const [page, setPage] = useState<Page>('releases');
  const [recent, setRecent] = useState(emptyReleases);
  const [note, setNote] = useState<NoteDetail | null>(null);
  const [pending, setPending] = useState('');
  const [message, setMessage] = useState('');
  const [loadError, setLoadError] = useState<Error | null>(null);
  const disconnected = loadError instanceof ServerUnavailable;
  const [replayChoice, setReplayChoice] = useState('');
  const [liveChoice, setLiveChoice] = useState('');
  const [replays, setReplays] = useState<Record<string, ReplayLoad>>({});
  const replayLoads = useRef(new Set<string>());
  const noteNavigation = useRef(0);
  const [coverage, setCoverage] = useState<{ key: string; snapshot?: MacroView; error?: string }>();
  const replayMonth = recent.replayMonths.includes(replayChoice) ? replayChoice : recent.replayMonths[0] ?? '';
  const selectedReplay = replays[replayMonth];
  const rows = mode === 'live' ? recent.rows : (selectedReplay?.data?.rows ?? []).map((row) =>
    row.noteId ? recent.rows.find(({ noteId }) => noteId === row.noteId) ?? row : row);
  const publishedMonths = [...recent.monthlyReportMonths, ...recent.rows.filter(({ noteId }) => noteId).map(({ month }) => month)].sort().reverse();
  const liveDefault = publishedMonths[0] ?? recent.rows[0]?.month ?? recent.macroMonths[0] ?? shiftMonth(chinaDate(new Date()).slice(0, 7), -1);
  const liveMonths = [...new Set([liveDefault, ...recent.monthlyReportMonths, ...recent.macroMonths, ...recent.rows.map(({ month }) => month)])]
    .sort().reverse();
  const reportMonth = mode === 'replay' ? replayMonth : liveMonths.includes(liveChoice) ? liveChoice : liveDefault;
  const replayData = selectedReplay?.data;
  const ready = mode === 'live' || Boolean(replayData?.loaded);
  const coverageKey = mode + ':' + reportMonth;
  const currentCoverage = coverage?.key === coverageKey ? coverage : undefined;
  const checking = !disconnected && (pending === 'check' || recent.checking);

  const load = useCallback(async () => {
    try {
      const result = await api<RecentReleases>('/api/releases?mode=' + mode);
      if (activeMode.current !== mode) return;
      setRecent(result);
      setLoadError(null);
    } catch (error) {
      if (activeMode.current === mode) setLoadError(error as Error);
    }
  }, [mode]);

  useEffect(() => {
    const refresh = () => void load();
    refresh();
    const refreshTimer = setInterval(refresh, checking ? 1_000 : 6_000);
    return () => clearInterval(refreshTimer);
  }, [load, checking]);

  const loadReplayMonth = useCallback(async (month: string, force = false) => {
    if (!month || replayLoads.current.has(month)) return;
    replayLoads.current.add(month);
    setReplays((saved) => ({ ...saved, [month]: { data: saved[month]?.data, loading: true } }));
    try {
      const path = '/api/replays?month=' + month;
      let saved = force ? undefined : await api<SavedReplay>(path);
      if (!saved?.loaded) {
        await api<ReplayResult>('/api/replays', { method: 'POST', body: { month } });
        saved = await api<SavedReplay>(path);
      }
      if (!saved.loaded) throw new Error('The archive did not produce all of its expected flash reports.');
      if (activeMode.current === 'replay') {
        const savedRows = saved.rows;
        setRecent((current) => ({ ...current, rows: [...current.rows.filter((row) => row.month !== month), ...savedRows] }));
      }
      setReplays((byMonth) => ({ ...byMonth, [month]: { data: saved } }));
    } catch (error) {
      if (error instanceof ServerUnavailable) setLoadError(error);
      setReplays((saved) => ({ ...saved, [month]: { data: saved[month]?.data, error: error as Error } }));
    } finally { replayLoads.current.delete(month); }
  }, []);

  useEffect(() => {
    if (mode === 'replay' && replayMonth && !disconnected
      && (!selectedReplay || selectedReplay.error instanceof ServerUnavailable)) void loadReplayMonth(replayMonth);
  }, [mode, replayMonth, selectedReplay, loadReplayMonth, disconnected]);

  useEffect(() => {
    if (page !== 'releases' || !reportMonth || !ready) return;
    let active = true;
    void api<MacroView>('/api/macro?mode=' + mode + '&month=' + reportMonth)
      .then((snapshot) => { if (active) setCoverage({ key: coverageKey, snapshot }); })
      .catch((failure) => {
        if (active && !(failure instanceof ServerUnavailable)) setCoverage({ key: coverageKey, error: failure.message });
      });
    return () => { active = false; };
  }, [page, mode, reportMonth, ready, coverageKey, recent, replayData]);

  function changeMode(next: Mode) {
    if (next !== mode) {
      noteNavigation.current++;
      activeMode.current = next;
      setMode(next);
      setRecent(emptyReleases);
      setNote(null);
      setMessage('');
    }
  }

  async function runCheck() {
    setPending('check');
    setMessage('');
    try {
      await api('/api/checks', { method: 'POST' });
      await load();
    } catch (error) { showError(error); }
    finally { setPending(''); }
  }

  function chooseReplayMonth(month: string) {
    noteNavigation.current++;
    setReplayChoice(month);
  }

  async function openNote(id: number) {
    const navigation = ++noteNavigation.current;
    try {
      const detail = await api<NoteDetail>('/api/notes/' + id);
      if (navigation === noteNavigation.current) setNote(detail);
    } catch (error) { if (navigation === noteNavigation.current) showError(error); }
  }

  function showError(error: unknown) {
    if (error instanceof ServerUnavailable) setLoadError(error);
    else setMessage((error as Error).message);
  }

  return <div className="app">
    <aside className="sidebar">
      <div className="brand"><span className="brand-icon"><Activity size={24} /></span><div>Macro Flash <span>CHINA RESEARCH</span></div></div>
      <nav aria-label="Main navigation">
        <button aria-current={page === 'releases' ? 'page' : undefined} onClick={() => { setPage('releases'); setNote(null); }}><LayoutDashboard size={18} /> Release monitor</button>
        <button aria-current={page === 'sources' ? 'page' : undefined} onClick={() => { setPage('sources'); setNote(null); }}><Database size={18} /> Source status</button>
      </nav>
      <div className="sidebar-footer"><span className="local-dot" /> Local workspace</div>
    </aside>
    <div className="application">
      <div className="topbar"><span>Workspace <b>/</b> {note ? 'Research note' : page === 'releases' ? 'Release monitor' : 'Source status'}</span>
        <span className="timezone"><Clock3 size={15} /> China time (UTC+8)</span></div>
      <main className="workspace">
        {loadError && <div className="notice" role="alert"><CircleAlert size={18} />
          <span>{loadError.message} {disconnected && 'This page will reconnect automatically.'}</span></div>}
        {note ? <Review key={note.current.id + ':' + note.current.revision + ':' + note.current.approvedAt} note={note}
          setNote={setNote} onBack={() => setNote(null)} onChange={load} onDisconnect={setLoadError} />
          : <><header className="page-title">
            <div><h1>{page === 'releases' ? 'Release monitor' : 'Source status'}</h1>
              <p>{page === 'releases'
                ? 'Track China macro releases and download English research packages.'
                : 'Track official data collection by publisher.'}</p></div>
            {mode === 'live' && <button className="button primary" disabled={checking || disconnected} onClick={() => void runCheck()}>
              <RefreshCw className={checking && !recent.analyzing ? 'spin' : ''} size={16} /> {checking && recent.analyzing
                ? page === 'sources' ? 'Collection complete' : 'Generating analysis…' : checking ? 'Checking sources…' : 'Check now'}
            </button>}
          </header>
          {message && <div className="notice" role="alert"><CircleAlert size={18} /> {message}</div>}
          <div className="workspace-toolbar">
                <div className="segmented" aria-label="Data mode">
                  <button aria-pressed={mode === 'live'} onClick={() => changeMode('live')}><span className="mode-dot" /> Live releases</button>
                  <button aria-pressed={mode === 'replay'} onClick={() => changeMode('replay')}><Play size={14} /> Historical replay</button>
                </div>
                {mode === 'replay' ? <div className="replay-actions">
                  <MonthPicker label="Replay month" month={replayMonth} months={recent.replayMonths} onMonth={chooseReplayMonth} />
                  <button className="button secondary" type="button" disabled={disconnected || !replayMonth || selectedReplay?.loading}
                    onClick={() => void loadReplayMonth(replayMonth, true)}><Play size={15} /> Run replay</button>
                </div> : <span className="muted toolbar-meta">Checks every 5 minutes</span>}
          </div>
          {mode === 'replay' && (selectedReplay?.error && !(selectedReplay.error instanceof ServerUnavailable) ? <p className="notice" role="alert">
            Could not load {monthLabel(replayMonth)}. {selectedReplay.error.message}</p>
            : <p className="replay-status" role="status">{selectedReplay?.loading || !replayData?.loaded
              ? replayMonth ? 'Loading official archives for ' + monthLabel(replayMonth) + '…' : 'Loading archive months…'
              : monthLabel(replayMonth) + ' archive ready'}</p>)}
          {page === 'sources' ? ready && <SourceHealth checks={mode === 'replay' ? replayData?.checks ?? [] : recent.checks}
            progress={mode === 'live' ? recent.collectionProgress : []} demoSources={mode === 'live' ? recent.demoSources : undefined}
            analyzing={mode === 'live' && recent.analyzing} range={mode === 'live' ? recent.collectionRange : undefined} archive={mode === 'replay'} />
            : <>
              {reportMonth && <section aria-labelledby="reports-heading">
                <div className="reports-heading"><div><h2 id="reports-heading">Reports</h2><p>{monthLabel(reportMonth)}</p></div>
                  {mode === 'live' && <MonthPicker label="Report month" month={reportMonth} months={liveMonths} onMonth={(month) => {
                    noteNavigation.current++;
                    setLiveChoice(month);
                  }} />}
                </div>
                <ReportOverview mode={mode} month={reportMonth} rows={rows} macro={currentCoverage?.snapshot} ready={ready} openNote={openNote} />
              </section>}
              <section className="panel release-panel">
                <div className="panel-header"><div><h2>{mode === 'live' ? 'Recent releases' : 'Replay releases'}</h2>
                  <p>{rows.length ? rows.length + ' monthly release records' : 'Monthly price and money supply publications'}</p></div><FileText size={19} /></div>
                {rows.length ? <div className="table-scroll"><table>
                  <thead><tr><th scope="col">Release</th><th scope="col">Reference month</th><th scope="col">Status</th><th scope="col"><span className="visually-hidden">Action</span></th></tr></thead>
                  <tbody>{rows.map((row) => <tr key={row.series + row.month}>
                    <td><div className="table-release"><SeriesIcon series={row.series} /><div><strong>{seriesDefinitions[row.series].title}</strong>
                      <span>{row.available.length ? row.available.join(' · ') + ' received' : 'Awaiting official readings'}</span></div></div></td>
                    <td>{monthLabel(row.month)}</td>
                    <td><Status label={statusOf(row)} /></td>
                    <td>{row.noteId && <button className="button secondary compact" onClick={() => void openNote(row.noteId!)}>Open note</button>}</td>
                  </tr>)}</tbody>
                </table></div> : <div className="empty-state"><FileText size={25} /><strong>{mode === 'live' ? 'No releases recorded yet'
                  : selectedReplay?.error ? 'No saved releases for this month' : 'Loading selected releases'}</strong>
                  <p>{mode === 'live' ? 'Check the official sources or open historical replay to explore a completed release.' : 'Replay loads official snapshots without contacting data sources or DeepSeek.'}</p>
                  {mode === 'live' && <button className="button secondary" onClick={() => changeMode('replay')}>Open historical replay</button>}
                </div>}
              </section>
              {ready && <MacroMonitor current={currentCoverage?.snapshot} error={currentCoverage?.error} />}
            </>}
          </>}
      </main>
    </div>
  </div>;
}

function PrintPage({ id, versionId }: { id: string; versionId: string }) {
  const [note, setNote] = useState<NoteDetail | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { void api<NoteDetail>('/api/notes/' + id + '?versionId=' + versionId).then(setNote).catch((failure) => setError(failure.message)); }, [id, versionId]);
  if (error) return <p role="alert">{error}</p>;
  return note ? <PrintableReport note={note} /> : <p>Loading research report…</p>;
}

const print = location.pathname.match(/^\/print\/(\d+)\/(\d+)$/);
createRoot(document.getElementById('root')!).render(<StrictMode>
  {print ? <PrintPage id={print[1]} versionId={print[2]} /> : <App />}
</StrictMode>);
