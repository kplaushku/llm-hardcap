const HELP = {
  hardcap_responses_total: 'Responses to clients, by path and status. Status 499 is a client that left.',
  hardcap_calls_total: 'Settled calls to providers, by model and by what the charge is based on.',
  hardcap_charged_micros_total: 'Micro-dollars charged, by model and by what the charge is based on.',
  hardcap_bound_exceeded_total: 'Calls that cost more than was held for them. Anything above zero needs attention.',
};

/** Prometheus counters. Tenant names are left out on purpose. */
export class Metrics {
  readonly #series = new Map<string, number>();

  count(name: keyof typeof HELP, labels: Record<string, string>, by = 1): void {
    const pairs = Object.entries(labels).map(([label, value]) => `${label}=${JSON.stringify(value)}`);
    const series = `${name}{${pairs.join()}}`;
    this.#series.set(series, (this.#series.get(series) ?? 0) + by);
  }

  render(): string {
    return Object.entries(HELP)
      .flatMap(([name, help]) => {
        const samples = [...this.#series].filter(([series]) => series.startsWith(`${name}{`));
        return [`# HELP ${name} ${help}`, `# TYPE ${name} counter`, ...samples.map((sample) => sample.join(' '))];
      })
      .join('\n')
      .concat('\n');
  }
}
