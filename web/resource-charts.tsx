/** @jsxRuntime classic */
/** @jsx h */
import { h } from "./dom";
import { DataTable } from "./controls";
import { localTime } from "./time";
import { type ResourceHistory, type Series, type Unit, metrics } from "./resource-api";

const compact = new Intl.NumberFormat("en", { maximumFractionDigits: 2 });
const scales = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
const suffix = {
  celsius: "°C",
  percent: "%",
  milliseconds: " ms",
  tasks: "",
  ticks: " ticks",
  cores: " cores",
  inodes: "",
};

function amount(value: number) {
  return value !== 0 && Math.abs(value) < 0.01 ? value.toPrecision(2) : compact.format(value);
}

export function reading(value: number, unit: Unit): string {
  if (unit === "boolean") return value === 1 ? "Yes" : "No";
  if (unit === "bytes" || unit === "bytes_per_second") {
    let i = 0;
    while (value >= 1024 && i < scales.length - 1) {
      value /= 1024;
      i++;
    }
    return amount(value) + " " + scales[i] + (unit === "bytes" ? "" : "/s");
  }
  return amount(value) + suffix[unit];
}

export function exactReading(value: number, unit: Unit) {
  return unit === "boolean" ? reading(value, unit) : value + " " + unit.replaceAll("_", " ");
}

// one horizontal position per time bucket. begin a new path after every
// gap and give isolated samples their own mark, even for a flat series.
function plot(series: Series, width: number, height: number) {
  const { values, minimum, maximum } = series;
  const x = (index: number) => (index * width) / (values.length - 1);
  const y = (v: number) => (maximum === minimum ? height / 2 : ((maximum - v) * height) / (maximum - minimum));
  let line = "";
  const isolated = [];
  for (const [i, v] of values.entries()) {
    if (v === null) continue;
    if (values[i - 1] == null && values[i + 1] == null) {
      isolated.push(<circle cx={x(i)} cy={y(v)} r={height > 50 ? 3 : 1.6} class="fill-bar" />);
    } else {
      line += (values[i - 1] == null ? "M" : "L") + x(i).toFixed(2) + "," + y(v).toFixed(2);
    }
  }
  return (
    <svg aria-hidden="true" viewBox={`-4 -4 ${width + 8} ${height + 8}`}>
      <path class="fill-none stroke-bar stroke-2" d={line} />
      {isolated}
    </svg>
  );
}

export function spark(series: Series) {
  return plot(series, 112, 24);
}

export type Inspection = { key: string } & ({ observedAt: number; value: number | null } | { bucketEnd: number });

function chartKey(history: ResourceHistory, series: Series) {
  return history.id + ":" + history.step_ms + ":" + series.metric;
}

function tableOpen(key: string) {
  return document.getElementById("resource-values-" + key)?.closest("details")?.open;
}

export function inspecting(history: ResourceHistory, series: Series, previous?: Inspection) {
  const key = chartKey(history, series);
  const focused = document.activeElement?.closest("figure")?.dataset.owner;
  return previous?.key === key || tableOpen(key) || focused === "plot:" + key;
}

export function historyChart(
  history: ResourceHistory,
  series: Series,
  previous: Inspection | undefined,
  remember: (inspection?: Inspection) => void,
) {
  const { observed_at_ms: times, start_at_ms: start, step_ms: step } = history;
  const { values, unit, metric, count, minimum, maximum, mean } = series;
  const key = chartKey(history, series);
  const label = metrics[metric][0];
  // a counter reset can have a timestamp without a rate. follow that observation,
  // and use the sliding bucket boundary only when there was no observation.
  function previousIndex() {
    if (previous?.key !== key) return -1;
    if ("bucketEnd" in previous) {
      const index = Math.ceil((previous.bucketEnd - start) / step) - 1;
      return times[index] === null ? index : -1;
    }
    const index = times.indexOf(previous.observedAt);
    return values[index] === previous.value ? index : -1;
  }
  const prior = previousIndex();
  if (prior < 0) remember();
  const initial = prior >= 0 ? prior : values.findLastIndex((v) => v !== null);
  const plotArea = plot(series, 580, 140);
  const marker = <line class="resource-marker" y1="0" y2="140" />;
  plotArea.append(marker);
  const output = <output id="resource-reading" aria-live="polite" />;
  const slider = document.createElement("input");
  slider.type = "range";
  slider.id = "resource-sample";
  slider.min = "0";
  slider.max = String(times.length - 1);
  slider.setAttribute("aria-label", "Inspect " + label);
  slider.setAttribute("aria-describedby", "resource-reading");
  const at = (i: number) => localTime(times[i] ?? start + (i + 1) * step);
  const display = (i: number) => {
    const value = values[i];
    return value == null ? "No reading" : exactReading(value, unit);
  };
  function inspect(i: number, active: boolean) {
    const position = String((i * 580) / (values.length - 1));
    marker.setAttribute("x1", position);
    marker.setAttribute("x2", position);
    slider.value = String(i);
    const value = values[i];
    const when = times[i];
    const measurement = value == null ? "No reading" : reading(value, unit);
    output.setAttribute("title", display(i));
    const text = (when == null ? "Bucket ending " : "") + at(i) + " · " + measurement;
    output.textContent = text;
    slider.setAttribute("aria-valuetext", text);
    if (active)
      remember(
        when == null ? { key, bucketEnd: start + (i + 1) * step } : { key, observedAt: when, value: value ?? null },
      );
  }
  inspect(initial, false);
  slider.addEventListener("input", () => inspect(Number(slider.value), true));
  plotArea.addEventListener("click", (event) => {
    const box = plotArea.getBoundingClientRect();
    if (!(event instanceof MouseEvent) || !box.width) return;
    const x = (((event.clientX - box.left) / box.width) * 588 - 4) / 580;
    inspect(Math.round(Math.max(0, Math.min(1, x)) * (times.length - 1)), true);
    slider.focus({ preventScroll: true });
  });

  const alternative = document.createElement("details");
  const summaryId = "resource-values-" + key;
  alternative.append(<summary id={summaryId}>All {values.length} time buckets</summary>);
  function fillTable() {
    if (alternative.querySelector("table")) return;
    alternative.append(
      <div class="table-scroll" tabindex="0" data-focus="resource-history">
        <DataTable records={false} columns={["Bucket end", "Observation", label]}>
          {values.map((_, i) => (
            <tr data-owner={key + ":" + (times[i] ?? "gap-" + i)}>
              <th scope="row">{localTime(start + (i + 1) * step)}</th>
              <td>{times[i] == null ? "—" : at(i)}</td>
              <td>{display(i)}</td>
            </tr>
          ))}
        </DataTable>
      </div>,
    );
  }
  // a refresh needs the open table in the DOM before restoring selection,
  // keyboard focus and scroll. keep closed tables lazy.
  if (tableOpen(key)) {
    alternative.open = true;
    fillTable();
  }
  alternative.addEventListener("toggle", () => {
    if (alternative.open) fillTable();
  });
  const average = unit === "boolean" ? amount(mean * 100) + "% read-only" : "Mean " + reading(mean, unit);
  return (
    <figure class="resource-plot min-w-0 rounded-panel bg-subtle p-4" data-owner={"plot:" + key}>
      <figcaption>
        <h3>{label}</h3>
        <p class="chart-summary">
          {count} / {values.length} readings · {average} · {values.length - count} gaps
        </p>
      </figcaption>
      <div class="resource-bound">High {reading(maximum, unit)}</div>
      {plotArea}
      <div class="resource-bound">Low {reading(minimum, unit)}</div>
      <div class="resource-axis">
        <span>{localTime(start)}</span>
        <span>{localTime(history.captured_at_ms)}</span>
      </div>
      {slider}
      {output}
      {alternative}
    </figure>
  );
}
