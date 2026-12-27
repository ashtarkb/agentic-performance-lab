function percentile(values, p) {
  if (!values.length) return null;
  const ordered = [...values].sort((a, b) => a - b);
  return ordered[Math.ceil((p / 100) * ordered.length) - 1];
}

function stats(values) {
  const present = values.filter((value) => typeof value === "number" && Number.isFinite(value));
  if (!present.length) return {};
  return {
    p50: percentile(present, 50),
    p95: percentile(present, 95),
    p99: percentile(present, 99),
    mean: present.reduce((sum, value) => sum + value, 0) / present.length,
    max: Math.max(...present),
  };
}

export function summarize({ runId = "", rows, users, repetitions, concurrency, startedAt, startedSeconds, active, peak }) {
  const completedRows = rows.filter((row) => row.status === "completed");
  const failedRows = rows.filter((row) => row.status !== "completed");
  const latencies = completedRows.map((row) => row.seconds);
  const turns = completedRows.flatMap((row) => row.turns || []);
  const login = completedRows.map((row) => row.login_seconds);
  const connect = completedRows.map((row) => row.ws_connect_seconds);
  const accepted = turns.map((turn) => turn.accepted_seconds);
  const firstEvent = turns.map((turn) => turn.first_event_seconds);
  const firstAssistant = turns.map((turn) => turn.first_assistant_seconds);
  const runSeconds = turns.map((turn) => turn.seconds);
  const seconds = Math.max(0, startedSeconds);
  const latency = stats(latencies);
  const summary = {
    run_id: runId,
    started_at_utc: startedAt,
    finished_at_utc: new Date().toISOString(),
    seconds,
    concurrency: Math.min(concurrency, users),
    expected_sessions: users * repetitions,
    completed: completedRows.length,
    failed: failedRows.length,
    completed_sessions: completedRows.length,
    failed_sessions: failedRows.length,
    sessions_per_second: completedRows.length / Math.max(seconds, 1e-9),
    verified_calls: rows.reduce((sum, row) => sum + (row.verified_calls || 0), 0),
    verified_tools: rows.reduce((sum, row) => sum + (row.verified_tools || 0), 0),
    latency_seconds: latency,
    latency_p50_seconds: latency.p50 ?? null,
    latency_p95_seconds: latency.p95 ?? null,
    latency_p99_seconds: latency.p99 ?? null,
    elapsed_seconds: seconds,
    active_requests: active,
    peak_requests: peak,
    auth_failures: rows.filter((row) => row.error_type === "AuthError").length,
    ws_reconnects: rows.reduce((sum, row) => sum + (row.reconnects || 0), 0),
    sequence_gaps: rows.reduce((sum, row) => sum + (row.sequence_gaps || 0), 0),
    login_p50_seconds: stats(login).p50 ?? null,
    login_p95_seconds: stats(login).p95 ?? null,
    login_p99_seconds: stats(login).p99 ?? null,
    ws_connect_p50_seconds: stats(connect).p50 ?? null,
    ws_connect_p95_seconds: stats(connect).p95 ?? null,
    ws_connect_p99_seconds: stats(connect).p99 ?? null,
    run_accepted_p50_seconds: stats(accepted).p50 ?? null,
    run_accepted_p95_seconds: stats(accepted).p95 ?? null,
    run_accepted_p99_seconds: stats(accepted).p99 ?? null,
    first_event_p50_seconds: stats(firstEvent).p50 ?? null,
    first_event_p95_seconds: stats(firstEvent).p95 ?? null,
    first_event_p99_seconds: stats(firstEvent).p99 ?? null,
    first_assistant_p50_seconds: stats(firstAssistant).p50 ?? null,
    first_assistant_p95_seconds: stats(firstAssistant).p95 ?? null,
    first_assistant_p99_seconds: stats(firstAssistant).p99 ?? null,
    run_p50_seconds: stats(runSeconds).p50 ?? null,
    run_p95_seconds: stats(runSeconds).p95 ?? null,
    run_p99_seconds: stats(runSeconds).p99 ?? null,
    user_path_seconds: {
      login: stats(login),
      ws_connect: stats(connect),
      run_accepted: stats(accepted),
      first_event: stats(firstEvent),
      first_assistant: stats(firstAssistant),
      run: stats(runSeconds),
    },
    status:
      rows.length === users * repetitions && failedRows.length === 0 ? "completed" : "failed",
  };
  return summary;
}

export { percentile, stats };
