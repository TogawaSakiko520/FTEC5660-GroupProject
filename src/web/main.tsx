import { StrictMode, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Activity, ArrowUpRight, BookOpen, ChartNoAxesCombined, Check, CircleAlert, Clock3,
  Database, Download, FileText, LayoutDashboard, Play, RefreshCw,
} from 'lucide-react';
import {
  analysisLead, dataVersionMessage, displayPublished, evidenceRevisionDate, formatSigned, interpretationParts, methodLabel, monthLabel, paragraphLimit,
  publicationLabel, publisherNames,
  researchSections, seriesDefinitions, shiftMonth, signalLabels,
  type CheckResult, type CollectionItem, type CollectionProgress, type Mode, type NoteDetail, type Paragraph, type ReleaseRow, type ReportSeries,
} from '../domain.ts';
import { chinaDate, macroTitle, monthlyRequired, type MacroView } from '../macro.ts';
import { MacroReadings, MissingMacroReadings } from './macro.tsx';
import { KeyReadings, PrintableReport, SpreadChart, TrendSources } from './report.tsx';
import './styles.css';

type Page = 'releases' | 'sources';
type RecentReleases = {
  rows: ReleaseRow[]; checks: CheckResult[]; checking: boolean; replayMonths: string[]; macroMonths: string[];
  collectionProgress: CollectionProgress[]; analyzing: boolean;
};
const emptyReleases: RecentReleases = {
  rows: [], checks: [], checking: false, replayMonths: ['2026-10', '2026-09', '2026-08'], macroMonths: [],
  collectionProgress: [], analyzing: false,
};
const sourceLinks = {
  NBS: 'https://www.stats.gov.cn/sj/zxfb/',
  PBOC: 'https://www.pbc.gov.cn/diaochatongjisi/116219/116225/index.html',
  MOF: 'https://gks.mof.gov.cn/tongjishuju/',
  SAFE: 'https://www.safe.gov.cn/safe/whcb/index.html',
  CFETS: 'https://www.chinamoney.com.cn/english/bmkidxrud/',
  CHINABOND: 'https://yield.chinabond.com.cn/cbweb-pbc-web/pbc/more?locale=en_US',
  TMA: 'https://www.tma.org.hk/',
};

async function api<T>(path: string, request: { method?: string; body?: unknown } = {}): Promise<T> {
  const result = await fetch(path, {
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
  return approved ? 'Approved' : method === 'Data version' ? 'Data version' : id ? 'Research ready' : 'Waiting for data';
}

function Status({ label }: { label: string }) {
  const tone = ['Approved', 'Connected', 'Completed', 'Verified'].includes(label) ? 'success'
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

function CollectionRows({ items }: { items: CollectionItem[] }) {
  return <ul className="collection-items">{items.map((item) => <li key={item.month + item.indicator}>
    <div><strong>{item.indicator}</strong> <span>{monthLabel(item.month)}</span> <Status label={collectionLabels[item.state]} /></div>
    {item.reason && <p>{item.reason}</p>}
  </li>)}</ul>;
}

function SourceHealth({ checks, progress }: { checks: CheckResult[]; progress: CollectionProgress[] }) {
  return <section className="panel source-panel">
    <div className="panel-header"><div><h2>Official sources</h2><p>Last check and processing status</p></div></div>
    {(['NBS', 'PBOC', 'MOF', 'SAFE', 'CFETS', 'CHINABOND', 'TMA'] as const).map((publisher) => {
      const check = checks.find((item) => item.publisher === publisher);
      const current = progress.find((item) => item.publisher === publisher);
      const previous = check?.collection?.items;
      const items = current ? current.items : previous;
      const state = check?.collection?.state;
      return <div className="source-row" key={publisher}>
        <div className="source-url">
          <a href={sourceLinks[publisher]} target="_blank" rel="noreferrer">{publisherNames[publisher]} <ArrowUpRight size={15} /></a>
          <Status label={current ? current.phase === 'saving' ? 'Saving results' : 'Checking'
            : state === 'failed' ? 'Fetch error' : state === 'partial' ? 'Partial success' : state === 'complete' ? 'Completed'
              : !check ? publisher === 'TMA' ? 'Feed unavailable' : 'Not checked'
                : check.errors.length ? 'Needs attention' : 'Connected'} />
        </div>
        {check && <p>{check.articles} relevant releases read · {displayPublished(check.checkedAt)}</p>}
        {!!items?.length && <CollectionRows items={items} />}
        {current && !!previous?.length && <details>
          <summary>Previous reading results</summary><CollectionRows items={previous} />
        </details>}
        {!!check?.errors.length && <details><summary>{check.errors.length} source issue{check.errors.length > 1 ? 's' : ''}</summary>
          <ul>{check.errors.map((error, index) => <li key={index}>{error}</li>)}</ul>
        </details>}
        {!!check?.activity?.length && <details open className="agent-activity"><summary>Agent tool activity</summary>
          <ul>{check.activity.map((entry, index) => <li key={index}>
            <code>{entry.tool}</code> · {monthLabel(entry.month)} · {displayPublished(entry.calledAt)}
            <div>{entry.request} · {entry.result}{entry.sourceIds.length ? ' [' + entry.sourceIds.join(', ') + ']' : ''}</div>
          </li>)}</ul>
        </details>}
      </div>;
    })}
  </section>;
}

function MacroMonitor({ mode, replayMonth, recent, openNote }: {
  mode: Mode; replayMonth: string; recent: RecentReleases; openNote: (id: number) => void;
}) {
  const [monthOverride, setMonthOverride] = useState('');
  const [snapshot, setSnapshot] = useState<MacroView>();
  const [error, setError] = useState('');
  const fallback = shiftMonth(chinaDate(new Date()).slice(0, 7), -1);
  const defaultMonth = mode === 'replay' ? replayMonth : recent.rows[0]?.month ?? recent.macroMonths[0] ?? fallback;
  const months = [...new Set([defaultMonth, ...recent.rows.map(({ month }) => month), ...recent.macroMonths])].sort().reverse();
  const month = months.includes(monthOverride) ? monthOverride : defaultMonth;
  const current = snapshot?.month === month ? snapshot : undefined;
  useEffect(() => {
    let active = true;
    setError('');
    void api<MacroView>('/api/macro?mode=' + mode + '&month=' + month)
      .then((result) => { if (active) setSnapshot(result); })
      .catch((failure) => { if (active) setError(failure.message); });
    return () => { active = false; };
  }, [mode, month, recent]);

  return <section className="panel macro-monitor">
    <div className="panel-header">
      <div><h2>Macro indicators</h2><p>{current
        ? (monthlyRequired.length - current.missing.length) + ' of ' + monthlyRequired.length + ' required readings available'
        : 'Track published readings by reference month'}</p></div>
      <select aria-label="Macro reference month" value={month} onChange={(event) => setMonthOverride(event.target.value)}>
        {months.map((value) => <option key={value} value={value}>{monthLabel(value)}</option>)}
      </select>
    </div>
    {error && <p className="notice" role="alert">{error}</p>}
    {current && <div className="macro-content">
      <div className="macro-review-link">
        <div><strong>{macroTitle}</strong> <Status label={reportStatus(current.approved, current.noteId, current.method)} /></div>
        {current.noteId && <button className="button secondary compact" onClick={() => openNote(current.noteId!)}>Open monthly review</button>}
      </div>
      <MissingMacroReadings indicators={current.missing} />
      <MacroReadings readings={current.groups.flatMap(({ readings }) => readings)} />
    </div>}
  </section>;
}

function Review({ note, setNote, onBack, onChange }: {
  note: NoteDetail; setNote: (note: NoteDetail) => void; onBack: () => void; onChange: () => Promise<void>;
}) {
  const { current } = note;
  const { facts, interpretation } = current;
  const dataOnly = interpretation.method === 'Data version';
  const [paragraphs, setParagraphs] = useState<Paragraph[]>(interpretation.paragraphs);
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const [selectedSource, setSelectedSource] = useState(facts.evidence[0].id);
  const [exporting, setExporting] = useState('');
  const [editing, setEditing] = useState(false);
  const source = facts.evidence.find((item) => item.id === selectedSource) ?? facts.evidence[0];
  const revised = evidenceRevisionDate(source);
  const currentVersion = note.history[0].id === current.id;
  const canEdit = !current.approvedAt && currentVersion;
  const dirty = JSON.stringify(paragraphs) !== JSON.stringify(interpretation.paragraphs);

  async function openVersion(id: number) {
    try {
      const next = await api<NoteDetail>('/api/notes/' + note.id + '?versionId=' + id);
      setNote(next);
    } catch (error) { setMessage((error as Error).message); }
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
    } catch (error) { setMessage((error as Error).message); }
    finally { setSaving(false); }
  }

  async function download(format: 'pdf' | 'markdown') {
    setExporting(format);
    setMessage('');
    try {
      const response = await fetch('/api/notes/' + note.id + '/export?versionId=' + current.id
        + '&revision=' + current.revision + '&format=' + format);
      if (!response.ok) throw new Error((await response.json()).error);
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') ?? '')?.[1] ?? 'flash-note';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } catch (error) { setMessage((error as Error).message); }
    finally { setExporting(''); }
  }

  return <>
    <button type="button" className="back-link" onClick={onBack}>Release monitor</button>
    <header className="page-title review-title">
      <div><div className="caption"><SeriesIcon series={note.series} /> {monthLabel(note.month)}</div>
        <h1>{facts.series === 'macro' ? macroTitle : seriesDefinitions[facts.series].title}</h1>
        {facts.asOf && <p>{facts.series === 'macro' ? 'Evidence' : 'Context'} available through {displayPublished(facts.asOf)}</p>}</div>
      <div className="research-actions">
        <div className="action-row">
          <select aria-label="Note version" value={current.id} onChange={(event) => void openVersion(Number(event.target.value))}>
            {note.history.map((version) => <option key={version.id} value={version.id}>{[
              'Version ' + version.number, publicationLabel(version.publicationReason),
              version.method === 'Data version' ? 'Data version' : '', version.approvedAt ? 'Approved' : '',
            ].filter(Boolean).join(' · ')}</option>)}
          </select>
          <Status label={current.approvedAt ? 'Approved' : currentVersion ? reportStatus(false, note.id, interpretation.method) : 'Superseded'} />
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
          <div className="graph-section"><h3>Six-month spread</h3><SpreadChart facts={facts} />
            <details className="trend-details"><summary>Trend data and sources</summary><TrendSources facts={facts} /></details>
          </div>
        </>}
        <div className="interpretation">
          <div className="interpretation-title"><h2>Interpretation</h2>
            <span className="method" title={interpretation.fallbackReason}>{methodLabel(interpretation.method)}
              {interpretation.generationMs !== undefined && ' · ' + (interpretation.generationMs / 1000).toFixed(2) + ' s'}</span></div>
          {dataOnly && <p>{dataVersionMessage(current.analysisState)}</p>}
          {paragraphs.map((paragraph, index) => <div className="paragraph" key={index}>
            {interpretation.format === 'research' && <h3>{researchSections[index]}</h3>}
            {facts.series !== 'macro' && interpretation.format === 'research' && !interpretation.skill && index === 0
              && <p className="assessment-lead">{analysisLead(facts)}</p>}
            {editing ? <textarea aria-label={'Interpretation paragraph ' + (index + 1)} rows={4} maxLength={paragraphLimit} value={paragraph.text}
              onChange={(event) => setParagraphs((all) => all.map((entry, position) => position === index ? { ...entry, text: event.target.value } : entry))} />
              : interpretationParts(interpretation, index).map((part, partIndex) => <div key={partIndex}>
                <p>{part.text}</p>
                <div className="evidence-tags">{part.evidenceIds.map((id) => (
                  <button key={id} onClick={() => setSelectedSource(id)}>{id}</button>
                ))}</div>
              </div>)}
          </div>)}
          <div className="action-row review-actions">
            {canEdit && (editing ? <>
              <button className="button primary" disabled={!dirty || saving} onClick={() => void update(false)}>Save changes</button>
              <button className="button secondary" disabled={saving}
                onClick={() => { setParagraphs(interpretation.paragraphs); setEditing(false); }}>Cancel</button>
            </> : <>
              {!dataOnly && <button className="button secondary" onClick={() => setEditing(true)}>Edit interpretation</button>}
              <button className="button secondary" disabled={saving} onClick={() => void update(true)}><Check size={17} /> Approve version</button>
            </>)}
          </div>
          {dirty && <p className="muted">Downloads use the saved version.</p>}
        </div>
        {facts.series === 'macro' ? <section className="review-macro">
          <h2>Monthly indicators</h2><MissingMacroReadings indicators={facts.missing} />
          <MacroReadings readings={facts.readings} onEvidence={setSelectedSource} />
        </section> : !!facts.macroReadings?.length && <section className="review-macro">
          <h2>Supporting macro indicators</h2><MacroReadings readings={facts.macroReadings} onEvidence={setSelectedSource} />
        </section>}
      </section>
      <aside className="panel evidence-panel">
        <div className="panel-header"><div><h2>Source evidence</h2><p>Time-scoped evidence retrieval · original excerpts</p></div><BookOpen size={19} /></div>
        <div className="evidence-tabs">
          {facts.evidence.map(({ id }) => <button key={id} aria-pressed={source.id === id} onClick={() => setSelectedSource(id)}>{id}</button>)}
        </div>
        <div className="evidence-body">
          <h3>{publisherNames[source.publisher]}</h3>
          <p className="muted">{displayPublished(source.publishedAt)}</p>
          {revised && <p className="muted">Revision confirmed {revised}</p>}
          <p className="evidence-locator">{source.locator}</p>
          {source.summary && <p className="evidence-locator">{source.summary}</p>}
          <blockquote lang={/\p{Script=Han}/u.test(source.excerpt) ? 'zh-CN' : 'en'}>{source.excerpt}</blockquote>
          <a className="source-original" href={source.url} target="_blank" rel="noreferrer">Open official release <ArrowUpRight size={16} /></a>
        </div>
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

function App() {
  const [mode, setMode] = useState<Mode>('live');
  const activeMode = useRef(mode);
  const [page, setPage] = useState<Page>('releases');
  const [recent, setRecent] = useState(emptyReleases);
  const [note, setNote] = useState<NoteDetail | null>(null);
  const [pending, setPending] = useState('');
  const [message, setMessage] = useState('');
  const [replayMonth, setReplayMonth] = useState('2026-10');
  const watchingCheck = pending === 'check' || recent.checking;

  const load = useCallback(async () => {
    const result = await api<RecentReleases>('/api/releases?mode=' + mode);
    if (activeMode.current === mode) setRecent(result);
  }, [mode]);

  useEffect(() => {
    const refresh = () => void load().catch((error) => setMessage(error.message));
    refresh();
    const refreshTimer = setInterval(refresh, watchingCheck ? 1_000 : 6_000);
    return () => clearInterval(refreshTimer);
  }, [load, watchingCheck]);

  function changeMode(next: Mode) {
    if (next !== mode) {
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
    } catch (error) { setMessage((error as Error).message); }
    finally { setPending(''); }
  }

  async function runReplay(event: { preventDefault(): void }, step: 'cpi-only' | 'complete') {
    event.preventDefault();
    setPending(step);
    setMessage('');
    try {
      await api('/api/replays', { method: 'POST', body: { month: replayMonth, step } });
      await load();
    } catch (error) { setMessage((error as Error).message); }
    finally { setPending(''); }
  }

  async function openNote(id: number) {
    try {
      setNote(await api<NoteDetail>('/api/notes/' + id));
    } catch (error) { setMessage((error as Error).message); }
  }

  const checking = pending === 'check' || recent.checking;
  return <div className="app">
    <aside className="sidebar">
      <div className="brand"><span className="brand-icon"><Activity size={24} /></span><div>Macro Flash <span>CHINA RESEARCH</span></div></div>
      <nav aria-label="Main navigation">
        <button aria-current={page === 'releases' ? 'page' : undefined} onClick={() => { setPage('releases'); setNote(null); }}><LayoutDashboard size={18} /> Release monitor</button>
        <button aria-current={page === 'sources' ? 'page' : undefined} onClick={() => { setPage('sources'); setNote(null); changeMode('live'); }}><Database size={18} /> Source status</button>
      </nav>
      <div className="sidebar-footer"><span className="local-dot" /> Local workspace</div>
    </aside>
    <div className="application">
      <div className="topbar"><span>Workspace <b>/</b> {note ? 'Research note' : page === 'releases' ? 'Release monitor' : 'Source status'}</span>
        <span className="timezone"><Clock3 size={15} /> China time (UTC+8)</span></div>
      <main className="workspace">
        {note ? <Review key={note.current.id + ':' + note.current.revision + ':' + note.current.approvedAt} note={note}
          setNote={setNote} onBack={() => setNote(null)} onChange={load} />
          : <><header className="page-title">
            <div><h1>{page === 'releases' ? 'Release monitor' : 'Source status'}</h1>
              <p>{page === 'releases'
                ? 'Track China macro releases and download English research packages.'
                : 'Review the latest connection and parsing results for each publisher.'}</p></div>
            {mode === 'live' && <button className="button primary" disabled={checking} onClick={() => void runCheck()}>
              <RefreshCw className={checking ? 'spin' : ''} size={16} /> {recent.analyzing ? 'Generating analysis…' : checking ? 'Checking sources…' : 'Check now'}
            </button>}
          </header>
          {message && <div className="notice" role="alert"><CircleAlert size={18} /> {message}</div>}
          {page === 'sources' ? <SourceHealth checks={recent.checks} progress={recent.collectionProgress} />
            : <>
              <div className="workspace-toolbar">
                <div className="segmented" aria-label="Data mode">
                  <button aria-pressed={mode === 'live'} onClick={() => changeMode('live')}><span className="mode-dot" /> Live releases</button>
                  <button aria-pressed={mode === 'replay'} onClick={() => changeMode('replay')}><Play size={14} /> Historical replay</button>
                </div>
                {mode === 'replay' ? <form className="replay-actions" onSubmit={(event) => void runReplay(event, 'complete')}>
                  <select aria-label="Replay month" value={replayMonth} onChange={(event) => setReplayMonth(event.target.value)}>
                    {recent.replayMonths.map((month) => <option key={month} value={month}>{monthLabel(month)}</option>)}
                  </select>
                  <button className="button secondary" type="button" disabled={!!pending} onClick={(event) => void runReplay(event, 'cpi-only')}>Load CPI first</button>
                  <button className="button primary" type="submit" disabled={!!pending}><Play size={15} /> {pending === 'complete' ? 'Replaying…' : 'Run replay'}</button>
                </form> : <span className="muted toolbar-meta">Checks every 5 minutes</span>}
              </div>
              <div className="summary-grid">
                {(['prices', 'money'] as const).map((series) => {
                  const row = recent.rows.find((entry) => entry.series === series);
                  const ready = row?.noteId;
                  return <section className="summary-card" key={series}>
                    <div className="summary-top"><SeriesIcon series={series} /><Status label={row ? statusOf(row) : 'Waiting for data'} /></div>
                    <h2>{series === 'prices' ? 'Price spread' : 'Money supply gap'}</h2>
                    <div className="summary-reading">{row?.gap != null ? <>{formatSigned(row.gap)} <small>pp</small></> : '—'}</div>
                    <div className="summary-bottom"><span>{seriesDefinitions[series].formula} · {row ? monthLabel(row.month) : 'Year over year'}</span>
                      {!!ready && <button className="text-button" onClick={() => void openNote(ready)}>Review note</button>}</div>
                  </section>;
                })}
              </div>
              <section className="panel release-panel">
                <div className="panel-header"><div><h2>{mode === 'live' ? 'Recent releases' : 'Replay releases'}</h2>
                  <p>{recent.rows.length ? recent.rows.length + ' monthly release records' : 'Monthly price and money supply publications'}</p></div><FileText size={19} /></div>
                {recent.rows.length ? <div className="table-scroll"><table>
                  <thead><tr><th scope="col">Release</th><th scope="col">Reference month</th><th scope="col">Status</th><th scope="col"><span className="visually-hidden">Action</span></th></tr></thead>
                  <tbody>{recent.rows.map((row) => <tr key={row.series + row.month}>
                    <td><div className="table-release"><SeriesIcon series={row.series} /><div><strong>{seriesDefinitions[row.series].title}</strong>
                      <span>{row.available.length ? row.available.join(' · ') + ' received' : 'Awaiting official readings'}</span></div></div></td>
                    <td>{monthLabel(row.month)}</td>
                    <td><Status label={statusOf(row)} /></td>
                    <td>{row.noteId && <button className="button secondary compact" onClick={() => void openNote(row.noteId!)}>Open note</button>}</td>
                  </tr>)}</tbody>
                </table></div> : <div className="empty-state"><FileText size={25} /><strong>{mode === 'live' ? 'No releases recorded yet' : 'Choose a month to replay'}</strong>
                  <p>{mode === 'live' ? 'Check the official sources or open historical replay to explore a completed release.' : 'Replay loads official snapshots without contacting data sources or DeepSeek.'}</p>
                  {mode === 'live' && <button className="button secondary" onClick={() => changeMode('replay')}>Open historical replay</button>}
                </div>}
              </section>
              <MacroMonitor key={mode + ':' + (mode === 'replay' ? replayMonth : '')} mode={mode} replayMonth={replayMonth}
                recent={recent} openNote={(id) => void openNote(id)} />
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
