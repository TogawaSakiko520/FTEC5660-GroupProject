import { Fragment } from 'react';
import { displayPublished } from '../domain.ts';
import { macroGroups, macroIndicators, macroPeriodLabel, macroValueLabel, type MacroId, type MacroReading } from '../macro.ts';

export function MacroReadings({ readings, onEvidence }: {
  readings: MacroReading[];
  onEvidence?: (id: string) => void;
}) {
  if (!readings.length) return null;
  return <div className="table-scroll macro-table"><table>
    <thead><tr>
      <th scope="col">Indicator</th><th scope="col">Value</th><th scope="col">Period and basis</th><th scope="col">Source</th>
    </tr></thead>
    {macroGroups.map((group) => {
      const groupReadings = readings.filter(({ indicator }) => macroIndicators[indicator][1] === group);
      return groupReadings.length ? <tbody key={group}>
        <tr><th className="macro-group" scope="rowgroup" colSpan={4}>{group}</th></tr>
        {groupReadings.map((reading) => <tr key={reading.indicator}>
          <td>{macroIndicators[reading.indicator][0]}</td>
          <td className="macro-value">{macroValueLabel(reading)}{reading.detail && <small>{reading.detail}</small>}</td>
          <td>{macroPeriodLabel(reading)}<small>{reading.basis}</small></td>
          <td>{reading.sources.map(({ id, url, publisher, publishedAt }) => <Fragment key={id}>
            {onEvidence ? <button type="button" className="text-button" onClick={() => onEvidence(id)}>{publisher}</button>
              : <a href={url} target="_blank" rel="noreferrer">{publisher}</a>}
            <small>{displayPublished(publishedAt)}</small>
          </Fragment>)}</td>
        </tr>)}
      </tbody> : null;
    })}
  </table></div>;
}

export function MissingMacroReadings({ indicators }: { indicators: MacroId[] }) {
  if (!indicators.length) return null;
  return <details className="macro-missing">
    <summary>{indicators.length} required readings missing</summary>
    <ul>{indicators.map((id) => <li key={id}>{macroIndicators[id][0]}</li>)}</ul>
  </details>;
}
