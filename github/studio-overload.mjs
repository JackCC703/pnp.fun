import {rpcRateLimit} from '../src/rpc-errors.mjs';

export const STUDIO_READ_EXIT = 75;
export const STUDIO_READ_BUSY = 'STUDIO_READ_BUSY';
export const STUDIO_READ_MESSAGE = 'Studio read temporarily unavailable';
export function busyRead(message = STUDIO_READ_MESSAGE) {
  return Object.assign(Error(message), {code: STUDIO_READ_BUSY});
}

function isBusyDiagnostic(message) {
  return typeof message === 'string' && (
    /^(?:(?:server busy[:., -]+)?all \d+ execution slots occupied(?:, retry later)?|service temporarily unavailable)[.!]?$/i.test(message) ||
    /^Unexpected token ['"]<['"],\s*['"]\s*<(?:html\b|!doctype\b)/i.test(message)
  );
}

// The pinned SDK discards HTTP status on a non-JSON RPC response. Restrict
// these V8 parse diagnostics to the SDK's unknown-RPC wrapper.
function plainGateway(error) {
  return error.code === -1 && typeof error.details === 'string' &&
    /^Unexpected token (?:'S', "Service [tT]e"\.\.\.|'B', "Bad Gateway") is not valid JSON$/.test(error.details);
}

// Call only around transport reads. Never inspect verdicts, proof diagnostics,
// signed transaction errors or the text of a successful RPC result.
export async function studioRead(operation) {
  try { return await operation(); }
  catch (error) {
    if (rpcRateLimit(error)) throw error;
    for (let e = error, depth = 0; e && depth < 8; e = e.cause, depth++) {
      const message = e.message ?? '';
      if ([502, 503, 504].includes(e.status) || plainGateway(e) ||
          [message, e.details].some(isBusyDiagnostic))
        throw busyRead();
    }
    throw error;
  }
}

// Spread simultaneous tracks inside the existing retry budget.
export const readDelay = (ms, error) => error?.code === STUDIO_READ_BUSY
  ? Math.floor(ms * (0.8 + 0.2 * Math.random())) : ms;

// One shared cap across foreground and speculative gen_call reads. Acquire
// before pacing so queued requests cannot burst when a slot opens.
export function contractReadLimit() {
  let free = 2;
  const waiting = [];
  return async operation => {
    if (free) free--;
    else await new Promise(resolve => waiting.push(resolve));
    try { return await operation(); }
    finally {
      if (waiting.length) waiting.shift()();
      else free++;
    }
  };
}
