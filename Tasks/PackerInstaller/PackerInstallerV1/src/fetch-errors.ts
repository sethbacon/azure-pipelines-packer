import { HttpError, isVerificationFailure, redactUrl } from '@4cloudguru/pipeline-task-core';

/**
 * The source could not be reached or could not answer: a network, DNS or TLS failure, a
 * timeout, HTTP 5xx or 429. Only this may leave a cached binary in use without
 * re-verification. Anything else is an answer from the source, and is not (#334).
 */
export class SourceUnreachableError extends Error {
    constructor(message: string) { super(message); this.name = 'SourceUnreachableError'; }
}

export function isSourceUnreachable(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    if (error instanceof SourceUnreachableError) return true;
    // A failed lookup. The shared client re-throws one made for a redirect as an HttpError
    // that keeps only the message.
    if (error.message.startsWith('getaddrinfo ')) return true;
    // The shared client marks a timeout, 5xx and 429 as worth repeating, and nothing else.
    if (error instanceof HttpError) return error.retryable;
    // What fetch() rejects with when there is no answer, or when the answer breaks off.
    return error instanceof TypeError && (error.message === 'fetch failed' || error.message === 'terminated');
}

/** The same failure with another message. Keeps whether the source was unreachable. */
export function reworded(error: unknown, message: string): Error {
    return isSourceUnreachable(error) ? new SourceUnreachableError(message) : new Error(message);
}

/**
 * An error with the causes behind it. Node's fetch rejects with "fetch failed" and keeps
 * the reason (DNS, TLS, proxy, reset) in `cause`, sometimes as an AggregateError whose own
 * message is empty (#580).
 */
export function describeError(error: unknown): string {
    const parts: string[] = [];
    let current: unknown = error;
    for (let depth = 0; current !== undefined && current !== null && depth < 4; depth++) {
        const { message, code, errors, cause } = (current instanceof Error ? current : { message: String(current) }) as
            { message: string; code?: unknown; errors?: unknown[]; cause?: unknown };
        const text = message || (errors ?? []).map(e => (e instanceof Error ? e.message : String(e))).join('; ');
        const withCode = typeof code === 'string' && !text.includes(code) ? `${text} (${code})`.trim() : text;
        if (withCode && !parts.some(p => p.includes(withCode))) parts.push(withCode);
        current = cause;
    }
    return parts.join(': ');
}

/**
 * A rejection handler for a request, `await fetchText(url).catch(fetchFailure(url))`: names
 * the URL, without credentials, and the cause. A VerificationFailure passes through
 * unchanged, because callers act on its type.
 */
export function fetchFailure(url: string): (error: unknown) => never {
    return (error) => {
        if (isVerificationFailure(error)) throw error;
        const shown = redactUrl(url);
        const reason = describeError(error);
        throw reworded(error, reason.includes(shown) ? reason : `Could not fetch ${shown}: ${reason}`);
    };
}
