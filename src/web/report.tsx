import { Fragment, useEffect, useRef } from 'react';
import Chart from 'chart.js/auto';
import {
  analysisLead, dataVersionMessage, displayPublished, evidenceRevisionDate, formatSigned, indicatorNames, interpretationParts, methodLabel,
  monthLabel, publicationName, publisherNames,
  researchSections, seriesDefinitions, signalLabels,
  type NoteDetail, type NoteFacts,
} from '../domain.ts';
import { macroIndicators, macroTitle } from '../macro.ts';
import { MacroReadings } from './macro.tsx';

export function SpreadChart({ facts, onReady }: { facts: NoteFacts; onReady?: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const line = facts.series === 'prices' ? '#087b67' : '#8b5eb4';
    const chart = new Chart(canvas.current!, {
      type: 'line',
      data: {
        labels: facts.trend.map(({ month }) => monthLabel(month).slice(0, 3)),
        datasets: [{
          label: 'Spread (pp)',
          data: facts.trend.map(({ value }) => value === null ? null : Number(value)),
          borderColor: line,
          pointBackgroundColor: line,
          pointBorderColor: '#ffffff',
          pointBorderWidth: 2,
          borderWidth: 2,
          pointRadius: 5,
          pointHoverRadius: 7,
          tension: 0.15,
          spanGaps: false,
          segment: {
            borderDash: ({ p0DataIndex, p1DataIndex }) => (
              facts.trend[p0DataIndex].definition !== facts.trend[p1DataIndex].definition ? [5, 4] : undefined
            ),
          },
        }],
      },
      options: {
        animation: false,
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { grid: { display: false }, ticks: { color: '#63738b' } },
          y: {
            grace: '20%',
            grid: { color: (context) => context.tick.value === 0 ? '#a9b6c7' : '#e9edf2' },
            ticks: { color: '#63738b' },
            title: { display: true, text: 'Percentage points (pp)', color: '#63738b' },
          },
        },
      },
    });
    onReady?.();
    return () => chart.destroy();
  }, [facts, onReady]);
  const summary = facts.trend.map(({ month, value }) => (
    monthLabel(month) + (value === null ? ', unavailable' : ', ' + formatSigned(value) + ' percentage points')
  )).join('; ');
  return <div className="chart-plot" data-report-chart>
    <canvas ref={canvas} role="img" aria-label={summary} />
  </div>;
}

export function KeyReadings({ facts, print = false }: { facts: NoteFacts; print?: boolean }) {
  return <div className="readings">
    {[facts.left, facts.right].map((entry) => <div key={entry.indicator} className="reading">
      <span>{print ? entry.indicator + ' YoY' : <>{entry.indicator} <small>YoY</small></>}</span>
      <strong>{formatSigned(entry.value)}%</strong>
      <span className="reading-detail">{indicatorNames[entry.indicator]}</span>
      <span className="reading-detail">{entry.definition}</span>
    </div>)}
    <div className="reading reading-spread">
      <span>{seriesDefinitions[facts.series].formula}</span>
      <strong>{print ? formatSigned(facts.gap) + ' pp' : <>{formatSigned(facts.gap)} <small>pp</small></>}</strong>
      <span className="reading-detail">{facts.change !== null
        ? formatSigned(facts.change) + ' pp from ' + monthLabel(facts.previousMonth)
        : facts.definitionBreak ? 'Statistical definition changed' : 'Previous month unavailable'}</span>
    </div>
  </div>;
}

export function TrendSources({ facts }: { facts: NoteFacts }) {
  const points = facts.trend.filter((point) => point.value !== null && point.sources?.length);
  if (!points.length) return null;
  return <ul className="trend-sources">
    {points.map((point) => <li key={point.month}>
      {monthLabel(point.month)} · {formatSigned(point.value!)} pp
      {point.sources!.map(({ indicator, url }) => <a key={indicator} href={url} target="_blank" rel="noreferrer">{indicator}</a>)}
    </li>)}
  </ul>;
}

export function PrintableReport({ note }: { note: NoteDetail }) {
  const ready = useRef<HTMLDivElement>(null);
  const { facts, interpretation, approvedAt, createdAt } = note.current;
  const unresolved = interpretation.figureChecks?.filter(({ status }) => status === 'unlocated') ?? [];
  function markReady() {
    ready.current?.setAttribute('data-print-ready', 'true');
  }
  const name = publicationName(note.mode, interpretation.method, note.current.publicationReason);
  const method = methodLabel(interpretation.method);
  return <div className="print-report" ref={ready} data-print-ready={facts.series === 'macro' ? 'true' : undefined}>
    <div className="print-kicker">CHINA MACRO FLASH NOTES</div>
    <h1>{facts.series === 'macro' ? macroTitle : seriesDefinitions[facts.series].title}</h1>
    <p className="print-date">{monthLabel(note.month)} · {name}</p>
    <p className="print-approval">{[displayPublished(createdAt), method !== name && method,
      approvedAt && 'Approved'].filter(Boolean).join(' · ')}</p>
    {facts.asOf && <p className="print-approval">{facts.series === 'macro' ? 'Evidence' : 'Context'} available through {displayPublished(facts.asOf)}</p>}
    {facts.series !== 'macro' && <>
      <h2>Key readings</h2>
      <KeyReadings facts={facts} print />
      {facts.signal && <p className="print-signal"><strong>Rule signal</strong> · {signalLabels[facts.signal.code]}</p>}
      <h2>Six-month spread</h2>
      <SpreadChart facts={facts} onReady={markReady} />
      <TrendSources facts={facts} />
    </>}
    <h2>{interpretation.method === 'Data version' ? 'Analysis status' : 'Interpretation'}</h2>
    {interpretation.method === 'Data version' && <p>{dataVersionMessage(note.current)}</p>}
    {interpretation.paragraphs.map((_, index) => (
      <section key={index} className="print-section">
        {interpretation.format === 'research' && <h3>{researchSections[index]}</h3>}
        {interpretationParts(interpretation, index).map(({ text, evidenceIds, quoteText }, part) =>
          <Fragment key={part}>
            <p>{facts.series !== 'macro' && interpretation.format === 'research' && !interpretation.skill && index === 0 && analysisLead(facts) + ' '}
              {text} {!!evidenceIds.length && <span className="print-references">[{evidenceIds.join(', ')}]</span>}</p>
            {quoteText && <blockquote lang={/\p{Script=Han}/u.test(quoteText) ? 'zh-CN' : 'en'}>{quoteText}</blockquote>}
          </Fragment>)}
      </section>
    ))}
    {facts.series === 'macro' ? <>
      <h2>Monthly indicators</h2>
      <MacroReadings readings={facts.readings} />
      {!!facts.missing.length && <p className="print-approval">Missing readings: {facts.missing.map((id) => macroIndicators[id][0]).join(', ')}.</p>}
    </> : !!facts.macroReadings?.length && <>
      <h2>Supporting macro indicators</h2><MacroReadings readings={facts.macroReadings} />
    </>}
    <h2>Sources</h2>
    <ul className="print-sources">
      {facts.evidence.map((source) => {
        const revised = evidenceRevisionDate(source);
        return <li key={source.id}>
          <strong>{source.id}</strong> — <a href={source.url}>{publisherNames[source.publisher]}</a>
          <span> · {displayPublished(source.publishedAt)} · {source.locator}{revised && ' · Revision confirmed ' + revised}</span>
          <p className="print-excerpt" dir="auto">{source.excerpt}</p>
        </li>;
      })}
    </ul>
    {!!unresolved.length && <section>
      <h3>Figures without a located source</h3>
      <ul className="print-sources">{unresolved.map((entry, index) => <li key={index}>
        {entry.draftValue} · {entry.evidenceId} · Paragraph {entry.paragraph + 1}
      </li>)}</ul>
    </section>}
  </div>;
}
