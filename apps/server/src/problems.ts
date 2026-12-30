export interface ProblemBody {
  type: string;
  title: string;
  status: number;
  detail: string;
}

export function problem(type: string, status: number, title: string, detail: string): ProblemBody {
  return { type, title, status, detail };
}

export function invalidRequest(detail: string): ProblemBody {
  return problem('invalid_request', 400, 'Invalid request', detail);
}

export function unauthorized(): ProblemBody {
  return problem('unauthorized', 401, 'Unauthorized', 'Bearer token is missing or invalid');
}

export function notFound(): ProblemBody {
  return problem('not_found', 404, 'Not found', 'The resource does not exist');
}

export function idempotencyConflict(detail: string): ProblemBody {
  return problem('idempotency_conflict', 409, 'Idempotency conflict', detail);
}

export function busy(): ProblemBody {
  return problem('conflict', 409, 'Conflict', 'An audit is already running');
}

export function notReady(): ProblemBody {
  return problem('not_ready', 409, 'Not ready', 'The audit is still running');
}

export function upstreamUnavailable(): ProblemBody {
  return problem('upstream_unavailable', 503, 'Upstream unavailable', 'fetch');
}

export function internalError(): ProblemBody {
  return problem('internal_error', 500, 'Internal error', 'Internal error');
}
